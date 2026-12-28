/**
 * 主数据维护面 9 屏（MRP-06–MRP-14）的共享纯逻辑（无 React / 无 DOM，便于无 jsdom 单测）。
 *
 * 口径来源：
 *  - 服务端写端点 `packages/server/src/routes/businessWrites.ts`（字段名 / 取值域 / 校验错误 `details.field`）；
 *  - 产品定稿 Q1–Q5（docs/25 + item 26 任务书）：
 *      Q1 MRP-12 只读 / MRP-13 只读 + 录入现存批次弹窗；
 *      Q2 预测批次停用先取 `void-impact`（GET）→ 单次 DELETE（失败诚实回退，不循环停行）；
 *      Q3 采购 / 委外物料提前期必填 > 0；存量 0 天黄条提醒但不锁死其他字段；
 *      Q4 预测行周桶必须周一；同一日历同日例外唯一（409 `field='date'`）；
 *      Q5 编码类字段 trim / 非空 / ≤64 / 组织内唯一；BOM 子件≠父件、替代料≠子件；
 *  - 权限位：`write-masterdata`（06–09）/ `write-demand`（10–11）/ `write-supply`（13/14）；
 *  - 错误漏斗：400/409 带 `details.field` 且字段已知 → 字段级红字；其余（含 403 四码）→
 *    `CreateFormError` → `LicenseErrorState` 结构化漏斗；错误绝不编造成功。
 */
import { triggerBlobDownload, type DownloadDeps } from './excelImportModel';
import { ApiError } from '@mrp/api-client';
import type { ApiClient } from '@mrp/api-client';

export type ApiRequester = Pick<ApiClient, 'request'>;

/* ───────────── 权限位 ───────────── */

export const PERM_WRITE_MASTERDATA = 'write-masterdata';
export const PERM_WRITE_DEMAND = 'write-demand';
export const PERM_WRITE_SUPPLY = 'write-supply';

export function canWrite(permissions: readonly string[] | undefined, permission: string): boolean {
  return permissions?.includes(permission) === true;
}

/* ───────────── 路径常量（与 service 路由一致） ───────────── */

export const MASTER_MATERIALS_PATH = '/api/v1/master/materials';
export const MASTER_BOM_PATH = '/api/v1/master/bom';
/** doc 50 · A-9：静态 BOM 反查（只读，不触发运算引擎） */
export const BOM_WHERE_USED_PATH = `${MASTER_BOM_PATH}/where-used`;
export const MASTER_PARTNERS_PATH = '/api/v1/master/partners';
export const MASTER_CALENDAR_PATH = '/api/v1/master/calendar';
export const DEMAND_FORECASTS_PATH = '/api/v1/demand/forecasts';
export const DEMAND_ORDERS_PATH = '/api/v1/demand/orders';
export const DEMAND_POOL_PATH = '/api/v1/demand/pool';
export const SUPPLY_INVENTORY_PATH = '/api/v1/supply/inventory';
export const SUPPLY_BATCHES_PATH = '/api/v1/supply/batches';

/**
 * 批8（doc 98 · PRD V2.29 定稿）：供应与库存两屏（MRP-13 / MRP-14）个人版**菜单撤入口**后，
 * 直链访问的屏头口径提示——措辞与 PRD V2.29 范围声明同源（5.5 章头 / 1.4 版本分层表）：
 * 屏组件与路由保留不删，标准版按毛需求运算不读供应侧，本屏数据不参与运算；
 * 企业版能力口径照旧（PRD D.12 / D.13）。屏侧判据在 MRP13/MRP14 外层组件（`edition === 'personal'`，
 * 与导航撤入口、内核 `grossRequirementsOnly` 同源同串）。
 */
export const SUPPLY_EDITION_NOTE =
  '标准版按毛需求运算（BOM 直接展开，不扣库存/在途），本屏数据不参与运算；供应与库存模块为企业版能力。';

const withId = (base: string, id: string): string => `${base}/${encodeURIComponent(id)}`;

export const materialPath = (materialId: string): string => withId(MASTER_MATERIALS_PATH, materialId);
export const bomVersionPath = (versionId: string): string => withId(`${MASTER_BOM_PATH}/versions`, versionId);
export const bomLinePath = (lineId: string): string => withId(`${MASTER_BOM_PATH}/lines`, lineId);
export const supplierPath = (supplierId: string): string => withId(`${MASTER_PARTNERS_PATH}/suppliers`, supplierId);
export const customerPath = (customerId: string): string => withId(`${MASTER_PARTNERS_PATH}/customers`, customerId);
export const calendarPath = (calendarId: string): string => withId(MASTER_CALENDAR_PATH, calendarId);
export const calendarExceptionPath = (exceptionId: string): string =>
  withId(`${MASTER_CALENDAR_PATH}/exceptions`, exceptionId);
export const forecastBatchPath = (batchId: string): string => withId(`${DEMAND_FORECASTS_PATH}/batches`, batchId);
export const forecastBatchVoidImpactPath = (batchId: string): string =>
  `${withId(`${DEMAND_FORECASTS_PATH}/batches`, batchId)}/void-impact`;
export const forecastLinePath = (lineId: string): string => withId(`${DEMAND_FORECASTS_PATH}/lines`, lineId);
export const orderLinePath = (lineId: string): string => withId(`${DEMAND_ORDERS_PATH}/lines`, lineId);
export const supplyBatchPath = (batchId: string): string => withId(SUPPLY_BATCHES_PATH, batchId);

/* ───────────── 行 / 表单类型 ───────────── */

export interface MaterialRow {
  materialId: string;
  orgId?: string;
  code: string;
  name: string;
  materialType: string;
  acquisition: string;
  baseUnit: string;
  purchaseLeadTimeDays: number | null;
  manufacturingLeadTimeDays: number | null;
  safetyStock: number;
  minOrderQty: number;
  packMultiple: number;
  fixedLot: number;
  defaultSupplierId: string | null;
  isSample?: boolean;
  status: string;
}

export interface MaterialRef {
  readonly materialId: string;
  readonly code: string;
  readonly name: string;
}

export interface SupplierRow {
  supplierId: string;
  orgId?: string;
  code: string;
  name: string;
  status: string;
  isSample?: boolean;
}

export interface CustomerRow {
  customerId: string;
  orgId?: string;
  code: string;
  name: string;
  priority: number;
  isSample?: boolean;
}

export interface BomVersionRow {
  versionId: string;
  orgId?: string;
  parentMaterialId: string;
  versionNo: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  isSample?: boolean;
}

export interface BomLineRow {
  lineId: string;
  versionId: string;
  childMaterialId: string;
  usage: number;
  scrapRate: number;
  /** 行级偏置期（天，可正可负）；缺省按 0 = 不启用（PRD 5.3.2 · doc 33 A-1） */
  offsetDays?: number;
  substituteMaterialId: string | null;
  substituteRatio?: number | null;
  isSample?: boolean;
}

export interface CalendarRow {
  calendarId: string;
  orgId?: string;
  code: string;
  name: string;
  defaultWorkingDays?: readonly boolean[];
  isSample?: boolean;
}

export interface CalendarExceptionRow {
  exceptionId: string;
  calendarId: string;
  date: string;
  isWorkingDay: boolean;
  name: string;
  isSample?: boolean;
}

export interface ForecastBatchRow {
  batchId: string;
  orgId?: string;
  batchNo: string;
  source: string;
  sourceBatch: string | null;
  importedAt?: string;
  operator?: string;
  isSample?: boolean;
}

export interface ForecastLineRow {
  lineId: string;
  batchId: string;
  orgId?: string;
  materialId: string;
  weekBucketStart: string;
  qty: number;
  offsetQty: number;
  remainingQty: number;
  isSample?: boolean;
}

export interface OrderLineRow {
  lineId: string;
  orgId?: string;
  orderNo: string;
  lineNo: number;
  materialId: string;
  qty: number;
  deliveryDate: string;
  customerId: string;
  status: string;
  offsetQty: number;
  remainingQty: number;
  isSample?: boolean;
  orderDate?: string | null;
  salesUnit?: string | null;
  baseUnit?: string | null;
  conversionRate?: number | null;
  customerPoNo?: string | null;
  promisedDeliveryDate?: string | null;
  amountExclTax?: number | null;
  taxAmount?: number | null;
  amountInclTax?: number | null;
  receiver?: string | null;
  receiverAddress?: string | null;
  receiverContact?: string | null;
  receiverPhone?: string | null;
  sourceType?: string | null;
  sourceNo?: string | null;
  contractNo?: string | null;
  projectNo?: string | null;
  salesDept?: string | null;
  salesperson?: string | null;
  priority?: string | null;
  closeReason?: string | null;
  note?: string | null;
}

export interface SupplyBatchRow {
  batchId: string;
  organizationId?: string;
  materialId: string;
  batchNo: string;
  supplyType: string;
  qty: number;
  expectedDate: string | null;
  sourceDocNo: string | null;
  isSample?: boolean;
}

/* ───────────── 枚举 / 标签 ───────────── */

export const MATERIAL_TYPES = ['finished', 'semi-finished', 'purchased'] as const;
export const ACQUISITIONS = ['self-made', 'purchase', 'subcontract'] as const;
export const SUPPLIER_STATUSES = ['active', 'suspended', 'blacklisted'] as const;
export const ORDER_STATUSES = ['draft', 'approved', 'closed'] as const;
export const SUPPLY_TYPES = ['on-hand', 'purchase-in-transit', 'production-wip', 'internal-confirmed-plan'] as const;
export const FORECAST_SOURCES = ['erp', 'excel'] as const;

export const MATERIAL_TYPE_LABEL: Readonly<Record<string, string>> = {
  finished: '成品',
  'semi-finished': '半成品',
  purchased: '采购件',
};
export const ACQUISITION_LABEL: Readonly<Record<string, string>> = {
  'self-made': '自制',
  purchase: '采购',
  subcontract: '委外',
};
export const MATERIAL_STATUS_LABEL: Readonly<Record<string, string>> = {
  enabled: '启用',
  disabled: '停用',
};
export const SUPPLIER_STATUS_LABEL: Readonly<Record<string, string>> = {
  active: '合作中',
  suspended: '暂停',
  blacklisted: '黑名单',
};
export const ORDER_STATUS_LABEL: Readonly<Record<string, string>> = {
  draft: '草稿',
  approved: '已审核',
  closed: '已关闭',
};
export const SUPPLY_TYPE_LABEL: Readonly<Record<string, string>> = {
  'on-hand': '现存',
  'purchase-in-transit': '采购在途',
  'production-wip': '生产在制',
  'internal-confirmed-plan': '内部已确认计划',
};
export const FORECAST_SOURCE_LABEL: Readonly<Record<string, string>> = {
  erp: 'ERP 同步',
  excel: 'Excel 上传',
};

export function materialLabel(materialId: string, materials: readonly MaterialRef[]): string {
  const found = materials.find((m) => m.materialId === materialId);
  return found ? `${found.code} · ${found.name}` : '未匹配物料';
}

export function materialOptions(materials: readonly MaterialRef[]): { value: string; label: string }[] {
  return materials.map((m) => ({ value: m.materialId, label: `${m.code} · ${m.name}` }));
}

export function versionLabel(version: BomVersionRow | undefined, versions: readonly BomVersionRow[]): string {
  const v = version ?? undefined;
  if (!v) return '—';
  return versions.find((x) => x.versionId === v.versionId)?.versionNo ?? v.versionNo;
}

/* ───────────── 通用校验 ───────────── */

export const CODE_MAX_LENGTH = 64;
export const NAME_MAX_LENGTH = 200;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** 真实日历日期（UTC 回查，拒绝 2026-02-30 这类假日期；与服务端 `isRealCalendarDate` 同口径） */
export function isRealDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d!));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m! - 1 && date.getUTCDate() === d;
}

export function isMondayDate(value: string): boolean {
  if (!isRealDate(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay() === 1;
}

export interface CodeValidationOptions {
  /** 组织内已有编码（用于客户端唯一校验；服务端 409 仍兜底） */
  readonly existingCodes?: readonly string[];
  /** 编辑时的当前编码（与自身相同不算重复） */
  readonly currentCode?: string | null;
  readonly maxLength?: number;
}

/** 编码类字段：trim / 非空 / ≤64 / 组织内唯一（Q5） */
export function validateCodeField(value: string, label: string, options: CodeValidationOptions = {}): string {
  const trimmed = value.trim();
  if (trimmed === '') return `${label}必填。`;
  const max = options.maxLength ?? CODE_MAX_LENGTH;
  if (trimmed.length > max) return `${label}不得超过 ${max} 个字符。`;
  const existing = options.existingCodes ?? [];
  const current = options.currentCode ?? null;
  if (existing.some((code) => code.trim() === trimmed && code.trim() !== current)) {
    return `${label}在当前组织内已存在，不能重复录入。`;
  }
  return '';
}

/** 普通文本：trim / 必填 / 长度上限（服务端 `readText` 上限 200 字） */
export function validateTextRequired(value: string, label: string, maxLength = NAME_MAX_LENGTH): string {
  const trimmed = value.trim();
  if (trimmed === '') return `${label}必填。`;
  if (trimmed.length > maxLength) return `${label}不得超过 ${maxLength} 字。`;
  return '';
}

/** 可选文本：为空放行；非空校验长度上限 */
export function validateTextOptional(value: string, label: string, maxLength = CODE_MAX_LENGTH): string {
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (trimmed.length > maxLength) return `${label}不得超过 ${maxLength} 个字符。`;
  return '';
}

export function validateDateField(value: string, label: string, required: boolean): string {
  const trimmed = value.trim();
  if (trimmed === '') return required ? `${label}必填。` : '';
  if (!isRealDate(trimmed)) return `${label}格式必须是 YYYY-MM-DD。`;
  return '';
}

export interface NumberRule {
  readonly required?: boolean;
  readonly min?: number;
  readonly minExclusive?: boolean;
  readonly integer?: boolean;
  /** 上界（含）；doc 33 · A-1 的偏置期需要「可负但不得离谱」的护栏 */
  readonly max?: number;
}

export function validateNumberValue(
  value: number | null | undefined,
  label: string,
  rule: NumberRule = {},
): string {
  if (value === null || value === undefined) {
    return rule.required ? `${label}必填。` : '';
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return `${label}必须是数字。`;
  if (rule.integer === true && !Number.isInteger(value)) return `${label}必须是整数。`;
  if (rule.max !== undefined && value > rule.max) return `${label}不得大于 ${rule.max}。`;
  if (rule.min !== undefined) {
    const violated = rule.minExclusive === true ? value <= rule.min : value < rule.min;
    if (violated) {
      return rule.minExclusive === true ? `${label}必须大于 ${rule.min}。` : `${label}不得小于 ${rule.min}。`;
    }
    return '';
  }
  if (rule.minExclusive === true && value <= 0) return `${label}必须大于 0。`;
  return '';
}

/* ───────────── 写入编排（统一错误映射 / 刷新） ───────────── */

export interface WriteOutcome {
  readonly ok: boolean;
  /** 400/409 且 `details.field` 命中已知字段时的字段级红字 */
  readonly fieldErrors: Record<string, string>;
  /** 走 `CreateFormError` → `LicenseErrorState` 漏斗的全局错误（403 四码 / 无字段错误 / 网络） */
  readonly error: ApiError | null;
}

export function toApiError(error: unknown, path: string): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof Error) return new ApiError(path, 0, 'UNAVAILABLE', error.message);
  return new ApiError(path, 0, 'UNAVAILABLE', '网络不可达，请确认服务已启动。');
}

export async function performWrite(
  request: ApiRequester,
  path: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body: unknown,
  options: {
    readonly knownFields: readonly string[];
    readonly reload: () => void;
    readonly onResult?: (payload: unknown) => void;
  },
): Promise<WriteOutcome> {
  try {
    const result = await request.request(path, body === undefined ? { method } : { method, body });
    /**
     * 成功时把服务端响应体交给调用方（doc 59：库存快照入口要靠它回显「下一轮会不会用上这份」）。
     * 走**回调**而不是扩 `WriteOutcome` 的公共形状：那类型被全部表单与 35 处既有断言钉着，
     * 为一个入口加字段等于让所有屏测重述一遍返回值。
     */
    options.onResult?.(result);
    // 只有请求真正成功才刷新列表（错误不编造成功）
    options.reload();
    return { ok: true, fieldErrors: {}, error: null };
  } catch (raw) {
    const error = toApiError(raw, path);
    const field = error.details?.field;
    if (
      (error.status === 400 || error.status === 409) &&
      typeof field === 'string' &&
      options.knownFields.includes(field)
    ) {
      return { ok: false, fieldErrors: { [field]: error.message }, error: null };
    }
    return { ok: false, fieldErrors: {}, error };
  }
}

/**
 * 批30 · A-04：保存结果的**处置决策**（唯一一份；页面按决策执行）。
 *
 * 缺陷背景：`performWrite` 失败时**正常 resolve** `{ ok: false }`（不抛异常），
 * 录入页只 `await` 不看结果 ⇒ 失败也走成功分支（清空表单 / 跳转 / 显「已保存」）。
 * 决策规则：失败 ⇒ 保留输入（fail + 字段错误定位 + 全局错误可见）；
 * 成功 ⇒ 按所选按钮分流（保存 = 返回列表；保存并新增 = 清空准备下一行）。
 */
export type SaveDisposition =
  | { kind: 'fail'; message: string; fieldErrors: Record<string, string> }
  | { kind: 'reset'; note: string }
  | { kind: 'navigate' };

export function resolveSaveOutcome(outcome: WriteOutcome, thenAddAnother: boolean): SaveDisposition {
  if (outcome.ok) {
    return thenAddAnother ? { kind: 'reset', note: '已保存。可继续录入下一行。' } : { kind: 'navigate' };
  }
  // 失败：字段级错误（首个即定位项）优先，全局错误兜底——两者都必须可见，不吞、不编造成功
  const fieldErrors = outcome.fieldErrors ?? {};
  const globalMessage = outcome.error?.message ?? '';
  const firstFieldMessage = Object.values(fieldErrors)[0];
  const message =
    firstFieldMessage ?? (globalMessage !== '' ? globalMessage : '保存失败，请稍后重试。');
  return { kind: 'fail', message, fieldErrors };
}

/** 停用 / 启用等无字段表单的动作失败时，把（可能存在的）字段级错误归一成全局结构化错误 */
export function outcomeToError(outcome: WriteOutcome, path: string): ApiError {
  if (outcome.error) return outcome.error;
  const message = Object.values(outcome.fieldErrors)[0] ?? '操作被拒绝。';
  return new ApiError(path, 400, 'VALIDATION_FAILED', message);
}

export interface EntitySubmitParams<TValues> {
  readonly values: TValues;
  readonly editingId: string | null;
  readonly validate: (values: TValues, editingId: string | null) => Record<string, string>;
  readonly buildPayload: (values: TValues, editingId: string | null) => Record<string, unknown>;
  readonly request: ApiRequester;
  readonly collectionPath: string;
  readonly itemPath: (id: string) => string;
  readonly knownFields: readonly string[];
  readonly reload: () => void;
}

/** 单条新增 / 编辑的统一编排：前端校验（不过不发请求）→ POST/PUT → 成功刷新 / 错误映射 */
export async function submitEntityForm<TValues>(params: EntitySubmitParams<TValues>): Promise<WriteOutcome> {
  const fieldErrors = params.validate(params.values, params.editingId);
  if (Object.keys(fieldErrors).length > 0) {
    return { ok: false, fieldErrors, error: null };
  }
  const path = params.editingId === null ? params.collectionPath : params.itemPath(params.editingId);
  const method: 'POST' | 'PUT' = params.editingId === null ? 'POST' : 'PUT';
  const body = params.buildPayload(params.values, params.editingId);
  return performWrite(params.request, path, method, body, {
    knownFields: params.knownFields,
    reload: params.reload,
  });
}

/** 停用（DELETE 语义 = 停用 / 软删，不是物理移除） */
export async function stopEntity(params: {
  readonly request: ApiRequester;
  readonly path: string;
  readonly reload: () => void;
  readonly knownFields?: readonly string[];
}): Promise<WriteOutcome> {
  return performWrite(params.request, params.path, 'DELETE', undefined, {
    knownFields: params.knownFields ?? [],
    reload: params.reload,
  });
}

/* ───────────── MRP-06 物料档案 ───────────── */

export interface MaterialFormValues {
  code: string;
  name: string;
  materialType: string;
  acquisition: string;
  baseUnit: string;
  purchaseLeadTimeDays: number | null;
  manufacturingLeadTimeDays: number | null;
  safetyStock: number | null;
  minOrderQty: number | null;
  packMultiple: number | null;
  fixedLot: number | null;
  defaultSupplierId: string;
}

export const EMPTY_MATERIAL_FORM: MaterialFormValues = {
  code: '',
  name: '',
  materialType: 'purchased',
  acquisition: 'purchase',
  baseUnit: 'PC',
  purchaseLeadTimeDays: null,
  manufacturingLeadTimeDays: null,
  safetyStock: 0,
  minOrderQty: 0,
  packMultiple: 0,
  fixedLot: 0,
  defaultSupplierId: '',
};

export function materialToFormValues(row: MaterialRow): MaterialFormValues {
  return {
    code: row.code,
    name: row.name,
    materialType: row.materialType,
    acquisition: row.acquisition,
    baseUnit: row.baseUnit,
    purchaseLeadTimeDays: row.purchaseLeadTimeDays,
    manufacturingLeadTimeDays: row.manufacturingLeadTimeDays,
    safetyStock: row.safetyStock,
    minOrderQty: row.minOrderQty,
    packMultiple: row.packMultiple,
    fixedLot: row.fixedLot,
    defaultSupplierId: row.defaultSupplierId ?? '',
  };
}

export interface MaterialValidationContext {
  readonly materials?: readonly MaterialRow[];
  readonly suppliers?: readonly SupplierRow[];
  readonly editingRow?: MaterialRow | null;
}

export const MATERIAL_KNOWN_FIELDS = [
  'code',
  'name',
  'materialType',
  'acquisition',
  'baseUnit',
  'purchaseLeadTimeDays',
  'manufacturingLeadTimeDays',
  'safetyStock',
  'minOrderQty',
  'packMultiple',
  'fixedLot',
  'defaultSupplierId',
  'status',
] as const;

/** 存量 0 天黄条提醒（不锁死其他字段保存；修改提前期仍须 >0） */
export function legacyLeadTimeWarning(
  acquisition: string,
  editingRow?: MaterialRow | null,
): string | null {
  if (!editingRow) return null;
  if (acquisition !== 'purchase' && acquisition !== 'subcontract') return null;
  const wasPurchased = editingRow.acquisition === 'purchase' || editingRow.acquisition === 'subcontract';
  if (!wasPurchased || editingRow.purchaseLeadTimeDays !== 0) return null;
  return '该物料采购提前期历史值为 0 天（存量数据）：可先保存其他字段；一旦修改采购提前期，必须大于 0。';
}

export function validateMaterialForm(
  values: MaterialFormValues,
  context: MaterialValidationContext = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const editingRow = context.editingRow ?? null;
  const codeError = validateCodeField(values.code, '物料编码', {
    existingCodes: (context.materials ?? []).map((m) => m.code),
    currentCode: editingRow?.code ?? null,
  });
  if (codeError) errors.code = codeError;
  const nameError = validateTextRequired(values.name, '物料名称');
  if (nameError) errors.name = nameError;
  if (!MATERIAL_TYPES.includes(values.materialType as (typeof MATERIAL_TYPES)[number])) {
    errors.materialType = '物料类型必填。';
  }
  if (!ACQUISITIONS.includes(values.acquisition as (typeof ACQUISITIONS)[number])) {
    errors.acquisition = '取得方式必填。';
  }
  if (values.acquisition === 'self-made') {
    const e = validateNumberValue(values.manufacturingLeadTimeDays, '制造提前期（工作日）', {
      required: true,
      min: 0,
    });
    if (e) errors.manufacturingLeadTimeDays = e;
  } else if (values.acquisition === 'purchase' || values.acquisition === 'subcontract') {
    const legacyZero =
      editingRow !== null &&
      editingRow.purchaseLeadTimeDays === 0 &&
      (editingRow.acquisition === 'purchase' || editingRow.acquisition === 'subcontract');
    const value = values.purchaseLeadTimeDays;
    if (value === null || value === undefined) {
      errors.purchaseLeadTimeDays = '采购提前期（工作日）必填。';
    } else if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.purchaseLeadTimeDays = '采购提前期（工作日）必须是数字。';
    } else if (value <= 0 && !(legacyZero && value === 0)) {
      errors.purchaseLeadTimeDays = '采购提前期（工作日）必须大于 0。';
    }
  }
  for (const [field, label] of [
    ['safetyStock', '安全库存'],
    ['minOrderQty', '最小起订量'],
    ['packMultiple', '包装倍数'],
    ['fixedLot', '固定批量'],
  ] as const) {
    const e = validateNumberValue(values[field], label, { min: 0 });
    if (e) errors[field] = e;
  }
  const suppliers = context.suppliers ?? [];
  if (
    values.defaultSupplierId.trim() !== '' &&
    suppliers.length > 0 &&
    !suppliers.some((s) => s.supplierId === values.defaultSupplierId)
  ) {
    errors.defaultSupplierId = '默认供应商不存在或不属于当前组织。';
  }
  return errors;
}

export function buildMaterialPayload(
  values: MaterialFormValues,
  _editingId: string | null,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    code: values.code.trim(),
    name: values.name.trim(),
    materialType: values.materialType,
    acquisition: values.acquisition,
    baseUnit: values.baseUnit.trim() === '' ? 'PC' : values.baseUnit.trim(),
    safetyStock: values.safetyStock ?? 0,
    minOrderQty: values.minOrderQty ?? 0,
    packMultiple: values.packMultiple ?? 0,
    fixedLot: values.fixedLot ?? 0,
  };
  if (values.acquisition === 'self-made') {
    payload.manufacturingLeadTimeDays = values.manufacturingLeadTimeDays ?? 0;
  } else {
    payload.purchaseLeadTimeDays = values.purchaseLeadTimeDays ?? 0;
  }
  if (values.defaultSupplierId.trim() !== '') payload.defaultSupplierId = values.defaultSupplierId.trim();
  return payload;
}

export async function submitMaterial(
  params: {
    readonly request: ApiRequester;
    readonly reload: () => void;
    readonly values: MaterialFormValues;
    readonly editingId: string | null;
    readonly editingRow?: MaterialRow | null;
    readonly materials?: readonly MaterialRow[];
    readonly suppliers?: readonly SupplierRow[];
  },
): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) =>
      validateMaterialForm(v, {
        materials: params.materials,
        suppliers: params.suppliers,
        editingRow: params.editingRow ?? null,
      }),
    buildPayload: buildMaterialPayload,
    request: params.request,
    collectionPath: MASTER_MATERIALS_PATH,
    itemPath: materialPath,
    knownFields: MATERIAL_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopMaterial(
  request: ApiRequester,
  materialId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: materialPath(materialId), reload });
}

/** 启用物料（PUT 完整行 + `status='enabled'`；物料停用可逆、留列表可启用） */
export async function enableMaterial(
  request: ApiRequester,
  row: MaterialRow,
  reload: () => void,
): Promise<WriteOutcome> {
  const values = materialToFormValues(row);
  const body = { ...buildMaterialPayload(values, row.materialId), status: 'enabled' };
  return performWrite(request, materialPath(row.materialId), 'PUT', body, {
    knownFields: MATERIAL_KNOWN_FIELDS,
    reload,
  });
}

/* ───────────── MRP-07 BOM 版本与行 ───────────── */

export interface BomVersionFormValues {
  parentMaterialId: string;
  versionNo: string;
  effectiveFrom: string;
  effectiveTo: string;
}

export const EMPTY_BOM_VERSION_FORM: BomVersionFormValues = {
  parentMaterialId: '',
  versionNo: '',
  effectiveFrom: '',
  effectiveTo: '',
};

export function bomVersionToFormValues(row: BomVersionRow): BomVersionFormValues {
  return {
    parentMaterialId: row.parentMaterialId,
    versionNo: row.versionNo,
    effectiveFrom: row.effectiveFrom,
    effectiveTo: row.effectiveTo ?? '',
  };
}

export interface BomVersionValidationContext {
  readonly versions?: readonly BomVersionRow[];
  readonly materials?: readonly MaterialRow[];
  readonly editingRow?: BomVersionRow | null;
}

export const BOM_VERSION_KNOWN_FIELDS = [
  'parentMaterialId',
  'versionNo',
  'effectiveFrom',
  'effectiveTo',
] as const;

export function validateBomVersionForm(
  values: BomVersionFormValues,
  context: BomVersionValidationContext = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const editingRow = context.editingRow ?? null;
  const parentId = values.parentMaterialId.trim();
  if (parentId === '') {
    errors.parentMaterialId = '父件物料必填。';
  } else if (
    (context.materials ?? []).length > 0 &&
    !(context.materials ?? []).some((m) => m.materialId === parentId)
  ) {
    errors.parentMaterialId = '父件物料不存在或不属于当前组织。';
  }
  const siblings = (context.versions ?? []).filter((v) => v.parentMaterialId === parentId).map((v) => v.versionNo);
  const versionError = validateCodeField(values.versionNo, '版本号', {
    existingCodes: siblings,
    currentCode: editingRow && editingRow.parentMaterialId === parentId ? editingRow.versionNo : null,
  });
  if (versionError) errors.versionNo = versionError;
  const fromError = validateDateField(values.effectiveFrom, '生效起', true);
  if (fromError) errors.effectiveFrom = fromError;
  const toError = validateDateField(values.effectiveTo, '生效止', false);
  if (toError) errors.effectiveTo = toError;
  if (!fromError && !toError && values.effectiveTo.trim() !== '') {
    if (values.effectiveTo.trim() < values.effectiveFrom.trim()) {
      errors.effectiveTo = '生效止不得早于生效起。';
    }
  }
  return errors;
}

export function buildBomVersionPayload(
  values: BomVersionFormValues,
  editingId: string | null,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    versionNo: values.versionNo.trim(),
    effectiveFrom: values.effectiveFrom.trim(),
    effectiveTo: values.effectiveTo.trim() === '' ? null : values.effectiveTo.trim(),
  };
  if (editingId === null) payload.parentMaterialId = values.parentMaterialId.trim();
  return payload;
}

export async function submitBomVersion(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: BomVersionFormValues;
  readonly editingId: string | null;
  readonly editingRow?: BomVersionRow | null;
  readonly versions?: readonly BomVersionRow[];
  readonly materials?: readonly MaterialRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) =>
      validateBomVersionForm(v, {
        versions: params.versions,
        materials: params.materials,
        editingRow: params.editingRow ?? null,
      }),
    buildPayload: buildBomVersionPayload,
    request: params.request,
    collectionPath: `${MASTER_BOM_PATH}/versions`,
    itemPath: bomVersionPath,
    knownFields: BOM_VERSION_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopBomVersion(
  request: ApiRequester,
  versionId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: bomVersionPath(versionId), reload });
}

export interface BomLineFormValues {
  versionId: string;
  childMaterialId: string;
  usage: number | null;
  scrapRate: number | null;
  substituteMaterialId: string;
  substituteRatio: number | null;
  offsetDays: number | null;
}

/** 偏置期取值护栏（与服务端 `parseBomLine` 同值，两侧不一致就会「界面能填、保存被拒」） */
export const BOM_OFFSET_DAYS_RANGE: Readonly<{ min: number; max: number }> = { min: -3650, max: 3650 };

export const EMPTY_BOM_LINE_FORM: BomLineFormValues = {
  versionId: '',
  childMaterialId: '',
  usage: null,
  scrapRate: 0,
  substituteMaterialId: '',
  substituteRatio: null,
  offsetDays: 0,
};

export function bomLineToFormValues(row: BomLineRow): BomLineFormValues {
  return {
    versionId: row.versionId,
    childMaterialId: row.childMaterialId,
    usage: row.usage,
    scrapRate: row.scrapRate,
    substituteMaterialId: row.substituteMaterialId ?? '',
    substituteRatio: row.substituteRatio ?? null,
    offsetDays: row.offsetDays ?? 0,
  };
}

export interface BomLineValidationContext {
  readonly versions?: readonly BomVersionRow[];
  readonly materials?: readonly MaterialRow[];
  readonly editingRow?: BomLineRow | null;
}

export const BOM_LINE_KNOWN_FIELDS = [
  'versionId',
  'childMaterialId',
  'usage',
  'scrapRate',
  'substituteMaterialId',
  'substituteRatio',
  'offsetDays',
] as const;

export function validateBomLineForm(
  values: BomLineFormValues,
  context: BomLineValidationContext = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const versions = context.versions ?? [];
  const materials = context.materials ?? [];
  const versionId = values.versionId.trim();
  if (versionId === '') errors.versionId = 'BOM 版本必填。';
  else if (versions.length > 0 && !versions.some((v) => v.versionId === versionId)) {
    errors.versionId = 'BOM 版本不存在或不属于当前组织。';
  }
  const childId = values.childMaterialId.trim();
  if (childId === '') errors.childMaterialId = '子件物料必填。';
  else if (materials.length > 0 && !materials.some((m) => m.materialId === childId)) {
    errors.childMaterialId = '子件物料不存在或不属于当前组织。';
  }
  const version = versions.find((v) => v.versionId === versionId);
  if (version && childId !== '' && childId === version.parentMaterialId) {
    errors.childMaterialId = '子件物料不能与父件物料相同（BOM 不允许自引用）。';
  }
  const usageError = validateNumberValue(values.usage, '用量', { required: true, minExclusive: true });
  if (usageError) errors.usage = usageError;
  const scrapError = validateNumberValue(values.scrapRate, '损耗率', { min: 0 });
  if (scrapError) errors.scrapRate = scrapError;
  const substituteId = values.substituteMaterialId.trim();
  if (substituteId !== '') {
    if (materials.length > 0 && !materials.some((m) => m.materialId === substituteId)) {
      errors.substituteMaterialId = '替代料不存在或不属于当前组织。';
    } else if (childId !== '' && substituteId === childId) {
      errors.substituteMaterialId = '替代料不能与子件物料相同。';
    }
  }
  const ratioError = validateNumberValue(values.substituteRatio, '替代料比例', { min: 0 });
  if (ratioError) errors.substituteRatio = ratioError;
  // 偏置期：整数、可负、±3650 护栏；留空 = 0（不启用），与迁移默认值同义
  const offsetError = validateNumberValue(values.offsetDays ?? 0, '偏置期', {
    integer: true,
    min: BOM_OFFSET_DAYS_RANGE.min,
    max: BOM_OFFSET_DAYS_RANGE.max,
  });
  if (offsetError) errors.offsetDays = offsetError;
  return errors;
}

export function buildBomLinePayload(
  values: BomLineFormValues,
  _editingId: string | null,
): Record<string, unknown> {
  return {
    versionId: values.versionId.trim(),
    childMaterialId: values.childMaterialId.trim(),
    usage: values.usage ?? 0,
    scrapRate: values.scrapRate ?? 0,
    substituteMaterialId: values.substituteMaterialId.trim() === '' ? null : values.substituteMaterialId.trim(),
    substituteRatio: values.substituteRatio,
    offsetDays: values.offsetDays ?? 0,
  };
}

export async function submitBomLine(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: BomLineFormValues;
  readonly editingId: string | null;
  readonly editingRow?: BomLineRow | null;
  readonly versions?: readonly BomVersionRow[];
  readonly materials?: readonly MaterialRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) =>
      validateBomLineForm(v, {
        versions: params.versions,
        materials: params.materials,
        editingRow: params.editingRow ?? null,
      }),
    buildPayload: buildBomLinePayload,
    request: params.request,
    collectionPath: `${MASTER_BOM_PATH}/lines`,
    itemPath: bomLinePath,
    knownFields: BOM_LINE_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopBomLine(
  request: ApiRequester,
  lineId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: bomLinePath(lineId), reload });
}

/* ───────────── MRP-08 供应商与客户 ───────────── */

export interface SupplierFormValues {
  code: string;
  name: string;
}
export const EMPTY_SUPPLIER_FORM: SupplierFormValues = { code: '', name: '' };
export function supplierToFormValues(row: SupplierRow): SupplierFormValues {
  return { code: row.code, name: row.name };
}

export interface CustomerFormValues {
  code: string;
  name: string;
  priority: number | null;
}
export const EMPTY_CUSTOMER_FORM: CustomerFormValues = { code: '', name: '', priority: 1 };
export function customerToFormValues(row: CustomerRow): CustomerFormValues {
  return { code: row.code, name: row.name, priority: row.priority };
}

export const SUPPLIER_KNOWN_FIELDS = ['code', 'name', 'status'] as const;
export const CUSTOMER_KNOWN_FIELDS = ['code', 'name', 'priority'] as const;

export function validateSupplierForm(
  values: SupplierFormValues,
  context: { readonly suppliers?: readonly SupplierRow[]; readonly editingRow?: SupplierRow | null } = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const codeError = validateCodeField(values.code, '供应商编码', {
    existingCodes: (context.suppliers ?? []).map((s) => s.code),
    currentCode: context.editingRow?.code ?? null,
  });
  if (codeError) errors.code = codeError;
  const nameError = validateTextRequired(values.name, '供应商名称');
  if (nameError) errors.name = nameError;
  return errors;
}

export function buildSupplierPayload(values: SupplierFormValues): Record<string, unknown> {
  return { code: values.code.trim(), name: values.name.trim() };
}

export async function submitSupplier(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: SupplierFormValues;
  readonly editingId: string | null;
  readonly editingRow?: SupplierRow | null;
  readonly suppliers?: readonly SupplierRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) => validateSupplierForm(v, { suppliers: params.suppliers, editingRow: params.editingRow ?? null }),
    buildPayload: (v) => buildSupplierPayload(v),
    request: params.request,
    collectionPath: `${MASTER_PARTNERS_PATH}/suppliers`,
    itemPath: supplierPath,
    knownFields: SUPPLIER_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopSupplier(
  request: ApiRequester,
  supplierId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: supplierPath(supplierId), reload });
}

/** 启用供应商（PUT `status='active'`；suspended 可逆、留列表可启用） */
export async function enableSupplier(
  request: ApiRequester,
  row: SupplierRow,
  reload: () => void,
): Promise<WriteOutcome> {
  const body = { code: row.code, name: row.name, status: 'active' };
  return performWrite(request, supplierPath(row.supplierId), 'PUT', body, {
    knownFields: SUPPLIER_KNOWN_FIELDS,
    reload,
  });
}

export function validateCustomerForm(
  values: CustomerFormValues,
  context: { readonly customers?: readonly CustomerRow[]; readonly editingRow?: CustomerRow | null } = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const codeError = validateCodeField(values.code, '客户编码', {
    existingCodes: (context.customers ?? []).map((c) => c.code),
    currentCode: context.editingRow?.code ?? null,
  });
  if (codeError) errors.code = codeError;
  const nameError = validateTextRequired(values.name, '客户名称');
  if (nameError) errors.name = nameError;
  const priorityError = validateNumberValue(values.priority, '冲销优先级', {
    required: true,
    integer: true,
    min: 1,
  });
  if (priorityError) errors.priority = priorityError;
  return errors;
}

export function buildCustomerPayload(values: CustomerFormValues): Record<string, unknown> {
  return { code: values.code.trim(), name: values.name.trim(), priority: values.priority ?? 1 };
}

export async function submitCustomer(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: CustomerFormValues;
  readonly editingId: string | null;
  readonly editingRow?: CustomerRow | null;
  readonly customers?: readonly CustomerRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) => validateCustomerForm(v, { customers: params.customers, editingRow: params.editingRow ?? null }),
    buildPayload: (v) => buildCustomerPayload(v),
    request: params.request,
    collectionPath: `${MASTER_PARTNERS_PATH}/customers`,
    itemPath: customerPath,
    knownFields: CUSTOMER_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopCustomer(
  request: ApiRequester,
  customerId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: customerPath(customerId), reload });
}

/* ───────────── MRP-09 工作日历与例外 ───────────── */

/** 周一至周日逐日标签（与后端 `WEEKDAY_LABELS` 下标 0=周一 … 6=周日 一致） */
export const CALENDAR_WEEKDAY_LABELS: readonly string[] = [
  '周一',
  '周二',
  '周三',
  '周四',
  '周五',
  '周六',
  '周日',
];

/** 默认周工作模式：周一至周五上班（与后端 `DEFAULT_WORKING_DAYS` / 迁移 0017 `'1111100'` 一致） */
export const DEFAULT_CALENDAR_WORKING_DAYS: readonly boolean[] = [
  true,
  true,
  true,
  true,
  true,
  false,
  false,
];

/** 旧数据未配置 / 缺省 / 非法长度 → 回落周一至周五（与后端读通道回落口径一致） */
export function normalizeDefaultWorkingDays(days: readonly boolean[] | null | undefined): readonly boolean[] {
  if (!Array.isArray(days) || days.length !== 7) return [...DEFAULT_CALENDAR_WORKING_DAYS];
  return days.map((day) => day === true);
}

/** 列表展示用：连续工作日用「周一至周五」简写，非连续用顿号分隔；全 false 显示「—」 */
export function formatCalendarWorkingDays(days: readonly boolean[] | null | undefined): string {
  const normalized = normalizeDefaultWorkingDays(days);
  const active = normalized
    .map((working, index) => (working ? index : -1))
    .filter((index) => index >= 0);
  if (active.length === 0) return '—';
  const first = active[0]!;
  const last = active[active.length - 1]!;
  const contiguous = active.length === last - first + 1;
  if (contiguous) {
    return first === last
      ? CALENDAR_WEEKDAY_LABELS[first]!
      : `${CALENDAR_WEEKDAY_LABELS[first]}至${CALENDAR_WEEKDAY_LABELS[last]}`;
  }
  return active.map((index) => CALENDAR_WEEKDAY_LABELS[index]!).join('、');
}

export interface CalendarFormValues {
  code: string;
  name: string;
  /** 周一至周日逐日布尔（提交 7 布尔；旧数据/缺省回显周一至周五） */
  defaultWorkingDays: readonly boolean[];
}
export const EMPTY_CALENDAR_FORM: CalendarFormValues = {
  code: '',
  name: '',
  defaultWorkingDays: [...DEFAULT_CALENDAR_WORKING_DAYS],
};
export function calendarToFormValues(row: CalendarRow): CalendarFormValues {
  return {
    code: row.code,
    name: row.name,
    defaultWorkingDays: [...normalizeDefaultWorkingDays(row.defaultWorkingDays)],
  };
}

export interface CalendarExceptionFormValues {
  calendarId: string;
  date: string;
  isWorkingDay: boolean;
  name: string;
}
export const EMPTY_CALENDAR_EXCEPTION_FORM: CalendarExceptionFormValues = {
  calendarId: '',
  date: '',
  isWorkingDay: false,
  name: '',
};
export function calendarExceptionToFormValues(row: CalendarExceptionRow): CalendarExceptionFormValues {
  return { calendarId: row.calendarId, date: row.date, isWorkingDay: row.isWorkingDay, name: row.name };
}

export const CALENDAR_KNOWN_FIELDS = ['code', 'name', 'defaultWorkingDays'] as const;
export const CALENDAR_EXCEPTION_KNOWN_FIELDS = [
  'calendarId',
  'date',
  'isWorkingDay',
  'name',
] as const;

export function validateCalendarForm(
  values: CalendarFormValues,
  context: { readonly calendars?: readonly CalendarRow[]; readonly editingRow?: CalendarRow | null } = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const codeError = validateCodeField(values.code, '日历编码', {
    existingCodes: (context.calendars ?? []).map((c) => c.code),
    currentCode: context.editingRow?.code ?? null,
  });
  if (codeError) errors.code = codeError;
  const nameError = validateTextRequired(values.name, '日历名称');
  if (nameError) errors.name = nameError;
  // 默认周工作模式：与后端同口径（7 天逐日布尔、至少一天工作日）；服务端 400 field=defaultWorkingDays 同字段
  const workingDays = values.defaultWorkingDays;
  if (!Array.isArray(workingDays) || workingDays.length !== 7) {
    errors.defaultWorkingDays = `默认工作日必须逐日配置 7 天（周一至周日），收到 ${
      Array.isArray(workingDays) ? workingDays.length : 0
    } 天。`;
  } else if (!workingDays.every((day) => typeof day === 'boolean')) {
    errors.defaultWorkingDays = '默认工作日每一项必须是布尔值（工作日 true / 非工作日 false）。';
  } else if (!workingDays.some((day) => day === true)) {
    errors.defaultWorkingDays = '默认工作日至少需要一天为工作日，否则提前期倒排无解。';
  }
  return errors;
}

export function buildCalendarPayload(values: CalendarFormValues): Record<string, unknown> {
  return {
    code: values.code.trim(),
    name: values.name.trim(),
    defaultWorkingDays: values.defaultWorkingDays.map((day) => day === true),
  };
}

export async function submitCalendar(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: CalendarFormValues;
  readonly editingId: string | null;
  readonly editingRow?: CalendarRow | null;
  readonly calendars?: readonly CalendarRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) => validateCalendarForm(v, { calendars: params.calendars, editingRow: params.editingRow ?? null }),
    buildPayload: (v) => buildCalendarPayload(v),
    request: params.request,
    collectionPath: MASTER_CALENDAR_PATH,
    itemPath: calendarPath,
    knownFields: CALENDAR_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopCalendar(
  request: ApiRequester,
  calendarId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: calendarPath(calendarId), reload });
}

export interface CalendarExceptionValidationContext {
  readonly calendars?: readonly CalendarRow[];
  readonly exceptions?: readonly CalendarExceptionRow[];
  readonly editingRow?: CalendarExceptionRow | null;
}

export function validateCalendarExceptionForm(
  values: CalendarExceptionFormValues,
  context: CalendarExceptionValidationContext = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const calendars = context.calendars ?? [];
  const calendarId = values.calendarId.trim();
  if (calendarId === '') errors.calendarId = '工作日历必填。';
  else if (calendars.length > 0 && !calendars.some((c) => c.calendarId === calendarId)) {
    errors.calendarId = '工作日历不存在或不属于当前组织。';
  }
  const dateError = validateDateField(values.date, '例外日期', true);
  if (dateError) errors.date = dateError;
  const nameError = validateTextRequired(values.name, '例外名称');
  if (nameError) errors.name = nameError;
  if (!dateError) {
    const date = values.date.trim();
    const duplicate = (context.exceptions ?? []).some(
      (e) =>
        e.calendarId === calendarId &&
        e.date === date &&
        e.exceptionId !== (context.editingRow?.exceptionId ?? null),
    );
    if (duplicate) {
      errors.date = `工作日历 ${calendarId} 在 ${date} 已存在活动例外日，不能重复录入；请先停用原例外日再重建。`;
    }
  }
  return errors;
}

export function buildCalendarExceptionPayload(
  values: CalendarExceptionFormValues,
): Record<string, unknown> {
  return {
    calendarId: values.calendarId.trim(),
    date: values.date.trim(),
    isWorkingDay: values.isWorkingDay,
    name: values.name.trim(),
  };
}

export async function submitCalendarException(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: CalendarExceptionFormValues;
  readonly editingId: string | null;
  readonly editingRow?: CalendarExceptionRow | null;
  readonly calendars?: readonly CalendarRow[];
  readonly exceptions?: readonly CalendarExceptionRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) =>
      validateCalendarExceptionForm(v, {
        calendars: params.calendars,
        exceptions: params.exceptions,
        editingRow: params.editingRow ?? null,
      }),
    buildPayload: (v) => buildCalendarExceptionPayload(v),
    request: params.request,
    collectionPath: `${MASTER_CALENDAR_PATH}/exceptions`,
    itemPath: calendarExceptionPath,
    knownFields: CALENDAR_EXCEPTION_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopCalendarException(
  request: ApiRequester,
  exceptionId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: calendarExceptionPath(exceptionId), reload });
}

/* ───────────── MRP-10 预测批次与行 ───────────── */

export interface ForecastBatchFormValues {
  batchNo: string;
  source: string;
  sourceBatch: string;
}
export const EMPTY_FORECAST_BATCH_FORM: ForecastBatchFormValues = {
  batchNo: '',
  source: 'excel',
  sourceBatch: '',
};
export function forecastBatchToFormValues(row: ForecastBatchRow): ForecastBatchFormValues {
  return { batchNo: row.batchNo, source: row.source, sourceBatch: row.sourceBatch ?? '' };
}

export interface ForecastLineFormValues {
  batchId: string;
  materialId: string;
  weekBucketStart: string;
  qty: number | null;
}
export const EMPTY_FORECAST_LINE_FORM: ForecastLineFormValues = {
  batchId: '',
  materialId: '',
  weekBucketStart: '',
  qty: null,
};
export function forecastLineToFormValues(row: ForecastLineRow): ForecastLineFormValues {
  return {
    batchId: row.batchId,
    materialId: row.materialId,
    weekBucketStart: row.weekBucketStart,
    qty: row.qty,
  };
}

export const FORECAST_BATCH_KNOWN_FIELDS = ['batchNo', 'source', 'sourceBatch'] as const;
export const FORECAST_LINE_KNOWN_FIELDS = [
  'batchId',
  'materialId',
  'weekBucketStart',
  'qty',
] as const;

export function validateForecastBatchForm(
  values: ForecastBatchFormValues,
  context: { readonly batches?: readonly ForecastBatchRow[]; readonly editingRow?: ForecastBatchRow | null } = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const codeError = validateCodeField(values.batchNo, '预测批次号', {
    existingCodes: (context.batches ?? []).map((b) => b.batchNo),
    currentCode: context.editingRow?.batchNo ?? null,
  });
  if (codeError) errors.batchNo = codeError;
  if (!FORECAST_SOURCES.includes(values.source as (typeof FORECAST_SOURCES)[number])) {
    errors.source = '来源必填（ERP 同步 / Excel 上传）。';
  }
  const sourceBatchError = validateTextOptional(values.sourceBatch, '来源批次', CODE_MAX_LENGTH);
  if (sourceBatchError) errors.sourceBatch = sourceBatchError;
  return errors;
}

export function buildForecastBatchPayload(
  values: ForecastBatchFormValues,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    batchNo: values.batchNo.trim(),
    source: values.source,
  };
  if (values.sourceBatch.trim() !== '') payload.sourceBatch = values.sourceBatch.trim();
  return payload;
}

export async function submitForecastBatch(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: ForecastBatchFormValues;
  readonly editingId: string | null;
  readonly editingRow?: ForecastBatchRow | null;
  readonly batches?: readonly ForecastBatchRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) =>
      validateForecastBatchForm(v, { batches: params.batches, editingRow: params.editingRow ?? null }),
    buildPayload: (v) => buildForecastBatchPayload(v),
    request: params.request,
    collectionPath: `${DEMAND_FORECASTS_PATH}/batches`,
    itemPath: forecastBatchPath,
    knownFields: FORECAST_BATCH_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopForecastBatch(params: {
  readonly request: ApiRequester;
  readonly batchId: string;
  readonly reload: () => void;
}): Promise<WriteOutcome> {
  // Q2：只调一次 DELETE（服务端同事务连带停用未冲销活动行）；前端不得循环停行
  return stopEntity({
    request: params.request,
    path: forecastBatchPath(params.batchId),
    reload: params.reload,
  });
}

export interface ForecastBatchVoidImpact {
  readonly batchId: string;
  readonly willVoidCount: number;
  readonly retainCount: number;
}

/** Q2 只读预查询：`GET /api/v1/demand/forecasts/batches/{batchId}/void-impact` */
export async function fetchForecastBatchVoidImpact(
  request: ApiRequester,
  batchId: string,
): Promise<ForecastBatchVoidImpact> {
  const path = forecastBatchVoidImpactPath(batchId);
  const raw = await request.request<unknown>(path);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(path, 0, 'INVALID_RESPONSE', '停用影响返回格式不正确。');
  }
  const obj = raw as Record<string, unknown>;
  const willVoidCount = obj.willVoidCount;
  const retainCount = obj.retainCount;
  if (
    typeof willVoidCount !== 'number' ||
    !Number.isFinite(willVoidCount) ||
    typeof retainCount !== 'number' ||
    !Number.isFinite(retainCount)
  ) {
    throw new ApiError(path, 0, 'INVALID_RESPONSE', '停用影响缺少有效的停用 / 保留行数。');
  }
  return {
    batchId: typeof obj.batchId === 'string' && obj.batchId !== '' ? obj.batchId : batchId,
    willVoidCount,
    retainCount,
  };
}

export interface ForecastBatchStopPrefetch {
  readonly batchId: string;
  readonly impact: ForecastBatchVoidImpact | null;
  /** impact 预取失败原因（诚实回退：不编造 N/M） */
  readonly impactError: string | null;
}

/** 弹窗打开时的 impact 预取；失败不抛，返回诚实回退信息（由弹窗显示不含具体数字的说明） */
export async function prefetchForecastBatchVoidImpact(
  request: ApiRequester,
  batchId: string,
): Promise<ForecastBatchStopPrefetch> {
  try {
    const impact = await fetchForecastBatchVoidImpact(request, batchId);
    return { batchId, impact, impactError: null };
  } catch (raw) {
    const error = toApiError(raw, forecastBatchVoidImpactPath(batchId));
    return { batchId, impact: null, impactError: error.message };
  }
}

export function validateForecastLineForm(
  values: ForecastLineFormValues,
  context: {
    readonly batches?: readonly ForecastBatchRow[];
    readonly materials?: readonly MaterialRow[];
    readonly editingRow?: ForecastLineRow | null;
  } = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const batches = context.batches ?? [];
  const materials = context.materials ?? [];
  const batchId = values.batchId.trim();
  if (batchId === '') errors.batchId = '预测批次必填。';
  else if (batches.length > 0 && !batches.some((b) => b.batchId === batchId)) {
    errors.batchId = '预测批次不存在或不属于当前组织。';
  }
  const materialId = values.materialId.trim();
  if (materialId === '') errors.materialId = '物料必填。';
  else if (materials.length > 0 && !materials.some((m) => m.materialId === materialId)) {
    errors.materialId = '物料不存在或不属于当前组织。';
  }
  // Q4：周桶起始日必须周一（服务端 400 `details.field='weekBucketStart'` 兜底）
  const dateError = validateDateField(values.weekBucketStart, '周桶起始日（周一）', true);
  if (dateError) errors.weekBucketStart = dateError;
  else if (!isMondayDate(values.weekBucketStart.trim())) {
    errors.weekBucketStart = `周桶起始日 ${values.weekBucketStart.trim()} 不是周一；周桶必须从周一开始。`;
  }
  const qtyError = validateNumberValue(values.qty, '预测数量', { required: true, minExclusive: true });
  if (qtyError) errors.qty = qtyError;
  const editingRow = context.editingRow ?? null;
  if (
    editingRow !== null &&
    editingRow.offsetQty > 0 &&
    values.qty !== null &&
    values.qty !== editingRow.qty &&
    !errors.qty
  ) {
    errors.qty = `预测行已被冲销 ${editingRow.offsetQty}，不能改量；请作废后重新录入，或走冲销回写。`;
  }
  return errors;
}

export function buildForecastLinePayload(
  values: ForecastLineFormValues,
): Record<string, unknown> {
  return {
    batchId: values.batchId.trim(),
    materialId: values.materialId.trim(),
    weekBucketStart: values.weekBucketStart.trim(),
    qty: values.qty ?? 0,
  };
}

export async function submitForecastLine(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: ForecastLineFormValues;
  readonly editingId: string | null;
  readonly editingRow?: ForecastLineRow | null;
  readonly batches?: readonly ForecastBatchRow[];
  readonly materials?: readonly MaterialRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) =>
      validateForecastLineForm(v, {
        batches: params.batches,
        materials: params.materials,
        editingRow: params.editingRow ?? null,
      }),
    buildPayload: (v) => buildForecastLinePayload(v),
    request: params.request,
    collectionPath: `${DEMAND_FORECASTS_PATH}/lines`,
    itemPath: forecastLinePath,
    knownFields: FORECAST_LINE_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopForecastLine(
  request: ApiRequester,
  lineId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: forecastLinePath(lineId), reload });
}

/* ───────────── MRP-11 销售订单行 ───────────── */

export interface OrderLineFormValues {
  orderNo: string;
  lineNo: number | null;
  materialId: string;
  qty: number | null;
  /** 请求交付日（doc 76 · D-3）：落周桶与运算输入 */
  deliveryDate: string;
  customerId: string;
  status: string;
  /* ── 迁移 0026 扩充（doc 76；全部可选、只存录入值不参与运算） ── */
  orderDate?: string;
  salesUnit?: string;
  baseUnit?: string;
  conversionRate?: number | null;
  customerPoNo?: string;
  promisedDeliveryDate?: string;
  amountExclTax?: number | null;
  taxAmount?: number | null;
  amountInclTax?: number | null;
  receiver?: string;
  receiverAddress?: string;
  receiverContact?: string;
  receiverPhone?: string;
  sourceType?: string;
  sourceNo?: string;
  contractNo?: string;
  projectNo?: string;
  salesDept?: string;
  salesperson?: string;
  priority?: string;
  closeReason?: string;
  note?: string;
}

export const EMPTY_ORDER_LINE_FORM: OrderLineFormValues = {
  orderNo: '',
  lineNo: 1,
  materialId: '',
  qty: null,
  deliveryDate: '',
  customerId: '',
  status: 'draft',
  orderDate: '',
  salesUnit: '',
  baseUnit: '',
  conversionRate: null,
  customerPoNo: '',
  promisedDeliveryDate: '',
  amountExclTax: null,
  taxAmount: null,
  amountInclTax: null,
  receiver: '',
  receiverAddress: '',
  receiverContact: '',
  receiverPhone: '',
  sourceType: '',
  sourceNo: '',
  contractNo: '',
  projectNo: '',
  salesDept: '',
  salesperson: '',
  priority: '',
  closeReason: '',
  note: '',
};

export function orderLineToFormValues(row: OrderLineRow): OrderLineFormValues {
  return {
    orderNo: row.orderNo,
    lineNo: row.lineNo,
    materialId: row.materialId,
    qty: row.qty,
    deliveryDate: row.deliveryDate,
    customerId: row.customerId,
    status: row.status,
    orderDate: row.orderDate ?? '',
    salesUnit: row.salesUnit ?? '',
    baseUnit: row.baseUnit ?? '',
    conversionRate: row.conversionRate ?? null,
    customerPoNo: row.customerPoNo ?? '',
    promisedDeliveryDate: row.promisedDeliveryDate ?? '',
    amountExclTax: row.amountExclTax ?? null,
    taxAmount: row.taxAmount ?? null,
    amountInclTax: row.amountInclTax ?? null,
    receiver: row.receiver ?? '',
    receiverAddress: row.receiverAddress ?? '',
    receiverContact: row.receiverContact ?? '',
    receiverPhone: row.receiverPhone ?? '',
    sourceType: row.sourceType ?? '',
    sourceNo: row.sourceNo ?? '',
    contractNo: row.contractNo ?? '',
    projectNo: row.projectNo ?? '',
    salesDept: row.salesDept ?? '',
    salesperson: row.salesperson ?? '',
    priority: row.priority ?? '',
    closeReason: row.closeReason ?? '',
    note: row.note ?? '',
  };
}

export const ORDER_LINE_KNOWN_FIELDS = [
  'orderNo',
  'lineNo',
  'materialId',
  'qty',
  'deliveryDate',
  'customerId',
  'status',
  'orderDate',
  'salesUnit',
  'baseUnit',
  'conversionRate',
  'customerPoNo',
  'promisedDeliveryDate',
  'amountExclTax',
  'taxAmount',
  'amountInclTax',
  'receiver',
  'receiverAddress',
  'receiverContact',
  'receiverPhone',
  'sourceType',
  'sourceNo',
  'contractNo',
  'projectNo',
  'salesDept',
  'salesperson',
  'priority',
  'closeReason',
  'note',
] as const;

export function validateOrderLineForm(
  values: OrderLineFormValues,
  context: {
    readonly materials?: readonly MaterialRow[];
    readonly customers?: readonly CustomerRow[];
    readonly editingRow?: OrderLineRow | null;
  } = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const orderNoError = validateCodeField(values.orderNo, '订单号');
  if (orderNoError) errors.orderNo = orderNoError;
  const lineNoError = validateNumberValue(values.lineNo, '行号', {
    required: true,
    integer: true,
    min: 1,
  });
  if (lineNoError) errors.lineNo = lineNoError;
  const materials = context.materials ?? [];
  const materialId = values.materialId.trim();
  if (materialId === '') errors.materialId = '物料必填。';
  else if (materials.length > 0 && !materials.some((m) => m.materialId === materialId)) {
    errors.materialId = '物料不存在或不属于当前组织。';
  }
  const customers = context.customers ?? [];
  const customerId = values.customerId.trim();
  if (customerId === '') errors.customerId = '客户必填。';
  else if (customers.length > 0 && !customers.some((c) => c.customerId === customerId)) {
    errors.customerId = '客户不存在或不属于当前组织。';
  }
  const qtyError = validateNumberValue(values.qty, '订单数量', { required: true, minExclusive: true });
  if (qtyError) errors.qty = qtyError;
  const deliveryError = validateDateField(values.deliveryDate, '请求交付日期', true);
  if (deliveryError) errors.deliveryDate = deliveryError;
  /* ── doc 76 · 迁移 0026 新增必填（11 必填集的 4 个新成员）——inline 校验与服务端同口径 ── */
  const orderDateError = validateDateField(values.orderDate ?? '', '订单日期', true);
  if (orderDateError) errors.orderDate = orderDateError;
  if ((values.salesUnit ?? '').trim() === '') errors.salesUnit = '销售单位必填（缺省带出物料基本单位）。';
  if ((values.baseUnit ?? '').trim() === '') errors.baseUnit = '基本单位必填（缺省带出物料基本单位）。';
  if (values.conversionRate !== null && values.conversionRate !== undefined && values.conversionRate <= 0) {
    errors.conversionRate = '换算率必须大于 0。';
  }
  if ((values.promisedDeliveryDate ?? '') !== '') {
    const promisedError = validateDateField(values.promisedDeliveryDate ?? '', '承诺交付日期', false);
    if (promisedError) errors.promisedDeliveryDate = promisedError;
  }
  if (!ORDER_STATUSES.includes(values.status as (typeof ORDER_STATUSES)[number])) {
    errors.status = '订单状态必填（草稿 / 已审核 / 已关闭）。';
  }
  const editingRow = context.editingRow ?? null;
  if (
    editingRow !== null &&
    editingRow.offsetQty > 0 &&
    values.qty !== null &&
    values.qty !== editingRow.qty &&
    !errors.qty
  ) {
    errors.qty = `销售订单行已被冲销 ${editingRow.offsetQty}，不能改量；请作废后重新录入，或走冲销回写。`;
  }
  return errors;
}

export function buildOrderLinePayload(values: OrderLineFormValues): Record<string, unknown> {
  return {
    orderNo: values.orderNo.trim(),
    lineNo: values.lineNo ?? 1,
    materialId: values.materialId.trim(),
    qty: values.qty ?? 0,
    deliveryDate: values.deliveryDate.trim(),
    customerId: values.customerId.trim(),
    status: values.status,
    orderDate: (values.orderDate ?? '').trim() || undefined,
    salesUnit: (values.salesUnit ?? '').trim() || undefined,
    baseUnit: (values.baseUnit ?? '').trim() || undefined,
    conversionRate: values.conversionRate ?? undefined,
    customerPoNo: (values.customerPoNo ?? '').trim() || undefined,
    promisedDeliveryDate: (values.promisedDeliveryDate ?? '').trim() || undefined,
    amountExclTax: values.amountExclTax ?? undefined,
    taxAmount: values.taxAmount ?? undefined,
    amountInclTax: values.amountInclTax ?? undefined,
    receiver: (values.receiver ?? '').trim() || undefined,
    receiverAddress: (values.receiverAddress ?? '').trim() || undefined,
    receiverContact: (values.receiverContact ?? '').trim() || undefined,
    receiverPhone: (values.receiverPhone ?? '').trim() || undefined,
    sourceType: (values.sourceType ?? '').trim() || undefined,
    sourceNo: (values.sourceNo ?? '').trim() || undefined,
    contractNo: (values.contractNo ?? '').trim() || undefined,
    projectNo: (values.projectNo ?? '').trim() || undefined,
    salesDept: (values.salesDept ?? '').trim() || undefined,
    salesperson: (values.salesperson ?? '').trim() || undefined,
    priority: (values.priority ?? '').trim() || undefined,
    closeReason: (values.closeReason ?? '').trim() || undefined,
    note: (values.note ?? '').trim() || undefined,
  };
}

export async function submitOrderLine(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: OrderLineFormValues;
  readonly editingId: string | null;
  readonly editingRow?: OrderLineRow | null;
  readonly materials?: readonly MaterialRow[];
  readonly customers?: readonly CustomerRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) =>
      validateOrderLineForm(v, {
        materials: params.materials,
        customers: params.customers,
        editingRow: params.editingRow ?? null,
      }),
    buildPayload: (v) => buildOrderLinePayload(v),
    request: params.request,
    collectionPath: `${DEMAND_ORDERS_PATH}/lines`,
    itemPath: orderLinePath,
    knownFields: ORDER_LINE_KNOWN_FIELDS,
    reload: params.reload,
  });
}

/** doc 77 · D-6 反审核：approved → draft（零新状态；服务端 write() 同事务审计） */
export async function unapproveOrderLine(
  request: ApiRequester,
  lineId: string,
): Promise<void> {
  await request.request(`/api/v1/demand/orders/lines/${encodeURIComponent(lineId)}:unapprove`, { method: 'POST' });
}

/** doc 88 · UX 快赢批：前端 CSV 导出（UTF-8 BOM 兼容 Excel 直开；triggerBlobDownload 同一下载通道） */
export function downloadCsv(fileName: string, rows: readonly (string | number | null)[][], deps: DownloadDeps = {}): void {
  const csv = rows
    .map((row) => row.map((cell) => {
      const text = cell === null || cell === undefined ? '' : String(cell);
      return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    }).join(','))
    .join('\r\n');
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
  triggerBlobDownload(blob, fileName, deps);
}

/** doc 88 · UX 快赢批：关单专用动作（仅 approved 可关；服务端 :close 写审计） */
export async function closeOrderLine(
  request: ApiRequester,
  lineId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  const outcome = await request.request<WriteOutcome>(`${orderLinePath(lineId)}:close`, {
    method: 'POST',
    body: {},
  });
  reload();
  return outcome;
}

/** doc 88 · UX 快赢批：审核（draft → approved，PUT 改状态；closed 不可经此路径） */
export async function approveOrderLine(
  request: ApiRequester,
  lineId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  const outcome = await request.request<WriteOutcome>(orderLinePath(lineId), {
    method: 'PUT',
    body: { status: 'approved' },
  });
  reload();
  return outcome;
}

export async function stopOrderLine(
  request: ApiRequester,
  lineId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: orderLinePath(lineId), reload });
}

/* ───────────── MRP-13 / MRP-14 供应批次 ───────────── */

export interface SupplyBatchFormValues {
  materialId: string;
  batchNo: string;
  supplyType: string;
  qty: number | null;
  expectedDate: string;
  sourceDocNo: string;
}

export const EMPTY_SUPPLY_BATCH_FORM: SupplyBatchFormValues = {
  materialId: '',
  batchNo: '',
  supplyType: 'on-hand',
  qty: null,
  expectedDate: '',
  sourceDocNo: '',
};

export function supplyBatchToFormValues(row: SupplyBatchRow): SupplyBatchFormValues {
  return {
    materialId: row.materialId,
    batchNo: row.batchNo,
    supplyType: row.supplyType,
    qty: row.qty,
    expectedDate: row.expectedDate ?? '',
    sourceDocNo: row.sourceDocNo ?? '',
  };
}

export interface OnHandBatchFormValues {
  materialId: string;
  batchNo: string;
  qty: number | null;
}

export const EMPTY_ON_HAND_BATCH_FORM: OnHandBatchFormValues = {
  materialId: '',
  batchNo: '',
  qty: null,
};

export const SUPPLY_BATCH_KNOWN_FIELDS = [
  'materialId',
  'batchNo',
  'supplyType',
  'qty',
  'expectedDate',
  'sourceDocNo',
] as const;

export function supplyNeedsSource(supplyType: string): boolean {
  return supplyType === 'purchase-in-transit' || supplyType === 'production-wip';
}

export interface SupplyBatchValidationContext {
  readonly materials?: readonly MaterialRow[];
  readonly batches?: readonly SupplyBatchRow[];
  readonly editingRow?: SupplyBatchRow | null;
}

export function validateSupplyBatchForm(
  values: SupplyBatchFormValues,
  context: SupplyBatchValidationContext = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const materials = context.materials ?? [];
  const materialId = values.materialId.trim();
  if (materialId === '') errors.materialId = '物料必填。';
  else if (materials.length > 0 && !materials.some((m) => m.materialId === materialId)) {
    errors.materialId = '物料不存在或不属于当前组织。';
  }
  const batchNoError = validateCodeField(values.batchNo, '供应批次号', {
    existingCodes: (context.batches ?? []).map((b) => b.batchNo),
    currentCode: context.editingRow?.batchNo ?? null,
  });
  if (batchNoError) errors.batchNo = batchNoError;
  if (!SUPPLY_TYPES.includes(values.supplyType as (typeof SUPPLY_TYPES)[number])) {
    errors.supplyType = '供应类型必填。';
  }
  const qtyError = validateNumberValue(values.qty, '供应数量', { required: true, minExclusive: true });
  if (qtyError) errors.qty = qtyError;
  const needsSource = supplyNeedsSource(values.supplyType);
  const expectedError = validateDateField(values.expectedDate, '预计到货 / 完工日期', needsSource);
  if (expectedError) errors.expectedDate = expectedError;
  if (needsSource && values.sourceDocNo.trim() === '') {
    errors.sourceDocNo = '源单据号必填。';
  } else {
    const sourceError = validateTextOptional(values.sourceDocNo, '源单据号', CODE_MAX_LENGTH);
    if (sourceError) errors.sourceDocNo = sourceError;
  }
  return errors;
}

export function buildSupplyBatchPayload(values: SupplyBatchFormValues): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    materialId: values.materialId.trim(),
    batchNo: values.batchNo.trim(),
    supplyType: values.supplyType,
    qty: values.qty ?? 0,
  };
  if (values.expectedDate.trim() !== '') payload.expectedDate = values.expectedDate.trim();
  if (values.sourceDocNo.trim() !== '') payload.sourceDocNo = values.sourceDocNo.trim();
  return payload;
}

export async function submitSupplyBatch(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: SupplyBatchFormValues;
  readonly editingId: string | null;
  readonly editingRow?: SupplyBatchRow | null;
  readonly materials?: readonly MaterialRow[];
  readonly batches?: readonly SupplyBatchRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: params.editingId,
    validate: (v) =>
      validateSupplyBatchForm(v, {
        materials: params.materials,
        batches: params.batches,
        editingRow: params.editingRow ?? null,
      }),
    buildPayload: (v) => buildSupplyBatchPayload(v),
    request: params.request,
    collectionPath: SUPPLY_BATCHES_PATH,
    itemPath: supplyBatchPath,
    knownFields: SUPPLY_BATCH_KNOWN_FIELDS,
    reload: params.reload,
  });
}

export async function stopSupplyBatch(
  request: ApiRequester,
  batchId: string,
  reload: () => void,
): Promise<WriteOutcome> {
  return stopEntity({ request, path: supplyBatchPath(batchId), reload });
}

export function validateOnHandBatchForm(
  values: OnHandBatchFormValues,
  context: {
    readonly materials?: readonly MaterialRow[];
    readonly onHandBatches?: readonly SupplyBatchRow[];
  } = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  const materials = context.materials ?? [];
  const materialId = values.materialId.trim();
  if (materialId === '') errors.materialId = '物料必填。';
  else if (materials.length > 0 && !materials.some((m) => m.materialId === materialId)) {
    errors.materialId = '物料不存在或不属于当前组织。';
  }
  const batchNoError = validateCodeField(values.batchNo, '批次号', {
    existingCodes: (context.onHandBatches ?? []).map((b) => b.batchNo),
  });
  if (batchNoError) errors.batchNo = batchNoError;
  const qtyError = validateNumberValue(values.qty, '数量', { required: true, minExclusive: true });
  if (qtyError) errors.qty = qtyError;
  return errors;
}

/** MRP-13 录入现存批次：仅物料 / 批次号 / 数量，`supplyType='on-hand'` 预选固定 */
export function buildOnHandBatchPayload(values: OnHandBatchFormValues): Record<string, unknown> {
  return {
    materialId: values.materialId.trim(),
    batchNo: values.batchNo.trim(),
    supplyType: 'on-hand',
    qty: values.qty ?? 0,
  };
}

export async function submitOnHandBatch(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: OnHandBatchFormValues;
  readonly materials?: readonly MaterialRow[];
  readonly onHandBatches?: readonly SupplyBatchRow[];
}): Promise<WriteOutcome> {
  return submitEntityForm({
    values: params.values,
    editingId: null,
    validate: (v) =>
      validateOnHandBatchForm(v, { materials: params.materials, onHandBatches: params.onHandBatches }),
    buildPayload: (v) => buildOnHandBatchPayload(v),
    request: params.request,
    collectionPath: SUPPLY_BATCHES_PATH,
    itemPath: supplyBatchPath,
    knownFields: SUPPLY_BATCH_KNOWN_FIELDS,
    reload: params.reload,
  });
}

/* ───────────── MRP-13 库存快照录入（doc 57 · O8b1 / PRD 5.5.1「手工录入或导入库存快照」） ───────────── */

/** 快照资源前缀：POST = 生成一份新快照；GET 两条只读（没有任何改删口，见 `INVENTORY_SNAPSHOT_*` 注） */
export const SUPPLY_INVENTORY_SNAPSHOTS_PATH = '/api/v1/supply/inventory-snapshots';
export const inventorySnapshotLinesPath = (snapshotNo: string): string =>
  `${SUPPLY_INVENTORY_SNAPSHOTS_PATH}/${encodeURIComponent(snapshotNo)}/lines`;

/**
 * 一行录入值。数量用 `number | null`：**null 是「没填」，0 是「填了 0」**——
 * PRD 5.5.1 把这条写进字段表（即时库存可为 0 但必填），合并成 0 就把「没数」读成「没库存」。
 */
export interface InventorySnapshotRowForm {
  materialId: string;
  onHand: number | null;
  inTransit: number | null;
  allocated: number | null;
}

export interface InventorySnapshotFormValues {
  /** 留空 = 服务端按组织时区取当日（屏侧不自己算「今天」，跨时区会算出错那一天） */
  snapshotDate: string;
  rows: readonly InventorySnapshotRowForm[];
}

export const EMPTY_INVENTORY_SNAPSHOT_ROW: InventorySnapshotRowForm = {
  materialId: '',
  onHand: null,
  inTransit: null,
  allocated: null,
};

export const EMPTY_INVENTORY_SNAPSHOT_FORM: InventorySnapshotFormValues = {
  snapshotDate: '',
  rows: [{ ...EMPTY_INVENTORY_SNAPSHOT_ROW }],
};

export function emptyInventorySnapshotRow(): InventorySnapshotRowForm {
  return { ...EMPTY_INVENTORY_SNAPSHOT_ROW };
}

/**
 * 录入口的本地预检：只挡「填错形状」这一类必然被服务端拒的输入，
 * **不复算领域规则**（一次最多多少行、编码在不在档案、行级数值口径都以服务端为准——
 * 屏侧另写一份 500 行上限或档案判定，两份判据迟早漂）。
 */
export function validateInventorySnapshotForm(
  values: InventorySnapshotFormValues,
  context: { readonly materials: readonly MaterialRow[] } = { materials: [] },
): Record<string, string> {
  const errors: Record<string, string> = {};
  const date = values.snapshotDate.trim();
  if (date !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    errors.snapshotDate = '快照日期格式必须是 YYYY-MM-DD；留空表示按组织时区当日。';
  } else if (date !== '' && !isRealDate(date)) {
    errors.snapshotDate = '快照日期必须是真实存在的日期。';
  }
  if (values.rows.length === 0) {
    errors.rows = '库存快照至少要有一行；空表不生成快照。';
    return errors;
  }
  const seen = new Map<string, number>();
  values.rows.forEach((row, index) => {
    const materialId = row.materialId.trim();
    if (materialId === '') {
      errors[`row${index}.materialId`] = '物料必填。';
    } else if (
      context.materials.length > 0 &&
      !context.materials.some((material) => material.materialId === materialId)
    ) {
      errors[`row${index}.materialId`] = '物料不存在或不属于当前组织。';
    }
    if (seen.has(materialId) && materialId !== '') {
      errors[`row${index}.materialId`] = `第 ${String((seen.get(materialId) ?? 0) + 1)} 行已选过同一颗料；一份快照一颗料只能一行。`;
    } else if (materialId !== '') {
      seen.set(materialId, index);
    }
    // 可为 0、不可为负、不许留空（三条都与服务端同判据，这里只是把红字放对位置）
    for (const field of ['onHand', 'inTransit', 'allocated'] as const) {
      const value = row[field];
      const label = INVENTORY_QTY_LABEL[field];
      if (value === null || value === undefined) {
        if (field === 'onHand') errors[`row${index}.onHand`] = '即时库存必填：可为 0，但留空表示没有数。';
        continue;
      }
      if (!Number.isFinite(value)) errors[`row${index}.${field}`] = `${label}必须是数字。`;
      else if (value < 0) errors[`row${index}.${field}`] = `${label}不可为负（可为 0）。`;
    }
  });
  return errors;
}

export const INVENTORY_QTY_LABEL: Readonly<Record<'onHand' | 'inTransit' | 'allocated', string>> = {
  onHand: '即时库存',
  inTransit: '在途数量',
  allocated: '已分配数量',
};

/** 提交体按**物料编码**给（PRD 5.5.1 字段表的业务侧口径；标识由服务端按档案换） */
export function buildInventorySnapshotPayload(
  values: InventorySnapshotFormValues,
  materials: readonly MaterialRow[],
): Record<string, unknown> {
  const codeById = new Map(materials.map((material) => [material.materialId, material.code]));
  const date = values.snapshotDate.trim();
  return {
    ...(date === '' ? {} : { snapshotDate: date }),
    rows: values.rows.map((row) => {
      const code = codeById.get(row.materialId) ?? '';
      return {
        materialCode: code,
        onHand: row.onHand,
        // 「不填」原样不填（服务端按 0 计），不要在这里替用户写一个 0 上去
        ...(row.inTransit === null || row.inTransit === undefined ? {} : { inTransit: row.inTransit }),
        ...(row.allocated === null || row.allocated === undefined ? {} : { allocated: row.allocated }),
      };
    }),
  };
}

/** 录入口的返回：在通用 `WriteOutcome` 之外带出服务端算好的两个结论 */
export interface InventorySnapshotSubmitOutcome {
  readonly ok: boolean;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly captured: InventorySnapshotCaptureEcho | null;
}

export interface InventorySnapshotCaptureEcho {
  readonly snapshotNo?: string;
  readonly lineCount?: number;
  readonly idempotent?: boolean;
  readonly willBeUsedByNextRun?: boolean;
  readonly warning?: string;
}

export async function submitInventorySnapshot(params: {
  readonly request: ApiRequester;
  readonly reload: () => void;
  readonly values: InventorySnapshotFormValues;
  readonly materials: readonly MaterialRow[];
}): Promise<InventorySnapshotSubmitOutcome> {
  const fieldErrors = validateInventorySnapshotForm(params.values, { materials: params.materials });
  if (Object.keys(fieldErrors).length > 0) return { ok: false, fieldErrors, error: null, captured: null };
  let captured: InventorySnapshotCaptureEcho | null = null;
  const outcome = await performWrite(
    params.request,
    SUPPLY_INVENTORY_SNAPSHOTS_PATH,
    'POST',
    buildInventorySnapshotPayload(params.values, params.materials),
    {
      knownFields: ['snapshotDate', 'rows'],
      reload: params.reload,
      onResult: (payload) => {
        captured = (payload ?? null) as InventorySnapshotCaptureEcho | null;
      },
    },
  );
  return { ...outcome, captured };
}
