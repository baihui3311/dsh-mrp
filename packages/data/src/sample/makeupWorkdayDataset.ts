/**
 * 独立示例数据集 · 调休上班例外（docs/25 · 第 3 项 / item 9）。
 *
 * ## 为什么另开独立数据集
 *
 * PRD 7.6 演示库（`ORG-HZ` / `CAL-STD`，7 物料 × 4 快照 = 28 条计划行）刻意只放两条
 * 「法定节假日 = 非工作日」例外（2027-02-05 / 2027-02-08）。若往 `CAL-STD` 加一条
 * 「调休上班 = 工作日」（如 2027-02-06 周六），7.6 倒排会从 2026-12-04 变成 2026-12-07，
 * 与原算例冲突（dataset.ts 的 CALENDAR_EXCEPTIONS 注释已写明）。
 *
 * 因此本数据集**另开独立组织（ORG-MAKEUP）+ 独立日历（CAL-MAKEUP）**，只通过显式播种
 * `seedMakeupWorkdaySample()` / 测试加载，**不进迁移 0003、不默认混入 `CAL-STD`**，
 * 也不改 `.dev-data` 定稿库。这样库级覆盖调休上班分支，而 PRD 7.6 演示库与 28 行数字逐字节不变。
 *
 * 数据口径（用于证明「调休上班日被计为工作日」）：
 * - 需求日 2026-12-14（周一）、采购提前期 2 个工作日；
 * - 默认工作日周一至周五（周六 2026-12-12 默认非工作日）；
 * - 例外：2026-12-12（周六）`isWorkingDay = true` —— 调休上班；
 * - 不配置该例外：向前推 2 个工作日 → 2026-12-10（周四，跳过周六）；
 * - 配置该例外：2026-12-12 被算作工作日 → 2026-12-11（周五；相对不配置时少退 1 个工作日 / 最晚下单日向需求日推进 1 天）。
 */
import type {
  CalendarException,
  Customer,
  Material,
  SalesOrderLine,
  Supplier,
  WorkCalendar,
} from '@mrp/core';

export const MAKEUP_ORG_ID = 'ORG-MAKEUP';
export const MAKEUP_ORG_CODE = 'ORG-MAKEUP';
export const MAKEUP_ORG_NAME = '调休上班独立示例账套（示例数据）';
export const MAKEUP_TIMEZONE = 'Asia/Shanghai';
export const MAKEUP_CALENDAR_ID = 'CAL-MAKEUP';

/** 调休上班的周六（2026-12-12 是周六；2026-12-14 是周一） */
export const MAKEUP_EXCEPTION_DATE = '2026-12-12';
export const MAKEUP_DEMAND_DATE = '2026-12-14';
export const MAKEUP_LEAD_TIME_DAYS = 2;
/** 不配置调休上班例外时的倒排结果（对照基准） */
export const MAKEUP_BASELINE_LATEST_ORDER_DATE = '2026-12-10';
/** 配置调休上班例外后的倒排结果（周六被计为工作日，少退 1 个工作日） */
export const MAKEUP_WITH_EXCEPTION_LATEST_ORDER_DATE = '2026-12-11';

export const MAKEUP_WORK_CALENDAR: WorkCalendar = {
  calendarId: MAKEUP_CALENDAR_ID,
  orgId: MAKEUP_ORG_ID,
  code: 'CAL-MAKEUP',
  name: '调休上班示例日历（周一至周五，含周六补班）',
  isSample: true,
  defaultWorkingDays: [true, true, true, true, true, false, false],
};

export const MAKEUP_CALENDAR_EXCEPTIONS: readonly CalendarException[] = [
  {
    exceptionId: 'CE-MAKEUP-20261212',
    calendarId: MAKEUP_CALENDAR_ID,
    date: MAKEUP_EXCEPTION_DATE,
    isWorkingDay: true,
    name: '调休上班（周六补班）',
    isSample: true,
  },
];

export const MAKEUP_SUPPLIERS: readonly Supplier[] = [
  {
    supplierId: 'SUP-MAKEUP',
    orgId: MAKEUP_ORG_ID,
    code: 'SUP-MAKEUP',
    name: '独立示例供应商（示例）',
    status: 'active',
    isSample: true,
  },
];

export const MAKEUP_CUSTOMERS: readonly Customer[] = [
  {
    customerId: 'CUST-MAKEUP',
    orgId: MAKEUP_ORG_ID,
    code: 'CUST-MAKEUP',
    name: '独立示例客户（示例）',
    priority: 1,
    isSample: true,
  },
];

export const MAKEUP_MATERIALS: readonly Material[] = [
  {
    materialId: 'MAT-MAKEUP-IC',
    orgId: MAKEUP_ORG_ID,
    code: 'MAT-MAKEUP-IC',
    name: '独立示例芯片（调休上班验证物料）',
    materialType: 'purchased',
    acquisition: 'purchase',
    baseUnit: '件',
    purchaseLeadTimeDays: MAKEUP_LEAD_TIME_DAYS,
    manufacturingLeadTimeDays: null,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: 'SUP-MAKEUP',
    isSample: true,
    status: 'enabled',
  },
];

export const MAKEUP_SALES_ORDER_LINES: readonly SalesOrderLine[] = [
  {
    lineId: 'SOL-MAKEUP-0001',
    orgId: MAKEUP_ORG_ID,
    orderNo: 'SO-MAKEUP-0001',
    lineNo: 1,
    materialId: 'MAT-MAKEUP-IC',
    qty: 100,
    deliveryDate: MAKEUP_DEMAND_DATE,
    customerId: 'CUST-MAKEUP',
    status: 'approved',
    offsetQty: 0,
    remainingQty: 100,
    isSample: true,
  },
];

export const MAKEUP_RUN_PARAMETERS = {
  parameterId: 'PRM-ORG-MAKEUP-PV-MAKEUP-1',
  orgId: MAKEUP_ORG_ID,
  parameterVersion: 'PV-MAKEUP-1',
  horizon: 8,
  planLevels: 1,
  lotSizingRule: 'lot-for-lot',
  substituteStrategy: 'none',
  includeScrap: true,
  calendarId: MAKEUP_CALENDAR_ID,
} as const;

export const MAKEUP_IMPORTED_AT = '2026-12-16T00:00:00.000Z';
