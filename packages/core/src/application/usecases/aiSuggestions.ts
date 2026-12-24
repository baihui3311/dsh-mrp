/**
 * AI 建议用例编排 —— M3（docs/96）。
 *
 * 接入层只做 HTTP / 鉴权 / 功能位与权限判定；规则生成、幂等落库、状态流转与
 * 进入计划确认流程的事务边界全部收在本文件（四层边界：core 不认数据库）。
 *
 * 三条硬口径：
 *  1. **生成幂等**：同一 (orgId, runId, suggestionKey) 只落一行；已驳回的建议保持驳回
 *     （终态），重复生成跳过、不复活；
 *  2. **浅采纳**：只记 `adopt_status = adopted` + `adoption_mode = shallow` + 处置人/时间/原因，
 *     不触发任何计划动作、不创建采购订单；
 *  3. **进入确认流程**：仅企业版 `plan-execution`（功能位判定在接入层 handler），
 *     读取关联计划，在**同一事务**内把计划订单按既有生命周期 `submit`（建议 → 待审核）
 *     并写建议处置留痕与审计；**不直接创建采购订单**。
 */
import { DomainError } from '../../domain/errors/codes';
import {
  PARAMETER_ADJUST_LOT_SIZING_RULE,
  assertAiSuggestionDispositionAllowed,
  generateAiSuggestionDrafts,
  type AiSuggestionType,
} from '../../domain/ai/suggestions';
import {
  changedRunParameterFields,
  nextParameterVersion,
  parseRunParameters,
  type RunParameterChange,
} from '../../domain/plan/runParameters';
import { PLAN_ORDER_ACTION_LABELS } from '../../domain/plan/planOrderStatus';
import { assertPlanOrderTransition } from '../../domain/plan/planOrderStatus';
import { lifecycleOf } from './planLifecycle';
import type {
  AiSuggestionEvidenceRecord,
  AiSuggestionRecord,
  AiSuggestionRepo,
  AuditRepo,
  DemandRepo,
  IdGenerator,
  MaterialRepo,
  PlanOrderRecord,
  PlanRepo,
  RunParametersRepo,
  RunRepo,
  UnitOfWork,
} from '../ports/repositories';

export interface AiSuggestionUsecaseDeps {
  readonly aiSuggestionRepo: AiSuggestionRepo;
  readonly materialRepo: MaterialRepo;
  readonly demandRepo?: DemandRepo;
  /** 采纳参数调整类建议时写入组织运算参数（save-parameters 权限位门禁在接入层） */
  readonly paramsRepo: RunParametersRepo;
  readonly planRepo: PlanRepo;
  readonly runRepo: RunRepo;
  readonly auditRepo: AuditRepo;
  readonly unitOfWork: UnitOfWork;
  readonly ids: IdGenerator;
  readonly clock: { now(): Date };
}

export interface GenerateAiSuggestionsInput {
  readonly orgId: string;
  readonly runId: string;
  readonly operator: string;
}

export interface GenerateAiSuggestionsResult {
  readonly runId: string;
  readonly orgId: string;
  readonly created: number;
  readonly skipped: number;
  readonly total: number;
  readonly suggestions: readonly AiSuggestionRecord[];
}

export interface SuggestActionInput {
  readonly orgId: string;
  readonly suggestionId: string;
  readonly operator: string;
  readonly reason?: string | null;
}

export interface AiSuggestionMutationResult {
  readonly suggestion: AiSuggestionRecord;
  readonly evidence: readonly AiSuggestionEvidenceRecord[];
}

export interface EnterConfirmFlowResult extends AiSuggestionMutationResult {
  readonly plan: PlanOrderRecord;
  readonly planAction: {
    readonly action: 'submit';
    readonly label: string;
    readonly from: string;
    readonly to: string;
  };
}

export interface AdoptParameterAdjustResult extends AiSuggestionMutationResult {
  readonly parameterChange: {
    readonly parameterVersionBefore: string;
    readonly parameterVersionAfter: string;
    readonly lotSizingRule: string;
    readonly changes: readonly RunParameterChange[];
    readonly planTouched: false;
  };
}

function normalizeReason(reason: string | null | undefined): string | null {
  if (reason === undefined || reason === null) return null;
  const trimmed = String(reason).trim();
  return trimmed === '' ? null : trimmed.slice(0, 512);
}

async function requireSuggestion(
  deps: AiSuggestionUsecaseDeps,
  orgId: string,
  suggestionId: string,
): Promise<AiSuggestionRecord> {
  const suggestion = await deps.aiSuggestionRepo.findById(orgId, suggestionId);
  if (suggestion === null) {
    throw new DomainError('NOT_FOUND', `AI 建议 ${suggestionId} 不存在。`, { suggestionId });
  }
  return suggestion;
}

async function loadSuggestionResult(
  deps: AiSuggestionUsecaseDeps,
  orgId: string,
  suggestionId: string,
): Promise<AiSuggestionMutationResult> {
  const suggestion = await requireSuggestion(deps, orgId, suggestionId);
  const evidence = await deps.aiSuggestionRepo.listEvidence(suggestionId);
  return { suggestion, evidence };
}

/* ───────────── 生成（按快照，幂等） ───────────── */

export async function generateAiSuggestions(
  deps: AiSuggestionUsecaseDeps,
  input: GenerateAiSuggestionsInput,
): Promise<GenerateAiSuggestionsResult> {
  const run = await deps.runRepo.findById(input.runId);
  if (run === null || run.orgId !== input.orgId) {
    throw new DomainError('NOT_FOUND', `运算 ${input.runId} 不存在（或不属于当前组织）。`, {
      runId: input.runId,
      orgId: input.orgId,
    });
  }

  const [plans, materials, kitting, issues] = await Promise.all([
    deps.planRepo.listOrders(input.runId),
    deps.materialRepo.listByOrg(input.orgId),
    deps.planRepo.listKitting(input.runId),
    deps.planRepo.listIssues(input.runId),
  ]);
  const offsetDetailCount =
    deps.demandRepo === undefined
      ? 0
      : (await deps.demandRepo.listOffsetDetails(input.orgId)).filter((detail) => detail.runId === input.runId).length;

  const sourceGroups = await Promise.all(
    plans.map(async (plan) => ({ plan, sources: await deps.planRepo.listSources(plan.planId) })),
  );
  const sources = sourceGroups.flatMap((group) => group.sources);

  const drafts = generateAiSuggestionDrafts({
    orgId: input.orgId,
    runId: input.runId,
    snapshotDate: run.snapshotDate,
    plans,
    materials,
    kitting,
    issues,
    sources,
    offsetDetailCount,
  });

  const nowIso = deps.clock.now().toISOString();
  let created = 0;
  let skipped = 0;

  await deps.unitOfWork.transaction(async () => {
    for (const draft of drafts) {
      const suggestion: AiSuggestionRecord = {
        suggestionId: deps.ids.next('AIS'),
        suggestionKey: draft.suggestionKey,
        orgId: draft.orgId,
        runId: draft.runId,
        suggestionType: draft.suggestionType,
        priority: draft.priority,
        materialId: draft.materialId,
        materialCode: draft.materialCode,
        materialName: draft.materialName,
        suggestedQty: draft.suggestedQty,
        suggestedOrderDate: draft.suggestedOrderDate,
        sourceDocNo: draft.sourceDocNo,
        calculationProcess: draft.calculationProcess,
        evidenceText: draft.evidenceText,
        adoptStatus: 'pending',
        linkedPlanId: draft.linkedPlanId,
        adoptionMode: null,
        dispositionBy: null,
        dispositionAt: null,
        dispositionReason: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const inserted = await deps.aiSuggestionRepo.insert(suggestion);
      if (!inserted) {
        // 已存在（含已驳回 = 终态）：跳过，不覆盖、不复活
        skipped += 1;
        continue;
      }
      const evidence: AiSuggestionEvidenceRecord[] = draft.evidence.map((item, index) => ({
        evidenceId: deps.ids.next('AIEV'),
        suggestionId: suggestion.suggestionId,
        orgId: input.orgId,
        runId: input.runId,
        sequence: index + 1,
        evidenceType: item.evidenceType,
        title: item.title,
        content: item.content,
        sourceRef: item.sourceRef,
        createdAt: nowIso,
      }));
      await deps.aiSuggestionRepo.appendEvidence(evidence);
      created += 1;
    }

    await deps.auditRepo.append({
      auditId: deps.ids.next('AUD'),
      orgId: input.orgId,
      operator: input.operator,
      objectType: 'ai-suggestion-generate',
      objectId: input.runId,
      beforeValue: null,
      afterValue: JSON.stringify({ created, skipped, total: created + skipped }),
      occurredAt: nowIso,
    });
  });

  const suggestions = await deps.aiSuggestionRepo.list(input.orgId, { runId: input.runId });
  return {
    runId: input.runId,
    orgId: input.orgId,
    created,
    skipped,
    total: suggestions.length,
    suggestions,
  };
}

/* ───────────── 浅采纳（两版可用，只记状态与留痕） ───────────── */

export async function adoptAiSuggestionShallow(
  deps: AiSuggestionUsecaseDeps,
  input: SuggestActionInput,
): Promise<AiSuggestionMutationResult> {
  const suggestion = await requireSuggestion(deps, input.orgId, input.suggestionId);
  assertAiSuggestionDispositionAllowed(suggestion, 'adopt');
  if (suggestion.suggestionType === 'parameter-adjust') {
    throw new DomainError(
      'VALIDATION_FAILED',
      `建议 ${input.suggestionId} 属参数调整类：采纳 = 写入运算参数，不能只做浅标记。`,
      { suggestionId: input.suggestionId, suggestionType: suggestion.suggestionType },
    );
  }
  const at = deps.clock.now().toISOString();
  const reason = normalizeReason(input.reason);

  await deps.unitOfWork.transaction(async () => {
    const changed = await deps.aiSuggestionRepo.updateDisposition(input.orgId, input.suggestionId, {
      adoptStatus: 'adopted',
      adoptionMode: 'shallow',
      dispositionBy: input.operator,
      dispositionAt: at,
      dispositionReason: reason,
    });
    if (changed === 0) {
      throw new DomainError('CONFLICT', `建议 ${input.suggestionId} 状态已变化，浅采纳未生效（已回滚）。`, {
        suggestionId: input.suggestionId,
      });
    }
    await deps.auditRepo.append({
      auditId: deps.ids.next('AUD'),
      orgId: input.orgId,
      operator: input.operator,
      objectType: 'ai-suggestion-adopt-shallow',
      objectId: input.suggestionId,
      beforeValue: JSON.stringify({ adoptStatus: suggestion.adoptStatus }),
      afterValue: JSON.stringify({
        adoptStatus: 'adopted',
        adoptionMode: 'shallow',
        reason,
        linkedPlanId: suggestion.linkedPlanId,
        planTouched: false,
      }),
      occurredAt: at,
    });
  });

  return loadSuggestionResult(deps, input.orgId, input.suggestionId);
}

/* ───────────── 参数调整类采纳（写运算参数 + 留痕；不进入计划确认流程） ───────────── */

/**
 * 参数调整类建议采纳口径（2026-12-16 产品大师确认，docs/96）：
 *  - 采纳 = 写运算参数（批量规则调整为「按需」lot-for-lot），生成新的参数版本；
 *  - 动作由 `save-parameters` 权限位门禁（接入层判定；两版 approver 与标准版首账号 solo 有）；
 *  - 只写 `run_parameter`（经 `paramsRepo.save`）+ 建议处置留痕 + 审计，
 *    **不触发计划状态流转、不进入计划确认流程**、不创建采购订单。
 */
export async function adoptAiSuggestionParameterAdjust(
  deps: AiSuggestionUsecaseDeps,
  input: SuggestActionInput,
): Promise<AdoptParameterAdjustResult> {
  const suggestion = await requireSuggestion(deps, input.orgId, input.suggestionId);
  assertAiSuggestionDispositionAllowed(suggestion, 'adopt');
  if (suggestion.suggestionType !== 'parameter-adjust') {
    throw new DomainError(
      'VALIDATION_FAILED',
      `建议 ${input.suggestionId} 不是参数调整类建议，不能执行写入运算参数动作。`,
      { suggestionId: input.suggestionId, suggestionType: suggestion.suggestionType },
    );
  }
  const at = deps.clock.now().toISOString();
  const reason = normalizeReason(input.reason);
  const current = await deps.paramsRepo.get(input.orgId);
  const rawBase = {
    orgId: input.orgId,
    horizonWeeks: current.horizonWeeks,
    planLevel: current.planLevel,
    lotSizingRule: current.lotSizingRule,
    substituteStrategy: current.substituteStrategy,
    includeScrap: current.includeScrap,
    calendarId: current.calendarId,
    parameterVersion: current.parameterVersion,
  };
  const currentParsed = parseRunParameters(rawBase);
  const currentValue = currentParsed.value;
  if (currentValue === null) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `当前运算参数不合规，无法采纳参数调整建议：${currentParsed.violations[0]?.message ?? '参数校验失败'}`,
      { issues: currentParsed.violations },
    );
  }
  const nextParsed = parseRunParameters({
    ...rawBase,
    lotSizingRule: PARAMETER_ADJUST_LOT_SIZING_RULE,
    parameterVersion: current.parameterVersion,
  });
  const nextValue = nextParsed.value;
  if (nextValue === null) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `参数调整目标值校验失败：${nextParsed.violations[0]?.message ?? '参数校验失败'}`,
      { issues: nextParsed.violations },
    );
  }
  const changes = changedRunParameterFields(currentValue, nextValue);
  if (changes.length === 0) {
    throw new DomainError(
      'CONFLICT',
      `当前运算参数的批量规则已是「按需」（${PARAMETER_ADJUST_LOT_SIZING_RULE}），无需再调整。`,
      {
        suggestionId: input.suggestionId,
        parameterVersion: current.parameterVersion,
        lotSizingRule: currentValue.lotSizingRule,
      },
    );
  }
  const parameterVersionAfter = nextParameterVersion(current.parameterVersion, changes, at);
  const next = { ...nextValue, parameterVersion: parameterVersionAfter };

  await deps.unitOfWork.transaction(async () => {
    await deps.paramsRepo.save(next);
    const changed = await deps.aiSuggestionRepo.updateDisposition(input.orgId, input.suggestionId, {
      adoptStatus: 'adopted',
      adoptionMode: 'parameter-write',
      dispositionBy: input.operator,
      dispositionAt: at,
      dispositionReason: reason,
    });
    if (changed === 0) {
      throw new DomainError('CONFLICT', `建议 ${input.suggestionId} 状态已变化，参数写入未生效（已回滚）。`, {
        suggestionId: input.suggestionId,
      });
    }
    await deps.auditRepo.append({
      auditId: deps.ids.next('AUD'),
      orgId: input.orgId,
      operator: input.operator,
      objectType: 'ai-suggestion-adopt-parameter',
      objectId: input.suggestionId,
      beforeValue: JSON.stringify({
        suggestionId: input.suggestionId,
        parameterVersion: current.parameterVersion,
        lotSizingRule: currentValue.lotSizingRule,
      }),
      afterValue: JSON.stringify({
        suggestionId: input.suggestionId,
        parameterVersion: parameterVersionAfter,
        lotSizingRule: next.lotSizingRule,
        changes,
        reason,
        planTouched: false,
      }),
      occurredAt: at,
    });
  });

  const result = await loadSuggestionResult(deps, input.orgId, input.suggestionId);
  return {
    ...result,
    parameterChange: {
      parameterVersionBefore: current.parameterVersion,
      parameterVersionAfter,
      lotSizingRule: next.lotSizingRule,
      changes,
      planTouched: false,
    },
  };
}

/* ───────────── 驳回（终态） ───────────── */

export async function rejectAiSuggestion(
  deps: AiSuggestionUsecaseDeps,
  input: SuggestActionInput,
): Promise<AiSuggestionMutationResult> {
  const suggestion = await requireSuggestion(deps, input.orgId, input.suggestionId);
  assertAiSuggestionDispositionAllowed(suggestion, 'reject');
  const at = deps.clock.now().toISOString();
  const reason = normalizeReason(input.reason);

  await deps.unitOfWork.transaction(async () => {
    const changed = await deps.aiSuggestionRepo.updateDisposition(input.orgId, input.suggestionId, {
      adoptStatus: 'rejected',
      adoptionMode: null,
      dispositionBy: input.operator,
      dispositionAt: at,
      dispositionReason: reason,
    });
    if (changed === 0) {
      throw new DomainError('CONFLICT', `建议 ${input.suggestionId} 状态已变化，驳回未生效（已回滚）。`, {
        suggestionId: input.suggestionId,
      });
    }
    await deps.auditRepo.append({
      auditId: deps.ids.next('AUD'),
      orgId: input.orgId,
      operator: input.operator,
      objectType: 'ai-suggestion-reject',
      objectId: input.suggestionId,
      beforeValue: JSON.stringify({ adoptStatus: suggestion.adoptStatus }),
      afterValue: JSON.stringify({ adoptStatus: 'rejected', reason }),
      occurredAt: at,
    });
  });

  return loadSuggestionResult(deps, input.orgId, input.suggestionId);
}

/* ───────────── 进入计划确认流程（企业版 plan-execution；事务内 submit → 待审核） ───────────── */

export async function enterAiSuggestionConfirmFlow(
  deps: AiSuggestionUsecaseDeps,
  input: SuggestActionInput,
): Promise<EnterConfirmFlowResult> {
  const suggestion = await requireSuggestion(deps, input.orgId, input.suggestionId);
  assertAiSuggestionDispositionAllowed(suggestion, 'enter-confirm');

  const supportedTypes: readonly AiSuggestionType[] = ['order', 'expedite'];
  if (!supportedTypes.includes(suggestion.suggestionType)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `建议类型 ${suggestion.suggestionType} 不支持进入计划确认流程（仅下单 / 催交可进入；参数调整走 save-parameters 权限位）。`,
      {
        suggestionId: suggestion.suggestionId,
        suggestionType: suggestion.suggestionType,
        supportedTypes,
      },
    );
  }
  if (suggestion.linkedPlanId === null) {
    throw new DomainError('VALIDATION_FAILED', `建议 ${suggestion.suggestionId} 未关联计划订单，无法进入确认流程。`, {
      suggestionId: suggestion.suggestionId,
    });
  }

  const plan = await deps.planRepo.findOrder(suggestion.linkedPlanId);
  if (plan === null || plan.orgId !== input.orgId) {
    throw new DomainError('NOT_FOUND', `关联计划订单 ${suggestion.linkedPlanId} 不存在（或不属于当前组织）。`, {
      suggestionId: suggestion.suggestionId,
      planId: suggestion.linkedPlanId,
    });
  }

  const from = lifecycleOf(plan);
  // 进入边判定唯一一份在领域状态机（PRD 6.1：建议 → 待审核 走 submit；不直接创建采购订单）
  const transition = assertPlanOrderTransition({
    planId: plan.planId,
    from,
    action: 'submit',
  });

  const at = deps.clock.now().toISOString();
  const reason = normalizeReason(input.reason);

  await deps.unitOfWork.transaction(async () => {
    // 计划状态流转走唯一实现（状态 + 版本递增 + plan-submit 审计，同事务）
    await deps.unitOfWork.changePlanStatus({
      planId: plan.planId,
      orgId: input.orgId,
      status: transition.to as PlanOrderRecord['status'],
      operator: input.operator,
      auditId: deps.ids.next('AUD'),
      objectType: 'plan-submit',
      occurredAt: at,
      beforeExtra: { sourceSuggestionId: input.suggestionId },
      afterExtra: {
        action: 'submit',
        sourceSuggestionId: input.suggestionId,
        ...(reason === null ? {} : { reason }),
      },
    });
    const changed = await deps.aiSuggestionRepo.updateDisposition(input.orgId, input.suggestionId, {
      adoptStatus: 'adopted',
      adoptionMode: 'confirm-flow',
      dispositionBy: input.operator,
      dispositionAt: at,
      dispositionReason: reason,
    });
    if (changed === 0) {
      throw new DomainError('CONFLICT', `建议 ${input.suggestionId} 状态已变化，进入确认流程未生效（已回滚）。`, {
        suggestionId: input.suggestionId,
      });
    }
    await deps.auditRepo.append({
      auditId: deps.ids.next('AUD'),
      orgId: input.orgId,
      operator: input.operator,
      objectType: 'ai-suggestion-enter-confirm',
      objectId: input.suggestionId,
      beforeValue: JSON.stringify({ adoptStatus: suggestion.adoptStatus, planStatus: plan.status }),
      afterValue: JSON.stringify({
        adoptStatus: 'adopted',
        adoptionMode: 'confirm-flow',
        planId: plan.planId,
        planStatus: transition.to,
        reason,
        createdPurchaseOrder: false,
      }),
      occurredAt: at,
    });
  });

  const result = await loadSuggestionResult(deps, input.orgId, input.suggestionId);
  const updatedPlan = await deps.planRepo.findOrder(plan.planId);
  if (updatedPlan === null) {
    throw new DomainError('NOT_FOUND', `关联计划订单 ${plan.planId} 在提交后读取不到。`, { planId: plan.planId });
  }
  return {
    suggestion: result.suggestion,
    evidence: result.evidence,
    plan: updatedPlan,
    planAction: {
      action: 'submit',
      label: PLAN_ORDER_ACTION_LABELS.submit,
      from,
      to: transition.to,
    },
  };
}
