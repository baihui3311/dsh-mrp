/**
 * 表结构定义总览 —— PRD 8.4（21 张）+ D-02 补表（8 张）+ 需求池构成明细（1 张）
 * + `instance_registry`（`05` §4.4）= 31 张；再 + `erp_adapter_config`（docs/78）
 * + `open_api_token`（docs/81）= 33 张；docs/91 · M2 追加 `plan_discharge` 与
 * `erp_outbound_record`（PRD 6.2 下推单据 / 3.6 ERP 出向）= 35 张；docs/96 · M3 追加
 * `ai_suggestion` / `ai_suggestion_evidence` / `mcp_call_log` = 38 张；
 * item 46 追加 `agent_session` / `agent_message` / `agent_tool_call` / `agent_approval` = 42 张；
 * doc 53 · O7b（迁移 0025）追加 `plan_allocation_source`（逐单占用登记，只追加）= **43 张业务表**。
 * 许可 4 张表独立于 `business.db`，落 `license.db`（D-AUTH-01）。
 *
 * 权威定义在 `migrations/0001_init_core.ts`、`0002_init_supplement.ts`、`0005_init_license.ts`；
 * 本模块只做汇总导出，供测试、门禁与文档使用。
 */
import { CORE_TABLES } from './migrations/0001_init_core';
import { SUPPLEMENT_TABLES } from './migrations/0002_init_supplement';
import { LICENSE_TABLES } from './migrations/0005_init_license';
import { BUSINESS_INDEXES } from './migrations/0004_index_and_constraints';
import { instanceRegistry } from './migrations/0006_instance_registry';
import { LICENSE_INDEXES } from './migrations/0005_init_license';
import { erpAdapterConfig } from './migrations/0010_erp_adapter_config';
import { openApiToken } from './migrations/0011_open_api_tokens';
import { erpOutboundRecord, planDischarge } from './migrations/0013_plan_lifecycle_and_discharge';
import { productionOrder, purchaseRequisition } from './migrations/0027_discharge_document_generation';
import { aiSuggestion, aiSuggestionEvidence, mcpCallLog } from './migrations/0015_ai_suggestions_and_mcp_log';
import { agentSession, agentMessage, agentToolCall, agentApproval } from './migrations/0018_agent_runtime';
import { planAllocationSource } from './migrations/0025_plan_allocation_source';
import type { TableDef } from './dialect/types';

/**
 * 43 张业务表（docs/78 起含 erp_adapter_config；docs/81 起含 open_api_token；
 * docs/91 · M2 起含 plan_discharge 与 erp_outbound_record；docs/96 · M3 起含
 * ai_suggestion / ai_suggestion_evidence / mcp_call_log；item 46 起含
 * agent_session / agent_message / agent_tool_call / agent_approval）。
 */
/**
 * 批32 · 跨端契约：引导**个人进度**伴表（0030 建表；主键 = 组织 × 用户；列定义以 0030 为准）。
 * 不进 CORE_TABLES（0001 不建它——伴表由 0030 负责）；进 BUSINESS_TABLES 清单是为了
 * 表数基线与「只增不改」机检把这张表当业务表守着。
 */
const setupUserProgress: TableDef = {
  name: 'setup_user_progress',
  comment: '8.4.18 引导个人进度（批32 · 0030 伴表）',
  primaryKey: ['organization_id', 'user_id'],
  columns: [
    { name: 'organization_id', type: { kind: 'id' }, nullable: false },
    { name: 'user_id', type: { kind: 'id' }, nullable: false },
     { name: 'setup_version', type: { kind: 'text', length: 32 }, nullable: false },
     { name: 'phase', type: { kind: 'text', length: 32 }, nullable: false },
     { name: 'current_step', type: { kind: 'text', length: 64 }, nullable: false },
    { name: 'updated_at', type: { kind: 'datetime' }, nullable: false },
  ],
};

export const BUSINESS_TABLES: readonly TableDef[] = [
  ...CORE_TABLES,
  ...SUPPLEMENT_TABLES,
  instanceRegistry,
  erpAdapterConfig,
  openApiToken,
  planDischarge,
  purchaseRequisition,
  productionOrder,
  erpOutboundRecord,
  aiSuggestion,
  aiSuggestionEvidence,
  mcpCallLog,
  agentSession,
  agentMessage,
  agentToolCall,
  agentApproval,
  planAllocationSource,
  setupUserProgress,
];

/** 4 张许可表（只允许出现在 `license.db`） */
export { LICENSE_TABLES };

export const BUSINESS_TABLE_NAMES: readonly string[] = BUSINESS_TABLES.map((t) => t.name);

/** 快照类表：只允许 INSERT（PRD 09「快照不可修改」） */
export const APPEND_ONLY_TABLE_NAMES: readonly string[] = BUSINESS_TABLES.filter((t) => t.appendOnly).map(
  (t) => t.name,
);

export { BUSINESS_INDEXES, LICENSE_INDEXES };
