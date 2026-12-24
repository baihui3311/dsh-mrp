/** 主数据领域类型 —— PRD 8.4.2 / 8.4.3 / 8.4.4 与 D-02 补表（供应商 / 客户 / 工作日历 / 日历例外）。 */

export type MaterialType = 'finished' | 'semi-finished' | 'purchased';
export type AcquisitionMethod = 'self-made' | 'purchase' | 'subcontract';

export interface Material {
  materialId: string;
  orgId: string;
  code: string;
  name: string;
  materialType: MaterialType;
  acquisition: AcquisitionMethod;
  baseUnit: string;
  /** 工作日；取得方式为采购或委外时必填 */
  purchaseLeadTimeDays: number | null;
  /** 工作日；取得方式为自制时必填 */
  manufacturingLeadTimeDays: number | null;
  safetyStock: number;
  /** 0 表示未配置 */
  minOrderQty: number;
  /** 0 表示未配置 */
  packMultiple: number;
  /** 0 表示未配置 */
  fixedLot: number;
  defaultSupplierId: string | null;
  isSample: boolean;
  status: 'enabled' | 'disabled';
}

export interface BomVersion {
  versionId: string;
  orgId: string;
  parentMaterialId: string;
  versionNo: string;
  effectiveFrom: string;
  /** 空表示长期有效 */
  effectiveTo: string | null;
  isSample: boolean;
}

export interface BomLine {
  lineId: string;
  versionId: string;
  childMaterialId: string;
  /** 大于 0，按基本单位 */
  usage: number;
  /** 毛需求按损耗率放大 */
  scrapRate: number;
  substituteMaterialId: string | null;
  substituteRatio: number | null;
  isSample: boolean;
  /**
   * 行级偏置期（**日历天**，可正可负，默认 0）。PRD 5.3.2 / 7.6 · doc 33 A-1。
   * 0 = 不启用（子件需求日仍按改造前口径），非 0 = 子件需求日 = 父件开工日 + 偏置期；
   * 推算唯一一份在 `domain/engine/bomOffset.ts`。
   */
  offsetDays: number;
}

export interface Supplier {
  supplierId: string;
  orgId: string;
  code: string;
  name: string;
  /** 合作中 / 暂停 / 黑名单；主数据就绪校验要求「合作中」 */
  status: 'active' | 'suspended' | 'blacklisted';
  isSample: boolean;
}

export interface Customer {
  customerId: string;
  orgId: string;
  code: string;
  name: string;
  /** 参与冲销排序的优先级，数值越小越优先 */
  priority: number;
  isSample: boolean;
}

export interface WorkCalendar {
  calendarId: string;
  orgId: string;
  code: string;
  name: string;
  isSample: boolean;
  /**
   * 组织级周工作模式：周一至周日逐日（下标 0=周一 … 6=周日）。
   * 缺省 = 周一至周五（`DEFAULT_WORKING_DAYS`）；仓储读通道对旧数据 / 缺省列统一回落并返回 7 布尔，
   * 写通道持久化到 `work_calendar.default_working_days`（迁移 0017，7 位 `'0'/'1'` 字符串）。
   */
  defaultWorkingDays?: readonly boolean[];
}

export interface CalendarException {
  exceptionId: string;
  calendarId: string;
  /** 业务日期 */
  date: string;
  /** 法定节假日为假，调休上班为真 */
  isWorkingDay: boolean;
  name: string;
  isSample: boolean;
}
