/**
 * 0002 —— D-02 的 8 张补表 + 需求池构成明细 1 张 = **9 张**。
 *
 * - 供应商 / 客户 / 工作日历 / 日历例外 / 在途台账 / 供应批次 / 运算参数 / 快照头（D-02）
 * - 需求池构成明细（`08` 章 §5.3 C 类，两条线共用）
 *
 * 0001 中指向本迁移表的外键（默认日历、默认供应商、客户、快照号、参数版本）在这里以
 * `addForeignKeys` 追加 —— 只有企业版会落地为物理外键。
 */
import { NOW, QTY, RATIO, T, boolDefault, column, numDefault, textDefault } from '../dialect/types';
import type { ForeignKeyDef, TableDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

const fk = (
  name: string,
  columns: readonly string[],
  referencesTable: string,
  referencesColumns: readonly string[],
): ForeignKeyDef => ({
  name,
  columns,
  referencesTable,
  referencesColumns,
  onDelete: 'no action',
  onUpdate: 'no action',
});

/* ───────────── 供应商 ───────────── */
export const supplier: TableDef = {
  name: 'supplier',
  comment: 'D-02 供应商（5.3.3）',
  primaryKey: ['supplier_id'],
  columns: [
    column('supplier_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('supplier_code', T.text(64), false),
    column('supplier_name', T.text(128), false),
    column('status', T.enum(['active', 'suspended', 'blacklisted']), false, { default: textDefault('active') }),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [fk('fk_supplier_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 客户 ───────────── */
export const customer: TableDef = {
  name: 'customer',
  comment: 'D-02 客户（5.3.3；优先级参与冲销排序）',
  primaryKey: ['customer_id'],
  columns: [
    column('customer_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('customer_code', T.text(64), false),
    column('customer_name', T.text(128), false),
    column('priority', T.int(), false, { default: numDefault(0) }),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [fk('fk_customer_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 工作日历 ───────────── */
export const workCalendar: TableDef = {
  name: 'work_calendar',
  comment: 'D-02 工作日历（5.3.4）',
  primaryKey: ['calendar_id'],
  columns: [
    column('calendar_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('calendar_code', T.text(64), false),
    column('calendar_name', T.text(128), false),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [fk('fk_work_calendar_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 日历例外 ───────────── */
export const calendarException: TableDef = {
  name: 'calendar_exception',
  comment: 'D-02 日历例外（7.6 必须应用例外）',
  primaryKey: ['exception_id'],
  columns: [
    column('exception_id', T.id(), false),
    column('calendar_id', T.id(), false),
    column('exception_date', T.date(), false),
    // 法定节假日为假，调休上班为真
    column('is_working_day', T.bool(), false, { default: boolDefault(false) }),
    column('exception_name', T.text(128), false),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [fk('fk_calendar_exception_calendar', ['calendar_id'], 'work_calendar', ['calendar_id'])],
};

/* ───────────── 在途台账 ───────────── */
export const inTransitLedger: TableDef = {
  name: 'in_transit_ledger',
  comment: 'D-02 在途台账（5.5.1）',
  primaryKey: ['line_id'],
  columns: [
    column('line_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('material_id', T.id(), false),
    column('source_doc_no', T.text(64), false),
    column('in_transit_qty', QTY, false),
    column('expected_arrival_date', T.date(), false),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [
    fk('fk_in_transit_ledger_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_in_transit_ledger_material', ['material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 供应批次 ───────────── */
export const supplyBatch: TableDef = {
  name: 'supply_batch',
  comment: 'D-02 供应批次（5.5.2 / 5.7.4；批次数量之和必须等于该行预计入库）',
  primaryKey: ['batch_id'],
  columns: [
    column('batch_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('material_id', T.id(), false),
    column('batch_no', T.text(64), false),
    column('supply_type', T.enum(['on-hand', 'purchase-in-transit', 'production-wip', 'internal-confirmed-plan']), false),
    column('qty', QTY, false),
    // 在途与在制必填
    column('expected_date', T.date(), true),
    // 在途与在制必填
    column('source_doc_no', T.text(64), true),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [
    fk('fk_supply_batch_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_supply_batch_material', ['material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 运算参数（参数随快照落库） ───────────── */
export const runParameter: TableDef = {
  name: 'run_parameter',
  comment: 'D-02 运算参数（5.6.1；参数随快照落库）',
  primaryKey: ['parameter_id'],
  columns: [
    column('parameter_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('parameter_version', T.text(64), false),
    column('horizon', T.int(), false),
    column('plan_levels', T.int(), false),
    column('lot_sizing_rule', T.text(64), false),
    column('substitute_strategy', T.text(64), false),
    column('include_scrap', T.bool(), false, { default: boolDefault(true) }),
    column('calendar_id', T.id(), false),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_run_parameter_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_run_parameter_calendar', ['calendar_id'], 'work_calendar', ['calendar_id']),
  ],
};

/* ───────────── 快照头 ───────────── */
export const snapshotHeader: TableDef = {
  name: 'snapshot_header',
  comment: 'D-02 快照头（8.4.9 与 8.4.11 的「快照号」外键指向它）',
  appendOnly: true,
  primaryKey: ['snapshot_no'],
  columns: [
    column('snapshot_no', T.id(), false),
    column('organization_id', T.id(), false),
    column('snapshot_date', T.date(), false),
    column('input_hash', T.text(64), false),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [fk('fk_snapshot_header_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 需求池构成明细 ───────────── */
export const demandPoolComponent: TableDef = {
  name: 'demand_pool_component',
  comment: '需求池构成明细（`08` 章 §5.3 C 类；两条线共用）',
  appendOnly: true,
  primaryKey: ['component_id'],
  columns: [
    column('component_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('run_id', T.id(), false),
    column('material_id', T.id(), false),
    column('component_type', T.enum(['independent-demand', 'upstream-explosion']), false),
    column('source_doc_no', T.text(64), true),
    column('parent_plan_id', T.id(), true),
    column('usage', RATIO, true),
    column('contribution', QTY, false),
    column('period', T.date(), true),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_demand_pool_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_demand_pool_run', ['run_id'], 'run_task', ['run_id']),
    fk('fk_demand_pool_material', ['material_id'], 'material', ['material_id']),
    fk('fk_demand_pool_parent_plan', ['parent_plan_id'], 'plan_order', ['plan_id']),
  ],
};

/** D-02 的 8 张 + 需求池构成明细 1 张 = 9 张 */
export const SUPPLEMENT_TABLES: readonly TableDef[] = [
  supplier,
  customer,
  workCalendar,
  calendarException,
  inTransitLedger,
  supplyBatch,
  runParameter,
  snapshotHeader,
  demandPoolComponent,
];

export const migration0002: MigrationDefinition = {
  version: 2,
  name: '0002_init_supplement',
  target: 'business',
  tables: SUPPLEMENT_TABLES,
  addForeignKeys: [
    { table: 'organization', fk: fk('fk_organization_default_calendar', ['default_calendar_id'], 'work_calendar', ['calendar_id']) },
    { table: 'material', fk: fk('fk_material_default_supplier', ['default_supplier_id'], 'supplier', ['supplier_id']) },
    { table: 'sales_order_line', fk: fk('fk_sales_order_line_customer', ['customer_id'], 'customer', ['customer_id']) },
    { table: 'inventory_snapshot_line', fk: fk('fk_inventory_snapshot_header', ['snapshot_no'], 'snapshot_header', ['snapshot_no']) },
    { table: 'run_task', fk: fk('fk_run_task_snapshot', ['snapshot_no'], 'snapshot_header', ['snapshot_no']) },
    {
      table: 'run_task',
      fk: fk(
        'fk_run_task_parameter',
        ['organization_id', 'parameter_version'],
        'run_parameter',
        ['organization_id', 'parameter_version'],
      ),
    },
    { table: 'plan_order', fk: fk('fk_plan_order_supplier', ['suggested_supplier_id'], 'supplier', ['supplier_id']) },
  ],
};
