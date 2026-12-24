/**
 * 独立示例数据集播种 · 调休上班例外（docs/25 · 第 3 项 / item 9）。
 *
 * 只通过显式调用 `seedMakeupWorkdaySample(connection)` 加载（测试 / 显式演示）；
 * **不挂进迁移 0003，也不在 `seedSampleData` 内自动调用**，因此既有 PRD 7.6 演示库
 * （7 物料 × 4 快照 = 28 行）与 `CAL-STD` 例外/结果完全不被污染，`.dev-data` 也不受影响。
 *
 * 幂等：全部按主键 upsert / insertIgnore，重复播种不产生重复行。
 * 播种只写主数据与需求（组织 / 日历 / 调休上班例外 / 供应商 / 客户 / 物料 / 销售订单行 / 运算参数），
 * 不预写计划结果 —— 库级验证用真实 `runMrp` 或从仓储读日历 + `backwardSchedule` 驱动。
 */
import { DEFAULT_WORKING_DAYS, encodeWorkingDays } from '@mrp/core';
import type { SqliteConnection, SqlParam } from '../connection';
import {
  MAKEUP_CALENDAR_EXCEPTIONS,
  MAKEUP_CUSTOMERS,
  MAKEUP_IMPORTED_AT,
  MAKEUP_MATERIALS,
  MAKEUP_ORG_CODE,
  MAKEUP_ORG_ID,
  MAKEUP_ORG_NAME,
  MAKEUP_RUN_PARAMETERS,
  MAKEUP_SALES_ORDER_LINES,
  MAKEUP_SUPPLIERS,
  MAKEUP_TIMEZONE,
  MAKEUP_WORK_CALENDAR,
} from './makeupWorkdayDataset';

const q = (name: string): string => `"${name}"`;

function toParam(value: unknown): SqlParam {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string') return value;
  return String(value);
}

function upsert(
  connection: SqliteConnection,
  table: string,
  primaryKey: readonly string[],
  row: Record<string, unknown>,
): void {
  const columns = Object.keys(row);
  const updatable = columns.filter((c) => !primaryKey.includes(c));
  const conflict = `ON CONFLICT (${primaryKey.map(q).join(', ')})`;
  const tail =
    updatable.length > 0
      ? `DO UPDATE SET ${updatable.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}`
      : 'DO NOTHING';
  connection.run(
    `INSERT INTO ${q(table)} (${columns.map(q).join(', ')}) VALUES (${columns
      .map(() => '?')
      .join(', ')}) ${conflict} ${tail}`,
    columns.map((c) => toParam(row[c])),
  );
}

export interface MakeupWorkdaySeedResult {
  readonly rowCount: number;
}

export function seedMakeupWorkdaySample(connection: SqliteConnection): MakeupWorkdaySeedResult {
  let rowCount = 0;
  const count = () => {
    rowCount += 1;
  };

  /* 独立组织：独立于 ORG-HZ，演示库 28 行不受影响 */
  upsert(connection, 'organization', ['organization_id'], {
    organization_id: MAKEUP_ORG_ID,
    org_code: MAKEUP_ORG_CODE,
    org_name: MAKEUP_ORG_NAME,
    parent_organization_id: null,
    timezone: MAKEUP_TIMEZONE,
    default_calendar_id: MAKEUP_WORK_CALENDAR.calendarId,
    erp_org_code: null,
    status: 'enabled',
    created_at: MAKEUP_IMPORTED_AT,
    updated_at: MAKEUP_IMPORTED_AT,
  });
  count();

  /* 独立日历：默认周工作模式（7 位 0/1 字符串）显式持久化 */
  upsert(connection, 'work_calendar', ['calendar_id'], {
    calendar_id: MAKEUP_WORK_CALENDAR.calendarId,
    organization_id: MAKEUP_WORK_CALENDAR.orgId,
    calendar_code: MAKEUP_WORK_CALENDAR.code,
    calendar_name: MAKEUP_WORK_CALENDAR.name,
    is_sample: MAKEUP_WORK_CALENDAR.isSample,
    default_working_days: encodeWorkingDays(
      MAKEUP_WORK_CALENDAR.defaultWorkingDays ?? DEFAULT_WORKING_DAYS,
    ),
  });
  count();

  /* 调休上班例外：is_working_day = true（周六补班） */
  for (const exception of MAKEUP_CALENDAR_EXCEPTIONS) {
    upsert(connection, 'calendar_exception', ['exception_id'], {
      exception_id: exception.exceptionId,
      calendar_id: exception.calendarId,
      exception_date: exception.date,
      is_working_day: exception.isWorkingDay,
      exception_name: exception.name,
      is_sample: exception.isSample,
    });
    count();
  }

  for (const supplier of MAKEUP_SUPPLIERS) {
    upsert(connection, 'supplier', ['supplier_id'], {
      supplier_id: supplier.supplierId,
      organization_id: supplier.orgId,
      supplier_code: supplier.code,
      supplier_name: supplier.name,
      status: supplier.status,
      is_sample: supplier.isSample,
    });
    count();
  }

  for (const customer of MAKEUP_CUSTOMERS) {
    upsert(connection, 'customer', ['customer_id'], {
      customer_id: customer.customerId,
      organization_id: customer.orgId,
      customer_code: customer.code,
      customer_name: customer.name,
      priority: customer.priority,
      is_sample: customer.isSample,
    });
    count();
  }

  for (const material of MAKEUP_MATERIALS) {
    upsert(connection, 'material', ['material_id'], {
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
    count();
  }

  for (const line of MAKEUP_SALES_ORDER_LINES) {
    upsert(connection, 'sales_order_line', ['line_id'], {
      line_id: line.lineId,
      organization_id: line.orgId,
      order_no: line.orderNo,
      line_no: line.lineNo,
      material_id: line.materialId,
      qty: line.qty,
      delivery_date: line.deliveryDate,
      customer_id: line.customerId,
      order_status: line.status,
      offset_qty: line.offsetQty,
      remaining_qty: line.remainingQty,
      is_sample: line.isSample,
    });
    count();
  }

  upsert(connection, 'run_parameter', ['parameter_id'], {
    parameter_id: MAKEUP_RUN_PARAMETERS.parameterId,
    organization_id: MAKEUP_RUN_PARAMETERS.orgId,
    parameter_version: MAKEUP_RUN_PARAMETERS.parameterVersion,
    horizon: MAKEUP_RUN_PARAMETERS.horizon,
    plan_levels: MAKEUP_RUN_PARAMETERS.planLevels,
    lot_sizing_rule: MAKEUP_RUN_PARAMETERS.lotSizingRule,
    substitute_strategy: MAKEUP_RUN_PARAMETERS.substituteStrategy,
    include_scrap: MAKEUP_RUN_PARAMETERS.includeScrap,
    calendar_id: MAKEUP_RUN_PARAMETERS.calendarId,
    created_at: MAKEUP_IMPORTED_AT,
  });
  count();

  return { rowCount };
}
