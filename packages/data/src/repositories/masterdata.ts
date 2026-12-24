/**
 * 主数据仓储 —— 组织 / 物料 / BOM / 供应商 / 客户 / 工作日历 / 日历例外。
 * 返回 `@mrp/core` 的领域类型。
 */
import type {
  AcquisitionMethod,
  BomLine,
  BomVersion,
  CalendarException,
  Customer,
  Material,
  MaterialType,
  Supplier,
  WorkCalendar,
} from '@mrp/core';
import { DEFAULT_WORKING_DAYS, decodeWorkingDays, encodeWorkingDays } from '@mrp/core';
import { BaseRepository, q, toBool, toNullableNumber, toNullableString, toNumber } from './base';

export interface OrganizationRecord {
  readonly organizationId: string;
  readonly orgCode: string;
  readonly orgName: string;
  readonly parentOrganizationId: string | null;
  readonly timezone: string;
  readonly defaultCalendarId: string;
  readonly erpOrgCode: string | null;
  readonly status: 'enabled' | 'disabled';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class OrganizationRepository extends BaseRepository {
  findById(organizationId: string): OrganizationRecord | undefined {
    const row = this.selectOne(`SELECT * FROM organization WHERE organization_id = ?`, [organizationId]);
    return row ? mapOrganization(row) : undefined;
  }

  findByCode(orgCode: string): OrganizationRecord | undefined {
    const row = this.selectOne(`SELECT * FROM organization WHERE org_code = ?`, [orgCode]);
    return row ? mapOrganization(row) : undefined;
  }

  list(): OrganizationRecord[] {
    return this.selectAll(`SELECT * FROM organization ORDER BY org_code`).map(mapOrganization);
  }

  save(record: OrganizationRecord): void {
    this.upsert('organization', ['organization_id'], {
      organization_id: record.organizationId,
      org_code: record.orgCode,
      org_name: record.orgName,
      parent_organization_id: record.parentOrganizationId,
      timezone: record.timezone,
      default_calendar_id: record.defaultCalendarId,
      erp_org_code: record.erpOrgCode,
      status: record.status,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
    });
  }
}

function mapOrganization(row: Record<string, unknown>): OrganizationRecord {
  return {
    organizationId: String(row.organization_id),
    orgCode: String(row.org_code),
    orgName: String(row.org_name),
    parentOrganizationId: toNullableString(row.parent_organization_id),
    timezone: String(row.timezone),
    defaultCalendarId: String(row.default_calendar_id),
    erpOrgCode: toNullableString(row.erp_org_code),
    status: String(row.status) as 'enabled' | 'disabled',
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/* ───────────── 物料 ───────────── */

export class MaterialRepository extends BaseRepository {
  findById(materialId: string): Material | undefined {
    const row = this.selectOne(`SELECT * FROM material WHERE material_id = ?`, [materialId]);
    return row ? mapMaterial(row) : undefined;
  }

  findByCode(orgId: string, code: string): Material | undefined {
    const row = this.selectOne(`SELECT * FROM material WHERE organization_id = ? AND material_code = ?`, [
      orgId,
      code,
    ]);
    return row ? mapMaterial(row) : undefined;
  }

  listByOrg(orgId: string, options: { includeSample?: boolean } = {}): Material[] {
    const where = options.includeSample === false ? 'organization_id = ? AND is_sample = 0' : 'organization_id = ?';
    return this.selectAll(`SELECT * FROM material WHERE ${where} ORDER BY material_code`, [orgId]).map(mapMaterial);
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**，用户裁决见 `18` 号 §6④。
   *
   * 物料**不补 `voided` 列**：表里已有 `status`（`enabled` / `disabled`），且它的语义就是停用开关 ——
   * PRD 4.1「停用物料不参与运算」，`isPlannable()` 已是运算侧的筛选口径。
   * 所以这里落 `status = 'disabled'`，**不再物理删行**（迁移 0014 文件头有完整判据）。
   *
   * 组织范围写进 WHERE：接入层给的 id 不可信，不带范围就能跨组织停用别人的物料。
   * 返回实际停用行数 —— 0 行即「不存在 / 不属于本组织 / **已经是停用态**」，接入层据此判 404
   * （不先查再写，避免竞态）。
   *
   * ⚠️ **读通道不过滤停用物料**：`listByOrg` / `findById` 照旧返回 `status = 'disabled'` 的行。
   * 这是刻意的 —— 停用档案仍要在档案列表里可见（带状态），由运算侧用 `isPlannable()` 筛掉，
   * 与 PRD 4.1 的口径一致；界面置灰属界面接线单元。
   */
  disable(orgId: string, materialId: string): number {
    return this.disableByStatus(
      'material',
      'material_id',
      materialId,
      'status',
      'disabled',
      [['organization_id', orgId]],
    );
  }

  save(material: Material): void {
    this.upsert('material', ['material_id'], {
      material_id: material.materialId,
      organization_id: material.orgId,
      material_code: material.code,
      material_name: material.name,
      material_type: material.materialType,
      acquisition: material.acquisition,
      base_unit: material.baseUnit,
      purchase_lead_time_days: material.purchaseLeadTimeDays,
      manufacturing_lead_time_days: material.manufacturingLeadTimeDays,
      safety_stock: material.safetyStock,
      min_order_qty: material.minOrderQty,
      pack_multiple: material.packMultiple,
      fixed_lot: material.fixedLot,
      default_supplier_id: material.defaultSupplierId,
      is_sample: material.isSample,
      status: material.status,
    });
  }

  countSample(orgId: string): number {
    return this.countOf('material', 'organization_id = ? AND is_sample = 1', [orgId]);
  }
}

function mapMaterial(row: Record<string, unknown>): Material {
  return {
    materialId: String(row.material_id),
    orgId: String(row.organization_id),
    code: String(row.material_code),
    name: String(row.material_name),
    materialType: String(row.material_type) as MaterialType,
    acquisition: String(row.acquisition) as AcquisitionMethod,
    baseUnit: String(row.base_unit),
    purchaseLeadTimeDays: toNullableNumber(row.purchase_lead_time_days),
    manufacturingLeadTimeDays: toNullableNumber(row.manufacturing_lead_time_days),
    safetyStock: toNumber(row.safety_stock),
    minOrderQty: toNumber(row.min_order_qty),
    packMultiple: toNumber(row.pack_multiple),
    fixedLot: toNumber(row.fixed_lot),
    defaultSupplierId: toNullableString(row.default_supplier_id),
    isSample: toBool(row.is_sample),
    status: String(row.status) as 'enabled' | 'disabled',
  };
}

/* ───────────── BOM 版本与 BOM 行 ───────────── */

export class BomVersionRepository extends BaseRepository {
  /*
   * 读通道一律 `voided = 0`（docs/92 · 第 4 项）：停用即「读不到」，与物理删除对调用方不可区分，
   * 但行还在库里 —— 快照引用、追溯、重放都不被抹掉。迁移 0014 补的列。
   */

  findById(versionId: string): BomVersion | undefined {
    const row = this.selectOne(`SELECT * FROM bom_version WHERE version_id = ? AND voided = 0`, [versionId]);
    return row ? mapBomVersion(row) : undefined;
  }

  listByOrg(orgId: string): BomVersion[] {
    return this.selectAll(
      `SELECT * FROM bom_version WHERE organization_id = ? AND voided = 0 ORDER BY parent_material_id, version_no`,
      [orgId],
    ).map(mapBomVersion);
  }

  listByParent(orgId: string, parentMaterialId: string): BomVersion[] {
    return this.selectAll(
      `SELECT * FROM bom_version WHERE organization_id = ? AND parent_material_id = ? AND voided = 0 ORDER BY effective_from`,
      [orgId, parentMaterialId],
    ).map(mapBomVersion);
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**。
   *
   * **连带停用该版本下的 BOM 行**（保持旧口径的连带形状，只把「删」换成「停」）：
   * 旧实现连带物理删行是因为连接未开 `PRAGMA foreign_keys`（SQLite 缺省 OFF），
   * 不连带就留下指向已删版本的孤行；软删之后孤行问题本就消解了，
   * 但**停用的版本不该再被展开**，所以连带停用仍然要 —— 否则展开 BOM 时会拿到一个
   * 「版本读不到、行还读得到」的半截结构。
   *
   * 返回**版本行数**（0 = 不存在 / 不属于本组织 / 已停用）；行数不含被连带停用的行。
   * 版本本身没停成（0 行）就**不动它的行** —— 避免「停用别组织的版本」这种越权写。
   */
  void(orgId: string, versionId: string): number {
    const changed = this.voidById('bom_version', 'version_id', versionId, [['organization_id', orgId]]);
    if (changed === 0) return 0;
    // 按 version_id 整批停用行（`listByVersion` 在 BomLineRepository 上，这里不跨仓储查）
    this.execute(
      `UPDATE ${q('bom_line')} SET ${q('voided')} = 1 WHERE ${q('version_id')} = ? AND ${q('voided')} = 0`,
      [versionId],
    );
    return changed;
  }

  save(version: BomVersion): void {
    this.upsert('bom_version', ['version_id'], {
      version_id: version.versionId,
      organization_id: version.orgId,
      parent_material_id: version.parentMaterialId,
      version_no: version.versionNo,
      effective_from: version.effectiveFrom,
      effective_to: version.effectiveTo,
      is_sample: version.isSample,
    });
  }
}

function mapBomVersion(row: Record<string, unknown>): BomVersion {
  return {
    versionId: String(row.version_id),
    orgId: String(row.organization_id),
    parentMaterialId: String(row.parent_material_id),
    versionNo: String(row.version_no),
    effectiveFrom: String(row.effective_from),
    effectiveTo: toNullableString(row.effective_to),
    isSample: toBool(row.is_sample),
  };
}

export class BomLineRepository extends BaseRepository {
  /* 读通道一律 `voided = 0`（docs/92 · 第 4 项；停用的行不再进展开） */

  findById(lineId: string): BomLine | undefined {
    const row = this.selectOne(`SELECT * FROM bom_line WHERE line_id = ? AND voided = 0`, [lineId]);
    return row ? mapBomLine(row) : undefined;
  }

  listByVersion(versionId: string): BomLine[] {
    return this.selectAll(`SELECT * FROM bom_line WHERE version_id = ? AND voided = 0 ORDER BY line_id`, [
      versionId,
    ]).map(mapBomLine);
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**。
   * `bom_line` 表**没有** `organization_id` 列，因此组织归属只能由接入层先按 `version_id`
   * 反查版本再判（见 `businessWrites.ts`）—— 这里不带范围停用，避免假装能防住跨组织。
   */
  void(lineId: string): number {
    return this.voidById('bom_line', 'line_id', lineId);
  }

  save(line: BomLine): void {
    this.upsert('bom_line', ['line_id'], {
      line_id: line.lineId,
      version_id: line.versionId,
      child_material_id: line.childMaterialId,
      usage: line.usage,
      scrap_rate: line.scrapRate,
      substitute_material_id: line.substituteMaterialId,
      substitute_ratio: line.substituteRatio,
      is_sample: line.isSample,
      offset_days: line.offsetDays,
    });
  }
}

function mapBomLine(row: Record<string, unknown>): BomLine {
  return {
    lineId: String(row.line_id),
    versionId: String(row.version_id),
    childMaterialId: String(row.child_material_id),
    usage: toNumber(row.usage),
    scrapRate: toNumber(row.scrap_rate),
    substituteMaterialId: toNullableString(row.substitute_material_id),
    substituteRatio: toNullableNumber(row.substitute_ratio),
    isSample: toBool(row.is_sample),
    // 0019 之前的库没有这一列（手工建库 / 只读挂载旧文件）→ 按「不启用」读成 0，
    // 与迁移回填值同义，不让缺列变成 NaN 或 undefined 传给内核
    offsetDays: row.offset_days === null || row.offset_days === undefined ? 0 : Math.trunc(toNumber(row.offset_days)),
  };
}

/* ───────────── 供应商 / 客户 ───────────── */

export class SupplierRepository extends BaseRepository {
  findById(supplierId: string): Supplier | undefined {
    const row = this.selectOne(`SELECT * FROM supplier WHERE supplier_id = ?`, [supplierId]);
    return row ? mapSupplier(row) : undefined;
  }

  listByOrg(orgId: string): Supplier[] {
    return this.selectAll(`SELECT * FROM supplier WHERE organization_id = ? ORDER BY supplier_code`, [orgId]).map(
      mapSupplier,
    );
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**。
   * 供应商不补 `voided` 列：`status` 三态里 `suspended` = 暂停合作，语义就是停用。
   *
   * ⚠️ **不用 `'blacklisted'`**：拉黑是风控动作（语义更重、且按 PRD 属另一条决策线），
   * 「停用这条档案」不该顺手把供应商打成黑名单。
   * 组织范围写进 WHERE，防跨组织停用；返回 0 行 = 不存在 / 不属本组织 / 已是 `suspended`。
   */
  disable(orgId: string, supplierId: string): number {
    return this.disableByStatus(
      'supplier',
      'supplier_id',
      supplierId,
      'status',
      'suspended',
      [['organization_id', orgId]],
    );
  }

  save(supplier: Supplier): void {
    this.upsert('supplier', ['supplier_id'], {
      supplier_id: supplier.supplierId,
      organization_id: supplier.orgId,
      supplier_code: supplier.code,
      supplier_name: supplier.name,
      status: supplier.status,
      is_sample: supplier.isSample,
    });
  }
}

function mapSupplier(row: Record<string, unknown>): Supplier {
  return {
    supplierId: String(row.supplier_id),
    orgId: String(row.organization_id),
    code: String(row.supplier_code),
    name: String(row.supplier_name),
    status: String(row.status) as Supplier['status'],
    isSample: toBool(row.is_sample),
  };
}

export class CustomerRepository extends BaseRepository {
  /* 读通道一律 `voided = 0`（docs/92 · 第 4 项；客户表没有任何可复用的状态列） */

  findById(customerId: string): Customer | undefined {
    const row = this.selectOne(`SELECT * FROM customer WHERE customer_id = ? AND voided = 0`, [customerId]);
    return row ? mapCustomer(row) : undefined;
  }

  /** 按冲销优先级排序（数值越小越优先） */
  listByOrg(orgId: string): Customer[] {
    return this.selectAll(
      `SELECT * FROM customer WHERE organization_id = ? AND voided = 0 ORDER BY priority, customer_code`,
      [orgId],
    ).map(mapCustomer);
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**。
   * 组织范围写进 WHERE，防跨组织停用；返回 0 行 = 不存在 / 不属本组织 / 已停用。
   */
  void(orgId: string, customerId: string): number {
    return this.voidById('customer', 'customer_id', customerId, [['organization_id', orgId]]);
  }

  save(customer: Customer): void {
    this.upsert('customer', ['customer_id'], {
      customer_id: customer.customerId,
      organization_id: customer.orgId,
      customer_code: customer.code,
      customer_name: customer.name,
      priority: customer.priority,
      is_sample: customer.isSample,
    });
  }
}

function mapCustomer(row: Record<string, unknown>): Customer {
  return {
    customerId: String(row.customer_id),
    orgId: String(row.organization_id),
    code: String(row.customer_code),
    name: String(row.customer_name),
    priority: toNumber(row.priority),
    isSample: toBool(row.is_sample),
  };
}

/* ───────────── 工作日历与例外 ───────────── */

export class WorkCalendarRepository extends BaseRepository {
  /* 读通道一律 `voided = 0`（docs/92 · 第 4 项） */

  findById(calendarId: string): WorkCalendar | undefined {
    const row = this.selectOne(`SELECT * FROM work_calendar WHERE calendar_id = ? AND voided = 0`, [calendarId]);
    return row ? mapWorkCalendar(row) : undefined;
  }

  listByOrg(orgId: string): WorkCalendar[] {
    return this.selectAll(
      `SELECT * FROM work_calendar WHERE organization_id = ? AND voided = 0 ORDER BY calendar_code`,
      [orgId],
    ).map(mapWorkCalendar);
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**。
   *
   * **连带停用该日历下的例外日**（保持旧口径的连带形状，只把「删」换成「停」）：
   * 停用的日历不该再被运算取用，例外日跟着停才不会留下「日历读不到、例外日还生效」的半截结构。
   * 日历本身没停成（0 行）就**不动它的例外日** —— 避免越权写别组织的日历。
   *
   * 组织范围写进 WHERE，防跨组织停用；返回**日历行数**（0 = 不存在 / 不属本组织 / 已停用），
   * 不含被连带停用的例外日行数。
   */
  void(orgId: string, calendarId: string): number {
    const changed = this.voidById('work_calendar', 'calendar_id', calendarId, [['organization_id', orgId]]);
    if (changed === 0) return 0;
    this.execute(
      `UPDATE ${q('calendar_exception')} SET ${q('voided')} = 1 WHERE ${q('calendar_id')} = ? AND ${q('voided')} = 0`,
      [calendarId],
    );
    return changed;
  }

  save(calendar: WorkCalendar): void {
    this.upsert('work_calendar', ['calendar_id'], {
      calendar_id: calendar.calendarId,
      organization_id: calendar.orgId,
      calendar_code: calendar.code,
      calendar_name: calendar.name,
      is_sample: calendar.isSample,
      // item 9：组织级周工作模式落库（7 位 0/1 字符串）；未配置回落周一至周五
      default_working_days: encodeWorkingDays(calendar.defaultWorkingDays ?? DEFAULT_WORKING_DAYS),
    });
  }
}

function mapWorkCalendar(row: Record<string, unknown>): WorkCalendar {
  return {
    calendarId: String(row.calendar_id),
    orgId: String(row.organization_id),
    code: String(row.calendar_code),
    name: String(row.calendar_name),
    isSample: toBool(row.is_sample),
    // 读返回 7 日模式：旧数据 / 缺省 / 非法值统一回落周一至周五（不改变既有运算结果）
    defaultWorkingDays: decodeWorkingDays(row.default_working_days),
  };
}

export class CalendarExceptionRepository extends BaseRepository {
  /* 读通道一律 `voided = 0`（docs/92 · 第 4 项）：`exceptionMap` 走 `listByCalendar`，
     因此倒排（PRD 7.6「必须应用日历例外」）自动拿不到已停用的例外日，不需要另写过滤 */
  listByCalendar(calendarId: string): CalendarException[] {
    return this.selectAll(
      `SELECT * FROM calendar_exception WHERE calendar_id = ? AND voided = 0 ORDER BY exception_date`,
      [calendarId],
    ).map(mapCalendarException);
  }

  /** 直接给出 `backwardSchedule` 需要的例外映射（PRD 7.6 必须应用日历例外） */
  exceptionMap(calendarId: string): Map<string, boolean> {
    return new Map(this.listByCalendar(calendarId).map((e) => [e.date, e.isWorkingDay] as const));
  }

  /**
   * A-15 写端点的「删除」通道 —— **docs/92 · 第 4 项已收敛为停用（软删）**。
   * `calendar_exception` 表**没有** `organization_id` 列，组织归属由接入层先按 `calendar_id`
   * 反查日历再判 —— 这里不带范围停用，避免假装能防住跨组织。
   */
  void(exceptionId: string): number {
    return this.voidById('calendar_exception', 'exception_id', exceptionId);
  }

  save(exception: CalendarException): void {
    this.upsert('calendar_exception', ['exception_id'], {
      exception_id: exception.exceptionId,
      calendar_id: exception.calendarId,
      exception_date: exception.date,
      is_working_day: exception.isWorkingDay,
      exception_name: exception.name,
      is_sample: exception.isSample,
    });
  }
}

function mapCalendarException(row: Record<string, unknown>): CalendarException {
  return {
    exceptionId: String(row.exception_id),
    calendarId: String(row.calendar_id),
    date: String(row.exception_date),
    isWorkingDay: toBool(row.is_working_day),
    name: String(row.exception_name),
    isSample: toBool(row.is_sample),
  };
}
