/**
 * MRP-15 · AI 建议屏的契约类型、查询构造、展示口径与写操作执行器（docs/96 §3.2）。
 *
 * 产品口径（2026-12-16 定稿）：
 *  - 无手动「生成 AI 建议」入口：运算完成由规则引擎自动生成，同快照幂等、不复活已驳回；
 *  - 下单 / 催交：
 *      · 采纳（仅标记）→ `:adopt`（`adoptionMode='shallow'`，两版可用，需 `write-demand`）；
 *      · 进入计划确认流程 → `:enter-confirm`（仅下单/催交，需 `plan-execution` 功能位 + `trigger-run`）；
 *  - 参数调整：采纳并写入运算参数 → `:adopt`（`adoptionMode='parameter-write'`，需 `save-parameters`，
 *    两版一致、无 edition 分支；无权限不渲染按钮 + 页内角色说明）；
 *  - 驳回即终态、原因选填（`:reject`，`write-demand`）；
 *  - 替代料枚举与标签保留，历史数据只读展示。
 */
import { ApiError, createApiClient, type ApiClient } from '@mrp/api-client';
import { permissionLabel, type BadgeTone, type TagTone } from '@mrp/ui';

export const AI_SUGGESTIONS_PATH = '/api/v1/ai/suggestions';
export const AI_SUGGESTION_FEATURE = 'ai-suggestion';
export const PLAN_EXECUTION_FEATURE = 'plan-execution';
export const SAVE_PARAMETERS_PERMISSION = 'save-parameters';
export const WRITE_DEMAND_PERMISSION = 'write-demand';
export const TRIGGER_RUN_PERMISSION = 'trigger-run';

export const AI_SUGGESTION_SUBTITLE =
  '基于当前运算快照的净需求归因与处置建议；每条建议均可核对来源与计算过程。';
export const AI_GENERATION_NOTE =
  '运算完成后由规则引擎按当前快照自动生成；同一快照只生成一次，不重复、不恢复已驳回。';

export const SHALLOW_ADOPT_DESCRIPTION =
  '仅记录处置状态并留痕，不修改 / 确认计划订单，不创建采购订单。';
export const PARAMETER_ADOPT_DESCRIPTION =
  '将写入新的运算参数版本（批量规则改为按需），不进入计划确认流程。';
export const ENTER_CONFIRM_DESCRIPTION =
  '将把关联计划订单提交确认（建议 → 待审核），进入计划确认闭环；不会直接创建采购订单。';
export const REJECT_DESCRIPTION =
  '驳回后该建议作废且不可恢复，同一快照不会再次生成；下一快照重算按新数据评估。';

export type AiSuggestionType = 'order' | 'expedite' | 'substitute' | 'parameter-adjust';
export type AiSuggestionPriority = 'high' | 'medium' | 'low';
export type AiSuggestionStatus = 'pending' | 'adopted' | 'rejected';
export type AiAdoptionMode = 'shallow' | 'parameter-write' | 'confirm-flow';

export const AI_SUGGESTION_TYPES: readonly AiSuggestionType[] = [
  'order',
  'expedite',
  'substitute',
  'parameter-adjust',
];
export const AI_SUGGESTION_TYPE_LABELS: Readonly<Record<AiSuggestionType, string>> = {
  order: '下单',
  expedite: '催交',
  substitute: '替代料',
  'parameter-adjust': '参数调整',
};
export const AI_SUGGESTION_PRIORITIES: readonly AiSuggestionPriority[] = ['high', 'medium', 'low'];
export const AI_SUGGESTION_PRIORITY_LABELS: Readonly<Record<AiSuggestionPriority, string>> = {
  high: '高',
  medium: '中',
  low: '低',
};
export const AI_SUGGESTION_STATUSES: readonly AiSuggestionStatus[] = ['pending', 'adopted', 'rejected'];
export const AI_SUGGESTION_STATUS_LABELS: Readonly<Record<AiSuggestionStatus, string>> = {
  pending: '待处理',
  adopted: '已采纳',
  rejected: '已驳回',
};

export const EVIDENCE_TYPE_LABELS: Readonly<Record<string, string>> = {
  'source-document': '来源单据',
  calculation: '计算过程',
  schedule: '周期与倒排',
  issue: '问题诊断',
  kitting: '齐套缺口',
  parameter: '物料参数',
  priority: '优先级依据',
};

export interface AiEvidenceItem {
  readonly evidenceId: string;
  readonly sequence: number;
  readonly evidenceType: string;
  readonly title: string;
  readonly content: string;
  readonly sourceRef: string | null;
  readonly createdAt?: string;
}

export type EnterConfirmUnavailableReason =
  | 'NOT_PENDING'
  | 'UNSUPPORTED_TYPE'
  | 'FEATURE_NOT_ENTITLED'
  | 'FORBIDDEN'
  | null;

export interface AiAvailableActions {
  readonly canShallowAdopt: boolean;
  readonly canReject: boolean;
  readonly canEnterConfirmFlow: boolean;
  readonly requiredAdoptPermission: string;
  readonly requiredRejectPermission: string;
  readonly requiredEnterConfirmPermission: string;
  readonly requiredEnterConfirmFeature?: string;
  readonly planExecutionEntitled: boolean;
  readonly enterConfirmUnavailableReason: EnterConfirmUnavailableReason;
}

export interface AiParameterFieldChange {
  readonly field: string;
  readonly label: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface AiParameterChange {
  readonly parameterVersionBefore: string;
  readonly parameterVersionAfter: string;
  readonly lotSizingRule: string;
  readonly changes: readonly AiParameterFieldChange[];
  readonly planTouched: false;
}

export interface AiSuggestion {
  readonly suggestionId: string;
  readonly suggestionKey?: string;
  readonly organizationId?: string;
  readonly runId: string;
  readonly type: AiSuggestionType;
  readonly typeLabel: string;
  readonly priority: AiSuggestionPriority;
  readonly priorityLabel: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly materialName: string;
  readonly suggestedQty: number | null;
  readonly suggestedOrderDate: string | null;
  readonly sourceDocNo: string;
  readonly calculationProcess: string;
  readonly evidence: string;
  readonly status?: AiSuggestionStatus;
  readonly adoptStatus: AiSuggestionStatus;
  readonly statusLabel: string;
  readonly linkedPlanId: string | null;
  readonly adoptionMode: AiAdoptionMode | null;
  readonly adoptionModeLabel: string | null;
  readonly dispositionBy: string | null;
  readonly dispositionAt: string | null;
  readonly dispositionReason: string | null;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly evidenceChain: readonly AiEvidenceItem[];
  readonly availableActions: AiAvailableActions;
  readonly parameterChange?: AiParameterChange;
}

export interface AiSuggestionMeta {
  readonly feature: string;
  readonly types: readonly AiSuggestionType[];
  readonly typeLabels: Record<string, string>;
  readonly statuses: readonly AiSuggestionStatus[];
  readonly statusLabels: Record<string, string>;
  readonly priorities: readonly AiSuggestionPriority[];
  readonly priorityLabels: Record<string, string>;
  readonly adoptionModes?: readonly AiAdoptionMode[];
  readonly adoptionModeLabels?: Record<string, string>;
  readonly permissions?: {
    readonly reject: string;
    readonly adoptDefault: string;
    readonly adoptParameterAdjust: string;
    readonly enterConfirmFlow: string;
  };
  readonly features?: { readonly aiSuggestion: string; readonly enterConfirmFlow: string };
  readonly generation?: {
    readonly trigger: string;
    readonly manualEndpoint: string | null;
    readonly note: string;
  };
}

export interface AiSuggestionListResponse {
  readonly items: readonly AiSuggestion[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly meta?: AiSuggestionMeta;
}

export interface EnterConfirmResponse {
  readonly suggestion: AiSuggestion;
  readonly plan: { readonly planId: string; readonly status?: string };
  readonly planAction: {
    readonly action: string;
    readonly label: string;
    readonly from: string;
    readonly to: string;
  };
}

export interface AiSuggestionFilters {
  readonly type: AiSuggestionType | '';
  readonly priority: AiSuggestionPriority | '';
  readonly status: AiSuggestionStatus | '';
}

export const DEFAULT_AI_FILTERS: AiSuggestionFilters = { type: '', priority: '', status: 'pending' };

export interface AiSuggestionQuery {
  readonly filters: AiSuggestionFilters;
  readonly runId?: string;
  readonly page: number;
  readonly pageSize: number;
}

export interface AiSuggestionsApi {
  list(query: AiSuggestionQuery): Promise<AiSuggestionListResponse>;
  get(id: string): Promise<AiSuggestion>;
  adopt(id: string, body?: { reason?: string }): Promise<AiSuggestion>;
  reject(id: string, body?: { reason?: string }): Promise<AiSuggestion>;
  enterConfirm(id: string, body?: { reason?: string }): Promise<EnterConfirmResponse>;
}

export function buildSuggestionsPath(query: AiSuggestionQuery): string {
  const params = new URLSearchParams();
  if (query.runId) params.set('runId', query.runId);
  if (query.filters.type !== '') params.set('type', query.filters.type);
  if (query.filters.priority !== '') params.set('priority', query.filters.priority);
  if (query.filters.status !== '') params.set('status', query.filters.status);
  params.set('page', String(query.page));
  params.set('pageSize', String(query.pageSize));
  return `${AI_SUGGESTIONS_PATH}?${params.toString()}`;
}

export function createAiSuggestionsApi(client: ApiClient = createApiClient()): AiSuggestionsApi {
  const idPath = (id: string) => `${AI_SUGGESTIONS_PATH}/${encodeURIComponent(id)}`;
  return {
    list: (query) => client.request<AiSuggestionListResponse>(buildSuggestionsPath(query)),
    get: (id) => client.request<AiSuggestion>(idPath(id)),
    adopt: (id, body = {}) =>
      client.request<AiSuggestion>(`${idPath(id)}:adopt`, { method: 'POST', body }),
    reject: (id, body = {}) =>
      client.request<AiSuggestion>(`${idPath(id)}:reject`, { method: 'POST', body }),
    enterConfirm: (id, body = {}) =>
      client.request<EnterConfirmResponse>(`${idPath(id)}:enter-confirm`, { method: 'POST', body }),
  };
}

/* ───────────── 展示口径（纯函数） ───────────── */

/** 优先级 Badge 语义：高 danger / 中 warning / 低 neutral */
export const PRIORITY_BADGE_TONE: Readonly<Record<AiSuggestionPriority, BadgeTone>> = {
  high: 'danger',
  medium: 'warning',
  low: 'neutral',
};

/** 状态 Badge 语义：待处理 warning / 已采纳 success / 已驳回 neutral */
export const STATUS_BADGE_TONE: Readonly<Record<AiSuggestionStatus, BadgeTone>> = {
  pending: 'warning',
  adopted: 'success',
  rejected: 'neutral',
};

/** vendor `DataTable` `tagTones`：经 `overrides.css` 映射到 `--aui-danger/warning/success/muted` */
export const AI_TAG_TONES: Record<string, TagTone> = {
  高: 'pink',
  中: 'amber',
  低: 'gray',
  下单: 'blue',
  催交: 'amber',
  替代料: 'violet',
  参数调整: 'blue',
  待处理: 'amber',
  已驳回: 'gray',
};

export function suggestionStatusText(item: AiSuggestion): string {
  if (item.adoptStatus === 'adopted' && item.adoptionModeLabel) {
    return `${item.statusLabel} · ${item.adoptionModeLabel}`;
  }
  return item.statusLabel;
}

export function aiTagTonesFor(items: readonly AiSuggestion[]): Record<string, TagTone> {
  const tones: Record<string, TagTone> = { ...AI_TAG_TONES };
  for (const item of items) {
    if (item.adoptStatus === 'adopted') tones[suggestionStatusText(item)] = 'green';
  }
  return tones;
}

const qtyFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 4 });

export function formatSuggestionQty(qty: number | null | undefined): string {
  return typeof qty === 'number' && Number.isFinite(qty) ? qtyFormatter.format(qty) : '—';
}

export function suggestionSummary(item: AiSuggestion): string {
  if (item.type === 'parameter-adjust') return '调整批量规则';
  if (item.type === 'substitute' && item.suggestedQty === null) return '替代料建议（只读）';
  return `建议量 ${formatSuggestionQty(item.suggestedQty)} · 最晚下单日 ${item.suggestedOrderDate ?? '—'}`;
}

/** 是否偏离默认筛选（默认 = 待处理、全部类型、全部优先级） */
export function hasCustomAiFilters(filters: AiSuggestionFilters): boolean {
  return (
    filters.type !== '' ||
    filters.priority !== '' ||
    filters.status !== DEFAULT_AI_FILTERS.status
  );
}

export function roleHasPermission(
  permissions: readonly string[] | undefined,
  required: string,
): boolean {
  if (permissions === undefined) return true;
  return permissions.includes(required);
}

export type SuggestionActionKind = 'adopt' | 'enter-confirm' | 'reject';

export interface SuggestionActionAvailability {
  readonly visible: boolean;
  readonly gatedByEdition: boolean;
  readonly disabled: boolean;
  readonly roleHint: string | null;
}

/**
 * 单个动作的两类门禁判定（严格分离）：
 *  - 角色无权限 → `visible: false` + `roleHint`（不渲染按钮）；
 *  - 版本缺 `plan-execution` → `visible: true, gatedByEdition: true`（置灰 + 「企业版」标签，点击零请求）；
 *  - 许可只读 / 未关联计划 → `disabled: true`。
 */
export function suggestionActionAvailability(input: {
  readonly item: AiSuggestion;
  readonly kind: SuggestionActionKind;
  readonly permissions?: readonly string[];
  readonly hasPlanExecution?: boolean;
  readonly readOnly: boolean;
  readonly busy: boolean;
}): SuggestionActionAvailability {
  const { item, kind, permissions, hasPlanExecution, readOnly, busy } = input;
  const actions = item.availableActions;
  const pending = item.adoptStatus === 'pending';

  if (!pending) {
    return { visible: false, gatedByEdition: false, disabled: true, roleHint: null };
  }

  if (kind === 'adopt') {
    if (item.type === 'substitute') {
      return { visible: false, gatedByEdition: false, disabled: true, roleHint: null };
    }
    const required = actions.requiredAdoptPermission || WRITE_DEMAND_PERMISSION;
    if (!actions.canShallowAdopt || !roleHasPermission(permissions, required)) {
      return {
        visible: false,
        gatedByEdition: false,
        disabled: true,
        roleHint: `当前账号没有${permissionLabel(required)}权限；请联系管理员为你的角色开通，该入口不显示。`,
      };
    }
    return { visible: true, gatedByEdition: false, disabled: readOnly || busy, roleHint: null };
  }

  if (kind === 'enter-confirm') {
    if (item.type !== 'order' && item.type !== 'expedite') {
      return { visible: false, gatedByEdition: false, disabled: true, roleHint: null };
    }
    const required = actions.requiredEnterConfirmPermission || TRIGGER_RUN_PERMISSION;
    const reason = actions.enterConfirmUnavailableReason;
    const lacksRole =
      reason === 'FORBIDDEN' ||
      (permissions !== undefined && !permissions.includes(required));
    if (lacksRole) {
      return {
        visible: false,
        gatedByEdition: false,
        disabled: true,
        roleHint: `当前账号没有${permissionLabel(required)}权限；请联系管理员为你的角色开通，该入口不显示。`,
      };
    }
    const entitled = hasPlanExecution ?? actions.planExecutionEntitled;
    if (!entitled) {
      return {
        visible: true,
        gatedByEdition: true,
        disabled: true,
        roleHint: null,
      };
    }
    const noPlan = reason === 'UNSUPPORTED_TYPE' || item.linkedPlanId === null;
    return {
      visible: true,
      gatedByEdition: false,
      disabled: readOnly || busy || noPlan || !actions.canEnterConfirmFlow,
      roleHint: null,
    };
  }

  const requiredReject = actions.requiredRejectPermission || WRITE_DEMAND_PERMISSION;
  if (!actions.canReject || !roleHasPermission(permissions, requiredReject)) {
    return {
      visible: false,
      gatedByEdition: false,
      disabled: true,
      roleHint: `当前账号没有${permissionLabel(requiredReject)}权限；请联系管理员为你的角色开通，该入口不显示。`,
    };
  }
  return { visible: true, gatedByEdition: false, disabled: readOnly || busy, roleHint: null };
}

/** 参数调整无 `save-parameters` 时的页内角色说明（两版一致，无 edition 分支） */
export function parameterAdjustRoleHint(item: AiSuggestion): string | null {
  if (item.type !== 'parameter-adjust' || item.adoptStatus !== 'pending') return null;
  if (item.availableActions.canShallowAdopt) return null;
  const required = item.availableActions.requiredAdoptPermission || SAVE_PARAMETERS_PERMISSION;
  return `当前账号没有${permissionLabel(required)}权限；请联系管理员为你的角色开通，该入口不显示。`;
}

/* ───────────── 写操作执行器（容器与测试共用同一实现） ───────────── */

function optionalReasonBody(reason: string): { reason?: string } {
  const trimmed = reason.trim();
  return trimmed === '' ? {} : { reason: trimmed };
}

function assertWritableAction(allowed: boolean, message: string): void {
  if (!allowed) throw new Error(message);
}

export async function executeShallowAdopt(input: {
  readonly api: AiSuggestionsApi;
  readonly item: AiSuggestion;
  readonly reason: string;
  readonly permissions?: readonly string[];
  readonly readOnly: boolean;
}): Promise<AiSuggestion> {
  const { api, item, reason, permissions, readOnly } = input;
  const availability = suggestionActionAvailability({
    item,
    kind: 'adopt',
    permissions,
    readOnly,
    busy: false,
  });
  assertWritableAction(!readOnly, '许可已到期或处于只读状态，当前只能查看；续期或重新激活许可后即可继续操作。');
  assertWritableAction(
    availability.visible && !availability.gatedByEdition,
    `当前账号没有${permissionLabel(item.availableActions.requiredAdoptPermission)}权限，无法采纳；请联系管理员为你的角色开通。`,
  );
  return api.adopt(item.suggestionId, optionalReasonBody(reason));
}

export async function executeEnterConfirm(input: {
  readonly api: AiSuggestionsApi;
  readonly item: AiSuggestion;
  readonly reason: string;
  readonly permissions?: readonly string[];
  readonly hasPlanExecution?: boolean;
  readonly readOnly: boolean;
}): Promise<EnterConfirmResponse> {
  const { api, item, reason, permissions, hasPlanExecution, readOnly } = input;
  const availability = suggestionActionAvailability({
    item,
    kind: 'enter-confirm',
    permissions,
    hasPlanExecution,
    readOnly,
    busy: false,
  });
  assertWritableAction(!readOnly, '许可已到期或处于只读状态，当前只能查看；续期或重新激活许可后即可继续操作。');
  assertWritableAction(!availability.gatedByEdition, '当前许可版本不包含「计划执行」能力；可在「许可与版本」页查看当前许可范围。');
  assertWritableAction(
    availability.visible && !availability.disabled,
    '当前建议不满足进入计划确认流程的条件（需为下单或催交、待处理、已关联计划且具备发起运算权限）。',
  );
  return api.enterConfirm(item.suggestionId, optionalReasonBody(reason));
}

export async function executeRejectSuggestion(input: {
  readonly api: AiSuggestionsApi;
  readonly item: AiSuggestion;
  readonly reason: string;
  readonly permissions?: readonly string[];
  readonly readOnly: boolean;
}): Promise<AiSuggestion> {
  const { api, item, reason, permissions, readOnly } = input;
  const availability = suggestionActionAvailability({
    item,
    kind: 'reject',
    permissions,
    readOnly,
    busy: false,
  });
  assertWritableAction(!readOnly, '许可已到期或处于只读状态，当前只能查看；续期或重新激活许可后即可继续操作。');
  assertWritableAction(
    availability.visible,
    `当前账号没有${permissionLabel(item.availableActions.requiredRejectPermission)}权限，无法驳回；请联系管理员为你的角色开通。`,
  );
  return api.reject(item.suggestionId, optionalReasonBody(reason));
}

export function toApiError(error: unknown, path: string): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError(path, 0, 'UNAVAILABLE', error instanceof Error ? error.message : '网络不可达，请确认服务已启动。');
}
