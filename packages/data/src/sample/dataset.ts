/**
 * 示例数据集（PRD 5.1.4 / `02` 章 D-04 / `08` 章 §6.2）。
 *
 * **本数据集按 PRD 5.1.4 重造，不复用任何既有演示数据。**
 * 全部行带示例标记（`is_sample = 1`；无该列的结果表由 `run_task.input_contains_sample_data = 1` 承载）。
 *
 * 必须能复现的 PRD 07 章算例：
 * - 7.1 冲销：订单剩余 7,100、预测剩余 4,300、毛需求 11,400
 * - 7.2 展开：SA-HEAD-DRV 10,800 / RM-DRV-IC-7080 32,160 / RM-RES-0603 388,400 / RM-CAP-0805 425,160
 * - 7.3 净需求：RM-DRV-IC-7080 27,160；RM-LED-3030 533,200（2026-12-01 快照）
 * - 7.6 倒排：需求日 2027-02-09、提前期 45 个工作日 → 只跳周末 2026-12-08 / 含日历例外 2026-12-04
 *
 * 口径说明（与 PRD 的差异见 README「示例数据口径」）：
 * - 7.2 与 7.3 对「尾灯控制板」的建议量给出两个不同值（6,820 与 7,050）。
 *   两者不可在同一快照成立，故分置两个快照：2026-12-04（6,820，承载 7.2 算例二/三）
 *   与 2026-12-01（7,050，承载 7.3 的 533,200）。
 * - 7.6 的需求日 2027-02-09 是周二，预测的周桶起始日只能是 2027-02-08。
 *   为让数据里真实存在 2027-02-09 这个需求日，本数据集给 SA-HEAD-DRV 加了一对
 *   「订单 XSDD000014（交付日 2027-02-09，1,000 块）+ 同周桶 ERP 预测 1,000 块」，
 *   二者全额互相冲销 —— SA-HEAD-DRV 的独立需求仍是 700 块，7.1 / 7.2 的任何数字都不受影响。
 *   需求日口径取「该物料全部需求来源中最晚的日期」，故 RM-DRV-IC-7080 的需求日落到 2027-02-09。
 * - docs/93（PRD 10.3②）：演示库补齐批量参数 —— RM-DRV-IC-7080 起订量 30,000（四个快照都抬高）、
 *   RM-LED-3030 起订量 500,000 + 包装倍数 1,000（7.4 的推演算例转为实测）。两者都是末级物料，
 *   不参与父件建议量换算 → 7.1 / 7.2 的毛需求与 7.3 的**净需求**一个都不变；变的只有建议量：
 *   IC-7080 27,160 → 30,000、LED-3030（2026-12-01）533,200 → 534,000。PRD 07 章回改另批（docs/93 §4）。
 */
import type {
  BomLine,
  BomVersion,
  CalendarException,
  Customer,
  ForecastBatch,
  ForecastLine,
  Material,
  SalesOrderLine,
  Supplier,
  WorkCalendar,
} from '@mrp/core';

export const SAMPLE_ORG_ID = 'ORG-HZ';
export const SAMPLE_ORG_CODE = 'ORG-HZ';
export const SAMPLE_ORG_NAME = '杭州演示账套（示例数据）';
export const SAMPLE_TIMEZONE = 'Asia/Shanghai';
export const SAMPLE_CALENDAR_ID = 'CAL-STD';
export const SAMPLE_OPERATOR = 'system:sample-seed';
export const SAMPLE_PARAMETER_VERSION = 'PV-2026.12.1';
export const SAMPLE_ALGORITHM_VERSION = 'mrp-core-0.1.0';

/** 载入时间（固定值，保证迁移可重放） */
export const SAMPLE_IMPORTED_AT = '2026-12-04T01:00:00.000Z';

/* ───────────── 供应商 ───────────── */
export const SUPPLIERS: readonly Supplier[] = [
  { supplierId: 'SUP-01', orgId: SAMPLE_ORG_ID, code: 'SUP-01', name: '华东电子元件（示例）', status: 'active', isSample: true },
  { supplierId: 'SUP-02', orgId: SAMPLE_ORG_ID, code: 'SUP-02', name: '精密阻容科技（示例）', status: 'active', isSample: true },
  { supplierId: 'SUP-03', orgId: SAMPLE_ORG_ID, code: 'SUP-03', name: '光电半导体（示例）', status: 'active', isSample: true },
];

/* ───────────── 客户 ───────────── */
export const CUSTOMERS: readonly Customer[] = [
  { customerId: 'CUST-01', orgId: SAMPLE_ORG_ID, code: 'CUST-01', name: '华东汽车集团（示例）', priority: 1, isSample: true },
  { customerId: 'CUST-02', orgId: SAMPLE_ORG_ID, code: 'CUST-02', name: '南方汽车制造（示例）', priority: 2, isSample: true },
  { customerId: 'CUST-03', orgId: SAMPLE_ORG_ID, code: 'CUST-03', name: '海外整车客户（示例）', priority: 3, isSample: true },
];

/* ───────────── 工作日历与例外 ───────────── */
export const WORK_CALENDAR: WorkCalendar = {
  calendarId: SAMPLE_CALENDAR_ID,
  orgId: SAMPLE_ORG_ID,
  code: 'CAL-STD',
  name: '标准工作日历（周一至周五）',
  isSample: true,
};

/**
 * 日历例外。
 * PRD 7.6 的「含日历例外」口径要求 2027-02-05、2027-02-08 为非工作日；
 * 若再加一条调休上班（2027-02-06），倒排结果会变成 2026-12-07，与 7.6 冲突，故只放这两条。
 */
export const CALENDAR_EXCEPTIONS: readonly CalendarException[] = [
  { exceptionId: 'CE-2027-0205', calendarId: SAMPLE_CALENDAR_ID, date: '2027-02-05', isWorkingDay: false, name: '春节假期', isSample: true },
  { exceptionId: 'CE-2027-0208', calendarId: SAMPLE_CALENDAR_ID, date: '2027-02-08', isWorkingDay: false, name: '春节假期', isSample: true },
];

/* ───────────── 物料（7 个，编码与 PRD 07 章算例一致） ─────────────
 *
 * docs/93 · PRD 10.3③ **取舍登记**（「演示库未覆盖全部物料」这一风险行的处置）：
 * 风险行说的「28 个物料中导热硅脂与有铅锡膏未出计划行」指的是 `20-src/bhmrp-web/mock/fixtures/`
 * 那套**只读参考工程**的演示数据（28 物料旧库，`generate_demo.py` 固定种子）；MRP 线自己的演示库
 * 就是下面这 7 个物料，4 个快照 × 7 = **28 条计划行全部出行**（docs/93 §3 有逐格数字）。
 *
 * 那两个物料**不并入**本库：导热硅脂净需求为负（毛 302.8 − 库存 380 − 在途 240 = −317.2 → 按
 * PRD 语义本就不该出行）、有铅锡膏无 BOM 引用（展开不到它）；并入等于把演示库拽回旧口径，
 * 并改掉 PRD 07 章 7.1 / 7.2 / 7.3 的全部算例数字。改为把产品口径做成**可机检的排除规则**：
 * ①「有净需求的物料 100% 出行」+「不出行的唯一判据 = 建议量 ≤ 0」（两条实算路径同口径）；
 * 机检见 `packages/data/test/demoLibraryRecalc.test.ts` ③。PRD 10.3 该行回改另批（docs/93 §4）。
 */
export const MATERIALS: readonly Material[] = [
  {
    materialId: 'FG-HEADLAMP-L',
    orgId: SAMPLE_ORG_ID,
    code: 'FG-HEADLAMP-L',
    name: 'LED 前大灯总成（左）',
    materialType: 'finished',
    acquisition: 'self-made',
    baseUnit: '台',
    purchaseLeadTimeDays: null,
    manufacturingLeadTimeDays: 10,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    isSample: true,
    status: 'enabled',
  },
  {
    materialId: 'SA-HEAD-DRV',
    orgId: SAMPLE_ORG_ID,
    code: 'SA-HEAD-DRV',
    name: '大灯驱动板 PCBA',
    materialType: 'semi-finished',
    acquisition: 'self-made',
    baseUnit: '块',
    purchaseLeadTimeDays: null,
    manufacturingLeadTimeDays: 10,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    isSample: true,
    status: 'enabled',
  },
  {
    materialId: 'SA-TAIL-DRV',
    orgId: SAMPLE_ORG_ID,
    code: 'SA-TAIL-DRV',
    name: '尾灯控制板 PCBA',
    materialType: 'semi-finished',
    acquisition: 'self-made',
    baseUnit: '块',
    purchaseLeadTimeDays: null,
    manufacturingLeadTimeDays: 10,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    isSample: true,
    status: 'enabled',
  },
  {
    materialId: 'RM-DRV-IC-7080',
    orgId: SAMPLE_ORG_ID,
    code: 'RM-DRV-IC-7080',
    name: 'LED 恒流驱动 IC',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: '件',
    // PRD 7.6：采购提前期 45 个工作日
    purchaseLeadTimeDays: 45,
    manufacturingLeadTimeDays: null,
    safetyStock: 0,
    // docs/93 · PRD 10.3②：演示库此前只有 0603 配了起订量，而它的净需求恒大于起订量
    // →「按起订量抬高」这条规则在演示库**零实测覆盖**。给 IC 配 3 万件起订量
    // （四个快照的净需求 27,160 ~ 28,200 全部低于它）→ 每条计划行都走「起订量抬高」分支。
    minOrderQty: 30000,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: 'SUP-01',
    isSample: true,
    status: 'enabled',
  },
  {
    materialId: 'RM-RES-0603',
    orgId: SAMPLE_ORG_ID,
    code: 'RM-RES-0603',
    name: '贴片电阻 0603',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: '件',
    purchaseLeadTimeDays: 20,
    manufacturingLeadTimeDays: null,
    // D-04②：示例数据必须覆盖起订量 / 包装倍数 / 安全库存
    safetyStock: 5000,
    minOrderQty: 50000,
    packMultiple: 1000,
    fixedLot: 0,
    defaultSupplierId: 'SUP-02',
    isSample: true,
    status: 'enabled',
  },
  {
    materialId: 'RM-CAP-0805',
    orgId: SAMPLE_ORG_ID,
    code: 'RM-CAP-0805',
    name: '贴片电容 0805',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: '件',
    purchaseLeadTimeDays: 20,
    manufacturingLeadTimeDays: null,
    // 覆盖「固定批量」规则；同时故意不维护默认供应商 → 演示 5.7.5「缺少供应商」问题
    safetyStock: 3000,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 500,
    defaultSupplierId: null,
    isSample: true,
    status: 'enabled',
  },
  {
    materialId: 'RM-LED-3030',
    orgId: SAMPLE_ORG_ID,
    code: 'RM-LED-3030',
    name: '3030 贴片 LED 灯珠',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: '件',
    purchaseLeadTimeDays: 30,
    manufacturingLeadTimeDays: null,
    // docs/93 · PRD 10.3②：把 7.4 的「规则推演算例」原值落成演示库配置
    // （起订量 500,000 + 包装倍数 1,000）→ 推演变实测：2026-12-01 快照净 533,200 → 建议 534,000（抬高 800）
    safetyStock: 0,
    minOrderQty: 500000,
    packMultiple: 1000,
    fixedLot: 0,
    defaultSupplierId: 'SUP-03',
    isSample: true,
    status: 'enabled',
  },
];

/* ───────────── BOM ───────────── */
export const BOM_VERSIONS: readonly BomVersion[] = [
  { versionId: 'BV-FG-A', orgId: SAMPLE_ORG_ID, parentMaterialId: 'FG-HEADLAMP-L', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
  { versionId: 'BV-HEAD-A', orgId: SAMPLE_ORG_ID, parentMaterialId: 'SA-HEAD-DRV', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
  { versionId: 'BV-TAIL-A', orgId: SAMPLE_ORG_ID, parentMaterialId: 'SA-TAIL-DRV', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
];

export const BOM_LINES: readonly BomLine[] = [
  // FG-HEADLAMP-L → SA-HEAD-DRV，用量 1
  { lineId: 'BL-FG-HEAD', versionId: 'BV-FG-A', childMaterialId: 'SA-HEAD-DRV', usage: 1, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
  // SA-HEAD-DRV → IC 2 / 电阻 25 / 电容 30（PRD 7.2 算例一、二、三）
  { lineId: 'BL-HEAD-IC', versionId: 'BV-HEAD-A', childMaterialId: 'RM-DRV-IC-7080', usage: 2, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
  { lineId: 'BL-HEAD-RES', versionId: 'BV-HEAD-A', childMaterialId: 'RM-RES-0603', usage: 25, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
  { lineId: 'BL-HEAD-CAP', versionId: 'BV-HEAD-A', childMaterialId: 'RM-CAP-0805', usage: 30, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
  // SA-TAIL-DRV → 电阻 20 / 电容 18 / 灯珠 64（PRD 7.2 算例二、三；7.3 的 451,200 = 7,050 × 64）
  { lineId: 'BL-TAIL-RES', versionId: 'BV-TAIL-A', childMaterialId: 'RM-RES-0603', usage: 20, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
  { lineId: 'BL-TAIL-CAP', versionId: 'BV-TAIL-A', childMaterialId: 'RM-CAP-0805', usage: 18, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
  { lineId: 'BL-TAIL-LED', versionId: 'BV-TAIL-A', childMaterialId: 'RM-LED-3030', usage: 64, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
];

/* ───────────── 预测批次与预测行 ───────────── */
export const FORECAST_BATCHES: readonly ForecastBatch[] = [
  { batchId: 'FB-ERP-20261204-01', orgId: SAMPLE_ORG_ID, batchNo: 'ERP-20261204-01', source: 'erp', sourceBatch: 'K3-20261204', importedAt: SAMPLE_IMPORTED_AT, operator: SAMPLE_OPERATOR, isSample: true },
  { batchId: 'FB-EXCEL-20261204-01', orgId: SAMPLE_ORG_ID, batchNo: 'EXCEL-20261204-01', source: 'excel', sourceBatch: null, importedAt: SAMPLE_IMPORTED_AT, operator: SAMPLE_OPERATOR, isSample: true },
];

const forecast = (lineId: string, batchId: string, materialId: string, weekBucketStart: string, qty: number): ForecastLine => ({
  lineId,
  batchId,
  orgId: SAMPLE_ORG_ID,
  materialId,
  weekBucketStart,
  qty,
  offsetQty: 0,
  remainingQty: qty,
  isSample: true,
});

const ERP = 'FB-ERP-20261204-01';
const EXCEL = 'FB-EXCEL-20261204-01';

/**
 * 预测行。周桶起始日一律为周一（`weekBucketStart`）。
 * FG 的 4 个被完全冲销的周桶 + 4 个未被冲销的周桶，剩余合计 4,300（PRD 7.1）。
 */
export const FORECAST_LINES: readonly ForecastLine[] = [
  // FG-HEADLAMP-L：与订单同周桶，被完全冲销
  forecast('FL-FG-1130', ERP, 'FG-HEADLAMP-L', '2026-11-30', 2300),
  forecast('FL-FG-1207', ERP, 'FG-HEADLAMP-L', '2026-12-07', 1600),
  forecast('FL-FG-1228', ERP, 'FG-HEADLAMP-L', '2026-12-28', 1500),
  forecast('FL-FG-0111', ERP, 'FG-HEADLAMP-L', '2027-01-11', 1200),
  // FG-HEADLAMP-L：无订单的周桶，全额剩余
  forecast('FL-FG-1214', ERP, 'FG-HEADLAMP-L', '2026-12-14', 1200),
  forecast('FL-FG-0118', ERP, 'FG-HEADLAMP-L', '2027-01-18', 1400),
  forecast('FL-FG-0125', EXCEL, 'FG-HEADLAMP-L', '2027-01-25', 1300),
  forecast('FL-FG-0201', EXCEL, 'FG-HEADLAMP-L', '2027-02-01', 400),
  // SA-HEAD-DRV：PRD 7.2 算例一的「K3 预测 200」
  forecast('FL-HEAD-0104', ERP, 'SA-HEAD-DRV', '2027-01-04', 200),
  // SA-HEAD-DRV：与订单 XSDD000014 同周桶、全额互相冲销（只为让 2027-02-09 成为真实需求日）
  forecast('FL-HEAD-0208', ERP, 'SA-HEAD-DRV', '2027-02-08', 1000),
  // SA-TAIL-DRV：独立需求 3,000（与订单 5,000 合计 8,000）
  forecast('FL-TAIL-0104', ERP, 'SA-TAIL-DRV', '2027-01-04', 3000),
  // RM-DRV-IC-7080：PRD 7.2 算例一的「Excel 预测批次 12,000」
  forecast('FL-IC-0208', EXCEL, 'RM-DRV-IC-7080', '2027-02-08', 12000),
  // RM-LED-3030：PRD 7.3 的「Excel 预测 196,000」
  forecast('FL-LED-0208', EXCEL, 'RM-LED-3030', '2027-02-08', 196000),
];

/* ───────────── 销售订单行 ───────────── */
const order = (
  orderNo: string,
  materialId: string,
  qty: number,
  deliveryDate: string,
  customerId: string,
): SalesOrderLine => ({
  lineId: `${orderNo}-1`,
  orgId: SAMPLE_ORG_ID,
  orderNo,
  lineNo: 1,
  materialId,
  qty,
  deliveryDate,
  customerId,
  status: 'approved',
  offsetQty: 0,
  remainingQty: qty,
  isSample: true,
});

export const SALES_ORDER_LINES: readonly SalesOrderLine[] = [
  // PRD 7.1 的四张订单：逐行剩余 700 / 2,900 / 1,100 / 2,400，合计 7,100
  order('XSDD000001', 'FG-HEADLAMP-L', 3000, '2026-11-30', 'CUST-01'),
  order('XSDD000002', 'FG-HEADLAMP-L', 4500, '2026-12-07', 'CUST-01'),
  order('XSDD000003', 'FG-HEADLAMP-L', 2600, '2026-12-28', 'CUST-02'),
  order('XSDD000011', 'FG-HEADLAMP-L', 3600, '2027-01-11', 'CUST-03'),
  // PRD 7.2 算例一：SA-HEAD-DRV 自身独立需求 400 + 100
  order('XSDD000007', 'SA-HEAD-DRV', 400, '2026-12-14', 'CUST-02'),
  order('XSDD000008', 'SA-HEAD-DRV', 100, '2026-12-21', 'CUST-02'),
  // SA-TAIL-DRV 独立需求 5,000
  order('XSDD000009', 'SA-TAIL-DRV', 5000, '2026-12-14', 'CUST-01'),
  // SA-HEAD-DRV：交付日 2027-02-09（PRD 7.6 的需求日），与同周桶 ERP 预测 1,000 全额互相冲销
  order('XSDD000014', 'SA-HEAD-DRV', 1000, '2027-02-09', 'CUST-01'),
];

/* ───────────── 在制 / 在途 / 供应批次（与最新快照的「预计入库」同源） ───────────── */
export interface SampleWipRow {
  readonly lineId: string;
  readonly materialId: string;
  readonly productionOrderNo: string;
  readonly wipQty: number;
  readonly expectedCompletionDate: string;
}

export const WIP_ROWS: readonly SampleWipRow[] = [
  { lineId: 'WIP-1', materialId: 'SA-HEAD-DRV', productionOrderNo: 'SGD000012', wipQty: 500, expectedCompletionDate: '2026-12-18' },
];

export interface SampleInTransitRow {
  readonly lineId: string;
  readonly materialId: string;
  readonly sourceDocNo: string;
  readonly inTransitQty: number;
  readonly expectedArrivalDate: string;
}

export const IN_TRANSIT_ROWS: readonly SampleInTransitRow[] = [
  { lineId: 'IT-1', materialId: 'RM-DRV-IC-7080', sourceDocNo: 'CGDD000031', inTransitQty: 3000, expectedArrivalDate: '2027-02-09' },
  { lineId: 'IT-2', materialId: 'RM-RES-0603', sourceDocNo: 'CGDD000032', inTransitQty: 30000, expectedArrivalDate: '2027-01-15' },
  { lineId: 'IT-3', materialId: 'RM-CAP-0805', sourceDocNo: 'CGDD000033', inTransitQty: 20000, expectedArrivalDate: '2027-01-20' },
  { lineId: 'IT-4', materialId: 'RM-LED-3030', sourceDocNo: 'CGDD000034', inTransitQty: 40000, expectedArrivalDate: '2027-02-09' },
];

export type SampleSupplyType = 'on-hand' | 'purchase-in-transit' | 'production-wip' | 'internal-confirmed-plan';

export interface SampleSupplyBatchRow {
  readonly batchId: string;
  readonly materialId: string;
  readonly batchNo: string;
  readonly supplyType: SampleSupplyType;
  readonly qty: number;
  readonly expectedDate: string | null;
  readonly sourceDocNo: string | null;
}

/**
 * 供应批次（PRD 5.5.2 / 5.7.4）。
 * 「采购在途 + 生产在制」的批次数量之和必须等于该物料在最新快照里的预计入库。
 * `on-hand` 批次用于展开追溯，不计入预计入库。
 */
export const SUPPLY_BATCH_ROWS: readonly SampleSupplyBatchRow[] = [
  { batchId: 'SB-1', materialId: 'SA-HEAD-DRV', batchNo: 'MO-SGD000012-1', supplyType: 'production-wip', qty: 500, expectedDate: '2026-12-18', sourceDocNo: 'SGD000012' },
  { batchId: 'SB-2', materialId: 'RM-DRV-IC-7080', batchNo: 'PO-CGDD000031-1', supplyType: 'purchase-in-transit', qty: 3000, expectedDate: '2027-02-09', sourceDocNo: 'CGDD000031' },
  { batchId: 'SB-3', materialId: 'RM-RES-0603', batchNo: 'PO-CGDD000032-1', supplyType: 'purchase-in-transit', qty: 30000, expectedDate: '2027-01-15', sourceDocNo: 'CGDD000032' },
  { batchId: 'SB-4', materialId: 'RM-CAP-0805', batchNo: 'PO-CGDD000033-1', supplyType: 'purchase-in-transit', qty: 20000, expectedDate: '2027-01-20', sourceDocNo: 'CGDD000033' },
  { batchId: 'SB-5', materialId: 'RM-LED-3030', batchNo: 'PO-CGDD000034-1', supplyType: 'purchase-in-transit', qty: 40000, expectedDate: '2027-02-09', sourceDocNo: 'CGDD000034' },
  // 现存批次（追溯用，不计入预计入库）
  { batchId: 'SB-6', materialId: 'FG-HEADLAMP-L', batchNo: 'OH-FG-HEADLAMP-L', supplyType: 'on-hand', qty: 1800, expectedDate: null, sourceDocNo: null },
  { batchId: 'SB-7', materialId: 'SA-HEAD-DRV', batchNo: 'OH-SA-HEAD-DRV', supplyType: 'on-hand', qty: 320, expectedDate: null, sourceDocNo: null },
  { batchId: 'SB-8', materialId: 'RM-DRV-IC-7080', batchNo: 'OH-RM-DRV-IC-7080', supplyType: 'on-hand', qty: 2600, expectedDate: null, sourceDocNo: null },
];

/* ───────────── 运算参数 ───────────── */
export const RUN_PARAMETERS = {
  parameterId: 'RP-2026-12-1',
  parameterVersion: SAMPLE_PARAMETER_VERSION,
  horizon: 180,
  planLevels: 4,
  lotSizingRule: '起订量 → 包装倍数 → 固定批量',
  substituteStrategy: '不启用',
  includeScrap: true,
  calendarId: SAMPLE_CALENDAR_ID,
} as const;

/* ───────────── 4 次快照序列（`08` 章 §6.2 ⑥；每次都有对应计划数据） ───────────── */
export interface SampleSnapshot {
  readonly seq: number;
  readonly snapshotNo: string;
  readonly snapshotDate: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  /** 物料 → [即时库存, 预计入库（采购在途 + 生产在制）, 已分配] */
  readonly inventory: Readonly<Record<string, readonly [number, number, number]>>;
}

export const SNAPSHOTS: readonly SampleSnapshot[] = [
  {
    seq: 1,
    snapshotNo: '19fc8533d5104d96b73e248c6b2669c1',
    snapshotDate: '2026-11-24',
    runId: '80aefe1054c148f3b1d845e62fa49b1b',
    startedAt: '2026-11-24T01:00:00.000Z',
    endedAt: '2026-11-24T01:05:00.000Z',
    inventory: {
      'FG-HEADLAMP-L': [2400, 0, 300],
      'SA-HEAD-DRV': [400, 0, 50],
      'SA-TAIL-DRV': [1500, 0, 0],
      'RM-DRV-IC-7080': [2000, 1500, 400],
      'RM-RES-0603': [100000, 20000, 3000],
      'RM-CAP-0805': [80000, 15000, 2000],
      'RM-LED-3030': [70000, 30000, 10000],
    },
  },
  {
    seq: 2,
    snapshotNo: '2a7d4b1c9e0f4a5b8c6d7e8f9a0b1c2',
    snapshotDate: '2026-11-26',
    runId: '91b0fd2165d259a4c2e956f73ab5ac2c',
    startedAt: '2026-11-26T01:00:00.000Z',
    endedAt: '2026-11-26T01:05:00.000Z',
    inventory: {
      'FG-HEADLAMP-L': [2100, 0, 400],
      'SA-HEAD-DRV': [360, 250, 80],
      'SA-TAIL-DRV': [1200, 0, 0],
      'RM-DRV-IC-7080': [2400, 2000, 500],
      'RM-RES-0603': [110000, 25000, 4000],
      'RM-CAP-0805': [85000, 18000, 3000],
      'RM-LED-3030': [80000, 35000, 11000],
    },
  },
  {
    // 承载 PRD 7.3 的「3030 灯珠 533,200」：尾灯控制板建议量 7,050 × 64 = 451,200
    seq: 3,
    snapshotNo: '3b8e5c2daf104b6c9d7e8f0a1b2c3d4',
    snapshotDate: '2026-12-01',
    runId: 'a2c1ae3276e36ab5d3fa6784bc6bd3d',
    startedAt: '2026-12-01T01:00:00.000Z',
    endedAt: '2026-12-01T01:05:00.000Z',
    inventory: {
      'FG-HEADLAMP-L': [1800, 0, 500],
      'SA-HEAD-DRV': [320, 500, 100],
      'SA-TAIL-DRV': [950, 0, 0],
      'RM-DRV-IC-7080': [2600, 3000, 600],
      'RM-RES-0603': [115000, 28000, 4500],
      'RM-CAP-0805': [88000, 19000, 3500],
      'RM-LED-3030': [86000, 40000, 12000],
    },
  },
  {
    // 最新快照：承载 PRD 7.1 / 7.2 / 7.3（IC 27,160）/ 7.6
    seq: 4,
    snapshotNo: '4c9f6d3ebf214c7daef801b2c3d4e5f',
    snapshotDate: '2026-12-04',
    runId: 'b3d2bf4387f47bc6e4ab7895cd7ce4e',
    startedAt: '2026-12-04T01:00:00.000Z',
    endedAt: '2026-12-04T01:05:00.000Z',
    inventory: {
      'FG-HEADLAMP-L': [1800, 0, 500],
      'SA-HEAD-DRV': [320, 500, 100],
      'SA-TAIL-DRV': [1180, 0, 0],
      'RM-DRV-IC-7080': [2600, 3000, 600],
      'RM-RES-0603': [120000, 30000, 5000],
      'RM-CAP-0805': [90000, 20000, 4000],
      'RM-LED-3030': [86000, 40000, 12000],
    },
  },
];
