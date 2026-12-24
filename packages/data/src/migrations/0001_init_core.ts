/**
 * 0001 —— PRD 8.4.1–8.4.21 的 **21 张表**。
 *
 * 字段逐条对齐 `/20-src/prd/product/src/mrp/tables.md`；逻辑类型 → 物理类型由方言决定。
 * 个人版不建物理外键；企业版的外键定义照写，由 `mssql` 方言生成 `ALTER TABLE`。
 */
import { NOW, QTY, RATE, RATIO, T, boolDefault, column, numDefault, textDefault } from '../dialect/types';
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

/* ───────────── 8.4.1 组织 ───────────── */
export const organization: TableDef = {
  name: 'organization',
  comment: '8.4.1 组织',
  primaryKey: ['organization_id'],
  columns: [
    column('organization_id', T.id(), false),
    column('org_code', T.text(32), false),
    column('org_name', T.text(128), false),
    column('parent_organization_id', T.id(), true),
    column('timezone', T.text(64), false),
    column('default_calendar_id', T.id(), false),
    column('erp_org_code', T.text(64), true),
    column('status', T.enum(['enabled', 'disabled']), false, { default: textDefault('enabled') }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [fk('fk_organization_parent', ['parent_organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 8.4.2 物料 ───────────── */
export const material: TableDef = {
  name: 'material',
  comment: '8.4.2 物料',
  primaryKey: ['material_id'],
  columns: [
    column('material_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('material_code', T.text(64), false),
    column('material_name', T.text(256), false),
    column('material_type', T.enum(['finished', 'semi-finished', 'purchased']), false),
    column('acquisition', T.enum(['self-made', 'purchase', 'subcontract']), false),
    column('base_unit', T.text(16), false),
    column('purchase_lead_time_days', T.int(), true),
    column('manufacturing_lead_time_days', T.int(), true),
    column('safety_stock', QTY, false, { default: numDefault(0) }),
    column('min_order_qty', QTY, false, { default: numDefault(0) }),
    column('pack_multiple', QTY, false, { default: numDefault(0) }),
    column('fixed_lot', QTY, false, { default: numDefault(0) }),
    column('default_supplier_id', T.id(), true),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
    column('status', T.enum(['enabled', 'disabled']), false, { default: textDefault('enabled') }),
  ],
  foreignKeys: [fk('fk_material_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 8.4.3 BOM 版本 ───────────── */
export const bomVersion: TableDef = {
  name: 'bom_version',
  comment: '8.4.3 BOM 版本',
  primaryKey: ['version_id'],
  columns: [
    column('version_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('parent_material_id', T.id(), false),
    column('version_no', T.text(32), false),
    column('effective_from', T.date(), false),
    column('effective_to', T.date(), true),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [
    fk('fk_bom_version_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_bom_version_parent', ['parent_material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 8.4.4 BOM 行 ───────────── */
export const bomLine: TableDef = {
  name: 'bom_line',
  comment: '8.4.4 BOM 行',
  primaryKey: ['line_id'],
  columns: [
    column('line_id', T.id(), false),
    column('version_id', T.id(), false),
    column('child_material_id', T.id(), false),
    column('usage', RATIO, false),
    column('scrap_rate', RATE, false, { default: numDefault(0) }),
    column('substitute_material_id', T.id(), true),
    column('substitute_ratio', RATE, true),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [
    fk('fk_bom_line_version', ['version_id'], 'bom_version', ['version_id']),
    fk('fk_bom_line_child', ['child_material_id'], 'material', ['material_id']),
    fk('fk_bom_line_substitute', ['substitute_material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 8.4.5 预测批次 ───────────── */
export const forecastBatch: TableDef = {
  name: 'forecast_batch',
  comment: '8.4.5 预测批次',
  primaryKey: ['batch_id'],
  columns: [
    column('batch_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('batch_no', T.text(64), false),
    column('source', T.enum(['erp', 'excel']), false),
    column('source_batch', T.text(64), true),
    column('imported_at', T.datetime(), false, { default: NOW }),
    column('operator', T.text(64), false),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [fk('fk_forecast_batch_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 8.4.6 预测行 ───────────── */
export const forecastLine: TableDef = {
  name: 'forecast_line',
  comment: '8.4.6 预测行',
  primaryKey: ['line_id'],
  columns: [
    column('line_id', T.id(), false),
    column('batch_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('material_id', T.id(), false),
    column('week_bucket_start', T.date(), false),
    column('qty', QTY, false),
    column('offset_qty', QTY, false, { default: numDefault(0) }),
    column('remaining_qty', QTY, false),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [
    fk('fk_forecast_line_batch', ['batch_id'], 'forecast_batch', ['batch_id']),
    fk('fk_forecast_line_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_forecast_line_material', ['material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 8.4.7 销售订单行 ───────────── */
export const salesOrderLine: TableDef = {
  name: 'sales_order_line',
  comment: '8.4.7 销售订单行',
  primaryKey: ['line_id'],
  columns: [
    column('line_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('order_no', T.text(64), false),
    column('line_no', T.int(), false),
    column('material_id', T.id(), false),
    column('qty', QTY, false),
    column('delivery_date', T.date(), false),
    column('customer_id', T.id(), false),
    column('order_status', T.enum(['draft', 'approved', 'closed']), false, { default: textDefault('draft') }),
    column('offset_qty', QTY, false, { default: numDefault(0) }),
    column('remaining_qty', QTY, false),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [
    fk('fk_sales_order_line_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_sales_order_line_material', ['material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 8.4.8 冲销明细（按快照固化，只允许追加） ───────────── */
export const offsetDetail: TableDef = {
  name: 'offset_detail',
  comment: '8.4.8 冲销明细',
  appendOnly: true,
  primaryKey: ['detail_id'],
  columns: [
    column('detail_id', T.id(), false),
    column('run_id', T.id(), false),
    column('order_line_id', T.id(), false),
    column('forecast_line_id', T.id(), false),
    column('qty', QTY, false),
    column('sequence', T.int(), false),
    column('offset_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_offset_detail_run', ['run_id'], 'run_task', ['run_id']),
    fk('fk_offset_detail_order', ['order_line_id'], 'sales_order_line', ['line_id']),
    fk('fk_offset_detail_forecast', ['forecast_line_id'], 'forecast_line', ['line_id']),
  ],
};

/* ───────────── 8.4.9 库存快照行（快照落库后不可修改） ───────────── */
export const inventorySnapshotLine: TableDef = {
  name: 'inventory_snapshot_line',
  comment: '8.4.9 库存快照行',
  appendOnly: true,
  primaryKey: ['line_id'],
  columns: [
    column('line_id', T.id(), false),
    column('snapshot_no', T.id(), false),
    column('organization_id', T.id(), false),
    column('material_id', T.id(), false),
    column('on_hand', QTY, false, { default: numDefault(0) }),
    column('in_transit', QTY, false, { default: numDefault(0) }),
    column('allocated', QTY, false, { default: numDefault(0) }),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [
    fk('fk_inventory_snapshot_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_inventory_snapshot_material', ['material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 8.4.10 在制台账 ───────────── */
export const wipLedger: TableDef = {
  name: 'wip_ledger',
  comment: '8.4.10 在制台账',
  primaryKey: ['line_id'],
  columns: [
    column('line_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('material_id', T.id(), false),
    column('production_order_no', T.text(64), false),
    column('wip_qty', QTY, false),
    column('expected_completion_date', T.date(), false),
    column('is_sample', T.bool(), false, { default: boolDefault(false) }),
  ],
  foreignKeys: [
    fk('fk_wip_ledger_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_wip_ledger_material', ['material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 8.4.11 运算任务 ───────────── */
export const runTask: TableDef = {
  name: 'run_task',
  comment: '8.4.11 运算任务',
  primaryKey: ['run_id'],
  columns: [
    column('run_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('snapshot_no', T.id(), false),
    column('snapshot_date', T.date(), false),
    column('input_hash', T.text(64), false),
    column('algorithm_version', T.text(64), false),
    column('parameter_version', T.text(64), false),
    column('stage', T.enum([
      'queued',
      'snapshot',
      'offset',
      'explode',
      'net-requirement',
      'kitting',
      'completed',
      'failed',
    ]), false, { default: textDefault('queued') }),
    column('progress', T.int(), false, { default: numDefault(0) }),
    column('error_message', T.text(2000), true),
    column('input_contains_sample_data', T.bool(), false, { default: boolDefault(false) }),
    column('started_at', T.datetime(), false, { default: NOW }),
    column('ended_at', T.datetime(), true),
  ],
  foreignKeys: [fk('fk_run_task_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 8.4.12 阶段事件 ───────────── */
export const stageEvent: TableDef = {
  name: 'stage_event',
  comment: '8.4.12 阶段事件',
  primaryKey: ['event_id'],
  columns: [
    column('event_id', T.id(), false),
    column('run_id', T.id(), false),
    column('stage', T.enum([
      'queued',
      'snapshot',
      'offset',
      'explode',
      'net-requirement',
      'kitting',
      'completed',
      'failed',
    ]), false),
    column('started_at', T.datetime(), false, { default: NOW }),
    column('ended_at', T.datetime(), true),
    column('result', T.enum(['running', 'succeeded', 'failed']), false, { default: textDefault('running') }),
    column('error_code', T.text(64), true),
  ],
  foreignKeys: [fk('fk_stage_event_run', ['run_id'], 'run_task', ['run_id'])],
};

/* ───────────── 8.4.13 计划订单 ───────────── */
export const planOrder: TableDef = {
  name: 'plan_order',
  comment: '8.4.13 计划订单',
  primaryKey: ['plan_id'],
  columns: [
    column('plan_id', T.id(), false),
    column('run_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('material_id', T.id(), false),
    column('plan_type', T.enum(['mps', 'self-made', 'purchase', 'subcontract']), false),
    column('plan_level', T.int(), false, { default: numDefault(0) }),
    column('gross_requirement', QTY, false),
    column('on_hand', QTY, false, { default: numDefault(0) }),
    column('expected_receipt', QTY, false, { default: numDefault(0) }),
    column('allocated', QTY, false, { default: numDefault(0) }),
    column('net_requirement', QTY, false),
    column('safety_stock', QTY, false, { default: numDefault(0) }),
    column('suggested_qty', QTY, false),
    column('rounding_basis', T.text(256), true),
    column('demand_date', T.date(), false),
    column('latest_order_date', T.date(), false),
    column('suggested_supplier_id', T.id(), true),
    column('risk_code', T.text(256), true),
    column('status', T.enum(['suggested', 'pending-review', 'confirmed', 'released', 'closed']), false, {
      default: textDefault('suggested'),
    }),
    column('version', T.int(), false, { default: numDefault(1) }),
  ],
  foreignKeys: [
    fk('fk_plan_order_run', ['run_id'], 'run_task', ['run_id']),
    fk('fk_plan_order_org', ['organization_id'], 'organization', ['organization_id']),
    fk('fk_plan_order_material', ['material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 8.4.14 计划来源（按快照固化） ───────────── */
export const planSource: TableDef = {
  name: 'plan_source',
  comment: '8.4.14 计划来源',
  appendOnly: true,
  primaryKey: ['source_id'],
  columns: [
    column('source_id', T.id(), false),
    column('plan_id', T.id(), false),
    column('source_type', T.enum(['independent-demand', 'upstream-explosion']), false),
    column('source_doc_no', T.text(64), true),
    column('parent_plan_id', T.id(), true),
    column('usage', RATIO, true),
    column('contribution', QTY, false),
  ],
  foreignKeys: [
    fk('fk_plan_source_plan', ['plan_id'], 'plan_order', ['plan_id']),
    fk('fk_plan_source_parent', ['parent_plan_id'], 'plan_order', ['plan_id']),
  ],
};

/* ───────────── 8.4.15 展开路径（按快照固化） ───────────── */
export const explosionPath: TableDef = {
  name: 'explosion_path',
  comment: '8.4.15 展开路径',
  appendOnly: true,
  primaryKey: ['path_id'],
  columns: [
    column('path_id', T.id(), false),
    column('run_id', T.id(), false),
    column('parent_plan_id', T.id(), false),
    column('child_plan_id', T.id(), false),
    column('level', T.int(), false),
    column('usage', RATIO, false),
    column('scrap_rate', RATE, false, { default: numDefault(0) }),
    column('contribution', QTY, false),
    column('bom_version_no', T.text(32), false),
  ],
  foreignKeys: [
    fk('fk_explosion_path_run', ['run_id'], 'run_task', ['run_id']),
    fk('fk_explosion_path_parent', ['parent_plan_id'], 'plan_order', ['plan_id']),
    fk('fk_explosion_path_child', ['child_plan_id'], 'plan_order', ['plan_id']),
  ],
};

/* ───────────── 8.4.16 齐套结果（按快照固化） ───────────── */
export const kittingResult: TableDef = {
  name: 'kitting_result',
  comment: '8.4.16 齐套结果',
  appendOnly: true,
  primaryKey: ['kitting_id'],
  columns: [
    column('kitting_id', T.id(), false),
    column('run_id', T.id(), false),
    column('material_id', T.id(), false),
    column('demand_qty', QTY, false),
    column('supply_qty', QTY, false),
    column('shortage_qty', QTY, false, { default: numDefault(0) }),
    column('shortage_demand_date', T.date(), true),
    column('affected_parent_material_id', T.id(), true),
  ],
  foreignKeys: [
    fk('fk_kitting_result_run', ['run_id'], 'run_task', ['run_id']),
    fk('fk_kitting_result_material', ['material_id'], 'material', ['material_id']),
    fk('fk_kitting_result_parent', ['affected_parent_material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 8.4.17 问题 ───────────── */
export const issue: TableDef = {
  name: 'issue',
  comment: '8.4.17 问题',
  primaryKey: ['issue_id'],
  columns: [
    column('issue_id', T.id(), false),
    column('run_id', T.id(), false),
    column('issue_code', T.text(64), false),
    column('severity', T.enum(['high', 'medium', 'low']), false),
    column('material_id', T.id(), true),
    column('demand_qty', QTY, true),
    column('path', T.text(512), true),
    column('message', T.text(2000), false),
  ],
  foreignKeys: [
    fk('fk_issue_run', ['run_id'], 'run_task', ['run_id']),
    fk('fk_issue_material', ['material_id'], 'material', ['material_id']),
  ],
};

/* ───────────── 8.4.18 引导进度 ───────────── */
export const setupProgress: TableDef = {
  name: 'setup_progress',
  comment: '8.4.18 引导进度',
  primaryKey: ['organization_id'],
  columns: [
    column('organization_id', T.id(), false),
    column('setup_version', T.text(32), false),
    column('phase', T.enum(['phase-1', 'phase-2', 'completed']), false, { default: textDefault('phase-1') }),
    column('current_step', T.text(64), false),
    column('step_status', T.text(4000), false),
    column('sample_data_loaded', T.bool(), false, { default: boolDefault(false) }),
    column('started_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
    column('completed_at', T.datetime(), true),
    column('operator', T.text(64), false),
  ],
  foreignKeys: [fk('fk_setup_progress_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 8.4.19 引导任务 ───────────── */
export const setupTask: TableDef = {
  name: 'setup_task',
  comment: '8.4.19 引导任务',
  primaryKey: ['task_id'],
  columns: [
    column('task_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('task_type', T.enum(['sample-data-load', 'erp-sync', 'run']), false),
    column('related_step', T.text(64), true),
    column('status', T.enum(['queued', 'running', 'succeeded', 'partially-succeeded', 'failed']), false, {
      default: textDefault('queued'),
    }),
    column('progress', T.int(), false, { default: numDefault(0) }),
    column('total_count', T.int(), false, { default: numDefault(0) }),
    column('done_count', T.int(), false, { default: numDefault(0) }),
    column('idempotency_key', T.text(64), true),
    column('error_code', T.text(64), true),
    column('error_detail', T.text(4000), true),
    column('started_at', T.datetime(), false, { default: NOW }),
    column('ended_at', T.datetime(), true),
  ],
  foreignKeys: [fk('fk_setup_task_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 8.4.20 清除记录 ───────────── */
export const purgeRecord: TableDef = {
  name: 'purge_record',
  comment: '8.4.20 清除记录',
  primaryKey: ['purge_id'],
  columns: [
    column('purge_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('object_type', T.enum(['attribution', 'plan-order', 'run-and-snapshot', 'document', 'masterdata']), false),
    column('preview_count', T.int(), false, { default: numDefault(0) }),
    column('deleted_count', T.int(), false, { default: numDefault(0) }),
    column('related_run_ids', T.text(4000), true),
    column('purged_at', T.datetime(), false, { default: NOW }),
    column('operator', T.text(64), false),
  ],
  foreignKeys: [fk('fk_purge_record_org', ['organization_id'], 'organization', ['organization_id'])],
};

/* ───────────── 8.4.21 审计日志 ───────────── */
export const auditLog: TableDef = {
  name: 'audit_log',
  comment: '8.4.21 审计日志',
  primaryKey: ['audit_id'],
  columns: [
    column('audit_id', T.id(), false),
    column('organization_id', T.id(), false),
    column('operator', T.text(64), false),
    column('object_type', T.text(64), false),
    column('object_id', T.text(64), false),
    column('before_value', T.text(4000), true),
    column('after_value', T.text(4000), true),
    column('operated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [fk('fk_audit_log_org', ['organization_id'], 'organization', ['organization_id'])],
};

/** PRD 8.4.1–8.4.21，共 21 张 */
export const CORE_TABLES: readonly TableDef[] = [
  organization,
  material,
  bomVersion,
  bomLine,
  forecastBatch,
  forecastLine,
  salesOrderLine,
  offsetDetail,
  inventorySnapshotLine,
  wipLedger,
  runTask,
  stageEvent,
  planOrder,
  planSource,
  explosionPath,
  kittingResult,
  issue,
  setupProgress,
  setupTask,
  purgeRecord,
  auditLog,
];

export const migration0001: MigrationDefinition = {
  version: 1,
  name: '0001_init_core',
  target: 'business',
  tables: CORE_TABLES,
};
