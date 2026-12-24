export * from './types';
export {
  runMigrations,
  renderMigrationStatements,
  migrationChecksum,
  appliedVersions,
  MigrationError,
  type RunMigrationsOptions,
} from './runner';
export { BUSINESS_MIGRATIONS, LICENSE_MIGRATIONS, PORTAL_MIGRATIONS, ALL_MIGRATIONS } from './registry';
export { CORE_TABLES } from './0001_init_core';
export { SUPPLEMENT_TABLES } from './0002_init_supplement';
export { BUSINESS_INDEXES } from './0004_index_and_constraints';
export { LICENSE_TABLES, LICENSE_TABLE_NAMES, LICENSE_INDEXES } from './0005_init_license';
export {
  PORTAL_TABLES,
  PORTAL_TABLE_NAMES,
  PORTAL_INDEXES,
  PORTAL_ROLES,
  ACCOUNT_STATUS,
  REQUESTED_LINES,
  EDITIONS,
  APPROVAL_STATUS,
  KEY_STATUS,
  PRODUCT_LINES,
  ACTIVATION_STATUS,
  INVALID_REASONS,
  RENEWAL_RESULT,
  REVOKE_REASON_CODES,
  REVOKE_EFFECTIVE_MODES,
  TRANSFER_REASON_CODES,
  TRANSFER_APPROVAL_MODES,
  TRANSFER_APPROVAL_STATUS,
  AUDIT_ACTION_TYPES,
  AUDIT_RESULTS,
} from './0007_init_portal';
// docs/90 · C-8：客户端 `license` 表的组件比对基线列（决策 5）
export {
  LICENSE_MACHINE_BASELINE_COLUMNS,
  LICENSE_MACHINE_COMPARED_COLUMNS,
  licenseMachineBaselineStatements,
} from './0012_license_machine_baseline';
// docs/91 · M2：计划订单生命周期补列 + 下推单据 + ERP 出向回写队列
// （下推类型枚举的唯一一份在 `@mrp/core` 的 `domain/plan/discharge.ts`，此处不重复导出）
export {
  migration0013,
  planDischarge,
  erpOutboundRecord,
  PLAN_ORDER_LIFECYCLE_COLUMNS,
  PLAN_ORDER_LEGACY_UNIQUE_INDEX,
  PLAN_ORDER_CURRENT_UNIQUE_INDEX,
  planOrderLifecycleStatements,
} from './0013_plan_lifecycle_and_discharge';
// docs/92 · 第 4 项：DELETE → 停用 / 软删收敛，9 张表补 `voided` 列（用户裁决见 `18` 号 §6④）
export {
  migration0014,
  VOID_COLUMN_TABLES,
  VOID_COLUMN,
  voidColumnStatements,
} from './0014_void_columns_for_soft_disable';
// docs/96 · M3：AI 建议表 / 证据链表 / MCP 调用日志表
export {
  migration0015,
  AI_MCP_TABLES,
  AI_MCP_INDEXES,
  aiSuggestion,
  aiSuggestionEvidence,
  mcpCallLog,
} from './0015_ai_suggestions_and_mcp_log';
// item 6 · Q4：日历例外唯一约束改为「仅活动行占位」（停用后同日可重建）
export {
  migration0016,
  CALENDAR_EXCEPTION_LEGACY_UNIQUE_INDEX,
  CALENDAR_EXCEPTION_ACTIVE_UNIQUE_INDEX,
  calendarExceptionActiveUniqueStatements,
} from './0016_calendar_exception_active_unique';
// item 9 · 第 2 项：组织级周工作模式落库（work_calendar.default_working_days，只增不改）
export {
  migration0017,
  WORK_CALENDAR_DEFAULT_WORKING_DAYS_COLUMN,
  DEFAULT_WORKING_DAYS_STORAGE,
  workCalendarDefaultWorkingDaysStatements,
} from './0017_work_calendar_default_working_days';

// item 46 · AI 原生 R1：Agent 会话运行时四表（会话 / 消息 / 工具调用 / 审批）
export {
  migration0018,
  AGENT_RUNTIME_TABLES,
  AGENT_RUNTIME_INDEXES,
  agentSession,
  agentMessage,
  agentToolCall,
  agentApproval,
} from './0018_agent_runtime';
// doc 33 · A-1：BOM 行级偏置期（bom_line.offset_days，只增不改；默认 0 与旧结果逐值等值）
export {
  migration0019,
  BOM_LINE_OFFSET_COLUMN,
  BOM_LINE_OFFSET_STORAGE_DEFAULT,
  bomLineOffsetDaysStatements,
} from './0019_bom_line_offset_days';
// doc 33 · A-4：预测冲销窗口（run_parameter 两列，默认 0/0 = 现行同周桶口径）
export {
  migration0020,
  OFFSET_BACKWARD_DAYS_COLUMN,
  OFFSET_FORWARD_DAYS_COLUMN,
  RUN_PARAMETER_OFFSET_COLUMNS,
  RUN_PARAMETER_OFFSET_STORAGE_DEFAULT,
  runParameterOffsetWindowStatements,
} from './0020_run_parameter_forecast_offset_window';
// 报告 33 · A-2：期间批量基准（run_parameter.period_lot_basis，默认 'off' = 关闭，只增不改）
export {
  migration0021,
  PERIOD_LOT_BASIS_COLUMN,
  PERIOD_LOT_BASIS_STORAGE_DEFAULT,
  periodLotBasisStatements,
} from './0021_run_parameter_period_lot_basis';
// doc 38 §3：计划行「提前期依据」落库（plan_order.scheduling_basis，可空，只增不改）
export {
  migration0022,
  PLAN_ORDER_SCHEDULING_BASIS_COLUMN,
  planOrderSchedulingBasisStatements,
} from './0022_plan_order_scheduling_basis';
// doc 40 顺带①：阶段执行明细留痕（stage_event.detail，可空，只增不改）——
// 期间批量回灌的轮次与收敛结论要能在运算详情里看见（doc 39 §7① 登记的盲点）
export {
  migration0023,
  STAGE_EVENT_DETAIL_COLUMN,
  stageEventDetailStatements,
} from './0023_stage_event_detail';
// doc 41 · A-5：建议锁定标记（plan_order.locked，布尔默认 0，只增不改；不进 6.1 状态机）
export {
  migration0024,
  PLAN_ORDER_LOCKED_COLUMN,
  PLAN_ORDER_LOCKED_MSSQL_STATEMENT,
  planOrderLockedStatements,
} from './0024_plan_order_locked';
// doc 53 · O7b / 第九轮裁决①：逐单占用登记 ledger（只追加）+ plan_source 单号索引
export {
  migration0025,
  planAllocationSource,
  PLAN_ALLOCATION_SOURCE_MSSQL_STATEMENTS,
  planAllocationSourceStatements,
} from './0025_plan_allocation_source';
