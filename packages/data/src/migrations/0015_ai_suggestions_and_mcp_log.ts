/**
 * 0015 —— M3 · AI 建议表 / 证据链表 / MCP 调用日志表（docs/96；PRD `shared/mod_ai_mcp.md` 5.8.1 / 5.8.2）。
 *
 * 只增不改：不改 0001–0014 任何既有迁移文件；三张新表走声明式 `tables` / `indexes`，
 * 两版方言（SQLite / SQL Server）都由方言渲染 DDL。
 *
 * ## ① `ai_suggestion` —— AI 建议（PRD 5.8.1 字段表 + 可审计追溯）
 *
 * 字段逐项对齐 PRD：
 *  - 建议编号 `suggestion_id`（全局唯一，主键）；
 *  - 优先级 `priority`（高 / 中 / 低）；
 *  - 建议类型 `suggestion_type`（下单 / 催交 / 替代料 / 参数调整；替代料枚举保留、本轮不生成）；
 *  - 物料编码 / 物料 `material_id` / `material_code` / `material_name`；
 *  - 建议数量 `suggested_qty`、建议下单日 `suggested_order_date`（建议下单时必填，其余可空）；
 *  - 来源单据 `source_doc_no`；
 *  - 计算过程 `calculation_process`（逐步带口径：毛需求→冲销→净需求→安全库存→批量规则→建议量→倒排日期）；
 *  - 证据 `evidence_text`（至少一条，可核对；明细落 `ai_suggestion_evidence`）；
 *  - 采纳状态 `adopt_status`（待处理 / 已采纳 / 已驳回，三值枚举）。
 *
 * 审计追溯补充列：`organization_id`、`run_id`、`suggestion_key`（幂等键，组织 + 运算 + 键唯一）、
 * 关联计划 `linked_plan_id`、采纳形态 `adoption_mode`（浅采纳 / 进入确认流程）、
 * 处置人/时间/原因、`created_at` / `updated_at`。
 *
 * 幂等：`uq_ai_suggestion_org_run_key (organization_id, run_id, suggestion_key)` ——
 * 同 org + run + 建议键重复生成走 `INSERT OR IGNORE` 不产生重复行；驳回终态不复活由用例层
 * 「已存在即跳过」保证（库层不提供自动 UPDATE 建议状态的触发器）。
 *
 * ## ② `ai_suggestion_evidence` —— 证据链（至少一条，可核对）
 *
 * 每条建议一至多条证据，按 `sequence` 排序；含来源单据、计算过程、周期与倒排结论、
 * 问题清单 / 齐套缺口 / 物料参数 / 优先级依据。`uq_ai_suggestion_evidence_seq` 防重复证据行。
 *
 * ## ③ `mcp_call_log` —— MCP 调用日志（PRD 5.8.2）
 *
 * 字段：工具名、调用方、操作人、组织标识、工具类型、入参摘要、返回条数、耗时、
 * 调用结果四值（success / no-permission / param-error / exec-failed）、错误码/消息、发生时间。
 * 每次调用（成功 / 无权限 / 参数错误 / 执行失败）都落一行，见 `@mrp/server` 的 MCP 路由。
 */
import {
  AI_ADOPTION_MODES,
  AI_EVIDENCE_TYPES,
  AI_SUGGESTION_PRIORITIES,
  AI_SUGGESTION_STATUSES,
  AI_SUGGESTION_TYPES,
  MCP_RESULTS,
} from '@mrp/core';
import { NOW, QTY, T, column, numDefault, textDefault, type IndexDef, type TableDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

export const aiSuggestion: TableDef = {
  name: 'ai_suggestion',
  comment: 'PRD 5.8.1 AI 建议（含处置留痕与幂等键；docs/96）',
  primaryKey: ['suggestion_id'],
  uniques: [{ name: 'uq_ai_suggestion_org_run_key', columns: ['organization_id', 'run_id', 'suggestion_key'] }],
  columns: [
    column('suggestion_id', T.id(), false, { comment: '建议编号（PRD 5.8.1：全局唯一）' }),
    column('suggestion_key', T.text(256), false, { comment: '幂等键（组织 + 运算 + 建议键唯一）' }),
    column('organization_id', T.id(), false, { comment: '所属组织（PRD 2.3 一等字段）' }),
    column('run_id', T.id(), false, { comment: '来源运算编号' }),
    column('suggestion_type', T.enum([...AI_SUGGESTION_TYPES]), false, {
      comment: '建议类型：下单 / 催交 / 替代料 / 参数调整（替代料枚举保留、本轮不生成）',
    }),
    column('priority', T.enum([...AI_SUGGESTION_PRIORITIES]), false, { comment: '优先级：高 / 中 / 低' }),
    column('material_id', T.id(), false, { comment: '建议对象物料标识' }),
    column('material_code', T.text(64), false, { comment: '物料编码（PRD 5.8.1 必填）' }),
    column('material_name', T.text(256), false, { comment: '物料名称（展示用）' }),
    column('suggested_qty', QTY, true, { comment: '建议数量（建议下单时必填；参数调整可为空）' }),
    column('suggested_order_date', T.date(), true, { comment: '建议下单日（建议下单时必填；参数调整可为空）' }),
    column('source_doc_no', T.text(512), false, { comment: '来源单据（PRD 5.8.1 必填，证据之一）' }),
    column('calculation_process', T.text(4000), false, { comment: '计算过程（逐步带口径）' }),
    column('evidence_text', T.text(4000), false, { comment: '证据摘要（至少一条，可核对；明细见 ai_suggestion_evidence）' }),
    column('adopt_status', T.enum([...AI_SUGGESTION_STATUSES]), false, {
      default: textDefault('pending'),
      comment: '采纳状态：pending 待处理 / adopted 已采纳 / rejected 已驳回（终态）',
    }),
    column('linked_plan_id', T.id(), true, { comment: '关联计划订单标识（进入确认流程时读取）' }),
    column('adoption_mode', T.enum([...AI_ADOPTION_MODES]), true, {
      comment: '采纳形态：shallow 浅采纳（仅标记）/ parameter-write 写入运算参数 / confirm-flow 进入确认流程',
    }),
    column('disposition_by', T.text(128), true, { comment: '处置人' }),
    column('disposition_at', T.datetime(), true, { comment: '处置时间' }),
    column('disposition_reason', T.text(512), true, { comment: '处置原因' }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
};

export const aiSuggestionEvidence: TableDef = {
  name: 'ai_suggestion_evidence',
  comment: 'PRD 5.8.1 证据链（至少一条，可核对）；docs/96',
  primaryKey: ['evidence_id'],
  uniques: [{ name: 'uq_ai_suggestion_evidence_seq', columns: ['suggestion_id', 'sequence'] }],
  columns: [
    column('evidence_id', T.id(), false),
    column('suggestion_id', T.id(), false, { comment: '所属建议标识' }),
    column('organization_id', T.id(), false),
    column('run_id', T.id(), false),
    column('sequence', T.int(), false, { comment: '证据顺序（从 1 起）' }),
    column('evidence_type', T.enum([...AI_EVIDENCE_TYPES]), false, {
      comment: '证据类型：来源单据 / 计算过程 / 周期与倒排 / 问题 / 齐套 / 参数 / 优先级',
    }),
    column('title', T.text(128), false),
    column('content', T.text(4000), false),
    column('source_ref', T.text(512), true, { comment: '可核对引用（计划号 / 问题号 / 齐套号 / 物料号）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
};

export const mcpCallLog: TableDef = {
  name: 'mcp_call_log',
  comment: 'PRD 5.8.2 MCP 调用日志（每次调用留日志；结果四值；docs/96）',
  primaryKey: ['log_id'],
  columns: [
    column('log_id', T.id(), false),
    column('organization_id', T.id(), false, { comment: '组织范围（PRD 5.8.2：只能访问授权组织）' }),
    column('caller', T.text(64), false, { comment: '调用方（会话身份或请求自报 caller）' }),
    column('operator', T.text(128), false, { comment: '会话操作人' }),
    column('tool_name', T.text(64), false, { comment: 'MCP 工具名' }),
    column('tool_kind', T.enum(['read', 'write']), false, { comment: '工具类型：查询只读 / 写操作' }),
    column('params_json', T.text(2000), true, { comment: '入参摘要（超长截断，不落敏感明文）' }),
    column('result', T.enum([...MCP_RESULTS]), false, {
      comment: '调用结果四值：success / no-permission / param-error / exec-failed',
    }),
    column('row_count', T.int(), false, { default: numDefault(0), comment: '返回条数' }),
    column('duration_ms', T.int(), false, { default: numDefault(0), comment: '耗时（毫秒）' }),
    column('error_code', T.text(64), true, { comment: '错误码（失败时）' }),
    column('error_message', T.text(1000), true, { comment: '错误消息（失败时）' }),
    column('occurred_at', T.datetime(), false, { comment: '发生时间（UTC ISO8601）' }),
  ],
};

export const AI_MCP_INDEXES: readonly IndexDef[] = [
  { name: 'idx_ai_suggestion_org_run', table: 'ai_suggestion', columns: ['organization_id', 'run_id'] },
  { name: 'idx_ai_suggestion_org_status', table: 'ai_suggestion', columns: ['organization_id', 'adopt_status'] },
  { name: 'idx_ai_suggestion_org_priority', table: 'ai_suggestion', columns: ['organization_id', 'priority'] },
  { name: 'idx_mcp_call_log_org_occurred', table: 'mcp_call_log', columns: ['organization_id', 'occurred_at'] },
  { name: 'idx_mcp_call_log_org_result', table: 'mcp_call_log', columns: ['organization_id', 'result'] },
  { name: 'idx_mcp_call_log_org_tool', table: 'mcp_call_log', columns: ['organization_id', 'tool_name'] },
];

export const AI_MCP_TABLES: readonly TableDef[] = [aiSuggestion, aiSuggestionEvidence, mcpCallLog];

export const migration0015: MigrationDefinition = {
  version: 15,
  name: 'ai_suggestions_and_mcp_log',
  target: 'business',
  tables: AI_MCP_TABLES,
  indexes: AI_MCP_INDEXES,
};
