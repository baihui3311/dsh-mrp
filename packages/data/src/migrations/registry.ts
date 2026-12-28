/**
 * 迁移清单 —— RS-02：**可追加**，不写死最终版本号。
 *
 * `business.db` 与 `license.db` 各用一份清单，各自维护独立的 `schema_migrations`。
 * 新增迁移时只需在对应数组尾部追加一条 `MigrationDefinition`。
 */
import { migration0001 } from './0001_init_core';
import { migration0002 } from './0002_init_supplement';
import { migration0003 } from './0003_seed_sample_data';
import { migration0004 } from './0004_index_and_constraints';
import { migration0005 } from './0005_init_license';
import { migration0006 } from './0006_instance_registry';
import { migration0007 } from './0007_init_portal';
import { migration0008 } from './0008_plan_order_rolling_columns';
import { migration0009 } from './0009_issue_rolling_columns';
import { migration0010 } from './0010_erp_adapter_config';
import { migration0011 } from './0011_open_api_tokens';
import { migration0012 } from './0012_license_machine_baseline';
import { migration0013 } from './0013_plan_lifecycle_and_discharge';
import { migration0014 } from './0014_void_columns_for_soft_disable';
import { migration0015 } from './0015_ai_suggestions_and_mcp_log';
import { migration0016 } from './0016_calendar_exception_active_unique';
import { migration0017 } from './0017_work_calendar_default_working_days';
import { migration0018 } from './0018_agent_runtime';
import { migration0019 } from './0019_bom_line_offset_days';
import { migration0020 } from './0020_run_parameter_forecast_offset_window';
import { migration0021 } from './0021_run_parameter_period_lot_basis';
import { migration0022 } from './0022_plan_order_scheduling_basis';
import { migration0023 } from './0023_stage_event_detail';
import { migration0024 } from './0024_plan_order_locked';
import { migration0025 } from './0025_plan_allocation_source';
import { migration0026 } from './0026_sales_order_line_field_extension';
import { migration0028 } from './0028_frozen_run_input';
import { migration0029 } from './0029_plan_confirmed_qty';
import { migration0030 } from './0030_setup_user_progress';
import { migration0027 } from './0027_discharge_document_generation';
import type { MigrationDefinition } from './types';

/**
 * `business.db`：21 + 9 + 1（instance_registry）= 31 张业务表；
 * 0013 起再 +2（`plan_discharge` / `erp_outbound_record`）与 `plan_order` 五个生命周期补列（docs/91 · M2）；
 * 0014 **不增表**，只给 9 张表补 `voided` 列（docs/92 · 第 4 项：DELETE → 停用 / 软删收敛）。
 * 0015（docs/96 · M3）追加 `ai_suggestion` / `ai_suggestion_evidence` / `mcp_call_log` 三表 → 38 张业务表。
 * 0016（item 6 · Q4）不增表：把 `calendar_exception` 的全量唯一索引改为「仅 voided=0 活动行」过滤唯一索引。
 * 0017（item 9 · 第 2 项）不增表：给 `work_calendar` 补 `default_working_days` 列（7 位 0/1 字符串，默认周一至周五）。
 * 0018（item 46 · AI 原生 R1）追加 `agent_session` / `agent_message` / `agent_tool_call` / `agent_approval` 四表 → 42 张业务表；0025 → 43 张（见下）。
 * 0019（doc 33 · A-1）不增表：给 `bom_line` 补 `offset_days` 行级偏置期（日历天，默认 0 = 不启用）。
 * 0020（doc 33 · A-4）不增表：给 `run_parameter` 补 `offset_backward_days` / `offset_forward_days` 冲销窗口两列（默认 0 = 现行同周桶）。
 * 0021（报告 33 · A-2 / 裁决 C-2）不增表：给 `run_parameter` 补 `period_lot_basis` 期间批量基准（存枚举码，默认 'off' = 关闭）。
 * 0022（doc 38 §3 · 裁决③）不增表：给 `plan_order` 补 `scheduling_basis`（本行提前期依据，可空：历史行不回填）。
 * 0023（doc 40 顺带①）不增表：给 `stage_event` 补 `detail`（阶段执行明细留痕，可空：本轮记期间批量回灌轮次与收敛结论）。
 * 0024（doc 41 · A-5）不增表：给 `plan_order` 补 `locked`（建议锁定布尔，默认 0；不进 6.1 状态机、不新增单据状态）。
 * 0025（doc 53 · O7b / 第九轮裁决①）**增表**：新建只追加 ledger `plan_allocation_source`（逐单占用登记）
 *     与 `plan_source(source_doc_no)` 索引；业务表 42 → **43** 张。登记是 ledger 行，不是单据状态（0 新增单据状态）。
 */
export const BUSINESS_MIGRATIONS: readonly MigrationDefinition[] = [
  migration0001,
  migration0002,
  migration0003,
  migration0004,
  migration0006,
  migration0008,
  migration0009,
  migration0010,
  migration0011,
  migration0013,
  migration0014,
  migration0015,
  migration0016,
  migration0017,
  migration0018,
  migration0019,
  migration0020,
  migration0021,
  migration0022,
  migration0023,
  migration0024,
  migration0025,
  migration0026,
  migration0027,
  migration0028,
  migration0029,
  migration0030,
];

/**
 * `license.db`：4 张许可表（D-AUTH-01 分文件）。
 * 0012 给 `license` 补**组件比对基线**六列（docs/90 · C-8；决策 5：基线随激活响应下发并由客户端留存，
 * 但**豁免判定权仍在门户侧**，客户端只展示结论与证据）。
 */
export const LICENSE_MIGRATIONS: readonly MigrationDefinition[] = [migration0005, migration0012];

/**
 * `portal.db`：key-portal 厂商库 10 张表（`05` §3.2）。
 * **厂商侧独立库，不部署在客户机器，不随产品分发**（§2.1）。
 */
export const PORTAL_MIGRATIONS: readonly MigrationDefinition[] = [migration0007];

export const ALL_MIGRATIONS: readonly MigrationDefinition[] = [
  ...BUSINESS_MIGRATIONS,
  ...LICENSE_MIGRATIONS,
  ...PORTAL_MIGRATIONS,
];
