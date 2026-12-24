/**
 * Agent 会话后端路由 —— item 46 · AI 原生 R1。
 *
 * 端点（组织 / 用户一律取自服务端会话，不信任前端传入）：
 *  - `POST /api/v1/agent/sessions`                          新建会话（body 可含 title，缺省「新会话」）
 *  - `GET  /api/v1/agent/sessions`                          当前组织 + 用户会话历史（按最近更新倒序，分页）
 *  - `GET  /api/v1/agent/sessions/{id}`                     会话详情 + 消息 / 工具调用 / 审批历史（隔离，非本人 404）
 *  - `POST /api/v1/agent/sessions/{id}/messages`            **SSE 流式**提问（body `{ content, intent? }`）
 *  - `POST /api/v1/agent/sessions/{id}/approvals/{approvalId}` 审批决定（approve / reject，幂等）
 *  - `GET  /api/v1/agent/tools`                             当前角色 / 许可可见的能力目录（业务语言）
 *
 * 鉴权 / 角色守卫 / 限流 / 许可守卫全部复用既有 `createServer` 管线；流式路由使用
 * `streamHandler` 包装、首个事件前仍是标准 HTTP JSON 错误（400 / 401 / 403 / 404 / 501）。
 * SSE 事件：`thinking → tool_call → tool_result → answer_delta* → (approval_request) → done`，
 * 出错 `error` 后结束；不缓冲到结束再发（逐事件 `res.write` + flushHeaders）。
 */
import {
  AGENT_INTENTS,
  AGENT_APPROVAL_ACTION_LABELS,
  AGENT_APPROVAL_STATUS_LABELS,
  type AgentApprovalRecord,
  type AgentApprovalRepo,
  type AgentApprovalStatus,
  type AgentApprovalAction,
  type AgentMessageRecord,
  type AgentMessageRepo,
  type AgentSessionRecord,
  type AgentSessionRepo,
  type AgentToolCallRecord,
  type AgentToolCallRepo,
  type DischargeRepo,
  type ErpOutboundRepo,
  type AgentIntent,
  type RunMrpDeps,
  type VerifyResult,
} from '@mrp/core';
import { HttpError, paginate, streamHandler, type RequestContext, type Router, type StreamContext } from '../http/router';
import { writeAuditedIfEnabled, type AuditTrail } from './audit';
import type { FeatureGateDeps } from './featureGate';
import { runAgentTurn } from '../agent/orchestrator';
import { decideAgentApproval } from '../agent/approvalExecutor';
import { buildAgentCapabilityCatalog } from '../agent/tools';
import {
  resolveAgentProviderConfig,
  type AgentModelConfig,
} from '../agent/modelProvider';

export interface AgentRoutesDeps extends FeatureGateDeps {
  readonly runDeps: RunMrpDeps;
  readonly agentSessionRepo?: AgentSessionRepo;
  readonly agentMessageRepo?: AgentMessageRepo;
  readonly agentToolCallRepo?: AgentToolCallRepo;
  readonly agentApprovalRepo?: AgentApprovalRepo;
  /** 计划生命周期写动作（投放下推 / ERP 出向）复用既有仓储；缺省时投放只流转状态并显式告警 */
  readonly dischargeRepo?: DischargeRepo;
  readonly erpOutboundRepo?: ErpOutboundRepo;
  readonly ids: { next(prefix?: string): string };
  readonly clock: { now(): Date };
  readonly audit?: AuditTrail | null;
  /** 测试 / 装配覆盖（生产缺省按环境变量与 .secrets.local 解析；显式 null = 强制不使用模型） */
  readonly agentRuntimeOptions?: {
    readonly modelConfig?: AgentModelConfig | null;
    readonly approvalTtlMs?: number;
    readonly sseTimeoutMs?: number;
    readonly sseHeartbeatMs?: number;
  };
}

const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SSE_TIMEOUT_MS = 60 * 1000;
const DEFAULT_SSE_HEARTBEAT_MS = 15 * 1000;
const DEFAULT_TITLE = '新会话';
const MAX_CONTENT_LENGTH = 4000;
const MAX_TITLE_LENGTH = 200;

function positiveIntOr(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function pickPositive(override: number | undefined, envValue: string | undefined, fallback: number): number {
  if (override !== undefined && Number.isInteger(override) && override > 0) return override;
  return positiveIntOr(envValue, fallback);
}

function requireAgentRepos(deps: AgentRoutesDeps): {
  sessionRepo: AgentSessionRepo;
  messageRepo: AgentMessageRepo;
  toolCallRepo: AgentToolCallRepo;
  approvalRepo: AgentApprovalRepo;
} {
  if (
    deps.agentSessionRepo === undefined ||
    deps.agentMessageRepo === undefined ||
    deps.agentToolCallRepo === undefined ||
    deps.agentApprovalRepo === undefined
  ) {
    throw new HttpError(501, 'NOT_IMPLEMENTED', 'Agent 会话存储未装配，无法处理该请求。');
  }
  return {
    sessionRepo: deps.agentSessionRepo,
    messageRepo: deps.agentMessageRepo,
    toolCallRepo: deps.agentToolCallRepo,
    approvalRepo: deps.agentApprovalRepo,
  };
}

function currentUserId(ctx: RequestContext): string {
  return ctx.user?.userId ?? ctx.operator;
}

function parseJsonSafe(text: string | null): unknown {
  if (text === null || text.trim() === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function serializeSession(session: AgentSessionRecord) {
  return {
    sessionId: session.sessionId,
    organizationId: session.orgId,
    userId: session.userId,
    title: session.title,
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

function serializeMessage(message: AgentMessageRecord) {
  return {
    messageId: message.messageId,
    sessionId: message.sessionId,
    sequence: message.sequence,
    role: message.role,
    content: message.content,
    intent: message.intent,
    status: message.status,
    metadata: parseJsonSafe(message.metadataJson),
    createdAt: message.createdAt,
  };
}

function serializeToolCall(call: AgentToolCallRecord) {
  return {
    callId: call.callId,
    sessionId: call.sessionId,
    messageId: call.messageId,
    toolName: call.toolName,
    toolKind: call.toolKind,
    tool: call.toolName,
    params: parseJsonSafe(call.paramsJson),
    resultSummary: call.resultSummary,
    resultRef: call.resultRef,
    result: parseJsonSafe(call.resultJson),
    status: call.status,
    durationMs: call.durationMs,
    errorMessage: call.errorMessage,
    createdAt: call.createdAt,
  };
}

export function serializeApproval(approval: AgentApprovalRecord) {
  return {
    approvalId: approval.approvalId,
    sessionId: approval.sessionId,
    messageId: approval.messageId,
    action: approval.action,
    actionLabel: AGENT_APPROVAL_ACTION_LABELS[approval.action as AgentApprovalAction] ?? approval.action,
    tool: approval.toolName,
    toolName: approval.toolName,
    params: parseJsonSafe(approval.paramsJson),
    preview: parseJsonSafe(approval.previewJson),
    status: approval.status,
    statusLabel: AGENT_APPROVAL_STATUS_LABELS[approval.status as AgentApprovalStatus] ?? approval.status,
    decisionBy: approval.decisionBy,
    decidedAt: approval.decidedAt,
    decisionReason: approval.decisionReason,
    idempotencyKey: approval.decisionIdempotencyKey,
    decisionIdempotencyKey: approval.decisionIdempotencyKey,
    executionResult: parseJsonSafe(approval.executionResultJson),
    errorMessage: approval.errorMessage,
    expiresAt: approval.expiresAt,
    createdAt: approval.createdAt,
    updatedAt: approval.updatedAt,
  };
}

async function findOwnedSession(
  deps: AgentRoutesDeps,
  ctx: RequestContext,
  sessionId: string,
): Promise<AgentSessionRecord> {
  const repos = requireAgentRepos(deps);
  const session = await repos.sessionRepo.findById(sessionId);
  if (session === null || session.orgId !== ctx.orgId || session.userId !== currentUserId(ctx)) {
    // 不存在 / 非本人 / 非本组织一律 404，不泄露存在性
    throw new HttpError(404, 'NOT_FOUND', '会话不存在。', { sessionId });
  }
  return session;
}

function validateContent(body: unknown): { content: string; intent: AgentIntent | null } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'VALIDATION_FAILED', '请求体必须是对象。');
  }
  const record = body as Record<string, unknown>;
  if (typeof record.content !== 'string') {
    throw new HttpError(400, 'VALIDATION_FAILED', '消息内容不能为空。', { field: 'content' });
  }
  const content = record.content.trim();
  if (content === '') {
    throw new HttpError(400, 'VALIDATION_FAILED', '消息内容不能为空。', { field: 'content' });
  }
  if (content.length > MAX_CONTENT_LENGTH) {
    throw new HttpError(400, 'VALIDATION_FAILED', `消息内容不能超过 ${MAX_CONTENT_LENGTH} 个字符。`, {
      field: 'content',
      maxLength: MAX_CONTENT_LENGTH,
    });
  }
  let intent: AgentIntent | null = null;
  if (record.intent !== undefined && record.intent !== null && record.intent !== '') {
    if (typeof record.intent !== 'string' || !(AGENT_INTENTS as readonly string[]).includes(record.intent)) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'intent 不是支持的意图。', {
        field: 'intent',
        allowed: AGENT_INTENTS,
      });
    }
    intent = record.intent as AgentIntent;
  }
  return { content, intent };
}

export function registerAgentRoutes(router: Router, deps: AgentRoutesDeps): void {
  const audit = deps.audit ?? null;

  /* ───────────── 新建会话 ───────────── */
  router.post('/api/v1/agent/sessions', async (ctx) => {
    const repos = requireAgentRepos(deps);
    const body = ctx.body;
    let title = DEFAULT_TITLE;
    if (body !== undefined && body !== null) {
      if (typeof body !== 'object' || Array.isArray(body)) {
        throw new HttpError(400, 'VALIDATION_FAILED', '请求体必须是对象。');
      }
      const rawTitle = (body as Record<string, unknown>).title;
      if (rawTitle !== undefined && rawTitle !== null) {
        if (typeof rawTitle !== 'string') {
          throw new HttpError(400, 'VALIDATION_FAILED', '会话标题必须是文本。', { field: 'title' });
        }
        const trimmed = rawTitle.trim();
        if (trimmed.length > MAX_TITLE_LENGTH) {
          throw new HttpError(400, 'VALIDATION_FAILED', `会话标题不能超过 ${MAX_TITLE_LENGTH} 个字符。`, {
            field: 'title',
            maxLength: MAX_TITLE_LENGTH,
          });
        }
        if (trimmed !== '') title = trimmed;
      }
    }
    const nowIso = deps.clock.now().toISOString();
    const session: AgentSessionRecord = {
      sessionId: deps.ids.next('AGSESS'),
      orgId: ctx.orgId,
      userId: currentUserId(ctx),
      title,
      status: 'active',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await writeAuditedIfEnabled(
      audit,
      ctx,
      {
        objectType: 'agent-session',
        objectId: session.sessionId,
        beforeValue: () => null,
        afterValue: () => ({ sessionId: session.sessionId, title: session.title, status: session.status }),
      },
      async () => {
        await repos.sessionRepo.create(session);
        return session;
      },
    );
    return serializeSession(session);
  });

  /* ───────────── 会话历史（当前组织 + 用户） ───────────── */
  router.get('/api/v1/agent/sessions', async (ctx) => {
    const repos = requireAgentRepos(deps);
    const sessions = await repos.sessionRepo.listByUser(ctx.orgId, currentUserId(ctx));
    const paged = paginate(sessions, ctx.query);
    return { ...paged, items: paged.items.map(serializeSession) };
  });

  /* ───────────── 会话详情 + 消息 / 工具调用 / 审批历史 ───────────── */
  router.get('/api/v1/agent/sessions/{id}', async (ctx) => {
    const repos = requireAgentRepos(deps);
    const session = await findOwnedSession(deps, ctx, ctx.params.id!);
    const [messages, toolCalls, approvals] = await Promise.all([
      repos.messageRepo.listBySession(session.sessionId),
      repos.toolCallRepo.listBySession(session.sessionId),
      repos.approvalRepo.listBySession(session.sessionId),
    ]);
    const sessionView = serializeSession(session);
    return {
      ...sessionView,
      session: sessionView,
      messages: messages.map(serializeMessage),
      toolCalls: toolCalls.map(serializeToolCall),
      approvals: approvals.map(serializeApproval),
    };
  });

  /* ───────────── 发送消息（SSE 流式） ───────────── */
  router.post(
    '/api/v1/agent/sessions/{id}/messages',
    streamHandler(async (ctx: RequestContext, stream: StreamContext) => {
      const repos = requireAgentRepos(deps);
      const session = await findOwnedSession(deps, ctx, ctx.params.id!);
      const { content, intent } = validateContent(ctx.body);
      const userId = currentUserId(ctx);
      const operator = ctx.operator;
      const user = ctx.user ?? null;
      const nowIso = deps.clock.now().toISOString();

      // 用户消息先落库（任何后续失败都不丢用户提问）
      const userMessageId = deps.ids.next('AGMSG');
      const userSequence = await repos.messageRepo.nextSequence(session.sessionId);
      await repos.messageRepo.append({
        messageId: userMessageId,
        sessionId: session.sessionId,
        orgId: ctx.orgId,
        userId,
        sequence: userSequence,
        role: 'user',
        content,
        intent,
        status: 'completed',
        metadataJson: null,
        createdAt: nowIso,
      });

      const options = deps.agentRuntimeOptions ?? {};
      const modelConfig =
        options.modelConfig === null
          ? null
          : options.modelConfig ?? resolveAgentProviderConfig(process.env);
      const approvalTtlMs = pickPositive(options.approvalTtlMs, process.env.MRP_AGENT_APPROVAL_TTL_MS, DEFAULT_APPROVAL_TTL_MS);
      const sseTimeoutMs = pickPositive(options.sseTimeoutMs, process.env.MRP_AGENT_SSE_TIMEOUT_MS, DEFAULT_SSE_TIMEOUT_MS);
      const heartbeatMs = pickPositive(
        options.sseHeartbeatMs,
        process.env.MRP_AGENT_SSE_HEARTBEAT_MS,
        DEFAULT_SSE_HEARTBEAT_MS,
      );

      const controller = new AbortController();
      let timedOut = false;
      const heartbeat = setInterval(() => stream.writeComment('ping'), heartbeatMs);
      heartbeat.unref?.();
      const onStreamAbort = () => controller.abort();
      stream.signal.addEventListener('abort', onStreamAbort, { once: true });
      const timeout = setTimeout(() => {
        timedOut = true;
        if (stream.writable) {
          stream.writeEvent('error', { message: '处理超时，请稍后重试。', sessionId: session.sessionId });
          stream.end();
        }
        controller.abort();
      }, sseTimeoutMs);
      timeout.unref?.();

      let turnResult: Awaited<ReturnType<typeof runAgentTurn>> | null = null;
      try {
        turnResult = await runAgentTurn(
          {
            runDeps: deps.runDeps,
            sessionRepo: repos.sessionRepo,
            messageRepo: repos.messageRepo,
            toolCallRepo: repos.toolCallRepo,
            approvalRepo: repos.approvalRepo,
            resolveVerify: deps.resolveVerify ?? (async () => ({ status: 'invalid', entitlements: [] }) as unknown as VerifyResult),
            ids: deps.ids,
            clock: deps.clock,
            modelConfig,
            approvalTtlMs,
          },
          {
            session,
            orgId: ctx.orgId,
            userId,
            operator,
            user,
            content,
            explicitIntent: intent,
            signal: controller.signal,
          },
          (event, data) => {
            if (timedOut || !stream.writable) return false;
            return stream.writeEvent(event, data);
          },
        );
      } finally {
        clearInterval(heartbeat);
        clearTimeout(timeout);
        stream.signal.removeEventListener('abort', onStreamAbort);
      }

      // 说明（审计口径）：SSE 问答只落会话/消息/工具调用/审批记录，不改任何 MRP 业务表，
      // 因此不写 audit_log 业务审计（不伪造「业务变更」）；真正写业务数据的审批批准在
      // `decideAgentApproval` 内与真实业务写同事务写 `agent-approval-approved` 审计。
      void turnResult;
      // 正常路径：路由器在处理器返回后若未结束会调用 stream.end()；
      // 超时路径已由定时器发 error 并结束，不再追加 done。
      if (!timedOut) {
        // 事件流已由编排层发 done；这里确保连接关闭
        stream.end();
      }
    }),
  );

  /* ───────────── 审批决定（approve / reject，幂等） ───────────── */
  router.post('/api/v1/agent/sessions/{sessionId}/approvals/{approvalId}', async (ctx) => {
    const repos = requireAgentRepos(deps);
    const session = await findOwnedSession(deps, ctx, ctx.params.sessionId!);
    const body = ctx.body;
    if (body === null || body === undefined || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'VALIDATION_FAILED', '请求体必须是对象。', { field: 'decision' });
    }
    const record = body as Record<string, unknown>;
    if (record.decision !== 'approve' && record.decision !== 'reject') {
      throw new HttpError(400, 'VALIDATION_FAILED', 'decision 必须是 approve 或 reject。', {
        field: 'decision',
        allowed: ['approve', 'reject'],
      });
    }
    if (record.reason !== undefined && record.reason !== null && typeof record.reason !== 'string') {
      throw new HttpError(400, 'VALIDATION_FAILED', 'reason 必须是文本。', { field: 'reason' });
    }
    const reason = typeof record.reason === 'string' ? record.reason : null;
    const bodyKey =
      typeof record.idempotencyKey === 'string'
        ? record.idempotencyKey
        : typeof record.key === 'string'
          ? record.key
          : null;
    const idempotencyKey =
      ctx.idempotencyKey !== null && ctx.idempotencyKey.trim() !== ''
        ? ctx.idempotencyKey.trim().slice(0, 200)
        : bodyKey !== null && bodyKey.trim() !== ''
          ? bodyKey.trim().slice(0, 200)
          : null;

    const result = await decideAgentApproval(
      {
        runDeps: deps.runDeps,
        sessionRepo: repos.sessionRepo,
        messageRepo: repos.messageRepo,
        toolCallRepo: repos.toolCallRepo,
        approvalRepo: repos.approvalRepo,
        ...(deps.dischargeRepo === undefined ? {} : { dischargeRepo: deps.dischargeRepo }),
        ...(deps.erpOutboundRepo === undefined ? {} : { erpOutboundRepo: deps.erpOutboundRepo }),
        resolveVerify: deps.resolveVerify ?? (async () => ({ status: 'invalid', entitlements: [] }) as unknown as VerifyResult),
        ids: deps.ids,
        clock: deps.clock,
        audit,
      },
      {
        orgId: ctx.orgId,
        userId: currentUserId(ctx),
        operator: ctx.operator,
        user: ctx.user ?? null,
        sessionId: session.sessionId,
        approvalId: ctx.params.approvalId!,
        decision: record.decision,
        reason,
        idempotencyKey,
      },
    );
    const approvalView = serializeApproval(result.approval);
    const execObj =
      result.executionResult !== null && typeof result.executionResult === 'object'
        ? (result.executionResult as Record<string, unknown>)
        : null;
    return {
      approvalId: result.approval.approvalId,
      status: result.approval.status,
      statusLabel: AGENT_APPROVAL_STATUS_LABELS[result.approval.status] ?? result.approval.status,
      executionResult: result.executionResult,
      changeSummary: execObj?.changeSummary ?? null,
      approval: approvalView,
      idempotent: result.idempotent,
    };
  });

  /* ───────────── 能力目录（当前角色 / 许可可见，业务语言） ───────────── */
  router.get('/api/v1/agent/tools', async (ctx) => {
    requireAgentRepos(deps);
    let verify: VerifyResult | null = null;
    if (deps.resolveVerify !== undefined) {
      verify = await deps.resolveVerify();
    }
    if (verify === null) {
      return {
        organizationId: ctx.orgId,
        assistantAvailable: false,
        availabilityMessage: '当前无法确认许可状态',
        assistantMode: 'rules',
        modelNotice: '当前使用规则助手，模型接入稍后开放',
        capabilities: buildAgentCapabilityCatalog(
          { status: 'invalid', entitlements: [] } as unknown as VerifyResult,
          ctx.user ?? null,
        ).capabilities,
      };
    }
    const catalog = buildAgentCapabilityCatalog(verify, ctx.user ?? null);
    const runtimeOptions = deps.agentRuntimeOptions ?? {};
    const modelConfig =
      runtimeOptions.modelConfig === null
        ? null
        : runtimeOptions.modelConfig ?? resolveAgentProviderConfig(process.env);
    const assistantMode = modelConfig === null ? 'rules' : 'model';
    return {
      organizationId: ctx.orgId,
      assistantAvailable: catalog.assistantAvailable,
      availabilityMessage: catalog.availabilityMessage,
      assistantMode,
      modelNotice: assistantMode === 'rules' ? '当前使用规则助手，模型接入稍后开放' : null,
      capabilities: catalog.capabilities,
    };
  });
}

