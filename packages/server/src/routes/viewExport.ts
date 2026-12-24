/**
 * item 10 · M4 · A-8 按视图 / 期间导出 xlsx（locale 区域格式）—— `GET /api/v1/export/view`。
 *
 * doc 79 · SO-4 追加：销售订单清单导出 `GET /api/v1/demand/orders/lines/export`（from/to 按请求交付日期闭区间、
 * 三语表头；**商务三件套列默认不进导出**——客户敏感金额只在界面维护，导出列 = 11 必填 + 选填非商务列）。
 *
 * 参数与口径（产品 2026-12-17 确认）：
 *  - `view` ∈ `plans | grid | kitting | batches | issues`（MRP-04 五页签 slug 直接沿用）；
 *  - `runId` 必填；缺失或不存在（或不属于当前组织）一律 400，`details.field='runId'`；
 *  - `from` / `to` 可选，`YYYY-MM-DD` 真实日期、**闭区间含端点**；`from > to` → 400
 *    （`details.field='from'`，`details.fields=['from','to']`）；仅填一端时按该端单边过滤
 *    （只填 from → `date >= from`；只填 to → `date <= to`）；
 *  - `granularity` ∈ `day|week|month`，**仅 grid 使用**，缺省 `week`；其它视图忽略；
 *  - `locale` ∈ `zh-CN`（默认）|`zh-TW`|`en-US`；非法 → 400 `details.field='locale'`；
 *    服务端当前无账号 / 会话落库语言偏好（会话 locale 固定 `zh-CN`），故以请求显式参数为准，
 *    前端传当前界面 locale；
 *  - `format` 默认 / 仅支持 `xlsx`；其它 → 400 `details.field='format'`。
 *
 * 期间过滤字段（逐视图）：
 *  - plans：`demandDate`；grid：日期列 / 周桶起始日；kitting：`shortageDemandDate`；
 *    batches：`expectedDate`；issues：**无业务日期字段，忽略 from/to 全量导出**。
 *  - kitting / batches 的日期为空行：带 from/to 时排除；不带 from/to 时全量（如实空值）。
 *
 * 数据来源 / 数值口径全部复用既有 MRP-04 读模型（`planRepo.listOrders / listSources /
 * listKitting / listIssues`、`supplyRepo.listSupplyBatches` 与 `buildRequirementGrid`），
 * 不造数、不改算法 / 既有数值；空态导出合法空表（仅表头）。
 *
 * locale 渲染：
 *  - 表头：三语逐列映射（覆盖五视图全部列）；
 *  - 日期：zh-CN `YYYY-MM-DD`、zh-TW `YYYY/MM/DD`、en-US `MM/DD/YYYY`；含时间时保持
 *    `HH:mm` 并追加在日期后（`YYYY-MM-DD HH:mm` 等）；
 *  - 数字：按 locale 的千分位 / 小数格式（`Intl.NumberFormat`，最多 10 位小数，如 `1,234.56`）；
 *    空值（null / undefined / ''）如实空单元格，不造 0；
 *  - 单元格写入区域格式化后的**文本**，便于三语可读与测试校验格式差异。
 *
 * 响应沿用既有 `/api/v1/export` 的 JSON base64 模式（`fileName/contentType/sizeBytes/contentBase64`
 * + `rowCount` + 元数据）；审计记录元数据（view/runId/from/to/granularity/locale/rowCount/fileName），
 * 不写文件内容；只读许可态下 GET 仍可导出（D-AUTH-01）。
 */
import * as XLSX from 'xlsx';
import { buildRequirementGrid, DomainError } from '@mrp/core';
import type {
  BomRepo,
  CustomerRepo,
  DemandRepo,
  MaterialRepo,
  PlanRepo,
  RunRepo,
  SupplierRepo,
  SupplyRepo,
} from '@mrp/core';
import type { RequestContext, Router } from '../http/router';
import { appendAudit, type AuditTrail } from './audit';
/* doc 41 折入②：例外视图复用工作台的装配函数（一份取数，避免界面与导出两种条数） */
import { collectRunExceptions } from './runExceptions';

/*
 * doc 41 §折入②（doc 40 §8② 登记的缺口）：追加第六视图 `exceptions`（例外工作台）。
 * 顺序即界面下拉顺序；`issues` 与 `exceptions` 是两个不同视图——
 * 前者是 5.7.5 的原始诊断行（含「期间批量未收敛」这类运行诊断），
 * 后者是按例外码归类、带处置依据与建议动作的队列（5.7.6），两者行数与字段都不相同。
 */
export const VIEW_EXPORT_VIEWS = ['plans', 'grid', 'kitting', 'batches', 'issues', 'exceptions'] as const;
export type ViewExportView = (typeof VIEW_EXPORT_VIEWS)[number];

export const VIEW_EXPORT_LOCALES = ['zh-CN', 'zh-TW', 'en-US'] as const;
export type ViewExportLocale = (typeof VIEW_EXPORT_LOCALES)[number];

export const VIEW_EXPORT_GRANULARITIES = ['day', 'week', 'month'] as const;
export type ViewExportGranularity = (typeof VIEW_EXPORT_GRANULARITIES)[number];

type ColumnKind = 'text' | 'date' | 'number';

interface ViewExportColumn {
  readonly key: string;
  readonly kind: ColumnKind;
  readonly labels: Readonly<Record<ViewExportLocale, string>>;
}

const col = (
  key: string,
  kind: ColumnKind,
  zhCN: string,
  zhTW: string,
  enUS: string,
): ViewExportColumn => ({
  key,
  kind,
  labels: { 'zh-CN': zhCN, 'zh-TW': zhTW, 'en-US': enUS },
});

export const VIEW_EXPORT_COLUMNS: Readonly<Record<ViewExportView, readonly ViewExportColumn[]>> = {
  plans: [
    col('planId', 'text', '计划标识', '計畫標識', 'Plan ID'),
    col('materialCode', 'text', '物料编码', '物料編碼', 'Material Code'),
    col('materialName', 'text', '物料名称', '物料名稱', 'Material Name'),
    col('planType', 'text', '计划层级', '計畫層級', 'Plan Type'),
    col('planLevel', 'number', '层级', '層級', 'Level'),
    col('grossRequirement', 'number', '毛需求', '毛需求', 'Gross Requirement'),
    col('onHand', 'number', '即时库存', '即時庫存', 'On-hand'),
    col('inTransit', 'number', '预计入库', '預計入庫', 'Expected Receipt'),
    col('allocated', 'number', '已分配', '已分配', 'Allocated'),
    col('netRequirement', 'number', '净需求', '淨需求', 'Net Requirement'),
    col('safetyStock', 'number', '安全库存', '安全庫存', 'Safety Stock'),
    col('suggestedQty', 'number', '建议数量', '建議數量', 'Suggested Qty'),
    col('roundingBasis', 'text', '取整依据', '取整依據', 'Rounding Basis'),
    col('demandDate', 'date', '需求日', '需求日', 'Demand Date'),
    col('latestOrderDate', 'date', '最晚下单日', '最晚下單日', 'Latest Order Date'),
    col('suggestedSupplierId', 'text', '建议供应商', '建議供應商', 'Suggested Supplier'),
    col('riskCode', 'text', '风险', '風險', 'Risk'),
    col('status', 'text', '状态', '狀態', 'Status'),
    col('version', 'number', '版本', '版本', 'Version'),
  ],
  grid: [
    col('planId', 'text', '计划标识', '計畫標識', 'Plan ID'),
    col('materialCode', 'text', '物料编码', '物料編碼', 'Material Code'),
    col('materialName', 'text', '物料名称', '物料名稱', 'Material Name'),
    col('bucketDate', 'date', '需求日期', '需求日期', 'Requirement Date'),
    col('grossRequirement', 'number', '毛需求', '毛需求', 'Gross Requirement'),
    col('minusOnHand', 'number', '减库存', '減庫存', 'Minus On-hand'),
    col('minusInTransit', 'number', '减在途', '減在途', 'Minus In-transit'),
    col('plusExpectedReceipt', 'number', '加预计入库', '加預計入庫', 'Plus Expected Receipt'),
    col('plusAllocated', 'number', '加已分配', '加已分配', 'Plus Allocated'),
    col('netRequirement', 'number', '净需求', '淨需求', 'Net Requirement'),
  ],
  kitting: [
    col('kittingId', 'text', '齐套标识', '齊套標識', 'Kitting ID'),
    col('materialId', 'text', '物料编码', '物料編碼', 'Material Code'),
    col('demandQty', 'number', '需求数量', '需求數量', 'Demand Qty'),
    col('supplyQty', 'number', '供应数量', '供應數量', 'Supply Qty'),
    col('shortageQty', 'number', '齐套缺口', '齊套缺口', 'Shortage Qty'),
    col('shortageDemandDate', 'date', '缺口需求日', '缺口需求日', 'Shortage Demand Date'),
    col('affectedParentMaterialId', 'text', '影响父件', '影響父件', 'Affected Parent Material'),
  ],
  batches: [
    col('batchId', 'text', '批次标识', '批次標識', 'Batch ID'),
    col('runId', 'text', '运算编号', '運算編號', 'Run ID'),
    col('materialId', 'text', '物料编码', '物料編碼', 'Material Code'),
    col('batchNo', 'text', '供应批次号', '供應批次號', 'Batch No'),
    col('supplyType', 'text', '供应类型', '供應類型', 'Supply Type'),
    col('qty', 'number', '批次数量', '批次數量', 'Batch Qty'),
    col('expectedDate', 'date', '预计到货日', '預計到貨日', 'Expected Date'),
    col('sourceDocNo', 'text', '来源单号', '來源單號', 'Source Doc No'),
  ],
  exceptions: [
    col('exceptionCode', 'text', '例外码', '例外碼', 'Exception Code'),
    col('exceptionName', 'text', '例外名称', '例外名稱', 'Exception Name'),
    col('severity', 'text', '级别', '級別', 'Severity'),
    col('materialCode', 'text', '物料编码', '物料編碼', 'Material Code'),
    col('planId', 'text', '关联计划', '關聯計畫', 'Plan ID'),
    col('qty', 'number', '数量', '數量', 'Quantity'),
    col('basis', 'text', '处置依据', '處置依據', 'Disposition Basis'),
    col('action', 'text', '建议动作', '建議動作', 'Suggested Action'),
    col('screen', 'text', '落点屏', '落點螢幕', 'Target Screen'),
    col('statusLabel', 'text', '计划状态', '計畫狀態', 'Plan Status'),
    col('locked', 'text', '锁定', '鎖定', 'Locked'),
  ],
  issues: [
    col('issueId', 'text', '问题标识', '問題標識', 'Issue ID'),
    col('issueCode', 'text', '问题码', '問題碼', 'Issue Code'),
    col('severity', 'text', '级别', '級別', 'Severity'),
    col('materialId', 'text', '物料编码', '物料編碼', 'Material Code'),
    col('demandQty', 'number', '需求', '需求', 'Demand Qty'),
    col('path', 'text', '路径', '路徑', 'Path'),
    col('message', 'text', '消息', '訊息', 'Message'),
  ],
};

const SHEET_NAMES: Readonly<Record<ViewExportView, string>> = {
  plans: '计划清单',
  grid: '需求计算表',
  kitting: '齐套与缺口',
  batches: '供应批次追溯',
  issues: '问题诊断',
  // doc 41 折入②：第六个视图（例外工作台），工作表名与屏上页签同名，便于对表
  exceptions: '例外工作台',
};

export const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/* ───────────── 区域格式（纯函数，导出给单测） ───────────── */

export function formatLocaleDate(value: unknown, locale: ViewExportLocale): string {
  if (value === null || value === undefined) return '';
  const text = String(value).trim();
  if (text === '') return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
  if (!match) return text;
  const year = match[1]!;
  const month = match[2]!;
  const day = match[3]!;
  const datePart =
    locale === 'en-US' ? `${month}/${day}/${year}` : locale === 'zh-TW' ? `${year}/${month}/${day}` : `${year}-${month}-${day}`;
  const hasTime = match[4] !== undefined && match[5] !== undefined;
  return hasTime ? `${datePart} ${match[4]}:${match[5]}` : datePart;
}

export function formatLocaleNumber(value: unknown, locale: ViewExportLocale): string {
  if (value === null || value === undefined || value === '') return '';
  const num = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(num)) return String(value);
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 10, useGrouping: true }).format(num);
}

function formatCell(column: ViewExportColumn, value: unknown, locale: ViewExportLocale): string {
  if (value === null || value === undefined) return '';
  if (column.kind === 'date') return formatLocaleDate(value, locale);
  if (column.kind === 'number') {
    if (typeof value === 'string' && value.trim() === '') return '';
    return formatLocaleNumber(value, locale);
  }
  return String(value);
}

export function viewExportHeaders(view: ViewExportView, locale: ViewExportLocale): string[] {
  return VIEW_EXPORT_COLUMNS[view].map((column) => column.labels[locale]);
}

export function buildViewExportAoa(
  view: ViewExportView,
  locale: ViewExportLocale,
  rows: readonly Readonly<Record<string, unknown>>[],
): string[][] {
  const columns = VIEW_EXPORT_COLUMNS[view];
  const header = columns.map((column) => column.labels[locale]);
  const body = rows.map((row) => columns.map((column) => formatCell(column, row[column.key], locale)));
  return [header, ...body];
}

/* ───────────── doc 79 · SO-4 · 销售订单导出（26 列 = 11 必填 + 选填非商务；商务三件套不进） ───────────── */

export const SALES_ORDER_EXPORT_COLUMNS: readonly ViewExportColumn[] = [
  col('orderNo', 'text', '订单号', '訂單號', 'Order No.'),
  col('lineNo', 'number', '行号', '行號', 'Line No.'),
  col('materialCode', 'text', '物料编码', '物料編碼', 'Material Code'),
  col('customerCode', 'text', '客户编码', '客戶編碼', 'Customer Code'),
  col('qty', 'number', '订单数量', '訂單數量', 'Order Qty'),
  col('deliveryDate', 'date', '请求交付日期', '請求交付日期', 'Requested Delivery Date'),
  col('orderDate', 'date', '订单日期', '訂單日期', 'Order Date'),
  col('salesUnit', 'text', '销售单位', '銷售單位', 'Sales Unit'),
  col('baseUnit', 'text', '基本单位', '基本單位', 'Base Unit'),
  col('conversionRate', 'number', '换算率', '換算率', 'Conversion Rate'),
  col('status', 'text', '订单状态', '訂單狀態', 'Status'),
  col('promisedDeliveryDate', 'date', '承诺交付日期', '承諾交付日期', 'Promised Delivery Date'),
  col('customerPoNo', 'text', '客户PO号', '客戶PO號', 'Customer PO No.'),
  col('receiver', 'text', '收货方', '收貨方', 'Receiver'),
  col('receiverAddress', 'text', '收货地址', '收貨地址', 'Receiver Address'),
  col('receiverContact', 'text', '联系人', '聯繫人', 'Contact'),
  col('receiverPhone', 'text', '电话', '電話', 'Phone'),
  col('sourceType', 'text', '源单类型', '源單類型', 'Source Type'),
  col('sourceNo', 'text', '源单编号', '源單編號', 'Source Doc No.'),
  col('contractNo', 'text', '合同号', '合同號', 'Contract No.'),
  col('projectNo', 'text', '项目号', '項目號', 'Project No.'),
  col('salesDept', 'text', '销售部门', '銷售部門', 'Sales Dept'),
  col('salesperson', 'text', '销售员', '銷售員', 'Salesperson'),
  col('priority', 'text', '优先级', '優先級', 'Priority'),
  col('closeReason', 'text', '关闭原因', '關閉原因', 'Close Reason'),
  col('note', 'text', '备注', '備註', 'Note'),
];

/** 反向口径：商务三件套键不进导出列（任务书机检锚点） */
const SALES_ORDER_COMMERCIAL_KEYS: readonly string[] = ['amountExclTax', 'taxAmount', 'amountInclTax'];

export function salesOrdersExportHeaders(locale: ViewExportLocale): string[] {
  return SALES_ORDER_EXPORT_COLUMNS.map((column) => column.labels[locale]);
}

export function buildSalesOrdersExportAoa(
  locale: ViewExportLocale,
  rows: readonly Readonly<Record<string, unknown>>[],
): string[][] {
  const header = SALES_ORDER_EXPORT_COLUMNS.map((column) => column.labels[locale]);
  const body = rows.map((row) => SALES_ORDER_EXPORT_COLUMNS.map((column) => formatCell(column, row[column.key], locale)));
  return [header, ...body];
}

/** 机检口径：导出列里不允许出现商务三件套任何一键 */
export function salesOrdersExportHasCommercialColumns(): boolean {
  return SALES_ORDER_EXPORT_COLUMNS.some((column) => SALES_ORDER_COMMERCIAL_KEYS.includes(column.key));
}

/* ───────────── 参数校验（纯函数） ───────────── */

function isRealDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export interface ViewExportQuery {
  readonly view: ViewExportView;
  readonly runId: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly granularity: ViewExportGranularity | null;
  readonly locale: ViewExportLocale;
  readonly format: 'xlsx';
}

export function parseViewExportQuery(query: URLSearchParams): ViewExportQuery {
  const rawView = (query.get('view') ?? '').trim();
  if (rawView === '') {
    throw new DomainError('VALIDATION_FAILED', 'view 必填（plans / grid / kitting / batches / issues）。', {
      field: 'view',
    });
  }
  if (!(VIEW_EXPORT_VIEWS as readonly string[]).includes(rawView)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `view 取值非法：${rawView}；只能是 plans / grid / kitting / batches / issues。`,
      { field: 'view' },
    );
  }
  const view = rawView as ViewExportView;

  const runId = (query.get('runId') ?? '').trim();
  if (runId === '') {
    throw new DomainError('VALIDATION_FAILED', 'runId 必填；本接口不静默选择最新运算。', { field: 'runId' });
  }

  const fromRaw = query.get('from');
  const toRaw = query.get('to');
  const from = fromRaw === null || fromRaw.trim() === '' ? null : fromRaw.trim();
  const to = toRaw === null || toRaw.trim() === '' ? null : toRaw.trim();
  if (from !== null && !isRealDate(from)) {
    throw new DomainError('VALIDATION_FAILED', `from ${from} 不是有效的日历日期（YYYY-MM-DD）。`, {
      field: 'from',
    });
  }
  if (to !== null && !isRealDate(to)) {
    throw new DomainError('VALIDATION_FAILED', `to ${to} 不是有效的日历日期（YYYY-MM-DD）。`, {
      field: 'to',
    });
  }
  if (from !== null && to !== null && from > to) {
    throw new DomainError('VALIDATION_FAILED', 'from 不得晚于 to（期间为闭区间，含端点）。', {
      field: 'from',
      fields: ['from', 'to'],
    });
  }

  let granularity: ViewExportGranularity | null = null;
  if (view === 'grid') {
    const raw = (query.get('granularity') ?? '').trim();
    if (raw === '') granularity = 'week';
    else if (!(VIEW_EXPORT_GRANULARITIES as readonly string[]).includes(raw)) {
      throw new DomainError('VALIDATION_FAILED', `granularity 取值非法：${raw}；只能是 day / week / month。`, {
        field: 'granularity',
      });
    } else granularity = raw as ViewExportGranularity;
  }

  const rawLocale = (query.get('locale') ?? '').trim();
  let locale: ViewExportLocale = 'zh-CN';
  if (rawLocale !== '') {
    if (!(VIEW_EXPORT_LOCALES as readonly string[]).includes(rawLocale)) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `locale 取值非法：${rawLocale}；只能是 zh-CN / zh-TW / en-US。`,
        { field: 'locale' },
      );
    }
    locale = rawLocale as ViewExportLocale;
  }

  const rawFormat = (query.get('format') ?? '').trim();
  if (rawFormat !== '' && rawFormat !== 'xlsx') {
    throw new DomainError('VALIDATION_FAILED', `format 仅支持 xlsx，收到：${rawFormat}。`, {
      field: 'format',
    });
  }

  return { view, runId, from, to, granularity, locale, format: 'xlsx' };
}

function inRange(dateValue: string | null | undefined, from: string | null, to: string | null): boolean {
  if (from === null && to === null) return true;
  if (dateValue === null || dateValue === undefined) return false;
  const date = String(dateValue).trim();
  if (date === '') return false;
  if (from !== null && date < from) return false;
  if (to !== null && date > to) return false;
  return true;
}

/* ───────────── 数据读取（复用既有 MRP-04 读模型） ───────────── */

export interface ViewExportDeps {
  readonly materialRepo: MaterialRepo;
  readonly bomRepo: BomRepo;
  readonly demandRepo: DemandRepo;
  /** doc 79 · SO-4：销售订单导出的客户编码映射 */
  readonly customerRepo: CustomerRepo;
  readonly supplyRepo: SupplyRepo;
  readonly runRepo: RunRepo;
  readonly planRepo: PlanRepo;
  /** doc 41：例外视图判定 EX-08 需要供应商合作状态，与工作台端点同一份取数 */
  readonly supplierRepo?: SupplierRepo;
  readonly ids: { next(prefix?: string): string };
  readonly clock: { now(): Date };
  readonly audit?: AuditTrail;
}

type ExportRow = Record<string, unknown>;

async function loadViewRows(
  deps: ViewExportDeps,
  ctx: RequestContext,
  query: ViewExportQuery,
): Promise<ExportRow[]> {
  const { runId, view, from, to } = query;
  if (view === 'plans') {
    const [orders, materials] = await Promise.all([
      deps.planRepo.listOrders(runId),
      deps.materialRepo.listByOrg(ctx.orgId),
    ]);
    const byId = new Map(materials.map((material) => [material.materialId, material]));
    return orders
      .filter((order) => inRange(order.demandDate, from, to))
      .map((order) => {
        const material = byId.get(order.materialId);
        return {
          planId: order.planId,
          materialCode: material?.code ?? order.materialId,
          materialName: material?.name ?? order.materialId,
          planType: order.planType,
          planLevel: order.planLevel,
          grossRequirement: order.grossRequirement,
          onHand: order.onHand,
          inTransit: order.inTransit,
          allocated: order.allocated,
          netRequirement: order.netRequirement,
          safetyStock: order.safetyStock,
          suggestedQty: order.suggestedQty,
          roundingBasis: order.roundingBasis,
          demandDate: order.demandDate,
          latestOrderDate: order.latestOrderDate,
          suggestedSupplierId: order.suggestedSupplierId,
          riskCode: order.riskCode,
          status: order.status,
          version: order.version,
        };
      });
  }

  if (view === 'grid') {
    const granularity = query.granularity ?? 'week';
    const [orders, materials] = await Promise.all([
      deps.planRepo.listOrders(runId),
      deps.materialRepo.listByOrg(ctx.orgId),
    ]);
    const byId = new Map(materials.map((material) => [material.materialId, material]));
    const rows: ExportRow[] = [];
    for (const order of orders) {
      const sources = await deps.planRepo.listSources(order.planId);
      const grid = buildRequirementGrid(
        sources.map((source) => ({ date: order.demandDate, grossQty: source.contribution })),
        granularity,
      );
      const material = byId.get(order.materialId);
      const materialCode = material?.code ?? order.materialId;
      const materialName = material?.name ?? order.materialId;
      grid.columns.forEach((columnDate, index) => {
        if (!inRange(columnDate, from, to)) return;
        rows.push({
          planId: order.planId,
          materialCode,
          materialName,
          bucketDate: columnDate,
          grossRequirement: grid.rows['gross-requirement'][index] ?? 0,
          minusOnHand: grid.rows['minus-on-hand'][index] ?? 0,
          minusInTransit: grid.rows['minus-in-transit'][index] ?? 0,
          plusExpectedReceipt: grid.rows['plus-expected-receipt'][index] ?? 0,
          plusAllocated: grid.rows['plus-allocated'][index] ?? 0,
          netRequirement: grid.rows['net-requirement'][index] ?? 0,
        });
      });
    }
    return rows;
  }

  if (view === 'kitting') {
    const rows = await deps.planRepo.listKitting(runId);
    return rows
      .filter((row) => inRange(row.shortageDemandDate, from, to))
      .map((row) => ({
        kittingId: row.kittingId,
        materialId: row.materialId,
        demandQty: row.demandQty,
        supplyQty: row.supplyQty,
        shortageQty: row.shortageQty,
        shortageDemandDate: row.shortageDemandDate,
        affectedParentMaterialId: row.affectedParentMaterialId,
      }));
  }

  if (view === 'batches') {
    const orders = await deps.planRepo.listOrders(runId);
    const materialIds = new Set(orders.map((order) => order.materialId));
    const batches = await deps.supplyRepo.listSupplyBatches(ctx.orgId, runId);
    const seen = new Set<string>();
    const rows: ExportRow[] = [];
    for (const batch of batches) {
      if (!materialIds.has(batch.materialId)) continue;
      if (seen.has(batch.batchId)) continue;
      seen.add(batch.batchId);
      if (!inRange(batch.expectedDate, from, to)) continue;
      rows.push({
        batchId: batch.batchId,
        runId,
        materialId: batch.materialId,
        batchNo: batch.batchNo,
        supplyType: batch.supplyType,
        qty: batch.qty,
        expectedDate: batch.expectedDate,
        sourceDocNo: batch.sourceDocNo,
      });
    }
    rows.sort((a, b) =>
      String(a.materialId).localeCompare(String(b.materialId)) ||
      String(a.batchNo).localeCompare(String(b.batchNo)) ||
      String(a.batchId).localeCompare(String(b.batchId)),
    );
    return rows;
  }

  /*
   * exceptions（doc 41 折入②）：**复用工作台同一个装配函数** `collectRunExceptions()`，
   * 不在导出侧另写一遍判定或取数——否则同一运算会出现「界面 7 条、导出 5 条」。
   * 例外行本身没有业务日期字段（依据是数量与日期串），与 issues 同口径忽略 from/to 全量导出。
   */
  if (view === 'exceptions') {
    if (!deps.supplierRepo) {
      throw new Error('未注入 supplierRepo，无法装配例外视图（EX-08 需要供应商状态）');
    }
    const report = await collectRunExceptions(
      { runRepo: deps.runRepo, planRepo: deps.planRepo, supplierRepo: deps.supplierRepo },
      { orgId: ctx.orgId, runId },
    );
    return report.rows.map((row) => ({
      exceptionCode: row.code,
      exceptionName: row.label,
      severity: row.severity,
      materialCode: row.materialCode,
      planId: row.planId ?? '',
      qty: row.qty,
      basis: row.basis,
      action: row.action,
      screen: row.screen,
      statusLabel: row.statusLabel,
      locked: row.locked === true ? '已锁定' : '未锁定',
    }));
  }

  // issues：无业务日期字段，忽略 from/to 全量导出
  const issues = await deps.planRepo.listIssues(runId);
  return issues.map((issue) => ({
    issueId: issue.issueId,
    issueCode: issue.issueCode,
    severity: issue.severity,
    materialId: issue.materialId,
    demandQty: issue.demandQty,
    path: issue.path,
    message: issue.message,
  }));
}

function safeFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'run';
}

/* ───────────── 路由注册 ───────────── */

export function registerViewExportRoutes(router: Router, deps: ViewExportDeps): void {
  router.get('/api/v1/export/view', async (ctx) => {
    const query = parseViewExportQuery(ctx.query);
    const task = await deps.runRepo.findById(query.runId);
    if (!task || task.orgId !== ctx.orgId) {
      throw new DomainError('VALIDATION_FAILED', `运算 ${query.runId} 不存在或不属于当前组织。`, {
        field: 'runId',
      });
    }
    const rows = await loadViewRows(deps, ctx, query);
    const aoa = buildViewExportAoa(query.view, query.locale, rows);
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, SHEET_NAMES[query.view]);
    const buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const stamp = deps.clock.now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const fileName = `mrp-${query.view}-${safeFilePart(query.runId)}-${query.locale}-${stamp}.xlsx`;
    const meta = {
      view: query.view,
      runId: query.runId,
      from: query.from,
      to: query.to,
      granularity: query.granularity,
      locale: query.locale,
      format: query.format,
      rowCount: rows.length,
      fileName,
    };
    if (deps.audit) {
      await appendAudit(deps.audit, {
        orgId: ctx.orgId,
        operator: ctx.operator,
        objectType: 'export',
        objectId: `view:${query.view}:${query.runId}`,
        beforeValue: null,
        afterValue: meta,
      });
    }
    return {
      ...meta,
      sheetName: SHEET_NAMES[query.view],
      columns: viewExportHeaders(query.view, query.locale),
      contentType: XLSX_CONTENT_TYPE,
      sizeBytes: buffer.length,
      contentBase64: buffer.toString('base64'),
      meta,
    };
  });

  /*
   * doc 79 · SO-4 · 销售订单清单导出：**商务三件套（无税金额 / 税额 / 价税合计）不进导出**
   * （客户敏感金额，doc 35 §4 口径：只存录入值、不经导出扩散）；导出列 = 11 必填 + 选填非商务列
   * （承诺交付日期 / 客户 PO 号 / 收货四件 / 来源四件 / 部门 / 销售员 / 优先级 / 关闭原因 / 备注）。
   * 期间过滤按**请求交付日期**（运算落桶唯一日期）闭区间含端点；交付日为空的行带 from/to 时排除、
   * 不带时全量（与 kitting/batches 同口径）。物料 / 客户按编码列给出（档案映射，不造数）。
   */
  router.get('/api/v1/demand/orders/lines/export', async (ctx) => {
    const from = (ctx.query.get('from') ?? '').trim();
    const to = (ctx.query.get('to') ?? '').trim();
    const fromValue = from === '' ? null : from;
    const toValue = to === '' ? null : to;
    if (fromValue !== null && !isRealDate(fromValue)) {
      throw new DomainError('VALIDATION_FAILED', `from ${fromValue} 不是有效的日历日期（YYYY-MM-DD）。`, { field: 'from' });
    }
    if (toValue !== null && !isRealDate(toValue)) {
      throw new DomainError('VALIDATION_FAILED', `to ${toValue} 不是有效的日历日期（YYYY-MM-DD）。`, { field: 'to' });
    }
    if (fromValue !== null && toValue !== null && fromValue > toValue) {
      throw new DomainError('VALIDATION_FAILED', 'from 不得晚于 to（期间为闭区间，含端点）。', { field: 'from', fields: ['from', 'to'] });
    }
    const rawLocale = (ctx.query.get('locale') ?? '').trim();
    let locale: ViewExportLocale = 'zh-CN';
    if (rawLocale !== '') {
      if (!(VIEW_EXPORT_LOCALES as readonly string[]).includes(rawLocale)) {
        throw new DomainError('VALIDATION_FAILED', `locale 取值非法：${rawLocale}；只能是 zh-CN / zh-TW / en-US。`, { field: 'locale' });
      }
      locale = rawLocale as ViewExportLocale;
    }
    const rawFormat = (ctx.query.get('format') ?? '').trim();
    if (rawFormat !== '' && rawFormat !== 'xlsx') {
      throw new DomainError('VALIDATION_FAILED', `format 仅支持 xlsx，收到：${rawFormat}。`, { field: 'format' });
    }
    const [lines, materials, customers] = await Promise.all([
      deps.demandRepo.listOrders(ctx.orgId),
      deps.materialRepo.listByOrg(ctx.orgId),
      deps.customerRepo.listByOrg(ctx.orgId),
    ]);
    const materialById = new Map(materials.map((material) => [material.materialId, material]));
    const customerById = new Map(customers.map((customer) => [customer.customerId, customer]));
    const rows = lines
      .filter((line) => inRange(line.deliveryDate, fromValue, toValue))
      .sort((a, b) => a.orderNo.localeCompare(b.orderNo) || a.lineNo - b.lineNo)
      .map((line) => ({
        orderNo: line.orderNo,
        lineNo: line.lineNo,
        materialCode: materialById.get(line.materialId)?.code ?? line.materialId,
        customerCode: customerById.get(line.customerId)?.code ?? line.customerId,
        qty: line.qty,
        deliveryDate: line.deliveryDate,
        orderDate: line.orderDate,
        salesUnit: line.salesUnit,
        baseUnit: line.baseUnit,
        conversionRate: line.conversionRate,
        status: line.status,
        promisedDeliveryDate: line.promisedDeliveryDate,
        customerPoNo: line.customerPoNo,
        receiver: line.receiver,
        receiverAddress: line.receiverAddress,
        receiverContact: line.receiverContact,
        receiverPhone: line.receiverPhone,
        sourceType: line.sourceType,
        sourceNo: line.sourceNo,
        contractNo: line.contractNo,
        projectNo: line.projectNo,
        salesDept: line.salesDept,
        salesperson: line.salesperson,
        priority: line.priority,
        closeReason: line.closeReason,
        note: line.note,
      }));
    const aoa = buildSalesOrdersExportAoa(locale, rows);
    const sheet = XLSX.utils.aoa_to_sheet(aoa);
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, sheet, '销售订单');
    const buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const stamp = deps.clock.now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const fileName = `mrp-sales-orders-${safeFilePart(ctx.orgId)}-${locale}-${stamp}.xlsx`;
    const meta = {
      from: fromValue,
      to: toValue,
      locale,
      format: 'xlsx' as const,
      rowCount: rows.length,
      fileName,
    };
    if (deps.audit) {
      await appendAudit(deps.audit, {
        orgId: ctx.orgId,
        operator: ctx.operator,
        objectType: 'export',
        objectId: `sales-orders:${ctx.orgId}`,
        beforeValue: null,
        afterValue: meta,
      });
    }
    return {
      ...meta,
      sheetName: '销售订单',
      columns: salesOrdersExportHeaders(locale),
      contentType: XLSX_CONTENT_TYPE,
      sizeBytes: buffer.length,
      contentBase64: buffer.toString('base64'),
      meta,
    };
  });
}
