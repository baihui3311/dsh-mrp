/**
 * 0004 —— 索引与唯一约束。
 *
 * 唯一约束至少覆盖「组织 + 编码」（PRD 8.4 章末）；索引建议取自 PRD 8.2。
 * 两版都以 `CREATE [UNIQUE] INDEX` 落地，SQLite 与 SQL Server 语义一致。
 */
import type { IndexDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

const idx = (name: string, table: string, columns: readonly string[], unique = false): IndexDef => ({
  name,
  table,
  columns,
  ...(unique ? { unique: true } : {}),
});

export const BUSINESS_INDEXES: readonly IndexDef[] = [
  /* ── 唯一约束：组织 + 编码 ── */
  idx('uq_organization_org_code', 'organization', ['org_code'], true),
  idx('uq_material_org_code', 'material', ['organization_id', 'material_code'], true),
  idx('uq_supplier_org_code', 'supplier', ['organization_id', 'supplier_code'], true),
  idx('uq_customer_org_code', 'customer', ['organization_id', 'customer_code'], true),
  idx('uq_work_calendar_org_code', 'work_calendar', ['organization_id', 'calendar_code'], true),
  idx('uq_forecast_batch_org_batch_no', 'forecast_batch', ['organization_id', 'batch_no'], true),
  idx('uq_sales_order_line_org_order_line', 'sales_order_line', ['organization_id', 'order_no', 'line_no'], true),
  idx('uq_bom_version_org_parent_version', 'bom_version', ['organization_id', 'parent_material_id', 'version_no'], true),
  idx('uq_bom_line_version_child', 'bom_line', ['version_id', 'child_material_id'], true),
  idx('uq_calendar_exception_calendar_date', 'calendar_exception', ['calendar_id', 'exception_date'], true),
  idx('uq_supply_batch_org_batch_no', 'supply_batch', ['organization_id', 'batch_no'], true),
  idx('uq_run_parameter_org_version', 'run_parameter', ['organization_id', 'parameter_version'], true),
  idx('uq_inventory_snapshot_snapshot_material', 'inventory_snapshot_line', ['snapshot_no', 'material_id'], true),
  idx('uq_plan_order_run_material', 'plan_order', ['run_id', 'material_id'], true),
  idx('uq_kitting_result_run_material', 'kitting_result', ['run_id', 'material_id'], true),
  idx('uq_in_transit_ledger_org_doc', 'in_transit_ledger', ['organization_id', 'source_doc_no', 'material_id'], true),

  /* ── 查询索引（PRD 8.2 索引建议） ── */
  idx('ix_organization_status', 'organization', ['status']),
  idx('ix_material_org_type', 'material', ['organization_id', 'material_type', 'acquisition']),
  idx('ix_bom_version_org_parent_effective', 'bom_version', ['organization_id', 'parent_material_id', 'effective_from']),
  idx('ix_forecast_batch_org_imported', 'forecast_batch', ['organization_id', 'imported_at']),
  idx('ix_forecast_line_org_material_bucket', 'forecast_line', ['organization_id', 'material_id', 'week_bucket_start']),
  idx('ix_sales_order_line_org_material', 'sales_order_line', ['organization_id', 'material_id', 'delivery_date']),
  idx('ix_offset_detail_order', 'offset_detail', ['order_line_id']),
  idx('ix_offset_detail_forecast', 'offset_detail', ['forecast_line_id']),
  idx('ix_offset_detail_run', 'offset_detail', ['run_id', 'sequence']),
  idx('ix_wip_ledger_org_material', 'wip_ledger', ['organization_id', 'material_id']),
  idx('ix_in_transit_ledger_org_material', 'in_transit_ledger', ['organization_id', 'material_id']),
  idx('ix_supply_batch_org_material', 'supply_batch', ['organization_id', 'material_id', 'supply_type']),
  idx('ix_snapshot_header_org_date', 'snapshot_header', ['organization_id', 'snapshot_date']),
  idx('ix_run_task_org_started', 'run_task', ['organization_id', 'started_at']),
  idx('ix_run_task_org_stage', 'run_task', ['organization_id', 'stage']),
  idx('ix_stage_event_run_stage', 'stage_event', ['run_id', 'stage']),
  idx('ix_plan_order_org_material', 'plan_order', ['organization_id', 'material_id', 'status']),
  idx('ix_plan_source_plan', 'plan_source', ['plan_id']),
  idx('ix_explosion_path_run_child', 'explosion_path', ['run_id', 'child_plan_id']),
  idx('ix_issue_run_severity', 'issue', ['run_id', 'severity']),
  idx('ix_audit_log_org_operated', 'audit_log', ['organization_id', 'operated_at']),
  idx('ix_setup_task_org_status', 'setup_task', ['organization_id', 'status']),
  idx('ix_setup_task_idempotency', 'setup_task', ['organization_id', 'idempotency_key']),
  idx('ix_purge_record_org_purged', 'purge_record', ['organization_id', 'purged_at']),
  idx('ix_demand_pool_run_material_period', 'demand_pool_component', ['run_id', 'material_id', 'period']),
  idx('ix_demand_pool_type_run', 'demand_pool_component', ['component_type', 'run_id']),
];

export const migration0004: MigrationDefinition = {
  version: 4,
  name: '0004_index_and_constraints',
  target: 'business',
  indexes: BUSINESS_INDEXES,
};
