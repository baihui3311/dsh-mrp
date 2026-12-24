/**
 * MRP-15 · AI 建议后端端点（docs/96；PRD `shared/mod_ai_mcp.md` 5.8.1）。
 *
 * 接入层只做路由 / 功能位 / 权限位 / 参数校验与响应序列化；
 * 规则引擎在 `@mrp/core` 的 `domain/ai/suggestions.ts`，用例与事务在
 * `application/usecases/aiSuggestions.ts`。
 *
 * 契约（供 MRP-15 屏接屏，详见 docs/96）：
 *  - `GET    /api/v1/ai/suggestions`              列表（分页 + runId/status/type/priority/materialId 筛选）
 *  - `GET    /api/v1/ai/suggestions/{id}`         详情 + 证据链
 *  - **不提供手动生成端点**：运算完成（`runMrp` 完成路径）自动按快照生成建议（同快照幂等、不复活已驳回）
 *  - `POST   /api/v1/ai/suggestions/{id}:adopt`   采纳：下单/催交 = 浅采纳（仅标记，两版可用）；
 *    参数调整类 = 写入运算参数（`save-parameters` 权限位门禁；不进入计划确认流程）
 *  - `POST   /api/v1/ai/suggestions/{id}:reject`  驳回（终态；原因选填）
 *  - `POST   /api/v1/ai/suggestions/{id}:enter-confirm` 下单/催交进入计划确认流程
 *    （企业版 `plan-execution`，事务内 submit → 待审核；不直接创建采购订单）
 *
 * 功能位：每个 handler 内 `requireFeatureForHandler(deps, 'ai-suggestion')`（读写都过）。
 * `ai-suggestion` / `mcp` **永不进 `MRP_LICENSE_RULES`**（功能位方案案 (c)：0 新增功能位）。
 */
import {
  AI_ADOPTION_MODES,
  AI_ADOPTION_MODE_LABELS,
  AI_SUGGESTION_PRIORITIES,
  AI_SUGGESTION_PRIORITY_LABELS,
  AI_SUGGESTION_STATUSES,
  AI_SUGGESTION_STATUS_LABELS,
  AI_SUGGESTION_TYPES,
  AI_SUGGESTION_TYPE_LABELS,
  assertAiSuggestionDispositionAllowed,
  adoptAiSuggestionParameterAdjust,
  adoptAiSuggestionShallow,
  enterAiSuggestionConfirmFlow,
  hasFeature,
  rejectAiSuggestion,
  userCan,
  type AiSuggestionEvidenceRecord,
  type AiSuggestionPriority,
  type AiSuggestionRecord,
  type AiSuggestionStatus,
  type AiSuggestionType,
  type AiSuggestionUsecaseDeps,
  type Permission,
  type User,
  type VerifyResult,
} from '@mrp/core';
import { HttpError, paginate, type RequestContext, type Router } from '../http/router';
import { requireFeatureForHandler, type FeatureGateDeps } from './featureGate';

export interface AiSuggestionRoutesDeps extends FeatureGateDeps {
  readonly usecase: AiSuggestionUsecaseDeps | null;
}

const REJECT_PERMISSION: Permission = 'write-demand';
const ENTER_CONFIRM_PERMISSION: Permission = 'trigger-run';
const PARAMETER_ADJUST_PERMISSION: Permission = 'save-parameters';
const ENTER_CONFIRM_FEATURE = 'plan-execution' as const;

function requireUsecase(deps: AiSuggestionRoutesDeps): AiSuggestionUsecaseDeps {
  if (deps.usecase === null) {
    throw new HttpError(501, 'NOT_IMPLEMENTED', 'AI 建议仓储未装配，无法处理该请求。');
  }
  return deps.usecase;
}

function requirePermission(user: User | null | undefined, permission: Permission, details: Record<string, unknown>, message: string): void {
  if (!user || !userCan(user, permission)) {
    throw new HttpError(403, 'FORBIDDEN', message, {
      ...details,
      requiredPermission: permission,
      role: user?.role ?? null,
    });
  }
}

function adoptPermissionOf(type: AiSuggestionType): Permission {
  return type === 'parameter-adjust' ? PARAMETER_ADJUST_PERMISSION : REJECT_PERMISSION;
}

function canAs(user: User | null | undefined, permission: Permission): boolean {
  return user !== null && user !== undefined && userCan(user, permission);
}

function serializeEvidence(evidence: readonly AiSuggestionEvidenceRecord[]) {
  return evidence.map((item) => ({
    evidenceId: item.evidenceId,
    sequence: item.sequence,
    evidenceType: item.evidenceType,
    title: item.title,
    content: item.content,
    sourceRef: item.sourceRef,
    createdAt: item.createdAt,
  }));
}

function serializeSuggestion(
  suggestion: AiSuggestionRecord,
  evidence: readonly AiSuggestionEvidenceRecord[],
  verify: VerifyResult,
  user: User | null | undefined,
) {
  const requiredAdoptPermission = adoptPermissionOf(suggestion.suggestionType);
  const planExecutionEntitled = hasFeature(verify, 'mrp', ENTER_CONFIRM_FEATURE);
  const typeSupportsConfirm = suggestion.suggestionType === 'order' || suggestion.suggestionType === 'expedite';
  const pending = suggestion.adoptStatus === 'pending';
  const canShallowAdopt = pending && canAs(user, requiredAdoptPermission);
  const canReject = pending && canAs(user, REJECT_PERMISSION);
  const canEnterConfirmFlow =
    pending && typeSupportsConfirm && suggestion.linkedPlanId !== null && planExecutionEntitled && canAs(user, ENTER_CONFIRM_PERMISSION);

  return {
    suggestionId: suggestion.suggestionId,
    suggestionKey: suggestion.suggestionKey,
    organizationId: suggestion.orgId,
    runId: suggestion.runId,
    type: suggestion.suggestionType,
    typeLabel: AI_SUGGESTION_TYPE_LABELS[suggestion.suggestionType],
    priority: suggestion.priority,
    priorityLabel: AI_SUGGESTION_PRIORITY_LABELS[suggestion.priority],
    materialId: suggestion.materialId,
    materialCode: suggestion.materialCode,
    materialName: suggestion.materialName,
    suggestedQty: suggestion.suggestedQty,
    suggestedOrderDate: suggestion.suggestedOrderDate,
    sourceDocNo: suggestion.sourceDocNo,
    calculationProcess: suggestion.calculationProcess,
    evidence: suggestion.evidenceText,
    status: suggestion.adoptStatus,
    adoptStatus: suggestion.adoptStatus,
    statusLabel: AI_SUGGESTION_STATUS_LABELS[suggestion.adoptStatus],
    linkedPlanId: suggestion.linkedPlanId,
    adoptionMode: suggestion.adoptionMode,
    adoptionModeLabel: suggestion.adoptionMode === null ? null : AI_ADOPTION_MODE_LABELS[suggestion.adoptionMode],
    dispositionBy: suggestion.dispositionBy,
    dispositionAt: suggestion.dispositionAt,
    dispositionReason: suggestion.dispositionReason,
    createdAt: suggestion.createdAt,
    updatedAt: suggestion.updatedAt,
    evidenceChain: serializeEvidence(evidence),
    availableActions: {
      canShallowAdopt,
      canReject,
      canEnterConfirmFlow,
      requiredAdoptPermission,
      requiredRejectPermission: REJECT_PERMISSION,
      requiredEnterConfirmPermission: ENTER_CONFIRM_PERMISSION,
      requiredEnterConfirmFeature: ENTER_CONFIRM_FEATURE,
      planExecutionEntitled,
      enterConfirmUnavailableReason: canEnterConfirmFlow
        ? null
        : !pending
          ? 'NOT_PENDING'
          : !typeSupportsConfirm || suggestion.linkedPlanId === null
            ? 'UNSUPPORTED_TYPE'
            : !planExecutionEntitled
              ? 'FEATURE_NOT_ENTITLED'
              : 'FORBIDDEN',
    },
  };
}

function meta() {
  return {
    feature: 'ai-suggestion',
    types: AI_SUGGESTION_TYPES,
    typeLabels: AI_SUGGESTION_TYPE_LABELS,
    statuses: AI_SUGGESTION_STATUSES,
    statusLabels: AI_SUGGESTION_STATUS_LABELS,
    priorities: AI_SUGGESTION_PRIORITIES,
    priorityLabels: AI_SUGGESTION_PRIORITY_LABELS,
    adoptionModes: AI_ADOPTION_MODES,
    adoptionModeLabels: AI_ADOPTION_MODE_LABELS,
    permissions: {
      reject: REJECT_PERMISSION,
      adoptDefault: REJECT_PERMISSION,
      adoptParameterAdjust: PARAMETER_ADJUST_PERMISSION,
      enterConfirmFlow: ENTER_CONFIRM_PERMISSION,
    },
    generation: {
      trigger: 'run-completed',
      manualEndpoint: null,
      note: '运算完成后由规则引擎按当前快照自动生成；同一快照幂等、不重复、不复活已驳回',
    },
    features: {
      aiSuggestion: 'ai-suggestion',
      enterConfirmFlow: ENTER_CONFIRM_FEATURE,
    },
  };
}

function readQueryEnum<T extends string>(
  query: URLSearchParams,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const raw = query.get(key);
  if (raw === null || raw === '') return undefined;
  if (!allowed.includes(raw as T)) {
    throw new HttpError(400, 'VALIDATION_FAILED', `查询参数 ${key} 非法（允许值：${allowed.join(' / ')}）。`, {
      field: key,
      allowed,
      received: raw,
    });
  }
  return raw as T;
}

function bodyReason(ctx: RequestContext): string | null {
  const body = (ctx.body ?? {}) as { reason?: unknown };
  if (body.reason === undefined || body.reason === null) return null;
  return String(body.reason);
}

export function registerAiSuggestionRoutes(router: Router, deps: AiSuggestionRoutesDeps): void {
  /* ───────────── 列表 ───────────── */
  router.get('/api/v1/ai/suggestions', async (ctx) => {
    const verify = await requireFeatureForHandler(deps, 'ai-suggestion');
    const usecase = requireUsecase(deps);
    const q = ctx.query;
    const status = readQueryEnum<AiSuggestionStatus>(q, 'status', AI_SUGGESTION_STATUSES);
    const type = readQueryEnum<AiSuggestionType>(q, 'type', AI_SUGGESTION_TYPES);
    const priority = readQueryEnum<AiSuggestionPriority>(q, 'priority', AI_SUGGESTION_PRIORITIES);
    const all = await usecase.aiSuggestionRepo.list(ctx.orgId, {
      ...(q.get('runId') === null || q.get('runId') === '' ? {} : { runId: q.get('runId')! }),
      ...(status === undefined ? {} : { status }),
      ...(type === undefined ? {} : { type }),
      ...(priority === undefined ? {} : { priority }),
      ...(q.get('materialId') === null || q.get('materialId') === '' ? {} : { materialId: q.get('materialId')! }),
      ...(q.get('materialCode') === null || q.get('materialCode') === '' ? {} : { materialCode: q.get('materialCode')! }),
    });
    const paged = paginate(all, q);
    const items = await Promise.all(
      paged.items.map(async (suggestion) => {
        const evidence = await usecase.aiSuggestionRepo.listEvidence(suggestion.suggestionId);
        return serializeSuggestion(suggestion, evidence, verify, ctx.user ?? null);
      }),
    );
    return { ...paged, items, meta: meta() };
  });

  /* ───────────── 详情 + 证据链 ───────────── */
  router.get('/api/v1/ai/suggestions/{id}', async (ctx) => {
    const verify = await requireFeatureForHandler(deps, 'ai-suggestion');
    const usecase = requireUsecase(deps);
    const suggestion = await usecase.aiSuggestionRepo.findById(ctx.orgId, ctx.params.id!);
    if (suggestion === null) {
      throw new HttpError(404, 'NOT_FOUND', `AI 建议 ${ctx.params.id!} 不存在。`, { suggestionId: ctx.params.id! });
    }
    const evidence = await usecase.aiSuggestionRepo.listEvidence(suggestion.suggestionId);
    return serializeSuggestion(suggestion, evidence, verify, ctx.user ?? null);
  });

  /* ───────────── 采纳：浅采纳（下单/催交） / 写入运算参数（参数调整） ───────────── */
  router.post('/api/v1/ai/suggestions/{id}:adopt', async (ctx) => {
    const verify = await requireFeatureForHandler(deps, 'ai-suggestion');
    const usecase = requireUsecase(deps);
    const suggestionId = ctx.params.id!;
    const suggestion = await usecase.aiSuggestionRepo.findById(ctx.orgId, suggestionId);
    if (suggestion === null) {
      throw new HttpError(404, 'NOT_FOUND', `AI 建议 ${suggestionId} 不存在。`, { suggestionId });
    }
    assertAiSuggestionDispositionAllowed(suggestion, 'adopt');
    const requiredPermission = adoptPermissionOf(suggestion.suggestionType);
    requirePermission(
      ctx.user ?? null,
      requiredPermission,
      { suggestionId, suggestionType: suggestion.suggestionType },
      suggestion.suggestionType === 'parameter-adjust'
        ? `参数调整类建议的采纳需要 ${requiredPermission} 权限（采纳 = 写入运算参数；PRD 6.3：参数保存归审批人）。`
        : `当前角色无 ${requiredPermission} 权限，无法采纳该建议。`,
    );
    if (suggestion.suggestionType === 'parameter-adjust') {
      const result = await adoptAiSuggestionParameterAdjust(usecase, {
        orgId: ctx.orgId,
        suggestionId,
        operator: ctx.operator,
        reason: bodyReason(ctx),
      });
      return {
        ...serializeSuggestion(result.suggestion, result.evidence, verify, ctx.user ?? null),
        parameterChange: result.parameterChange,
      };
    }
    const result = await adoptAiSuggestionShallow(usecase, {
      orgId: ctx.orgId,
      suggestionId,
      operator: ctx.operator,
      reason: bodyReason(ctx),
    });
    return serializeSuggestion(result.suggestion, result.evidence, verify, ctx.user ?? null);
  });

  /* ───────────── 驳回（终态） ───────────── */
  router.post('/api/v1/ai/suggestions/{id}:reject', async (ctx) => {
    const verify = await requireFeatureForHandler(deps, 'ai-suggestion');
    const usecase = requireUsecase(deps);
    requirePermission(ctx.user ?? null, REJECT_PERMISSION, {}, `当前角色无 ${REJECT_PERMISSION} 权限，无法驳回 AI 建议。`);
    const suggestionId = ctx.params.id!;
    const result = await rejectAiSuggestion(usecase, {
      orgId: ctx.orgId,
      suggestionId,
      operator: ctx.operator,
      reason: bodyReason(ctx),
    });
    return serializeSuggestion(result.suggestion, result.evidence, verify, ctx.user ?? null);
  });

  /* ───────────── 进入计划确认流程（企业版 plan-execution；事务内 submit） ───────────── */
  router.post('/api/v1/ai/suggestions/{id}:enter-confirm', async (ctx) => {
    await requireFeatureForHandler(deps, 'ai-suggestion');
    const verify = await requireFeatureForHandler(deps, ENTER_CONFIRM_FEATURE);
    const usecase = requireUsecase(deps);
    const suggestionId = ctx.params.id!;
    const suggestion = await usecase.aiSuggestionRepo.findById(ctx.orgId, suggestionId);
    if (suggestion === null) {
      throw new HttpError(404, 'NOT_FOUND', `AI 建议 ${suggestionId} 不存在。`, { suggestionId });
    }
    assertAiSuggestionDispositionAllowed(suggestion, 'enter-confirm');
    if (suggestion.suggestionType !== 'order' && suggestion.suggestionType !== 'expedite') {
      throw new HttpError(
        400,
        'VALIDATION_FAILED',
        `建议类型 ${suggestion.suggestionType} 不支持进入计划确认流程（仅下单 / 催交可进入；参数调整走 save-parameters 权限位）。`,
        {
          suggestionId,
          suggestionType: suggestion.suggestionType,
          supportedTypes: ['order', 'expedite'],
        },
      );
    }
    if (suggestion.linkedPlanId === null) {
      throw new HttpError(400, 'VALIDATION_FAILED', `建议 ${suggestionId} 未关联计划订单，无法进入确认流程。`, {
        suggestionId,
      });
    }
    requirePermission(
      ctx.user ?? null,
      ENTER_CONFIRM_PERMISSION,
      { suggestionId, suggestionType: suggestion.suggestionType, linkedPlanId: suggestion.linkedPlanId },
      `进入计划确认流程需要 ${ENTER_CONFIRM_PERMISSION} 权限（与计划订单提交确认同一权限位）。`,
    );
    const result = await enterAiSuggestionConfirmFlow(usecase, {
      orgId: ctx.orgId,
      suggestionId,
      operator: ctx.operator,
      reason: bodyReason(ctx),
    });
    return {
      suggestion: serializeSuggestion(result.suggestion, result.evidence, verify, ctx.user ?? null),
      plan: result.plan,
      planAction: result.planAction,
    };
  });
}
