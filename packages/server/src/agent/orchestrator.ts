/**
 * Agent 对话编排 —— item 46 · AI 原生 R1。
 *
 * 职责：
 *  1. 意图选择：有模型配置时只向模型要「意图计划」（白名单意图 + 物料定位 + 导出格式），
 *     模型返回的多余字段（任何数字/结论）一律丢弃；无配置或显式 intent 时走确定性意图路由。
 *  2. 确定性执行既有 MCP / 领域工具（真实数据 + 来源引用），按真实顺序向 SSE 写事件：
 *     `thinking → tool_call → tool_result → answer_delta* → (approval_request) → done`；
 *     模型失败 / 工具失败 / 超时走 `error` 或业务化诚实回答，**绝不编造数字**。
 *  3. 写动作（重新运算 / 导出）只创建待审批记录并发 `approval_request`，绝不直接写业务数据；
 *     批准后的真实执行在 `agentApprovalExecutor.ts`。
 *
 * 落库：用户消息由路由先落库；本文件创建 assistant 消息占位并在结束时定稿，工具调用与审批随流程落库。
 */
import {
  AGENT_APPROVAL_ACTION_LABELS,
  AGENT_EMPTY_RUN_TEXT,
  AGENT_MATERIAL_CLARIFY_TEXT,
  AGENT_SUPPORTED_SCOPE_TEXT,
  PLAN_ORDER_STATE_LABELS,
  PLAN_ORDER_VOIDED_LABEL,
  ROLE_LABEL,
  allowedActions,
  calculateRequirementExplanation,
  classifyAgentIntent,
  extractDateFromText,
  extractMaterialCode,
  extractPlanId,
  hasFeature,
  isReadOnly,
  lifecycleOf,
  parseExportFormat,
  q4,
  userCan,
  type AgentApprovalAction,
  type AgentApprovalRecord,
  type AgentApprovalRepo,
  type AgentIntent,
  type AgentIntentPlan,
  type AgentMessageRepo,
  type AgentSessionRecord,
  type AgentSessionRepo,
  type AgentToolCallRepo,
  type AgentToolCallStatus,
  type IssueRecord,
  type KittingResultRecord,
  type Material,
  type PlanOrderAction,
  type PlanOrderRecord,
  type RunMrpDeps,
  type RunTaskRecord,
  type User,
  type VerifyResult,
} from '@mrp/core';
import { HttpError, redactUnexpectedErrorMessage } from '../http/router';
import { executeMcpTool } from '../routes/mcpToolExecutor';
import { AgentModelError, requestAgentIntentPlan, type AgentModelConfig } from './modelProvider';
import { findAgentToolSpec } from './tools';
import { buildShortageListRows } from './shortageArtifact';

export interface AgentTurnDeps {
  readonly runDeps: RunMrpDeps;
  readonly sessionRepo: AgentSessionRepo;
  readonly messageRepo: AgentMessageRepo;
  readonly toolCallRepo: AgentToolCallRepo;
  readonly approvalRepo: AgentApprovalRepo;
  readonly resolveVerify: () => VerifyResult | Promise<VerifyResult>;
  readonly ids: { next(prefix?: string): string };
  readonly clock: { now(): Date };
  readonly modelConfig: AgentModelConfig | null;
  readonly approvalTtlMs: number;
}

export interface AgentTurnInput {
  readonly session: AgentSessionRecord;
  readonly orgId: string;
  readonly userId: string;
  readonly operator: string;
  readonly user: User | null;
  readonly content: string;
  readonly explicitIntent?: AgentIntent | null;
  readonly signal?: AbortSignal;
}

export interface AgentSourceRef {
  readonly type: string;
  readonly ref: string;
  readonly label: string;
}

export interface AgentTurnResult {
  readonly messageId: string;
  readonly status: 'completed' | 'error';
  readonly answer: string;
  readonly intent: AgentIntent;
  readonly approvalId: string | null;
  readonly sources: readonly AgentSourceRef[];
}

export type AgentEventEmitter = (
  event: 'thinking' | 'tool_call' | 'tool_result' | 'answer_delta' | 'approval_request' | 'done' | 'error',
  data: Record<string, unknown>,
) => boolean | void;

interface KittingRow extends KittingResultRecord {
  readonly materialCode?: string;
  readonly materialName?: string;
}

interface ExplainRow {
  readonly runId: string;
  readonly snapshotDate: string;
  readonly planId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly materialName: string;
  readonly planType: string;
  readonly demandDate: string;
  readonly latestOrderDate: string;
  readonly leadTimeDays: number;
  readonly grossRequirement: number;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
  readonly netRequirement: number;
  readonly safetyStock: number;
  readonly suggestedQty: number;
  readonly roundingBasis: string;
  readonly independentDemand: number;
  readonly upstreamContribution: number;
  readonly beforeRounding: number;
  readonly sourceDocNo: string;
  readonly steps: readonly { readonly label: string; readonly formula: string; readonly value: number | string; readonly detail: string }[];
  readonly calculationProcess: string;
  readonly conclusion: string;
}

const num = (value: number | string | null | undefined): string =>
  value === null || value === undefined ? '—' : String(q4(Number(value)));

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

/** 控制 JSON 列长度；超长时退化为「摘要 + 截断说明」的合法 JSON，不写密钥 */
function fitJson(value: unknown, max: number): string | null {
  if (value === null || value === undefined) return null;
  let text: string;
  try {
    text = JSON.stringify(value) ?? 'null';
  } catch {
    text = JSON.stringify({ note: 'unserializable' });
  }
  if (text.length <= max) return text;
  return JSON.stringify({ truncated: true, preview: text.slice(0, Math.max(0, max - 40)) });
}

function splitAnswerChunks(answer: string): string[] {
  const chunks: string[] = [];
  const size = 320;
  for (let i = 0; i < answer.length; i += size) chunks.push(answer.slice(i, i + size));
  return chunks.length > 0 ? chunks : [''];
}

function safeParams(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (/key|token|secret|password|authorization/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

interface ToolOutcome {
  readonly ok: boolean;
  readonly status: AgentToolCallStatus;
  readonly summary: string;
  readonly rowCount: number;
  readonly data: unknown;
  readonly resultRef: string | null;
  readonly error: string | null;
}

function classifyToolError(error: unknown): ToolOutcome {
  const code = (error as { code?: string } | null)?.code ?? '';
  if (error instanceof HttpError) {
    if (
      error.status === 403 ||
      ['NO_PERMISSION', 'FORBIDDEN', 'LICENSE_READ_ONLY', 'FEATURE_NOT_ENTITLED', 'LICENSE_NOT_CONFIGURED'].includes(code)
    ) {
      return {
        ok: false,
        status: 'no-permission',
        summary: '当前角色无权使用该能力，或当前版本未包含该能力',
        rowCount: 0,
        data: null,
        resultRef: null,
        error: '当前角色无权使用该能力，或当前版本未包含该能力。',
      };
    }
    if (error.status === 404 || code === 'NOT_FOUND') {
      return {
        ok: false,
        status: 'param-error',
        summary: '未找到对应数据',
        rowCount: 0,
        data: null,
        resultRef: null,
        error: '未找到对应的运算或数据。',
      };
    }
    if (error.status === 400 || code === 'VALIDATION_FAILED' || code === 'MISSING_PARAM') {
      return {
        ok: false,
        status: 'param-error',
        summary: '查询参数不完整或不合法',
        rowCount: 0,
        data: null,
        resultRef: null,
        error: '查询参数不完整或不合法。',
      };
    }
  }
  return {
    ok: false,
    status: 'exec-failed',
    summary: '查询未成功',
    rowCount: 0,
    data: null,
    resultRef: null,
    error: '查询未成功，请稍后重试。',
  };
}

export async function runAgentTurn(
  deps: AgentTurnDeps,
  input: AgentTurnInput,
  emit: AgentEventEmitter,
): Promise<AgentTurnResult> {
  const sessionId = input.session.sessionId;
  let cancelled = false;
  const send = (
    event: 'thinking' | 'tool_call' | 'tool_result' | 'answer_delta' | 'approval_request' | 'done' | 'error',
    data: Record<string, unknown>,
  ): boolean => {
    if (cancelled) return false;
    const result = emit(event, data);
    if (result === false) cancelled = true;
    return !cancelled;
  };

  const createdAt = deps.clock.now().toISOString();
  const assistantMessageId = deps.ids.next('AGMSG');
  const sequence = await deps.messageRepo.nextSequence(sessionId);
  await deps.messageRepo.append({
    messageId: assistantMessageId,
    sessionId,
    orgId: input.orgId,
    userId: input.userId,
    sequence,
    role: 'assistant',
    content: '',
    intent: null,
    status: 'completed',
    metadataJson: null,
    createdAt,
  });

  let intent: AgentIntent = 'unknown';
  let answer = '';
  let approvalId: string | null = null;
  const sources: AgentSourceRef[] = [];
  let finalized = false;

  const addSource = (type: string, ref: string | null | undefined, label: string): void => {
    if (ref === null || ref === undefined || ref.trim() === '') return;
    const trimmed = ref.trim();
    if (sources.some((item) => item.type === type && item.ref === trimmed)) return;
    if (sources.length >= 40) return;
    sources.push({ type, ref: trimmed, label });
  };

  const finalize = async (content: string, status: 'completed' | 'error', finalIntent: AgentIntent, finalApprovalId?: string | null): Promise<void> => {
    if (finalized) return;
    finalized = true;
    answer = content;
    await deps.messageRepo.finalizeMessage({
      messageId: assistantMessageId,
      sessionId,
      orgId: input.orgId,
      content: truncate(content, 4000),
      status,
      intent: finalIntent,
      metadataJson: fitJson(
        {
          intent: finalIntent,
          sources,
          ...(finalApprovalId === null || finalApprovalId === undefined ? {} : { approvalId: finalApprovalId }),
        },
        2000,
      ),
    });
    await deps.sessionRepo.touch(input.orgId, input.userId, sessionId, deps.clock.now().toISOString());
  };

  const emitAnswer = async (text: string): Promise<void> => {
    for (const chunk of splitAnswerChunks(text)) {
      if (!send('answer_delta', { delta: chunk, text: chunk })) return;
      await Promise.resolve();
    }
  };

  const finishCompleted = async (text: string, finalIntent: AgentIntent, finalApprovalId: string | null = null): Promise<AgentTurnResult> => {
    await finalize(text, 'completed', finalIntent, finalApprovalId);
    send('done', {
      sessionId,
      messageId: assistantMessageId,
      status: 'completed',
      intent: finalIntent,
      ...(finalApprovalId === null ? {} : { approvalId: finalApprovalId }),
      sources,
    });
    return { messageId: assistantMessageId, status: 'completed', answer: text, intent: finalIntent, approvalId: finalApprovalId, sources };
  };

  const finishError = async (message: string): Promise<AgentTurnResult> => {
    await finalize(message, 'error', intent === 'unknown' ? 'unknown' : intent, null);
    send('error', { message, sessionId, messageId: assistantMessageId });
    return { messageId: assistantMessageId, status: 'error', answer: message, intent, approvalId: null, sources };
  };

  send('thinking', { message: '正在理解你的问题并准备查询…', step: 'understand' });

  try {
    const verify = await deps.resolveVerify();
    if (!hasFeature(verify, 'mrp', 'mcp')) {
      return await finishError('当前版本未包含智能助手能力，暂无法执行查询与分析。');
    }
    if (input.user === null || !userCan(input.user, 'read')) {
      return await finishError('当前角色无权使用智能助手。');
    }

    /* ── 意图选择：显式 intent > 模型计划（只拿意图） > 确定性路由 ── */
    let plan: AgentIntentPlan;
    const contentPlanId = extractPlanId(input.content);
    const contentDate = extractDateFromText(input.content);
    if (input.explicitIntent !== undefined && input.explicitIntent !== null) {
      plan = {
        intent: input.explicitIntent,
        materialCode: extractMaterialCode(input.content),
        format:
          input.explicitIntent === 'export_shortage_list' || input.explicitIntent === 'export_results'
            ? parseExportFormat(input.content)
            : null,
        planId: contentPlanId,
        date: contentDate,
      };
    } else if (deps.modelConfig !== null) {
      try {
        const modelPlan = await requestAgentIntentPlan(deps.modelConfig, {
          content: input.content,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
        plan = {
          intent: modelPlan.intent,
          materialCode: modelPlan.materialCode ?? extractMaterialCode(input.content),
          format:
            modelPlan.intent === 'export_shortage_list' || modelPlan.intent === 'export_results'
              ? (modelPlan.format ?? parseExportFormat(input.content))
              : null,
          planId: modelPlan.planId ?? contentPlanId,
          date: contentDate,
        };
      } catch (error) {
        if (error instanceof AgentModelError && error.kind === 'aborted') {
          await finalize('请求已取消，未生成回答。', 'error', 'unknown');
          return { messageId: assistantMessageId, status: 'error', answer: '请求已取消，未生成回答。', intent: 'unknown', approvalId: null, sources };
        }
        const detail = error instanceof AgentModelError ? error.message : '请求失败';
        return await finishError(`模型服务暂时不可用（${detail}），请稍后重试，或使用快捷问题与工作区继续操作。`);
      }
    } else {
      plan = classifyAgentIntent(input.content);
    }
    intent = plan.intent;
    if (input.signal?.aborted) {
      await finalize('请求已取消，未生成回答。', 'error', intent);
      return { messageId: assistantMessageId, status: 'error', answer: '请求已取消，未生成回答。', intent, approvalId: null, sources };
    }

    const latestCompletedRun = async (): Promise<RunTaskRecord | null> => {
      const runs = await deps.runDeps.runRepo.listByOrg(input.orgId);
      return runs.find((run) => run.stage === 'completed') ?? null;
    };

    const callTool = async (name: string, params: Record<string, unknown>): Promise<ToolOutcome> => {
      const spec = findAgentToolSpec(name);
      const callId = deps.ids.next('AGTC');
      if (spec === null) {
        return { ok: false, status: 'param-error', summary: '未注册的工具', rowCount: 0, data: null, resultRef: null, error: '未注册的工具。' };
      }
      const summary = `${spec.label}${params.runId ? `（运算 ${String(params.runId)}）` : ''}`;
      send('tool_call', {
        toolCallId: callId,
        tool: name,
        toolName: name,
        label: spec.label,
        kind: spec.kind,
        summary,
        params: safeParams(params),
        status: 'running',
      });
      if (cancelled || input.signal?.aborted) {
        return { ok: false, status: 'param-error', summary: '请求已取消', rowCount: 0, data: null, resultRef: null, error: '请求已取消。' };
      }
      const startedMs = Date.now();
      let outcome: ToolOutcome;
      try {
        if (input.user === null || !userCan(input.user, spec.permission)) {
          outcome = {
            ok: false,
            status: 'no-permission',
            summary: '当前角色无权使用该能力',
            rowCount: 0,
            data: null,
            resultRef: null,
            error: '当前角色无权使用该能力。',
          };
        } else if (spec.mcpTool !== undefined) {
          const result = await executeMcpTool({
            ctx: { orgId: input.orgId, operator: input.operator },
            tool: spec.mcpTool,
            params,
            verify,
            deps: { runDeps: deps.runDeps, clock: deps.clock },
          });
          outcome = {
            ok: true,
            status: 'success',
            summary: `${spec.label}返回 ${result.rowCount} 条记录`,
            rowCount: result.rowCount,
            data: result.data,
            resultRef: typeof params.runId === 'string' ? params.runId : null,
            error: null,
          };
        } else if (name === 'query_issues') {
          const runId = String(params.runId ?? '');
          const run = await deps.runDeps.runRepo.findById(runId);
          if (run === null || run.orgId !== input.orgId) {
            throw new HttpError(404, 'NOT_FOUND', `运算 ${runId} 不存在（或不属于当前组织）。`);
          }
          const rows = await deps.runDeps.planRepo.listIssues(runId);
          outcome = {
            ok: true,
            status: 'success',
            summary: `${spec.label}返回 ${rows.length} 条记录`,
            rowCount: rows.length,
            data: rows,
            resultRef: runId,
            error: null,
          };
        } else {
          throw new HttpError(400, 'UNKNOWN_TOOL', '未注册的工具。');
        }
      } catch (error) {
        outcome = classifyToolError(error);
      }
      const durationMs = Math.max(0, Date.now() - startedMs);
      if (cancelled || input.signal?.aborted) return outcome;
      await deps.toolCallRepo.append({
        callId,
        sessionId,
        messageId: assistantMessageId,
        orgId: input.orgId,
        userId: input.userId,
        toolName: name,
        toolKind: spec.kind,
        paramsJson: fitJson(safeParams(params), 2000),
        resultSummary: truncate(outcome.summary, 1000),
        resultRef: outcome.resultRef,
        resultJson: fitJson(outcome.data, 4000),
        status: outcome.status,
        durationMs,
        // doc 61 · 必须修①：agent_tool_call.error_message 会被会话工具调用清单原样读回 ⇒ 入库前过闸门
        errorMessage:
          outcome.error === null ? null : truncate(redactUnexpectedErrorMessage(outcome.error), 1000),
        createdAt: deps.clock.now().toISOString(),
      });
      send('tool_result', {
        toolCallId: callId,
        tool: name,
        toolName: name,
        label: spec.label,
        ok: outcome.ok,
        status: outcome.status,
        summary: outcome.summary,
        rowCount: outcome.rowCount,
        resultRef: outcome.resultRef,
        durationMs,
        error: outcome.error,
      });
      return outcome;
    };

    /* ───────────── ① 本周缺料影响交期 ───────────── */
    if (plan.intent === 'shortage_impact') {
      const run = await latestCompletedRun();
      if (run === null) {
        await emitAnswer(AGENT_EMPTY_RUN_TEXT);
        return await finishCompleted(AGENT_EMPTY_RUN_TEXT, intent);
      }
      addSource('run', run.runId, `运算 ${run.runId}（快照日 ${run.snapshotDate}）`);

      const kittingOutcome = await callTool('query_kitting', { runId: run.runId });
      if (!kittingOutcome.ok) {
        const text = `暂时无法读取齐套缺口结果（${kittingOutcome.error ?? '查询未成功'}），未能生成影响分析。请稍后重试。`;
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      const plansOutcome = await callTool('query_plans', { runId: run.runId });
      const materialsOutcome = await callTool('query_materials', {});
      const kitting = (Array.isArray(kittingOutcome.data) ? kittingOutcome.data : []) as KittingRow[];
      const shortages = kitting.filter((row) => row.shortageQty > 0);
      const plans = (plansOutcome.ok && Array.isArray(plansOutcome.data) ? plansOutcome.data : []) as PlanOrderRecord[];
      const materials = (materialsOutcome.ok && Array.isArray(materialsOutcome.data) ? materialsOutcome.data : []) as Material[];
      const materialById = new Map(materials.map((m) => [m.materialId, m] as const));
      const planByMaterial = new Map<string, PlanOrderRecord>();
      for (const p of plans) {
        if (p.voided === true) continue;
        if (!planByMaterial.has(p.materialId)) planByMaterial.set(p.materialId, p);
      }
      let explainRows: ExplainRow[] = [];
      if (shortages.length > 0) {
        const explainOutcome = await callTool('explain_attribution', { runId: run.runId });
        if (explainOutcome.ok && Array.isArray(explainOutcome.data)) explainRows = explainOutcome.data as ExplainRow[];
      }
      const issuesOutcome = await callTool('query_issues', { runId: run.runId });
      const issues = (issuesOutcome.ok && Array.isArray(issuesOutcome.data) ? issuesOutcome.data : []) as IssueRecord[];
      if (cancelled) return { messageId: assistantMessageId, status: 'completed', answer, intent, approvalId, sources };

      if (shortages.length === 0) {
        for (const row of kitting) addSource('kitting', row.kittingId, '齐套结果');
        const text = [
          `结论：基于最新已完成运算（快照日 ${run.snapshotDate}，运算编号 ${run.runId}），齐套结果共 ${kitting.length} 条，未发现缺料缺口（缺口数量均为 0）。`,
          `影响明细：当前无缺口物料；如仍需确认交期风险，可查看问题清单或继续追问具体物料。`,
          `建议动作：保持关注后续需求/到货变化；必要时可在审批后重新运算查看变化。`,
          `来源：运算 ${run.runId}（快照日 ${run.snapshotDate}）；齐套结果 ${kitting.length} 条${kitting.length > 0 ? `（如 ${kitting[0]!.kittingId}）` : ''}。`,
        ].join('\n');
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }

      const scored = shortages
        .map((row) => ({
          row,
          plan: planByMaterial.get(row.materialId) ?? null,
          material: materialById.get(row.materialId),
          explain: explainRows.find((item) => item.materialId === row.materialId) ?? null,
        }))
        .sort(
          (a, b) =>
            (a.row.shortageDemandDate ?? '9999-12-31').localeCompare(b.row.shortageDemandDate ?? '9999-12-31') ||
            (a.material?.code ?? a.row.materialCode ?? a.row.materialId).localeCompare(
              b.material?.code ?? b.row.materialCode ?? b.row.materialId,
            ),
        );
      const earliest = scored.map((item) => item.row.shortageDemandDate).filter((v): v is string => v !== null).sort()[0] ?? null;
      const planIds = new Set(scored.map((item) => item.plan?.planId).filter((v): v is string => v !== undefined && v !== null));

      const lines: string[] = [
        `结论：基于最新已完成运算（快照日 ${run.snapshotDate}，运算编号 ${run.runId}），共有 ${shortages.length} 种物料存在齐套缺口${earliest === null ? '' : `，最早缺口需求日 ${earliest}`}，涉及 ${planIds.size} 条计划行。`,
        '影响明细：',
      ];
      scored.forEach((item, index) => {
        const { row, plan, material, explain } = item;
        const code = material?.code ?? row.materialCode ?? row.materialId;
        const name = material?.name ?? row.materialName ?? row.materialId;
        const parent = row.affectedParentMaterialId
          ? materialById.get(row.affectedParentMaterialId) ?? null
          : null;
        const parentText = row.affectedParentMaterialId
          ? `${parent?.code ?? row.affectedParentMaterialId}${parent?.name ? `（${parent.name}）` : ''}`
          : '无上游父件';
        addSource('material', code, `物料 ${code}（${name}）`);
        addSource('kitting', row.kittingId, '齐套结果');
        if (plan) addSource('plan', plan.planId, '计划行');
        if (explain?.sourceDocNo) addSource('source-document', explain.sourceDocNo, '来源单据');
        const planText = plan
          ? `计划行 ${plan.planId}（需求日 ${plan.demandDate}，建议下单日 ${plan.latestOrderDate}，建议量 ${num(plan.suggestedQty)}${plan.riskCode ? `，风险标记 ${plan.riskCode}` : ''}）`
          : '未找到对应计划行';
        const sourceText = explain?.sourceDocNo ? `，来源单据 ${explain.sourceDocNo}` : '';
        const relatedIssues = issues.filter((issue) => issue.materialId === row.materialId);
        const issueText =
          relatedIssues.length > 0
            ? `；问题 ${relatedIssues.map((issue) => `${issue.issueId}（${issue.message}）`).join('；')}`
            : '';
        for (const issue of relatedIssues) addSource('issue', issue.issueId, '问题清单');
        lines.push(
          `${index + 1}. ${code} ${name}：缺口 ${num(row.shortageQty)}（需求 ${num(row.demandQty)} − 供应 ${num(row.supplyQty)}），缺口需求日 ${row.shortageDemandDate ?? '未给出'}，影响父件 ${parentText}；${planText}${sourceText}${issueText}。`,
        );
      });
      lines.push(
        '建议动作：优先对最早缺口需求日的物料催交/补料，并复核对应计划行的建议下单日；可继续追问「<物料编码> 为什么缺料」查看计算过程与证据链。',
      );
      lines.push(`来源：${sources.map((s) => `${s.label} ${s.ref}`).join('；')}。`);
      const text = lines.join('\n');
      await emitAnswer(text);
      return await finishCompleted(text, intent);
    }

    /* ───────────── ② 某料为什么缺料 ───────────── */
    if (plan.intent === 'material_shortage_reason') {
      const materialsOutcome = await callTool('query_materials', {});
      if (!materialsOutcome.ok) {
        const text = `暂时无法读取物料档案（${materialsOutcome.error ?? '查询未成功'}），未能定位该物料。请稍后重试。`;
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      const materials = (Array.isArray(materialsOutcome.data) ? materialsOutcome.data : []) as Material[];
      const keyword = plan.materialCode?.trim() ?? '';
      const lowered = keyword.toLowerCase();
      const contentLower = input.content.toLowerCase();
      let material: Material | null = null;
      if (keyword !== '') {
        material =
          materials.find((m) => m.code.toLowerCase() === lowered) ??
          materials.find((m) => m.name === keyword) ??
          materials.find((m) => m.name.toLowerCase().includes(lowered) || m.code.toLowerCase().includes(lowered)) ??
          null;
      } else {
        const sorted = [...materials].sort((a, b) => b.code.length - a.code.length);
        material =
          sorted.find((m) => contentLower.includes(m.code.toLowerCase()) || input.content.includes(m.name)) ?? null;
      }
      if (material === null) {
        const options = materials.map((m) => `${m.code}（${m.name}）`).slice(0, 12).join('、');
        const text =
          keyword !== ''
            ? `未找到物料「${keyword}」。${materials.length > 0 ? `当前可选物料：${options}。` : '当前组织还没有物料档案，请先维护主数据或导入物料。'}`
            : `${AGENT_MATERIAL_CLARIFY_TEXT}${materials.length > 0 ? `\n当前可选物料：${options}。` : '\n当前组织还没有物料档案，请先维护主数据或导入物料。'}`;
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      addSource('material', material.code, `物料 ${material.code}（${material.name}）`);
      const materialDisabledNote =
        material.status !== 'enabled'
          ? `注意：物料 ${material.code} 当前在主数据中为「停用」状态，以下仅核对最新已完成运算中可能存在的历史记录。\n`
          : '';
      const run = await latestCompletedRun();
      if (run === null) {
        const text = `${materialDisabledNote}物料 ${material.code}（${material.name}）：${AGENT_EMPTY_RUN_TEXT}`;
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      addSource('run', run.runId, `运算 ${run.runId}（快照日 ${run.snapshotDate}）`);
      const kittingOutcome = await callTool('query_kitting', { runId: run.runId });
      const plansOutcome = await callTool('query_plans', { runId: run.runId });
      const explainOutcome = await callTool('explain_attribution', { runId: run.runId, materialId: material.materialId });
      const issuesOutcome = await callTool('query_issues', { runId: run.runId });
      if (cancelled) return { messageId: assistantMessageId, status: 'completed', answer, intent, approvalId, sources };
      if (!kittingOutcome.ok && !plansOutcome.ok) {
        const text = `暂时无法读取该物料的齐套与计划数据（${kittingOutcome.error ?? plansOutcome.error ?? '查询未成功'}），未能生成原因分析。请稍后重试。`;
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      const kitting = (kittingOutcome.ok && Array.isArray(kittingOutcome.data) ? kittingOutcome.data : []) as KittingRow[];
      const plans = (plansOutcome.ok && Array.isArray(plansOutcome.data) ? plansOutcome.data : []) as PlanOrderRecord[];
      const explainRows = (explainOutcome.ok && Array.isArray(explainOutcome.data) ? explainOutcome.data : []) as ExplainRow[];
      const issues = (issuesOutcome.ok && Array.isArray(issuesOutcome.data) ? issuesOutcome.data : []) as IssueRecord[];
      const materialById = new Map(materials.map((m) => [m.materialId, m] as const));
      const kitRows = kitting.filter((row) => row.materialId === material.materialId);
      const shortageRows = kitRows.filter((row) => row.shortageQty > 0);
      const demandQty = kitRows.reduce((sum, row) => sum + row.demandQty, 0);
      const supplyQty = kitRows.reduce((sum, row) => sum + row.supplyQty, 0);
      const shortageQty = kitRows.reduce((sum, row) => sum + row.shortageQty, 0);
      const planRows = plans.filter((p) => p.materialId === material.materialId && p.voided !== true);
      const planOrder = planRows[0] ?? null;
      const explain = explainRows.find((row) => row.materialId === material.materialId) ?? null;
      const relatedIssues = issues.filter((issue) => issue.materialId === material.materialId);
      for (const kit of kitRows) addSource('kitting', kit.kittingId, '齐套结果');
      if (planOrder) addSource('planOrder', planOrder.planId, '计划行');
      if (explain?.sourceDocNo) addSource('source-document', explain.sourceDocNo, '来源单据');
      for (const issue of relatedIssues) addSource('issue', issue.issueId, '问题清单');

      if (kitRows.length === 0 && planOrder === null) {
        const text = [
          `${materialDisabledNote}结论：最新已完成运算（快照日 ${run.snapshotDate}，运算编号 ${run.runId}）中没有物料 ${material.code}（${material.name}）的需求、计划或齐套记录；本期可能无需求或未参与展开，未发现缺口数据。`,
          `建议动作：先确认该物料在有效 BOM 与需求单据中是否出现，并检查运算参数与工作日历；可继续向我询问其它物料。`,
          `来源：物料档案 ${material.code}（${material.materialId}）；运算 ${run.runId}（快照日 ${run.snapshotDate}）。`,
        ].join('\n');
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }

      const conclusion =
        shortageRows.length > 0
          ? `物料 ${material.code}（${material.name}）在最新已完成运算（快照日 ${run.snapshotDate}）中存在齐套缺口 ${num(shortageQty)}。`
          : `物料 ${material.code}（${material.name}）在最新已完成运算（快照日 ${run.snapshotDate}）中未发现齐套缺口（需求 ${num(demandQty)} / 供应 ${num(supplyQty)} / 缺口 ${num(shortageQty)}）。`;
      const lines: string[] = [ `${materialDisabledNote}结论：${conclusion}` ];
      if (shortageRows.length > 0) {
        for (const row of shortageRows) {
          const parent = row.affectedParentMaterialId ? materialById.get(row.affectedParentMaterialId) ?? null : null;
          const parentText = row.affectedParentMaterialId
            ? `${parent?.code ?? row.affectedParentMaterialId}${parent?.name ? `（${parent.name}）` : ''}`
            : '无上游父件';
          lines.push(
            `缺口与影响：需求 ${num(row.demandQty)} − 供应 ${num(row.supplyQty)} = 缺口 ${num(row.shortageQty)}；缺口需求日 ${row.shortageDemandDate ?? '未给出'}；影响父件 ${parentText}。`,
          );
        }
      }
      if (planOrder) {
        lines.push(
          `需求与来源：独立需求 ${num(explain?.independentDemand ?? 0)} + 上游展开 ${num(explain?.upstreamContribution ?? 0)} = 毛需求 ${num(planOrder.grossRequirement)}；来源单据 ${explain?.sourceDocNo ?? '未找到来源单据'}（计划行 ${planOrder.planId}，需求日 ${planOrder.demandDate}，计划类型 ${planOrder.planType}）。`,
        );
        lines.push(
          `库存与在途：即时库存 ${num(planOrder.onHand)}，预计入库（在途）${num(planOrder.inTransit)}，已分配 ${num(planOrder.allocated)}，净需求 ${num(planOrder.netRequirement)}，安全库存 ${num(planOrder.safetyStock)}；批量规则 ${planOrder.roundingBasis || '按需'} → 建议量 ${num(planOrder.suggestedQty)}，建议下单日 ${planOrder.latestOrderDate}。`,
        );
      } else {
        lines.push('需求与来源：未找到该物料的计划行与来源单据（可能本期无需求或未参与展开）。');
      }
      if (explain) {
        lines.push(`计算过程：${explain.calculationProcess.replace(/\n/g, ' ')}`);
        lines.push(`归因结论：${explain.conclusion}`);
      } else if (planOrder) {
        const summary = calculateRequirementExplanation({
          plan: planOrder,
          material: {
            materialId: material.materialId,
            code: material.code,
            name: material.name,
            acquisition: material.acquisition,
            purchaseLeadTimeDays: material.purchaseLeadTimeDays,
            manufacturingLeadTimeDays: material.manufacturingLeadTimeDays,
            safetyStock: material.safetyStock,
            minOrderQty: material.minOrderQty,
            packMultiple: material.packMultiple,
            fixedLot: material.fixedLot,
            defaultSupplierId: material.defaultSupplierId,
          },
          sources: [],
        });
        lines.push(`计算过程：${summary.calculationProcess.replace(/\n/g, ' ')}`);
      }
      lines.push(
        relatedIssues.length > 0
          ? `问题清单：${relatedIssues.map((issue) => `${issue.issueId}（${issue.message}）`).join('；')}。`
          : '问题清单：该物料在本次运算中未发现问题记录。',
      );
      lines.push(
        shortageRows.length > 0
          ? '建议动作：如缺口由需求集中或到货延迟导致，优先催交/补料并复核建议下单日；如因批量规则放大，可在计划参数中评估调整。'
          : '建议动作：持续关注需求与到货变化；可追问「本周缺料影响交期」查看整体缺口。',
      );
      lines.push(`来源：${sources.map((s) => `${s.label} ${s.ref}`).join('；')}。`);
      const text = lines.join('\n');
      await emitAnswer(text);
      return await finishCompleted(text, intent);
    }

    /* ───────────── ③ 重新运算看变化（审批后执行 + 前后对比摘要） ───────────── */
    if (plan.intent === 'rerun_changes') {
      if (verify.readOnly || isReadOnly(verify.status)) {
        const text = '当前许可为只读状态，无法重新运算；仍可查看与导出已有数据。';
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      const running = await deps.runDeps.runRepo.findRunning(input.orgId);
      if (running !== null) {
        const text = `当前组织已有运算正在运行（运算编号 ${running.runId}），请等待完成后再发起重新运算。`;
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      const params = await deps.runDeps.paramsRepo.get(input.orgId);
      const preview = {
        title: '重新运算并生成新计划结果（含前后变化对比）',
        whatWillChange:
          '将基于当前主数据、需求与供应，按组织已存运算参数重新执行一次 MRP 运算，生成新的快照号与计划结果；并自动与上一版已完成运算对比，输出新增/消失/数量与日期变化摘要（无上一版时诚实说明首次/无可比）。历史快照与历史计划结果保留不变。',
        impact: '影响当前组织的计划订单、齐套/缺口结果与 AI 建议；其它组织不受影响。',
        actor: {
          operator: input.operator,
          displayName: input.user?.displayName ?? input.operator,
          roleLabel: input.user ? ROLE_LABEL[input.user.role] : '成员',
        },
        auditTrail:
          '批准后将记录审批通过审计与运算任务审计（操作人、组织、对象、时间与新增运算结果可查）；拒绝、过期或校验不通过不会写入任何业务数据。',
        paramsSummary: {
          parameterVersion: params.parameterVersion,
          horizonWeeks: params.horizonWeeks,
          planLevel: params.planLevel,
          lotSizingRule: params.lotSizingRule,
          substituteStrategy: params.substituteStrategy,
          includeScrap: params.includeScrap,
          calendarId: params.calendarId,
        },
        summary: '重新执行一次 MRP 运算，并与上一版已完成运算对比变化（不改历史快照）',
      };
      const decisionAt = deps.clock.now();
      const approval: AgentApprovalRecord = {
        approvalId: deps.ids.next('AGAP'),
        sessionId,
        messageId: assistantMessageId,
        orgId: input.orgId,
        userId: input.userId,
        action: 'trigger_run',
        toolName: 'trigger_run',
        paramsJson: JSON.stringify({}),
        previewJson: JSON.stringify(preview),
        status: 'pending',
        decisionBy: null,
        decidedAt: null,
        decisionIdempotencyKey: null,
        decisionReason: null,
        executionResultJson: null,
        errorMessage: null,
        expiresAt: new Date(decisionAt.getTime() + deps.approvalTtlMs).toISOString(),
        createdAt: decisionAt.toISOString(),
        updatedAt: decisionAt.toISOString(),
      };
      await deps.approvalRepo.insert(approval);
      approvalId = approval.approvalId;
      addSource('approval', approval.approvalId, '审批请求');
      await recordPendingWriteToolCall(deps, {
        sessionId,
        messageId: assistantMessageId,
        orgId: input.orgId,
        userId: input.userId,
        toolName: 'trigger_run',
        action: 'trigger_run',
        approvalId: approval.approvalId,
        params: {},
        resultSummary: '等待审批：重新执行一次 MRP 运算并生成前后变化摘要',
        createdAt: decisionAt.toISOString(),
      });
      send('tool_call', {
        toolCallId: approval.approvalId,
        tool: 'trigger_run',
        toolName: 'trigger_run',
        label: AGENT_APPROVAL_ACTION_LABELS.trigger_run,
        kind: 'write',
        summary: '准备重新运算，等待审批',
        params: {},
        status: 'pending-approval',
      });
      send('tool_result', {
        toolCallId: approval.approvalId,
        tool: 'trigger_run',
        toolName: 'trigger_run',
        label: AGENT_APPROVAL_ACTION_LABELS.trigger_run,
        ok: true,
        status: 'pending-approval',
        summary: '已创建审批请求，等待批准后执行并对比变化',
        rowCount: 0,
        resultRef: approval.approvalId,
        durationMs: 0,
        error: null,
      });
      const text = [
        `已为你准备「重新运算并对比变化」的审批请求（${approval.approvalId}）。`,
        `改什么：${preview.whatWillChange}`,
        `影响谁：${preview.impact}`,
        `以谁身份：${preview.actor.displayName}（${preview.actor.operator}，${preview.actor.roleLabel}）`,
        `留痕说明：${preview.auditTrail}`,
        `参数摘要：运算参数版本 ${params.parameterVersion}，展望 ${String(params.horizonWeeks)} 周，计划层级 ${params.planLevel}，批量规则 ${params.lotSizingRule}，替代策略 ${params.substituteStrategy}，含损耗 ${params.includeScrap ? '是' : '否'}，工作日历 ${params.calendarId}。`,
        '请在审批卡中批准或拒绝；批准后才会真实执行运算，并给出与上一版已完成运算的变化摘要；拒绝或过期不会写入任何业务数据。',
      ].join('\n');
      await emitAnswer(text);
      send('approval_request', serializeApprovalRequest(approval, preview));
      return await finishCompleted(text, intent, approval.approvalId);
    }

    /* ───────────── ④ 导出缺料清单（审批后生成真实 xlsx/csv/json 产物） ───────────── */
    if (plan.intent === 'export_shortage_list') {
      const format = plan.format ?? 'xlsx';
      if (verify.readOnly || isReadOnly(verify.status)) {
        const text = '当前许可为只读状态，无法生成导出产物；仍可查看已有数据。';
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      const run = await latestCompletedRun();
      if (run === null) {
        await emitAnswer(AGENT_EMPTY_RUN_TEXT);
        return await finishCompleted(AGENT_EMPTY_RUN_TEXT, intent);
      }
      addSource('run', run.runId, `运算 ${run.runId}（快照日 ${run.snapshotDate}）`);
      const kittingOutcome = await callTool('query_kitting', { runId: run.runId });
      if (!kittingOutcome.ok) {
        const text = `暂时无法读取齐套缺口结果（${kittingOutcome.error ?? '查询未成功'}），未能准备缺料清单导出。请稍后重试。`;
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      const kitting = (Array.isArray(kittingOutcome.data) ? kittingOutcome.data : []) as KittingRow[];
      const shortages = kitting.filter((row) => row.shortageQty > 0);
      for (const row of shortages) addSource('kitting', row.kittingId, '齐套结果');
      const fmtLabel = format === 'xlsx' ? 'XLSX（真实工作簿 base64）' : format.toUpperCase();
      const preview = {
        title: `导出缺料清单（${format.toUpperCase()}）`,
        whatWillChange: `将基于最新已完成运算（快照日 ${run.snapshotDate}，运算编号 ${run.runId}）生成缺料清单（${fmtLabel}），按真实齐套缺口过滤，共 ${shortages.length} 种存在缺口的物料${shortages.length === 0 ? '（无缺口时生成仅表头的诚实空表）' : ''}；不修改任何计划、需求或供应数据。`,
        impact: '仅在本次会话的审批结果中生成可下载的真实导出产物（xlsx 为工作簿 base64 / csv、json 为文本内容），不写入业务表、不改变计划结果。',
        actor: {
          operator: input.operator,
          displayName: input.user?.displayName ?? input.operator,
          roleLabel: input.user ? ROLE_LABEL[input.user.role] : '成员',
        },
        auditTrail: '批准后记录导出审批审计（操作人、组织、对象与导出摘要：文件名/格式/行数/大小）；拒绝、过期或校验不通过不会生成产物、也不写审计。',
        paramsSummary: {
          runId: run.runId,
          snapshotDate: run.snapshotDate,
          format,
          rowCount: shortages.length,
          scope: '当前最新已完成运算中存在齐套缺口的物料',
        },
        summary: `导出缺料清单 ${format.toUpperCase()}（${shortages.length} 条缺口物料）`,
      };
      const decisionAt = deps.clock.now();
      const approval: AgentApprovalRecord = {
        approvalId: deps.ids.next('AGAP'),
        sessionId,
        messageId: assistantMessageId,
        orgId: input.orgId,
        userId: input.userId,
        action: 'export_shortage_list',
        toolName: 'export_shortage_list',
        paramsJson: JSON.stringify({ runId: run.runId, format, snapshotDate: run.snapshotDate }),
        previewJson: JSON.stringify(preview),
        status: 'pending',
        decisionBy: null,
        decidedAt: null,
        decisionIdempotencyKey: null,
        decisionReason: null,
        executionResultJson: null,
        errorMessage: null,
        expiresAt: new Date(decisionAt.getTime() + deps.approvalTtlMs).toISOString(),
        createdAt: decisionAt.toISOString(),
        updatedAt: decisionAt.toISOString(),
      };
      await deps.approvalRepo.insert(approval);
      approvalId = approval.approvalId;
      addSource('approval', approval.approvalId, '审批请求');
      await recordPendingWriteToolCall(deps, {
        sessionId,
        messageId: assistantMessageId,
        orgId: input.orgId,
        userId: input.userId,
        toolName: 'export_shortage_list',
        action: 'export_shortage_list',
        approvalId: approval.approvalId,
        params: { runId: run.runId, format },
        resultSummary: `等待审批：导出缺料清单（${format.toUpperCase()}，${shortages.length} 条缺口物料）`,
        createdAt: decisionAt.toISOString(),
      });
      send('tool_call', {
        toolCallId: approval.approvalId,
        tool: 'export_shortage_list',
        toolName: 'export_shortage_list',
        label: AGENT_APPROVAL_ACTION_LABELS.export_shortage_list,
        kind: 'write',
        summary: `准备导出缺料清单（${format.toUpperCase()}），等待审批`,
        params: { runId: run.runId, format },
        status: 'pending-approval',
      });
      send('tool_result', {
        toolCallId: approval.approvalId,
        tool: 'export_shortage_list',
        toolName: 'export_shortage_list',
        label: AGENT_APPROVAL_ACTION_LABELS.export_shortage_list,
        ok: true,
        status: 'pending-approval',
        summary: '已创建审批请求，等待批准后生成导出产物',
        rowCount: 0,
        resultRef: approval.approvalId,
        durationMs: 0,
        error: null,
      });
      const text = [
        `已为你准备「导出缺料清单」的审批请求（${approval.approvalId}）。`,
        `改什么：${preview.whatWillChange}`,
        `影响谁：${preview.impact}`,
        `以谁身份：${preview.actor.displayName}（${preview.actor.operator}，${preview.actor.roleLabel}）`,
        `留痕说明：${preview.auditTrail}`,
        `参数摘要：运算 ${run.runId}（快照日 ${run.snapshotDate}），格式 ${format.toUpperCase()}，预计缺口物料 ${shortages.length} 种。`,
        '请在审批卡中批准或拒绝；批准后才会生成真实缺料清单产物，拒绝或过期不会生成产物。',
      ].join('\n');
      await emitAnswer(text);
      send('approval_request', serializeApprovalRequest(approval, preview));
      return await finishCompleted(text, intent, approval.approvalId);
    }

    /* ───────────── ④b 导出计划结果（审批后复用既有 export_results，xlsx 真实可下载） ───────────── */
    if (plan.intent === 'export_results') {
      const format = plan.format ?? 'xlsx';
      if (verify.readOnly || isReadOnly(verify.status)) {
        const text = '当前许可为只读状态，无法生成导出产物；仍可查看已有数据。';
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      const run = await latestCompletedRun();
      if (run === null) {
        await emitAnswer(AGENT_EMPTY_RUN_TEXT);
        return await finishCompleted(AGENT_EMPTY_RUN_TEXT, intent);
      }
      addSource('run', run.runId, `运算 ${run.runId}（快照日 ${run.snapshotDate}）`);
      const plansOutcome = await callTool('query_plans', { runId: run.runId });
      if (!plansOutcome.ok) {
        const text = `暂时无法读取计划结果（${plansOutcome.error ?? '查询未成功'}），未能准备计划结果导出。请稍后重试。`;
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      const planRows = (Array.isArray(plansOutcome.data) ? plansOutcome.data : []) as PlanOrderRecord[];
      const fmtLabel = format === 'xlsx' ? 'XLSX（真实工作簿 base64）' : format.toUpperCase();
      const preview = {
        title: `导出计划结果（${format.toUpperCase()}）`,
        whatWillChange: `将基于最新已完成运算（快照日 ${run.snapshotDate}，运算编号 ${run.runId}）导出计划结果（${fmtLabel}），共 ${planRows.length} 条计划行${planRows.length === 0 ? '（无计划行时生成仅表头的诚实空表）' : ''}；不修改任何业务数据。`,
        impact: '仅在本次会话的审批结果中生成可下载的真实导出文件（xlsx 工作簿 base64 / csv、json 文本内容），不写入业务表。',
        actor: {
          operator: input.operator,
          displayName: input.user?.displayName ?? input.operator,
          roleLabel: input.user ? ROLE_LABEL[input.user.role] : '成员',
        },
        auditTrail: '批准后记录导出审批审计（操作人、组织、对象与导出摘要：文件名/格式/行数/大小）；拒绝、过期或校验不通过不会生成产物、也不写审计。',
        paramsSummary: {
          runId: run.runId,
          snapshotDate: run.snapshotDate,
          format,
          rowCount: planRows.length,
          scope: '最新已完成运算的全部计划行',
        },
        summary: `导出计划结果 ${format.toUpperCase()}（${planRows.length} 条计划行）`,
      };
      const decisionAt = deps.clock.now();
      const approval: AgentApprovalRecord = {
        approvalId: deps.ids.next('AGAP'),
        sessionId,
        messageId: assistantMessageId,
        orgId: input.orgId,
        userId: input.userId,
        action: 'export_results',
        toolName: 'export_results',
        paramsJson: JSON.stringify({ runId: run.runId, format, snapshotDate: run.snapshotDate }),
        previewJson: JSON.stringify(preview),
        status: 'pending',
        decisionBy: null,
        decidedAt: null,
        decisionIdempotencyKey: null,
        decisionReason: null,
        executionResultJson: null,
        errorMessage: null,
        expiresAt: new Date(decisionAt.getTime() + deps.approvalTtlMs).toISOString(),
        createdAt: decisionAt.toISOString(),
        updatedAt: decisionAt.toISOString(),
      };
      await deps.approvalRepo.insert(approval);
      approvalId = approval.approvalId;
      addSource('approval', approval.approvalId, '审批请求');
      await recordPendingWriteToolCall(deps, {
        sessionId,
        messageId: assistantMessageId,
        orgId: input.orgId,
        userId: input.userId,
        toolName: 'export_results',
        action: 'export_results',
        approvalId: approval.approvalId,
        params: { runId: run.runId, format },
        resultSummary: `等待审批：导出计划结果（${format.toUpperCase()}，${planRows.length} 条计划行）`,
        createdAt: decisionAt.toISOString(),
      });
      send('tool_call', {
        toolCallId: approval.approvalId,
        tool: 'export_results',
        toolName: 'export_results',
        label: AGENT_APPROVAL_ACTION_LABELS.export_results,
        kind: 'write',
        summary: `准备导出计划结果（${format.toUpperCase()}），等待审批`,
        params: { runId: run.runId, format },
        status: 'pending-approval',
      });
      send('tool_result', {
        toolCallId: approval.approvalId,
        tool: 'export_results',
        toolName: 'export_results',
        label: AGENT_APPROVAL_ACTION_LABELS.export_results,
        ok: true,
        status: 'pending-approval',
        summary: '已创建审批请求，等待批准后生成导出产物',
        rowCount: 0,
        resultRef: approval.approvalId,
        durationMs: 0,
        error: null,
      });
      const text = [
        `已为你准备「导出计划结果」的审批请求（${approval.approvalId}）。`,
        `改什么：${preview.whatWillChange}`,
        `影响谁：${preview.impact}`,
        `以谁身份：${preview.actor.displayName}（${preview.actor.operator}，${preview.actor.roleLabel}）`,
        `留痕说明：${preview.auditTrail}`,
        `参数摘要：运算 ${run.runId}（快照日 ${run.snapshotDate}），格式 ${format.toUpperCase()}，计划行 ${planRows.length} 条。`,
        '请在审批卡中批准或拒绝；批准后才会生成真实导出文件，拒绝或过期不会生成产物。',
      ].join('\n');
      await emitAnswer(text);
      send('approval_request', serializeApprovalRequest(approval, preview));
      return await finishCompleted(text, intent, approval.approvalId);
    }

    /* ───────────── ⑤ 计划写操作（提交审核 / 确认 / 投放 / 改期变更）走审批后复用既有生命周期 ───────────── */
    if (
      plan.intent === 'plan_submit' ||
      plan.intent === 'plan_confirm' ||
      plan.intent === 'plan_release' ||
      plan.intent === 'plan_change'
    ) {
      const metaMap: Record<
        'plan_submit' | 'plan_confirm' | 'plan_release' | 'plan_change',
        { approvalAction: AgentApprovalAction; planAction: PlanOrderAction; label: string }
      > = {
        plan_submit: { approvalAction: 'plan_submit', planAction: 'submit', label: AGENT_APPROVAL_ACTION_LABELS.plan_submit },
        plan_confirm: { approvalAction: 'plan_confirm', planAction: 'approve', label: AGENT_APPROVAL_ACTION_LABELS.plan_confirm },
        plan_release: { approvalAction: 'plan_release', planAction: 'release', label: AGENT_APPROVAL_ACTION_LABELS.plan_release },
        plan_change: { approvalAction: 'plan_change', planAction: 'change', label: AGENT_APPROVAL_ACTION_LABELS.plan_change },
      };
      const meta = metaMap[plan.intent];
      if (verify.readOnly || isReadOnly(verify.status)) {
        const text = '当前许可为只读状态，无法执行计划写操作；仍可查看已有数据。';
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }
      if (plan.intent === 'plan_change' && (plan.date === null || plan.date === undefined)) {
        const text = '改期/变更计划需要明确新的需求日期（YYYY-MM-DD）与计划订单编号（如 PL-001-FG-HEADLAMP-L）。请补充后重试。';
        await emitAnswer(text);
        return await finishCompleted(text, intent);
      }

      let targetPlan: PlanOrderRecord | null = null;
      let plansAlreadyLoaded = false;
      if (plan.planId !== null && plan.planId !== undefined && plan.planId !== '') {
        const found = await deps.runDeps.planRepo.findOrder(plan.planId);
        if (found === null || found.orgId !== input.orgId) {
          const text = `未找到计划订单 ${plan.planId}（或不属于当前组织），无法准备审批。`;
          await emitAnswer(text);
          return await finishCompleted(text, intent);
        }
        targetPlan = found;
        // 真实查询一次该运算计划行（工具轨迹可展开）
        const plansOutcome = await callTool('query_plans', { runId: targetPlan.runId });
        plansAlreadyLoaded = true;
        if (plansOutcome.ok && Array.isArray(plansOutcome.data)) {
          const fresh = (plansOutcome.data as PlanOrderRecord[]).find((row) => row.planId === targetPlan!.planId);
          if (fresh !== undefined) targetPlan = fresh;
        }
      } else {
        const run = await latestCompletedRun();
        if (run === null) {
          await emitAnswer(AGENT_EMPTY_RUN_TEXT);
          return await finishCompleted(AGENT_EMPTY_RUN_TEXT, intent);
        }
        addSource('run', run.runId, `运算 ${run.runId}（快照日 ${run.snapshotDate}）`);
        const plansOutcome = await callTool('query_plans', { runId: run.runId });
        plansAlreadyLoaded = true;
        if (!plansOutcome.ok) {
          const text = `暂时无法读取计划结果（${plansOutcome.error ?? '查询未成功'}），未能定位可执行「${meta.label}」的计划行。请稍后重试。`;
          await emitAnswer(text);
          return await finishCompleted(text, intent);
        }
        const allPlans = (Array.isArray(plansOutcome.data) ? plansOutcome.data : []) as PlanOrderRecord[];
        const candidates = allPlans.filter(
          (row) =>
            row.voided !== true &&
            (row.supersededBy === null || row.supersededBy === undefined) &&
            allowedActions(lifecycleOf(row)).includes(meta.planAction),
        );
        if (candidates.length === 0) {
          const text = `最新已完成运算（快照日 ${run.snapshotDate}）中没有可执行「${meta.label}」的计划行；请先确认计划订单当前状态，或指定具体计划订单编号。`;
          await emitAnswer(text);
          return await finishCompleted(text, intent);
        }
        if (candidates.length > 1) {
          const list = candidates
            .slice(0, 10)
            .map((row) => `${row.planId}（${row.materialCode} ${row.materialName}）`)
            .join('、');
          const text = `最新已完成运算中有 ${String(candidates.length)} 条计划行可执行「${meta.label}」，请指定计划订单编号：${list}${candidates.length > 10 ? ' 等' : ''}。`;
          await emitAnswer(text);
          return await finishCompleted(text, intent);
        }
        targetPlan = candidates[0]!;
      }
      if (cancelled || input.signal?.aborted) {
        return { messageId: assistantMessageId, status: 'completed', answer, intent, approvalId, sources };
      }
      void plansAlreadyLoaded;
      const order = targetPlan;
      addSource('plan', order.planId, `计划行 ${order.planId}`);
      const lifecycle = lifecycleOf(order);
      const stateLabel =
        lifecycle === 'voided' ? PLAN_ORDER_VOIDED_LABEL : (PLAN_ORDER_STATE_LABELS[lifecycle] ?? String(lifecycle));
      const changes = plan.intent === 'plan_change' ? { demandDate: plan.date! } : undefined;
      const reason = plan.intent === 'plan_change' ? input.content.trim().slice(0, 200) : null;
      const actionDetail: Record<'plan_submit' | 'plan_confirm' | 'plan_release' | 'plan_change', string> = {
        plan_submit: `将计划行状态由「${stateLabel}」提交为「待审核」（走既有计划状态机进入边判定）`,
        plan_confirm: `按既有计划状态机审批通过（当前状态「${stateLabel}」→「已确认」），确认数量默认建议量 ${num(order.suggestedQty)}（不超过建议量）`,
        plan_release: `投放计划行（当前状态「${stateLabel}」→「已投放」），按既有下推关系生成下游建议单据（采购→请购建议 / 自制→生产计划 / 委外→委外计划）并登记 ERP 待回写队列；不创建采购订单`,
        plan_change: `对当前状态「${stateLabel}」的计划行生成新版本：需求日 ${order.demandDate} → ${plan.date!}，旧版本保留并标记被取代，新版本回到建议态重新走审批链路（原因：${reason ?? ''}）`,
      };
      const preview = {
        title: `${meta.label}：${order.planId}`,
        whatWillChange: actionDetail[plan.intent],
        impact: `影响 1 条计划行（${order.planId}，物料 ${order.materialCode} ${order.materialName}，建议量 ${num(order.suggestedQty)}，当前状态「${stateLabel}」）${plan.intent === 'plan_release' ? '；将生成下游建议单据与 ERP 待回写记录' : ''}${plan.intent === 'plan_change' ? '；将新增 1 条新版本计划行（旧版保留）' : ''}。`,
        actor: {
          operator: input.operator,
          displayName: input.user?.displayName ?? input.operator,
          roleLabel: input.user ? ROLE_LABEL[input.user.role] : '成员',
        },
        auditTrail:
          '批准后将复用既有计划生命周期用例执行真实状态流转/下推/变更，并写计划动作审计与审批通过审计；拒绝、过期或二次校验不通过不会写入任何业务数据。',
        paramsSummary: {
          planId: order.planId,
          planAction: meta.planAction,
          actionLabel: meta.label,
          currentStatus: stateLabel,
          materialCode: order.materialCode,
          suggestedQty: order.suggestedQty,
          ...(changes === undefined ? {} : { changes }),
          ...(reason === null ? {} : { reason }),
        },
        warnings:
          allowedActions(lifecycle).includes(meta.planAction)
            ? []
            : [`当前计划行状态为「${stateLabel}」，可能不满足「${meta.label}」的进入条件；批准时将按既有计划状态机二次校验，不满足会失败并零写入。`],
        summary: `${meta.label} ${order.planId}（${order.materialCode} ${order.materialName}）`,
      };
      const decisionAt = deps.clock.now();
      const approval: AgentApprovalRecord = {
        approvalId: deps.ids.next('AGAP'),
        sessionId,
        messageId: assistantMessageId,
        orgId: input.orgId,
        userId: input.userId,
        action: meta.approvalAction,
        toolName: meta.approvalAction,
        paramsJson: JSON.stringify({
          planId: order.planId,
          ...(changes === undefined ? {} : { changes }),
          ...(reason === null ? {} : { reason }),
        }),
        previewJson: JSON.stringify(preview),
        status: 'pending',
        decisionBy: null,
        decidedAt: null,
        decisionIdempotencyKey: null,
        decisionReason: null,
        executionResultJson: null,
        errorMessage: null,
        expiresAt: new Date(decisionAt.getTime() + deps.approvalTtlMs).toISOString(),
        createdAt: decisionAt.toISOString(),
        updatedAt: decisionAt.toISOString(),
      };
      await deps.approvalRepo.insert(approval);
      approvalId = approval.approvalId;
      addSource('approval', approval.approvalId, '审批请求');
      await recordPendingWriteToolCall(deps, {
        sessionId,
        messageId: assistantMessageId,
        orgId: input.orgId,
        userId: input.userId,
        toolName: meta.approvalAction,
        action: meta.approvalAction,
        approvalId: approval.approvalId,
        params: { planId: order.planId, ...(changes === undefined ? {} : { changes }) },
        resultSummary: `等待审批：${meta.label} ${order.planId}`,
        createdAt: decisionAt.toISOString(),
      });
      send('tool_call', {
        toolCallId: approval.approvalId,
        tool: meta.approvalAction,
        toolName: meta.approvalAction,
        label: meta.label,
        kind: 'write',
        summary: `准备${meta.label}（${order.planId}），等待审批`,
        params: { planId: order.planId, ...(changes === undefined ? {} : { changes }) },
        status: 'pending-approval',
      });
      send('tool_result', {
        toolCallId: approval.approvalId,
        tool: meta.approvalAction,
        toolName: meta.approvalAction,
        label: meta.label,
        ok: true,
        status: 'pending-approval',
        summary: '已创建审批请求，等待批准后执行',
        rowCount: 0,
        resultRef: approval.approvalId,
        durationMs: 0,
        error: null,
      });
      const text = [
        `已为你准备「${meta.label}」的审批请求（${approval.approvalId}）。`,
        `改什么：${preview.whatWillChange}`,
        `影响谁：${preview.impact}`,
        `以谁身份：${preview.actor.displayName}（${preview.actor.operator}，${preview.actor.roleLabel}）`,
        `留痕说明：${preview.auditTrail}`,
        `参数摘要：计划行 ${order.planId}，动作 ${meta.label}，当前状态「${stateLabel}」${changes === undefined ? '' : `，变更 ${JSON.stringify(changes)}`}${reason === null ? '' : `，原因：${reason}`}。`,
        ...(preview.warnings.length > 0 ? [`提示：${preview.warnings[0]}`] : []),
        '请在审批卡中批准或拒绝；批准后才会真实执行计划写操作，拒绝或过期不会写入任何业务数据。',
      ].join('\n');
      await emitAnswer(text);
      send('approval_request', serializeApprovalRequest(approval, preview));
      return await finishCompleted(text, intent, approval.approvalId);
    }

    /* ───────────── 未匹配意图：诚实说明支持范围 ───────────── */
    const fallback = AGENT_SUPPORTED_SCOPE_TEXT;
    await emitAnswer(fallback);
    return await finishCompleted(fallback, 'unknown');
  } finally {
    if (!finalized) {
      await finalize(answer || '请求已取消或中断，未生成回答。', 'error', intent);
    }
  }
}

async function recordPendingWriteToolCall(
  deps: AgentTurnDeps,
  input: {
    readonly sessionId: string;
    readonly messageId: string;
    readonly orgId: string;
    readonly userId: string;
    readonly toolName: string;
    readonly action: AgentApprovalAction;
    readonly approvalId: string;
    readonly params: Record<string, unknown>;
    readonly resultSummary: string;
    readonly createdAt: string;
  },
): Promise<void> {
  await deps.toolCallRepo.append({
    callId: deps.ids.next('AGTC'),
    sessionId: input.sessionId,
    messageId: input.messageId,
    orgId: input.orgId,
    userId: input.userId,
    toolName: input.toolName,
    toolKind: 'write',
    paramsJson: fitJson({ ...input.params, action: input.action }, 2000),
    resultSummary: input.resultSummary,
    resultRef: input.approvalId,
    resultJson: null,
    status: 'pending-approval',
    durationMs: 0,
    errorMessage: null,
    createdAt: input.createdAt,
  });
}

export function serializeApprovalRequest(
  approval: AgentApprovalRecord,
  preview: unknown,
): Record<string, unknown> {
  return {
    approvalId: approval.approvalId,
    sessionId: approval.sessionId,
    action: approval.action,
    actionLabel: AGENT_APPROVAL_ACTION_LABELS[approval.action],
    tool: approval.toolName,
    toolName: approval.toolName,
    title: (preview as { title?: string } | null)?.title ?? AGENT_APPROVAL_ACTION_LABELS[approval.action],
    preview,
    status: approval.status,
    expiresAt: approval.expiresAt,
    createdAt: approval.createdAt,
  };
}

/** 供审批执行器复用：生成缺料清单行（避免两处逻辑漂移） */
export async function loadShortageRowsForApproval(
  runDeps: RunMrpDeps,
  orgId: string,
  runId: string,
): Promise<Awaited<ReturnType<typeof buildShortageListRows>>> {
  return buildShortageListRows(runDeps, orgId, runId);
}
