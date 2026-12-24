/**
 * Agent 写操作审批执行器 —— item 46。
 *
 * 口径（验收要求逐条落地）：
 *  - 拒绝 / 过期 / 校验失败：**零业务写入**（不创建 run、不改计划/参数、不写审计；
 *    只在 `agent_approval` 记录决定状态 / 决定人 / 原因，供会话历史与审批查询读取）；
 *  - 批准：服务端**二次校验**权限 / 许可（功能位 + 只读态）/ 组织 / 审批记录状态（pending 且未过期）/
 *    参数后，用条件 UPDATE 抢占（并发下只执行一次）→ 真实执行业务动作（`runMrp` 或复用既有导出实现）
 *    → 写 `agent_tool_call` 与 `agent_approval.execution_result_json` → 写审批通过审计
 *    （与真实业务写同事务，任一步失败整体回滚并把审批记为 failed）；
 *  - 幂等：重复相同决定返回相同结果、不重复执行；冲突决定 409；过期 409；
 *  - 不存在 / 非本人 / 非本组织：按组织 + 用户 + 会话 + 审批号查询，查不到一律 404（不泄露存在性）。
 */
import {
  AGENT_APPROVAL_ACTION_LABELS,
  DomainError,
  executePlanAction,
  findMcpTool,
  hasFeature,
  isReadOnly,
  runMrp,
  userCan,
  type AgentApprovalAction,
  type AgentApprovalRecord,
  type AgentApprovalRepo,
  type AgentMessageRepo,
  type AgentSessionRepo,
  type AgentToolCallRepo,
  type DischargeRepo,
  type ErpOutboundRepo,
  type Permission,
  type PlanOrderAction,
  type RunMrpDeps,
  type User,
  type VerifyResult,
} from '@mrp/core';
import { HttpError, redactUnexpectedErrorMessage } from '../http/router';
import { appendAudit, type AuditTrail } from '../routes/audit';
import { executeMcpTool } from '../routes/mcpToolExecutor';
import { buildShortageArtifact, buildShortageListRows } from './shortageArtifact';
import { compareCompletedRuns } from './runComparison';

export interface AgentApprovalExecutorDeps {
  readonly runDeps: RunMrpDeps;
  readonly sessionRepo: AgentSessionRepo;
  readonly messageRepo: AgentMessageRepo;
  readonly toolCallRepo: AgentToolCallRepo;
  readonly approvalRepo: AgentApprovalRepo;
  readonly dischargeRepo?: DischargeRepo;
  readonly erpOutboundRepo?: ErpOutboundRepo;
  readonly resolveVerify: () => VerifyResult | Promise<VerifyResult>;
  readonly ids: { next(prefix?: string): string };
  readonly clock: { now(): Date };
  readonly audit: AuditTrail | null;
}

export interface AgentApprovalDecisionInput {
  readonly orgId: string;
  readonly userId: string;
  readonly operator: string;
  readonly user: User | null;
  readonly sessionId: string;
  readonly approvalId: string;
  readonly decision: 'approve' | 'reject';
  readonly reason: string | null;
  readonly idempotencyKey: string | null;
}

export interface AgentApprovalDecisionResult {
  readonly approval: AgentApprovalRecord;
  readonly executionResult: unknown;
  readonly idempotent: boolean;
}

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

function parseJson(text: string | null): unknown {
  if (text === null || text.trim() === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function parseObject(text: string | null): Record<string, unknown> {
  const parsed = parseJson(text);
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function normalizeReason(reason: string | null): string | null {
  if (reason === null) return null;
  const trimmed = reason.trim();
  return trimmed === '' ? null : trimmed.slice(0, 512);
}

interface ApprovalActionMeta {
  readonly permission: Permission;
  readonly planExecutionFeature: boolean;
  readonly planAction: PlanOrderAction | null;
}

const ACTION_META: Readonly<Record<AgentApprovalAction, ApprovalActionMeta>> = {
  trigger_run: { permission: 'trigger-run', planExecutionFeature: false, planAction: null },
  export_results: { permission: 'export', planExecutionFeature: false, planAction: null },
  export_shortage_list: { permission: 'export', planExecutionFeature: false, planAction: null },
  plan_submit: { permission: 'trigger-run', planExecutionFeature: true, planAction: 'submit' },
  plan_confirm: { permission: 'confirm-plan', planExecutionFeature: true, planAction: 'approve' },
  plan_release: { permission: 'confirm-plan', planExecutionFeature: true, planAction: 'release' },
  plan_change: { permission: 'confirm-plan', planExecutionFeature: true, planAction: 'change' },
};

function actionMetaOf(action: string): ApprovalActionMeta {
  return ACTION_META[action as AgentApprovalAction] ?? { permission: 'export', planExecutionFeature: false, planAction: null };
}

function planOrderSummary(order: {
  readonly planId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly materialName: string;
  readonly planType: string;
  readonly status: string;
  readonly version: number;
  readonly suggestedQty: number;
  readonly demandDate: string;
  readonly latestOrderDate: string;
  readonly voided?: boolean;
  readonly supersededBy?: string | null;
}) {
  return {
    planId: order.planId,
    materialId: order.materialId,
    materialCode: order.materialCode,
    materialName: order.materialName,
    planType: order.planType,
    status: order.status,
    version: order.version,
    suggestedQty: order.suggestedQty,
    demandDate: order.demandDate,
    latestOrderDate: order.latestOrderDate,
    voided: order.voided === true,
    supersededBy: order.supersededBy ?? null,
  };
}

function businessMessageOf(error: unknown): string {
  // doc 61 · 必须修①：本函数返回值同时进响应体与 agent_approval.error_message（批准清单可回读）⇒
  // 判据落在文本上：已定性对象也允许带转手包进来的底层原文，过闸门对固定中文无损
  if (error instanceof HttpError || error instanceof DomainError) return redactUnexpectedErrorMessage(error.message);
  return '执行失败，请稍后重试。';
}

function mapExecutionError(error: unknown, approvalId: string, message: string): HttpError {
  if (error instanceof HttpError) return error;
  if (error instanceof DomainError) {
    if (error.code === 'RUN_ALREADY_RUNNING') {
      return new HttpError(409, 'RUN_ALREADY_RUNNING', message, { approvalId, status: 'failed' });
    }
    if (error.code === 'NOT_FOUND') {
      return new HttpError(404, 'NOT_FOUND', message, { approvalId, status: 'failed' });
    }
    if (error.code === 'CONFLICT') {
      return new HttpError(409, 'AGENT_ACTION_CONFLICT', message, { approvalId, status: 'failed' });
    }
    return new HttpError(400, 'AGENT_ACTION_FAILED', message, { approvalId, status: 'failed' });
  }
  return new HttpError(500, 'AGENT_ACTION_FAILED', message, { approvalId, status: 'failed' });
}

function decisionLabel(decision: 'approve' | 'reject'): string {
  return decision === 'approve' ? '批准' : '拒绝';
}

function auditSummaryOf(action: string, executionResult: unknown): Record<string, unknown> {
  const result = executionResult !== null && typeof executionResult === 'object' ? (executionResult as Record<string, unknown>) : {};
  if (action === 'trigger_run') {
    const comparison = result.comparison !== null && typeof result.comparison === 'object' ? (result.comparison as Record<string, unknown>) : null;
    return {
      runId: result.runId ?? null,
      snapshotNo: result.snapshotNo ?? null,
      snapshotDate: result.snapshotDate ?? null,
      stage: result.stage ?? null,
      baselineRunId: result.baselineRunId ?? null,
      comparisonSummary: comparison?.summary ?? null,
    };
  }
  if (action.startsWith('plan_')) {
    return {
      planId: result.planId ?? null,
      planAction: result.planAction ?? null,
      from: result.from ?? null,
      to: result.to ?? null,
      revisionPlanId: (result.revision as { planId?: string } | undefined)?.planId ?? null,
      dischargeCount: result.dischargeCount ?? null,
      erpOutboundCount: result.erpOutboundCount ?? null,
    };
  }
  return {
    fileName: result.fileName ?? null,
    format: result.format ?? null,
    rowCount: result.rowCount ?? null,
    contentType: result.contentType ?? null,
    sizeBytes: result.sizeBytes ?? null,
  };
}

/**
 * 同进程并发保护：同一审批的批准执行进行中时，重复的相同决定等待其结果再返回（不二次执行）。
 * 持久化层面另有条件 UPDATE（pending → approved）抢占；这里消除「已抢占但结果尚未写回」窗口的竞态。
 */
const inFlightApprovals = new Map<string, Promise<void>>();

async function waitInFlight(approvalId: string): Promise<void> {
  const pending = inFlightApprovals.get(approvalId);
  if (pending !== undefined) {
    try {
      await pending;
    } catch {
      /* 结果由重新读取审批记录决定 */
    }
  }
}

export async function decideAgentApproval(
  deps: AgentApprovalExecutorDeps,
  input: AgentApprovalDecisionInput,
): Promise<AgentApprovalDecisionResult> {
  const now = deps.clock.now();
  const nowIso = now.toISOString();
  const reason = normalizeReason(input.reason);
  const scoped = {
    orgId: input.orgId,
    userId: input.userId,
    sessionId: input.sessionId,
    approvalId: input.approvalId,
  } as const;

  let approval = await deps.approvalRepo.findById(scoped.orgId, scoped.userId, scoped.sessionId, scoped.approvalId);
  if (approval === null) {
    throw new HttpError(404, 'NOT_FOUND', `审批 ${input.approvalId} 不存在。`, { approvalId: input.approvalId });
  }

  /* ── 已决定 / 已过期的幂等与冲突判定 ── */
  if (approval.status !== 'pending') {
    if (approval.status === 'approved' && input.decision === 'approve') {
      if (approval.executionResultJson === null) {
        await waitInFlight(approval.approvalId);
        const fresh = await deps.approvalRepo.findById(scoped.orgId, scoped.userId, scoped.sessionId, scoped.approvalId);
        if (fresh !== null) approval = fresh;
      }
      return { approval, executionResult: parseJson(approval.executionResultJson), idempotent: true };
    }
    if (approval.status === 'rejected' && input.decision === 'reject') {
      return { approval, executionResult: null, idempotent: true };
    }
    if (approval.status === 'expired') {
      throw new HttpError(409, 'APPROVAL_EXPIRED', '审批已过期，不会执行任何写操作。', {
        approvalId: approval.approvalId,
        status: 'expired',
        expiresAt: approval.expiresAt,
      });
    }
    if (approval.status === 'failed') {
      throw new HttpError(409, 'APPROVAL_CONFLICT', '审批此前执行失败，不能重复执行；请重新发起。', {
        approvalId: approval.approvalId,
        status: 'failed',
      });
    }
    throw new HttpError(
      409,
      'APPROVAL_CONFLICT',
      `审批已是「${approval.status === 'approved' ? '已批准' : '已拒绝'}」状态，不能再改为${decisionLabel(input.decision)}。`,
      { approvalId: approval.approvalId, status: approval.status },
    );
  }

  /* ── 待审批但已过期：标记过期，零业务写入 ── */
  if (new Date(approval.expiresAt).getTime() <= now.getTime()) {
    await deps.approvalRepo.decidePending({
      ...scoped,
      status: 'expired',
      decisionBy: input.operator,
      decidedAt: nowIso,
      idempotencyKey: input.idempotencyKey,
      reason,
      errorMessage: '审批已过期。',
      updatedAt: nowIso,
    });
    await deps.sessionRepo.touch(input.orgId, input.userId, input.sessionId, nowIso);
    throw new HttpError(409, 'APPROVAL_EXPIRED', '审批已过期，不会执行任何写操作。', {
      approvalId: approval.approvalId,
      status: 'expired',
      expiresAt: approval.expiresAt,
    });
  }

  /* ── 拒绝：只记录审批拒绝状态，零业务写入、不写审计 ── */
  if (input.decision === 'reject') {
    const changed = await deps.approvalRepo.decidePending({
      ...scoped,
      status: 'rejected',
      decisionBy: input.operator,
      decidedAt: nowIso,
      idempotencyKey: input.idempotencyKey,
      reason,
      errorMessage: null,
      updatedAt: nowIso,
    });
    if (changed === 0) {
      const fresh = await deps.approvalRepo.findById(scoped.orgId, scoped.userId, scoped.sessionId, scoped.approvalId);
      if (fresh !== null && fresh.status === 'rejected') {
        return { approval: fresh, executionResult: null, idempotent: true };
      }
      throw new HttpError(409, 'APPROVAL_CONFLICT', '审批状态已变化，请刷新后重试。', {
        approvalId: input.approvalId,
        status: fresh?.status ?? null,
      });
    }
    await deps.sessionRepo.touch(input.orgId, input.userId, input.sessionId, nowIso);
    const updated = await deps.approvalRepo.findById(scoped.orgId, scoped.userId, scoped.sessionId, scoped.approvalId);
    return { approval: updated ?? { ...approval, status: 'rejected' }, executionResult: null, idempotent: false };
  }

  /* ── 批准：先做全部二次校验（失败仅标 failed，零业务写入） ── */
  const failValidation = async (message: string, http: HttpError): Promise<never> => {
    await deps.approvalRepo.decidePending({
      ...scoped,
      status: 'failed',
      decisionBy: input.operator,
      decidedAt: nowIso,
      idempotencyKey: input.idempotencyKey,
      reason,
      errorMessage: message,
      updatedAt: nowIso,
    });
    await deps.sessionRepo.touch(input.orgId, input.userId, input.sessionId, nowIso);
    throw http;
  };

  const verify = await deps.resolveVerify();
  if (!hasFeature(verify, 'mrp', 'mcp')) {
    return failValidation(
      '当前版本未包含智能助手能力，无法执行该操作。',
      new HttpError(403, 'AGENT_CAPABILITY_UNAVAILABLE', '当前版本未包含智能助手能力，无法执行该操作。', {
        approvalId: approval.approvalId,
      }),
    );
  }
  if (verify.readOnly || isReadOnly(verify.status)) {
    return failValidation(
      '当前许可为只读状态，无法执行写操作。',
      new HttpError(403, 'LICENSE_READ_ONLY', '当前许可为只读状态，无法执行写操作。', {
        approvalId: approval.approvalId,
      }),
    );
  }
  const actionMeta = actionMetaOf(approval.action);
  if (actionMeta.planExecutionFeature && !hasFeature(verify, 'mrp', 'plan-execution')) {
    return failValidation(
      '当前版本未包含计划执行能力，无法执行该计划写操作。',
      new HttpError(403, 'AGENT_CAPABILITY_UNAVAILABLE', '当前版本未包含计划执行能力，无法执行该计划写操作。', {
        approvalId: approval.approvalId,
      }),
    );
  }
  if (input.user === null || !userCan(input.user, actionMeta.permission)) {
    return failValidation(
      '当前角色无权执行该操作。',
      new HttpError(403, 'FORBIDDEN', '当前角色无权执行该操作。', { approvalId: approval.approvalId }),
    );
  }
  const params = parseObject(approval.paramsJson);
  if (approval.action === 'export_results' || approval.action === 'export_shortage_list') {
    const runId = typeof params.runId === 'string' ? params.runId : '';
    const run = runId === '' ? null : await deps.runDeps.runRepo.findById(runId);
    if (run === null || run.orgId !== input.orgId) {
      return failValidation(
        '审批关联的运算不存在或不属于当前组织。',
        new HttpError(400, 'VALIDATION_FAILED', '审批关联的运算不存在或不属于当前组织。', {
          approvalId: approval.approvalId,
        }),
      );
    }
    if (run.stage !== 'completed') {
      return failValidation(
        '审批关联的运算尚未完成，无法导出。',
        new HttpError(400, 'VALIDATION_FAILED', '审批关联的运算尚未完成，无法导出。', {
          approvalId: approval.approvalId,
        }),
      );
    }
  }
  if (actionMeta.planAction !== null) {
    const planId = typeof params.planId === 'string' ? params.planId.trim() : '';
    const order = planId === '' ? null : await deps.runDeps.planRepo.findOrder(planId);
    if (order === null || order.orgId !== input.orgId) {
      return failValidation(
        '审批关联的计划订单不存在或不属于当前组织。',
        new HttpError(400, 'VALIDATION_FAILED', '审批关联的计划订单不存在或不属于当前组织。', {
          approvalId: approval.approvalId,
        }),
      );
    }
    if (approval.action === 'plan_change') {
      const changes = params.changes;
      const validChanges =
        changes !== null &&
        typeof changes === 'object' &&
        !Array.isArray(changes) &&
        Object.keys(changes as Record<string, unknown>).length > 0;
      const reasonText = typeof params.reason === 'string' ? params.reason.trim() : '';
      if (!validChanges || reasonText === '') {
        return failValidation(
          '计划改期/变更缺少变更字段或原因，无法执行。',
          new HttpError(400, 'VALIDATION_FAILED', '计划改期/变更缺少变更字段或原因，无法执行。', {
            approvalId: approval.approvalId,
          }),
        );
      }
    }
  }

  /* ── 抢占 pending → approved：并发下只有一方拿到 1 行 ── */
  const claimed = await deps.approvalRepo.decidePending({
    ...scoped,
    status: 'approved',
    decisionBy: input.operator,
    decidedAt: nowIso,
    idempotencyKey: input.idempotencyKey,
    reason,
    errorMessage: null,
    updatedAt: nowIso,
  });
  if (claimed === 0) {
    await waitInFlight(approval.approvalId);
    const fresh = await deps.approvalRepo.findById(scoped.orgId, scoped.userId, scoped.sessionId, scoped.approvalId);
    if (fresh !== null && fresh.status === 'approved' && input.decision === 'approve') {
      return { approval: fresh, executionResult: parseJson(fresh.executionResultJson), idempotent: true };
    }
    throw new HttpError(409, 'APPROVAL_CONFLICT', '审批状态已变化，请刷新后重试。', {
      approvalId: approval.approvalId,
      status: fresh?.status ?? null,
    });
  }

  let releaseInFlight: () => void = () => undefined;
  const flight = new Promise<void>((resolve) => {
    releaseInFlight = resolve;
  });
  inFlightApprovals.set(approval.approvalId, flight);
  let executionResult: unknown = null;
  try {
    await deps.runDeps.unitOfWork.transaction(async () => {
      const executedAt = deps.clock.now().toISOString();
      if (approval.action === 'trigger_run') {
        const previousRun = (await deps.runDeps.runRepo.listByOrg(input.orgId)).find((run) => run.stage === 'completed') ?? null;
        const task = await runMrp(deps.runDeps, { orgId: input.orgId, operator: input.operator });
        const comparison = await compareCompletedRuns({
          planRepo: deps.runDeps.planRepo,
          orgId: input.orgId,
          currentRun: task,
          baselineRun: previousRun,
        });
        executionResult = {
          action: 'trigger_run',
          actionLabel: AGENT_APPROVAL_ACTION_LABELS.trigger_run,
          runId: task.runId,
          snapshotNo: task.snapshotNo,
          snapshotDate: task.snapshotDate,
          stage: task.stage,
          progress: task.progress,
          startedAt: task.startedAt,
          endedAt: task.endedAt,
          baselineRunId: comparison.baselineRunId,
          comparison,
          changeSummary: comparison.text,
          executedAt,
        };
        await deps.toolCallRepo.append({
          callId: deps.ids.next('AGTC'),
          sessionId: input.sessionId,
          messageId: approval.messageId,
          orgId: input.orgId,
          userId: input.userId,
          toolName: 'trigger_run',
          toolKind: 'write',
          paramsJson: fitJson(params, 2000),
          resultSummary: `已创建运算 ${task.runId}（快照日 ${task.snapshotDate}）；变化对比：新增 ${String(comparison.summary.added)} / 消失 ${String(comparison.summary.removed)} / 变化 ${String(comparison.summary.changed)}`,
          resultRef: task.runId,
          resultJson: fitJson(
            {
              runId: task.runId,
              snapshotDate: task.snapshotDate,
              baselineRunId: comparison.baselineRunId,
              hasBaseline: comparison.hasBaseline,
              summary: comparison.summary,
              changeSummary: comparison.text.slice(0, 1200),
            },
            4000,
          ),
          status: 'success',
          durationMs: 0,
          errorMessage: null,
          createdAt: executedAt,
        });
        // 将变化摘要写入会话历史（新的 assistant 消息，便于回访与前端展示）
        const summaryMessageId = deps.ids.next('AGMSG');
        const summarySequence = await deps.messageRepo.nextSequence(input.sessionId);
        const summaryContent = `重新运算已完成：新运算 ${task.runId}（快照日 ${task.snapshotDate}）。\n${comparison.text}`;
        await deps.messageRepo.append({
          messageId: summaryMessageId,
          sessionId: input.sessionId,
          orgId: input.orgId,
          userId: input.userId,
          sequence: summarySequence,
          role: 'assistant',
          content: summaryContent.slice(0, 4000),
          intent: 'rerun_changes',
          status: 'completed',
          metadataJson: fitJson(
            {
              intent: 'rerun_changes',
              runId: task.runId,
              baselineRunId: comparison.baselineRunId,
              approvalId: approval.approvalId,
              comparisonSummary: comparison.summary,
              sources: [
                { type: 'run', ref: task.runId, label: `运算 ${task.runId}（快照日 ${task.snapshotDate}）` },
                ...(comparison.baselineRunId === null
                  ? []
                  : [
                      {
                        type: 'run',
                        ref: comparison.baselineRunId,
                        label: `上一版运算 ${comparison.baselineRunId}`,
                      },
                    ]),
              ],
            },
            2000,
          ),
          createdAt: executedAt,
        });
      } else if (approval.action === 'export_results') {
        const tool = findMcpTool('export_results');
        if (tool === null) throw new HttpError(400, 'UNKNOWN_TOOL', '未注册的导出能力。');
        const runId = String(params.runId ?? '');
        const format = params.format === 'json' ? 'json' : params.format === 'csv' ? 'csv' : 'xlsx';
        const outcome = await executeMcpTool({
          ctx: { orgId: input.orgId, operator: input.operator },
          tool,
          params: { runId, format },
          verify,
          deps: { runDeps: deps.runDeps, clock: deps.clock },
        });
        const data = outcome.data as {
          fileName?: string;
          format?: string;
          contentType?: string;
          rowCount?: number;
          content?: string;
          contentBase64?: string;
          sizeBytes?: number;
        };
        executionResult = {
          action: 'export_results',
          actionLabel: AGENT_APPROVAL_ACTION_LABELS.export_results,
          runId,
          fileName: data.fileName ?? null,
          format: data.format ?? format,
          contentType: data.contentType ?? null,
          rowCount: data.rowCount ?? outcome.rowCount,
          ...(data.content === undefined ? {} : { content: data.content }),
          ...(data.contentBase64 === undefined ? {} : { contentBase64: data.contentBase64 }),
          ...(data.sizeBytes === undefined ? {} : { sizeBytes: data.sizeBytes }),
          executedAt,
        };
        await deps.toolCallRepo.append({
          callId: deps.ids.next('AGTC'),
          sessionId: input.sessionId,
          messageId: approval.messageId,
          orgId: input.orgId,
          userId: input.userId,
          toolName: 'export_results',
          toolKind: 'write',
          paramsJson: fitJson({ runId, format }, 2000),
          resultSummary: `已生成计划结果导出 ${data.fileName ?? ''}（${String(data.rowCount ?? outcome.rowCount)} 条）`,
          resultRef: data.fileName ?? runId,
          resultJson: fitJson(
            {
              fileName: data.fileName,
              format,
              rowCount: data.rowCount,
              contentType: data.contentType,
              sizeBytes: data.sizeBytes,
            },
            4000,
          ),
          status: 'success',
          durationMs: 0,
          errorMessage: null,
          createdAt: executedAt,
        });
      } else if (approval.action === 'export_shortage_list') {
        const runId = String(params.runId ?? '');
        const format = params.format === 'json' ? 'json' : params.format === 'csv' ? 'csv' : 'xlsx';
        const rows = await buildShortageListRows(deps.runDeps, input.orgId, runId);
        const artifact = buildShortageArtifact({ runId, format, rows, nowIso: deps.clock.now().toISOString() });
        executionResult = {
          action: 'export_shortage_list',
          actionLabel: AGENT_APPROVAL_ACTION_LABELS.export_shortage_list,
          ...artifact,
          executedAt,
        };
        await deps.toolCallRepo.append({
          callId: deps.ids.next('AGTC'),
          sessionId: input.sessionId,
          messageId: approval.messageId,
          orgId: input.orgId,
          userId: input.userId,
          toolName: 'export_shortage_list',
          toolKind: 'write',
          paramsJson: fitJson({ runId, format }, 2000),
          resultSummary: `已生成缺料清单 ${artifact.fileName}（${artifact.rowCount} 条缺口物料）`,
          resultRef: artifact.fileName,
          resultJson: fitJson(
            {
              fileName: artifact.fileName,
              format,
              rowCount: artifact.rowCount,
              contentType: artifact.contentType,
              sizeBytes: artifact.sizeBytes,
            },
            4000,
          ),
          status: 'success',
          durationMs: 0,
          errorMessage: null,
          createdAt: executedAt,
        });
      } else if (actionMeta.planAction !== null) {
        const planId = String(params.planId ?? '');
        const result = await executePlanAction(
          {
            planRepo: deps.runDeps.planRepo,
            auditRepo: deps.runDeps.auditRepo,
            unitOfWork: deps.runDeps.unitOfWork,
            ids: deps.ids,
            clock: deps.clock,
            ...(deps.dischargeRepo === undefined ? {} : { dischargeRepo: deps.dischargeRepo }),
            ...(deps.erpOutboundRepo === undefined ? {} : { erpOutboundRepo: deps.erpOutboundRepo }),
          },
          {
            orgId: input.orgId,
            planId,
            action: actionMeta.planAction,
            operator: input.operator,
            reason: typeof params.reason === 'string' ? params.reason : null,
            ...(params.changes !== null && typeof params.changes === 'object' && !Array.isArray(params.changes)
              ? { changes: params.changes as Record<string, unknown> }
              : {}),
          },
        );
        const discharges = result.discharges ?? [];
        const erpOutbound = result.erpOutbound ?? [];
        executionResult = {
          action: approval.action,
          actionLabel: AGENT_APPROVAL_ACTION_LABELS[approval.action],
          planAction: result.action,
          planActionLabel: result.actionLabel,
          planId: result.planId,
          from: result.from,
          to: result.to,
          order: planOrderSummary(result.order),
          ...(result.revision === undefined ? {} : { revision: planOrderSummary(result.revision) }),
          ...(result.change === undefined ? {} : { change: result.change }),
          ...(discharges.length === 0
            ? {}
            : {
                dischargeCount: discharges.length,
                discharges: discharges.map((row) => ({
                  dischargeId: row.dischargeId,
                  dischargeType: row.dischargeType,
                  splitNo: row.splitNo,
                  materialId: row.materialId,
                  qty: row.qty,
                  supplierId: row.supplierId,
                  status: row.status,
                })),
              }),
          ...(erpOutbound.length === 0
            ? {}
            : {
                erpOutboundCount: erpOutbound.length,
                erpOutbound: erpOutbound.map((row) => ({
                  recordId: row.recordId,
                  sourceType: row.sourceType,
                  sourceId: row.sourceId,
                  materialId: row.materialId,
                  qty: row.qty,
                  erpObject: row.erpObject,
                  status: row.status,
                })),
              }),
          warnings: result.warnings,
          executedAt,
        };
        await deps.toolCallRepo.append({
          callId: deps.ids.next('AGTC'),
          sessionId: input.sessionId,
          messageId: approval.messageId,
          orgId: input.orgId,
          userId: input.userId,
          toolName: approval.toolName,
          toolKind: 'write',
          paramsJson: fitJson(params, 2000),
          resultSummary: `计划行 ${planId}：${result.actionLabel}完成（${result.from} → ${result.to}）${
            discharges.length > 0 ? `；生成 ${String(discharges.length)} 条下推建议` : ''
          }${result.revision === undefined ? '' : `；新版本 ${result.revision.planId}`}`,
          resultRef: result.revision?.planId ?? planId,
          resultJson: fitJson(
            {
              planId,
              planAction: result.action,
              from: result.from,
              to: result.to,
              revisionPlanId: result.revision?.planId ?? null,
              dischargeCount: discharges.length,
              erpOutboundCount: erpOutbound.length,
              warnings: result.warnings,
            },
            4000,
          ),
          status: 'success',
          durationMs: 0,
          errorMessage: null,
          createdAt: executedAt,
        });
      } else {
        throw new HttpError(400, 'UNKNOWN_ACTION', '不支持的审批动作。');
      }

      await deps.approvalRepo.updateExecution({
        ...scoped,
        status: 'approved',
        executionResultJson: fitJson(executionResult, 60000),
        errorMessage: null,
        updatedAt: executedAt,
      });

      if (deps.audit !== null) {
        await appendAudit(deps.audit, {
          orgId: input.orgId,
          operator: input.operator,
          objectType: 'agent-approval-approved',
          objectId: approval.approvalId,
          beforeValue: {
            approvalId: approval.approvalId,
            action: approval.action,
            actionLabel: AGENT_APPROVAL_ACTION_LABELS[approval.action],
            tool: approval.toolName,
            status: 'pending',
            params,
          },
          afterValue: {
            approvalId: approval.approvalId,
            action: approval.action,
            actionLabel: AGENT_APPROVAL_ACTION_LABELS[approval.action],
            tool: approval.toolName,
            status: 'approved',
            result: auditSummaryOf(approval.action, executionResult),
          },
          occurredAt: executedAt,
        });
      }
      await deps.sessionRepo.touch(input.orgId, input.userId, input.sessionId, executedAt);
    });
  } catch (error) {
    const message = businessMessageOf(error);
    await deps.approvalRepo.updateExecution({
      ...scoped,
      status: 'failed',
      executionResultJson: null,
      errorMessage: message.slice(0, 1000),
      updatedAt: deps.clock.now().toISOString(),
    });
    await deps.sessionRepo.touch(input.orgId, input.userId, input.sessionId, deps.clock.now().toISOString());
    throw mapExecutionError(error, approval.approvalId, message);
  } finally {
    inFlightApprovals.delete(approval.approvalId);
    releaseInFlight();
  }

  const updated = await deps.approvalRepo.findById(scoped.orgId, scoped.userId, scoped.sessionId, scoped.approvalId);
  return {
    approval:
      updated ?? {
        ...approval,
        status: 'approved',
        decisionBy: input.operator,
        decidedAt: nowIso,
        decisionReason: reason,
        decisionIdempotencyKey: input.idempotencyKey,
        executionResultJson: fitJson(executionResult, 60000),
        updatedAt: nowIso,
      },
    executionResult,
    idempotent: false,
  };
}
