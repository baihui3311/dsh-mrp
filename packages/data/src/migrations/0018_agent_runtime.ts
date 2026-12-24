/**
 * 0018 —— item 46 · AI 原生 R1：Agent 会话运行时四表（只增不改，不改 0001–0017）。
 *
 * 四张表：
 *  - `agent_session`    会话（组织 + 用户隔离；标题 / 状态 / 时间）；
 *  - `agent_message`    消息（user / assistant / tool / system；会话内序号唯一）；
 *  - `agent_tool_call`  工具调用记录（工具名 / 参数摘要 / 结果摘要 / 结果引用 / 状态 / 耗时）；
 *  - `agent_approval`   写操作审批（动作 / 预览摘要 / 状态机 / 决定人时间 / 幂等键 / 执行结果 / 过期时间）。
 *
 * 隔离口径：四张表都带 `organization_id` + `user_id`；所有查询 / 更新都带组织 + 用户 + 会话范围，
 * 跨用户 / 跨组织读取一律返回不存在（不泄露存在性）。消息 / 工具调用 / 审批通过 `session_id`
 * 关联会话；工具调用与审批可带 `message_id` 关联触发它的 assistant 消息。
 *
 * 安全口径：不存任何凭据 / 密钥 / 令牌 / 模型 API Key；`params_json` / `preview_json` /
 * `execution_result_json` 只存业务参数摘要与结果摘要（超长截断由接入层负责），
 * 模型密钥绝不写入任何列。
 */
import {
  AGENT_APPROVAL_ACTIONS,
  AGENT_APPROVAL_STATUSES,
  AGENT_MESSAGE_ROLES,
  AGENT_MESSAGE_STATUSES,
  AGENT_SESSION_STATUSES,
  AGENT_TOOL_CALL_STATUSES,
  AGENT_TOOL_KINDS,
} from '@mrp/core';
import { NOW, T, column, numDefault, textDefault, type ForeignKeyDef, type IndexDef, type TableDef } from '../dialect/types';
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

export const agentSession: TableDef = {
  name: 'agent_session',
  comment: 'item 46 · Agent 会话（组织 + 用户隔离；docs/110）',
  primaryKey: ['session_id'],
  columns: [
    column('session_id', T.id(), false, { comment: '会话编号' }),
    column('organization_id', T.id(), false, { comment: '所属组织（服务端会话取值，不信前端）' }),
    column('user_id', T.text(128), false, { comment: '归属用户（组织内用户隔离）' }),
    column('title', T.text(200), false, { comment: '会话标题（缺省业务标题「新会话」）' }),
    column('status', T.enum([...AGENT_SESSION_STATUSES]), false, {
      default: textDefault('active'),
      comment: '会话状态：active 进行中 / archived 归档',
    }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [fk('fk_agent_session_org', ['organization_id'], 'organization', ['organization_id'])],
};

export const agentMessage: TableDef = {
  name: 'agent_message',
  comment: 'item 46 · Agent 会话消息（user / assistant / tool / system；docs/110）',
  primaryKey: ['message_id'],
  uniques: [{ name: 'uq_agent_message_session_seq', columns: ['session_id', 'sequence'] }],
  columns: [
    column('message_id', T.id(), false),
    column('session_id', T.id(), false, { comment: '所属会话' }),
    column('organization_id', T.id(), false),
    column('user_id', T.text(128), false),
    column('sequence', T.int(), false, { comment: '会话内消息序号（从 1 起严格递增）' }),
    column('role', T.enum([...AGENT_MESSAGE_ROLES]), false, { comment: '角色：user / assistant / tool / system' }),
    column('content', T.text(4000), false, { comment: '消息正文（回答含结论、证据与来源引用）' }),
    column('intent', T.text(64), true, { comment: '命中的意图（assistant 消息可填）' }),
    column('status', T.enum([...AGENT_MESSAGE_STATUSES]), false, {
      default: textDefault('completed'),
      comment: '消息状态：completed 完成 / error 诚实错误（不伪造回答）',
    }),
    column('metadata_json', T.text(2000), true, { comment: '业务元数据摘要（来源引用 / 审批号等；不存凭据）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_agent_message_session', ['session_id'], 'agent_session', ['session_id']),
    fk('fk_agent_message_org', ['organization_id'], 'organization', ['organization_id']),
  ],
};

export const agentToolCall: TableDef = {
  name: 'agent_tool_call',
  comment: 'item 46 · Agent 工具调用记录（参数摘要 / 结果摘要 / 结果引用；docs/110）',
  primaryKey: ['call_id'],
  columns: [
    column('call_id', T.id(), false),
    column('session_id', T.id(), false),
    column('message_id', T.id(), true, { comment: '触发该工具调用的 assistant 消息（可空）' }),
    column('organization_id', T.id(), false),
    column('user_id', T.text(128), false),
    column('tool_name', T.text(64), false, { comment: '工具名（query_materials / query_plans / ...）' }),
    column('tool_kind', T.enum([...AGENT_TOOL_KINDS]), false, { comment: 'read 查询 / write 写（写动作经审批才执行）' }),
    column('params_json', T.text(2000), true, { comment: '参数摘要（不含任何凭据 / 密钥）' }),
    column('result_summary', T.text(1000), true, { comment: '结果摘要（业务化）' }),
    column('result_ref', T.text(512), true, { comment: '结果引用（运算编号 / 快照日 / 来源单据等）' }),
    column('result_json', T.text(4000), true, { comment: '结果详情摘要（超长截断；用于工具卡展开）' }),
    column('status', T.enum([...AGENT_TOOL_CALL_STATUSES]), false, { comment: '调用状态（含待审批）' }),
    column('duration_ms', T.int(), false, { default: numDefault(0) }),
    column('error_message', T.text(1000), true, { comment: '业务化错误说明（不暴露功能位 / 原因码 / 密钥）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_agent_tool_call_session', ['session_id'], 'agent_session', ['session_id']),
    fk('fk_agent_tool_call_org', ['organization_id'], 'organization', ['organization_id']),
  ],
};

export const agentApproval: TableDef = {
  name: 'agent_approval',
  comment: 'item 46 · Agent 写操作审批（状态机 / 幂等键 / 执行结果；docs/110）',
  primaryKey: ['approval_id'],
  columns: [
    column('approval_id', T.id(), false),
    column('session_id', T.id(), false),
    column('message_id', T.id(), true, { comment: '触发审批请求的 assistant 消息（可空）' }),
    column('organization_id', T.id(), false),
    column('user_id', T.text(128), false),
    column('action', T.enum([...AGENT_APPROVAL_ACTIONS]), false, {
      comment: '动作：trigger_run / export_results / export_shortage_list / plan_submit / plan_confirm / plan_release / plan_change',
    }),
    column('tool_name', T.text(64), false, { comment: '对应工具名（trigger_run / export_results / export_shortage_list）' }),
    column('params_json', T.text(2000), true, { comment: '审批参数摘要（服务端二次校验依据；不写密钥）' }),
    column('preview_json', T.text(4000), false, { comment: '业务化预览（改什么 / 影响谁 / 以谁身份 / 留痕说明 / 参数摘要）' }),
    column('status', T.enum([...AGENT_APPROVAL_STATUSES]), false, {
      default: textDefault('pending'),
      comment: '审批状态：pending / approved / rejected / expired / failed',
    }),
    column('decision_by', T.text(128), true, { comment: '决定人（操作人）' }),
    column('decided_at', T.datetime(), true),
    column('decision_idempotency_key', T.text(200), true, { comment: '决定幂等键（x-idempotency-key 或 body）' }),
    column('decision_reason', T.text(512), true),
    column('execution_result_json', T.text(64000), true, { comment: '批准后真实执行结果（含 xlsx base64 / 对比摘要；拒绝 / 过期恒为 null）' }),
    column('error_message', T.text(1000), true, { comment: '执行 / 校验失败的业务化说明' }),
    column('expires_at', T.datetime(), false, { comment: '过期时间（缺省 10 分钟，可配置）' }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_agent_approval_session', ['session_id'], 'agent_session', ['session_id']),
    fk('fk_agent_approval_org', ['organization_id'], 'organization', ['organization_id']),
  ],
};

export const AGENT_RUNTIME_TABLES: readonly TableDef[] = [agentSession, agentMessage, agentToolCall, agentApproval];

export const AGENT_RUNTIME_INDEXES: readonly IndexDef[] = [
  { name: 'idx_agent_session_org_user_updated', table: 'agent_session', columns: ['organization_id', 'user_id', 'updated_at'] },
  { name: 'idx_agent_message_session_created', table: 'agent_message', columns: ['session_id', 'created_at'] },
  { name: 'idx_agent_tool_call_session_created', table: 'agent_tool_call', columns: ['session_id', 'created_at'] },
  { name: 'idx_agent_approval_session_created', table: 'agent_approval', columns: ['session_id', 'created_at'] },
  { name: 'idx_agent_approval_org_status', table: 'agent_approval', columns: ['organization_id', 'status'] },
  { name: 'idx_agent_approval_expires', table: 'agent_approval', columns: ['expires_at'] },
];

export const migration0018: MigrationDefinition = {
  version: 18,
  name: 'agent_runtime',
  target: 'business',
  tables: AGENT_RUNTIME_TABLES,
  indexes: AGENT_RUNTIME_INDEXES,
};
