/**
 * Agent 运行时领域口径 —— item 46 · AI 原生 R1。
 *
 * 本文件只放**枚举与标签**（纯类型，不读库、不读环境）。会话 / 消息 / 工具调用 / 审批
 * 四类记录的持久化在 `@mrp/data`（迁移 0018），编排在 `@mrp/server` 的 agent 模块。
 *
 * 安全口径：工具 / 审批预览里的「功能位 / 权限码 / 原因码」属于内部实现细节，
 * 对外事件与能力目录使用业务语言，不暴露原始码；任何模型密钥 / 令牌 / 凭据不入库、不入事件、不入审计。
 */

export const AGENT_SESSION_STATUSES = ['active', 'archived'] as const;
export type AgentSessionStatus = (typeof AGENT_SESSION_STATUSES)[number];

export const AGENT_MESSAGE_ROLES = ['user', 'assistant', 'tool', 'system'] as const;
export type AgentMessageRole = (typeof AGENT_MESSAGE_ROLES)[number];

export const AGENT_MESSAGE_STATUSES = ['completed', 'error'] as const;
export type AgentMessageStatus = (typeof AGENT_MESSAGE_STATUSES)[number];

export const AGENT_TOOL_KINDS = ['read', 'write'] as const;
export type AgentToolKind = (typeof AGENT_TOOL_KINDS)[number];

export const AGENT_TOOL_CALL_STATUSES = [
  'success',
  'no-permission',
  'param-error',
  'exec-failed',
  'pending-approval',
] as const;
export type AgentToolCallStatus = (typeof AGENT_TOOL_CALL_STATUSES)[number];

/** 审批动作枚举：R1 落 `trigger_run` 与两个导出动作；其它未来写动作在此追加。 */
export const AGENT_APPROVAL_ACTIONS = [
  'trigger_run',
  'export_results',
  'export_shortage_list',
  'plan_submit',
  'plan_confirm',
  'plan_release',
  'plan_change',
] as const;
export type AgentApprovalAction = (typeof AGENT_APPROVAL_ACTIONS)[number];

export const AGENT_APPROVAL_ACTION_LABELS: Readonly<Record<AgentApprovalAction, string>> = {
  trigger_run: '重新运算',
  export_results: '导出计划结果',
  export_shortage_list: '导出缺料清单',
  plan_submit: '提交计划审核',
  plan_confirm: '确认计划订单',
  plan_release: '投放计划订单',
  plan_change: '变更计划（改期/调整）',
};

export const AGENT_APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'failed'] as const;
export type AgentApprovalStatus = (typeof AGENT_APPROVAL_STATUSES)[number];

export const AGENT_APPROVAL_STATUS_LABELS: Readonly<Record<AgentApprovalStatus, string>> = {
  pending: '待审批',
  approved: '已批准',
  rejected: '已拒绝',
  expired: '已过期',
  failed: '执行失败',
};

/** SSE 事件名（顺序契约见 docs/110） */
export const AGENT_SSE_EVENTS = [
  'thinking',
  'tool_call',
  'tool_result',
  'answer_delta',
  'approval_request',
  'done',
  'error',
] as const;
export type AgentSseEvent = (typeof AGENT_SSE_EVENTS)[number];

/** 预设意图（无模型配置时的确定性路由；模型只允许输出这些枚举值或 unknown） */
export const AGENT_INTENTS = [
  'shortage_impact',
  'material_shortage_reason',
  'rerun_changes',
  'export_shortage_list',
  'export_results',
  'plan_submit',
  'plan_confirm',
  'plan_release',
  'plan_change',
  'unknown',
] as const;
export type AgentIntent = (typeof AGENT_INTENTS)[number];

export const AGENT_INTENT_LABELS: Readonly<Record<AgentIntent, string>> = {
  shortage_impact: '本周缺料影响交期',
  material_shortage_reason: '某料为什么缺料',
  rerun_changes: '重新运算看变化',
  export_shortage_list: '导出缺料清单',
  export_results: '导出计划结果',
  plan_submit: '提交计划审核',
  plan_confirm: '确认计划订单',
  plan_release: '投放计划订单',
  plan_change: '计划改期/变更',
  unknown: '未匹配的意图',
};

/** 能力目录条目（对外只用业务语言；不暴露功能位 / 权限码 / 原因码） */
export interface AgentCapabilityView {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly kind: 'read' | 'write';
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly requiresApproval: boolean;
}
