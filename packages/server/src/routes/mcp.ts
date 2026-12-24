/**
 * MCP 六工具统一入口与调用日志（docs/96；PRD `shared/mod_ai_mcp.md` 5.8.2）。
 *
 * 契约（沿用滚动线实盘形态 + MRP 线风格）：
 *  - `GET  /api/v1/mcp/tools`                     工具清单（name/kind/permission/label/description/requiredParams）
 *  - `POST /api/v1/mcp/tools/{toolName}:invoke`   统一调用入口（body: `{ caller?, params? }`）
 *  - `GET  /api/v1/mcp/logs`                      真实 `mcp_call_log`（MRP-16 数据源；分页/筛选；两版受 mcp 功能位门禁）
 *  - `POST /api/v1/mcp/logs:purge`                按 retentionDays 保留期清理过期日志（仅 manage-orgs；写审计留痕）
 *
 * 注意（docs/96 最新口径）：`/api/v1/ai/mcp` 旧空态桩已废弃并删除；MRP-16 屏改接 `GET /api/v1/mcp/logs`。
 *
 * 顺序固定：**功能位(mcp) → 工具存在性 → 入参校验 → 工具权限位 → 执行**；
 * 每次调用（成功 / 无权限 / 参数错误 / 执行失败）都写 `mcp_call_log`。
 *
 * 权限：roleGuard 对 invoke 路由只登记基础 `read`（让无权限调用也能进入 handler 留日志），
 * handler 内按工具要求判 `read` / `trigger-run` / `export` 并在无权限时返回明确 403
 * （`NO_PERMISSION` + details.requiredPermission），**不是空数据**。
 * `trigger_run` 复用既有 `POST /api/v1/runs` 契约（组织/操作人取会话、参数取组织已存参数、
 * 快照日按组织时区取当日），不猜客户端默认值。
 */
import {
  DomainError,
  MCP_LOG_DEFAULT_RETENTION_DAYS,
  MCP_RESULT_LABELS,
  MCP_RESULTS,
  MRP_MCP_TOOLS,
  classifyMcpFailure,
  findMcpTool,
  mcpLogCutoff,
  missingMcpParams,
  userCan,
  type McpCallLogFilters,
  type McpCallLogRecord,
  type McpCallLogRepo,
  type McpResult,
  type RunMrpDeps,
} from '@mrp/core';
import { HttpError, paginate, redactInternalError, redactUnexpectedErrorMessage, type RequestContext, type Router } from '../http/router';
import { requireFeatureForHandler, type FeatureGateDeps } from './featureGate';
import {
  executeMcpTool,
  requireRunInOrgForTool,
  type McpToolExecutorDeps,
} from './mcpToolExecutor';

export interface McpRoutesDeps extends FeatureGateDeps, McpToolExecutorDeps {
  /** 复用 buildRouter 的运算依赖（materialRepo / planRepo / runRepo / unitOfWork / auditRepo ...） */
  readonly runDeps: RunMrpDeps;
  readonly mcpCallLogRepo?: McpCallLogRepo;
  readonly ids: { next(prefix?: string): string };
  readonly clock: { now(): Date };
}

function jsonText(value: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(value ?? null) ?? 'null';
  } catch {
    text = '"[unserializable]"';
  }
  return text.length > 2000 ? `${text.slice(0, 1999)}…` : text;
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function requireLogRepo(deps: McpRoutesDeps): McpCallLogRepo {
  if (deps.mcpCallLogRepo === undefined) {
    throw new HttpError(501, 'NOT_IMPLEMENTED', 'MCP 调用日志仓储未装配，无法处理该请求。');
  }
  return deps.mcpCallLogRepo;
}

function serializeLog(record: McpCallLogRecord) {
  return {
    logId: record.logId,
    organizationId: record.orgId,
    caller: record.caller,
    operator: record.operator,
    toolName: record.toolName,
    toolKind: record.toolKind,
    paramsJson: record.paramsJson,
    result: record.result,
    resultLabel: MCP_RESULT_LABELS[record.result],
    rowCount: record.rowCount,
    durationMs: record.durationMs,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    occurredAt: record.occurredAt,
  };
}

export function registerMcpRoutes(router: Router, deps: McpRoutesDeps): void {
  const writeLog = async (input: {
    readonly ctx: RequestContext;
    readonly toolName: string;
    readonly toolKind: 'read' | 'write';
    readonly caller: string;
    readonly paramsJson: string | null;
    readonly result: McpResult;
    readonly rowCount: number;
    readonly startedAtMs: number;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }): Promise<void> => {
    const record: McpCallLogRecord = {
      logId: deps.ids.next('MCP'),
      orgId: input.ctx.orgId,
      caller: input.caller,
      operator: input.ctx.operator,
      toolName: input.toolName,
      toolKind: input.toolKind,
      paramsJson: input.paramsJson,
      result: input.result,
      rowCount: input.rowCount,
      durationMs: Math.max(0, Date.now() - input.startedAtMs),
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage === undefined || input.errorMessage === null ? null : truncate(input.errorMessage, 1000),
      occurredAt: deps.clock.now().toISOString(),
    };
    await requireLogRepo(deps).insert(record);
  };

  const requireRunInOrg = (ctx: Pick<RequestContext, 'orgId'>, runId: string) => requireRunInOrgForTool(deps, ctx, runId);

  /* ───────────── 工具清单 ───────────── */
  router.get('/api/v1/mcp/tools', async (ctx) => {
    await requireFeatureForHandler(deps, 'mcp');
    return {
      organizationId: ctx.orgId,
      feature: 'mcp',
      tools: MRP_MCP_TOOLS.map((tool) => ({
        name: tool.name,
        kind: tool.kind,
        permission: tool.permission,
        label: tool.label,
        description: tool.description,
        requiredParams: tool.requiredParams,
      })),
    };
  });

  /* ───────────── 统一调用入口 ───────────── */
  router.post('/api/v1/mcp/tools/{toolName}:invoke', async (ctx) => {
    const startedAtMs = Date.now();
    const body = (ctx.body ?? {}) as { caller?: unknown; params?: unknown };
    const caller = String(body.caller ?? ctx.operator).slice(0, 64);
    const toolName = String(ctx.params.toolName ?? '');
    const tool = findMcpTool(toolName);
    const rawParams = body.params;
    const paramsIsObject =
      rawParams === undefined || (typeof rawParams === 'object' && rawParams !== null && !Array.isArray(rawParams));
    const params = (paramsIsObject && rawParams !== undefined ? rawParams : {}) as Record<string, unknown>;
    const paramsJson = jsonText(rawParams === undefined ? {} : rawParams);

    // ① 功能位（读写都过；方案案 (c)：mcp 不进 MRP_LICENSE_RULES，由 handler 断言）
    let verify;
    try {
      verify = await requireFeatureForHandler(deps, 'mcp');
    } catch (error) {
      if (error instanceof HttpError) {
        await writeLog({
          ctx,
          toolName: toolName === '' ? '(empty)' : toolName,
          toolKind: tool?.kind ?? 'read',
          caller,
          paramsJson,
          result: 'no-permission',
          rowCount: 0,
          startedAtMs,
          errorCode: error.code,
          errorMessage: redactUnexpectedErrorMessage(error.message),
        });
      }
      throw error;
    }

    // ② 工具存在性
    if (tool === null) {
      const message = `未注册的 MCP 工具 ${toolName}。`;
      await writeLog({
        ctx,
        toolName: toolName === '' ? '(empty)' : toolName,
        toolKind: 'read',
        caller,
        paramsJson,
        result: 'param-error',
        rowCount: 0,
        startedAtMs,
        errorCode: 'UNKNOWN_TOOL',
        errorMessage: message,
      });
      throw new HttpError(400, 'UNKNOWN_TOOL', message, {
        available: MRP_MCP_TOOLS.map((item) => item.name),
      });
    }

    // ③ 入参校验（缺必填 / params 非对象 → param-error 并留日志）
    if (!paramsIsObject) {
      const message = 'params 必须是对象（JSON object）。';
      await writeLog({
        ctx,
        toolName: tool.name,
        toolKind: tool.kind,
        caller,
        paramsJson,
        result: 'param-error',
        rowCount: 0,
        startedAtMs,
        errorCode: 'VALIDATION_FAILED',
        errorMessage: message,
      });
      throw new HttpError(400, 'VALIDATION_FAILED', message, { tool: tool.name, field: 'params' });
    }
    const missing = missingMcpParams(tool, params);
    if (missing.length > 0) {
      const message = `缺少入参：${missing.join(', ')}。`;
      await writeLog({
        ctx,
        toolName: tool.name,
        toolKind: tool.kind,
        caller,
        paramsJson,
        result: 'param-error',
        rowCount: 0,
        startedAtMs,
        errorCode: 'MISSING_PARAM',
        errorMessage: message,
      });
      throw new HttpError(400, 'MISSING_PARAM', message, { tool: tool.name, missing });
    }

    // ④ 工具权限位（复用平台 13 位矩阵；无权限返回明确 403 且日志 result=no-permission）
    const user = ctx.user ?? null;
    if (user === null || !userCan(user, tool.permission)) {
      const message = `调用方 ${ctx.operator} 缺少 ${tool.permission} 权限，工具 ${tool.name} 拒绝执行。`;
      await writeLog({
        ctx,
        toolName: tool.name,
        toolKind: tool.kind,
        caller,
        paramsJson,
        result: 'no-permission',
        rowCount: 0,
        startedAtMs,
        errorCode: 'NO_PERMISSION',
        errorMessage: message,
      });
      throw new HttpError(403, 'NO_PERMISSION', message, {
        tool: tool.name,
        requiredPermission: tool.permission,
        caller,
        role: user?.role ?? null,
      });
    }

    // ⑤ 执行
    try {
      const startedAt = Date.now();
      const outcome = await executeMcpTool({
        ctx,
        tool,
        params,
        verify,
        deps,
        requireRunInOrg,
      });
      const durationMs = Date.now() - startedAt;
      await writeLog({
        ctx,
        toolName: tool.name,
        toolKind: tool.kind,
        caller,
        paramsJson,
        result: 'success',
        rowCount: outcome.rowCount,
        startedAtMs,
        errorCode: null,
        errorMessage: null,
      });
      return {
        tool: tool.name,
        kind: tool.kind,
        caller,
        organizationId: ctx.orgId,
        summary: { rowCount: outcome.rowCount, durationMs },
        data: outcome.data,
      };
    } catch (error) {
      if (error instanceof HttpError) {
        const result: McpResult = error.code === 'NOT_FOUND' || error.code === 'VALIDATION_FAILED' ? 'param-error' : 'exec-failed';
        await writeLog({
          ctx,
          toolName: tool.name,
          toolKind: tool.kind,
          caller,
          paramsJson,
          result,
          rowCount: 0,
          startedAtMs,
          errorCode: error.code,
          errorMessage: redactUnexpectedErrorMessage(error.message),
        });
        throw error;
      }
      if (error instanceof DomainError) {
        const result = classifyMcpFailure(error);
        await writeLog({
          ctx,
          toolName: tool.name,
          toolKind: tool.kind,
          caller,
          paramsJson,
          result,
          rowCount: 0,
          startedAtMs,
          errorCode: error.code,
          // 领域码错误也过一遍闸门：领域代码可能把底层文本转手包进自己的 message（链式包装），
          // 白名单只认「错误码」不认「文本来源」，所以判据必须落在文本上而不是抛出者身份
          errorMessage: redactUnexpectedErrorMessage(error.message),
        });
        if (
          error.code === 'NOT_FOUND' ||
          error.code === 'VALIDATION_FAILED' ||
          error.code === 'CONFLICT' ||
          error.code === 'RUN_ALREADY_RUNNING' ||
          error.code === 'LICENSE_READ_ONLY'
        ) {
          throw error;
        }
        throw new HttpError(
          500,
          'MCP_EXEC_FAILED',
          `工具 ${tool.name} 执行失败：${redactUnexpectedErrorMessage(error.message)}`,
          { tool: tool.name, result },
        );
      }
      const result = classifyMcpFailure(error);
      /**
       * doc 61 · 必须修①：这一条是 MRP 线的**第二个文本外泄通道**（此前只闸了 `router.ts` 兜底分支）。
       * `mcp_call_log.error_message` 会被 `GET /api/v1/mcp/logs` 原样读回 ⇒
       * **落库即等于响应**，所以落库字段也必须过闸门；原始文本只写服务进程标准错误（`redactInternalError`）。
       */
      const message = redactInternalError(`mcp-tool:${tool.name}`, error);
      await writeLog({
        ctx,
        toolName: tool.name,
        toolKind: tool.kind,
        caller,
        paramsJson,
        result,
        rowCount: 0,
        startedAtMs,
        errorCode: (error as { code?: string }).code ?? 'INTERNAL',
        errorMessage: message,
      });
      throw new HttpError(500, 'MCP_EXEC_FAILED', `工具 ${tool.name} 执行失败：${message}`, {
        tool: tool.name,
        result,
      });
    }
  });

  /* ───────────── 调用日志（真实 mcp_call_log） ───────────── */
  const listLogs = async (ctx: RequestContext) => {
    await requireFeatureForHandler(deps, 'mcp');
    const repo = requireLogRepo(deps);
    const q = ctx.query;
    const resultFilter = q.get('result');
    if (resultFilter !== null && resultFilter !== '' && !(MCP_RESULTS as readonly string[]).includes(resultFilter)) {
      throw new HttpError(400, 'VALIDATION_FAILED', `查询参数 result 非法（允许值：${MCP_RESULTS.join(' / ')}）。`, {
        field: 'result',
        allowed: MCP_RESULTS,
        received: resultFilter,
      });
    }
    const toolName = q.get('tool') ?? q.get('toolName');
    const filters: McpCallLogFilters = {
      ...(toolName === null || toolName === '' ? {} : { toolName }),
      ...(resultFilter === null || resultFilter === '' ? {} : { result: resultFilter as McpResult }),
      ...(q.get('caller') === null || q.get('caller') === '' ? {} : { caller: q.get('caller')! }),
      ...(q.get('from') === null || q.get('from') === '' ? {} : { from: q.get('from')! }),
      ...(q.get('to') === null || q.get('to') === '' ? {} : { to: q.get('to')! }),
    };
    const rows = await repo.list(ctx.orgId, filters);
    const paged = paginate(rows.map(serializeLog), q);
    return {
      ...paged,
      results: MCP_RESULTS,
      resultLabels: MCP_RESULT_LABELS,
      toolNames: MRP_MCP_TOOLS.map((tool) => tool.name),
    };
  };

  router.get('/api/v1/mcp/logs', listLogs);

  /* ───────────── 保留期清理（按 retentionDays 清理过期日志，不是无条件清空；写审计） ───────────── */
  router.post('/api/v1/mcp/logs:purge', async (ctx) => {
    await requireFeatureForHandler(deps, 'mcp');
    const user = ctx.user ?? null;
    if (user === null || !userCan(user, 'manage-orgs')) {
      throw new HttpError(403, 'FORBIDDEN', '清理 MCP 调用日志需要 manage-orgs 权限。', {
        requiredPermission: 'manage-orgs',
        role: user?.role ?? null,
      });
    }
    const repo = requireLogRepo(deps);
    const body = (ctx.body ?? {}) as { retentionDays?: unknown };
    const retentionDays =
      body.retentionDays === undefined || body.retentionDays === null
        ? MCP_LOG_DEFAULT_RETENTION_DAYS
        : Number(body.retentionDays);
    if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
      throw new HttpError(400, 'VALIDATION_FAILED', 'retentionDays 必须为正整数天。', {
        field: 'retentionDays',
        received: body.retentionDays ?? null,
      });
    }
    const now = deps.clock.now().toISOString();
    const cutoff = mcpLogCutoff(now, retentionDays);
    let deletedLogs = 0;
    let remaining = 0;
    await deps.runDeps.unitOfWork.transaction(async () => {
      deletedLogs = await repo.deleteBefore(ctx.orgId, cutoff);
      remaining = await repo.countAll(ctx.orgId);
      await deps.runDeps.auditRepo.append({
        auditId: deps.ids.next('AUD'),
        orgId: ctx.orgId,
        operator: ctx.operator,
        objectType: 'mcp-log-purge',
        objectId: ctx.orgId,
        beforeValue: JSON.stringify({ remainingBefore: remaining + deletedLogs }),
        afterValue: JSON.stringify({ retentionDays, cutoff, deletedLogs, remaining }),
        occurredAt: now,
      });
    });
    return {
      organizationId: ctx.orgId,
      cutoff,
      retentionDays,
      deletedLogs,
      remaining,
      now,
    };
  });
}
