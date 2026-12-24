/**
 * Agent 能力目录与工具规格（item 46）。
 *
 * 与既有 MCP 六工具（`MRP_MCP_TOOLS` 唯一注册表）及领域能力对齐：
 *  - 只读：query_materials / query_plans / query_kitting / explain_attribution + query_issues；
 *  - 写（需审批）：trigger_run / export_results / export_shortage_list；
 *  - 领域能力：plan_execution（计划确认与下达，沿用既有权限与版本门禁，R1 仍在计划工作区操作）。
 *
 * 对外目录（GET /api/v1/agent/tools）只用业务语言：**不返回功能位、权限码、原因码等内部字段**
 * （`feature` / `permission` 仅用于服务端内部可用性判定，不出现在响应对象里）。
 */
import {
  MRP_MCP_TOOLS,
  hasFeature,
  userCan,
  type AgentCapabilityView,
  type Feature,
  type McpToolDef,
  type Permission,
  type User,
  type VerifyResult,
} from '@mrp/core';

export interface AgentToolSpec {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly kind: 'read' | 'write';
  readonly permission: Permission;
  readonly feature: Feature;
  readonly requiresApproval: boolean;
  readonly mcpTool?: McpToolDef;
}

const BUSINESS_DESCRIPTIONS: Readonly<Record<string, string>> = {
  query_materials: '按物料编码或关键字查询当前组织的物料档案',
  query_plans: '查看一次运算生成的计划订单（需求日、建议下单日、建议量等）',
  query_kitting: '查看一次运算的齐套与缺口结果（需求、供应、缺口与影响父件）',
  explain_attribution: '逐行解释净需求与建议量的计算过程（毛需求→冲销→净需求→批量规则→倒排）',
  trigger_run: '按组织已存运算参数真实触发一次运算（需审批后执行）',
  export_results: '导出一次运算的计划结果（xlsx/csv/json 真实文件内容，需审批后执行）',
  query_issues: '查看一次运算生成的问题清单（逾期、缺供应商等业务问题）',
  export_shortage_list: '基于最新已完成运算生成缺料清单（xlsx/csv/json，需审批后执行）',
  plan_execution: '在计划工作区确认、下达与变更计划订单',
  plan_submit: '提交计划订单进入待审核（需审批后执行）',
  plan_confirm: '确认待审核的计划订单（需审批后执行）',
  plan_release: '投放已确认的计划订单并生成下游建议单据（需审批后执行）',
  plan_change: '对已确认计划订单改期/变更并生成新版本（需审批后执行）',
};

const MCP_SPECS: readonly AgentToolSpec[] = MRP_MCP_TOOLS.map((tool) => ({
  name: tool.name,
  label: tool.label,
  description: BUSINESS_DESCRIPTIONS[tool.name] ?? tool.description,
  kind: tool.kind,
  permission: tool.permission,
  feature: 'mcp',
  requiresApproval: tool.kind === 'write',
  mcpTool: tool,
}));

export const AGENT_TOOL_SPECS: readonly AgentToolSpec[] = [
  ...MCP_SPECS,
  {
    name: 'query_issues',
    label: '查询问题清单',
    description: BUSINESS_DESCRIPTIONS.query_issues!,
    kind: 'read',
    permission: 'read',
    feature: 'mcp',
    requiresApproval: false,
  },
  {
    name: 'export_shortage_list',
    label: '导出缺料清单',
    description: BUSINESS_DESCRIPTIONS.export_shortage_list!,
    kind: 'write',
    permission: 'export',
    feature: 'mcp',
    requiresApproval: true,
  },
  {
    name: 'plan_execution',
    label: '计划确认与下达',
    description: BUSINESS_DESCRIPTIONS.plan_execution!,
    kind: 'write',
    permission: 'confirm-plan',
    feature: 'plan-execution',
    requiresApproval: true,
  },
  {
    name: 'plan_submit',
    label: '提交计划审核',
    description: BUSINESS_DESCRIPTIONS.plan_submit!,
    kind: 'write',
    permission: 'trigger-run',
    feature: 'plan-execution',
    requiresApproval: true,
  },
  {
    name: 'plan_confirm',
    label: '确认计划订单',
    description: BUSINESS_DESCRIPTIONS.plan_confirm!,
    kind: 'write',
    permission: 'confirm-plan',
    feature: 'plan-execution',
    requiresApproval: true,
  },
  {
    name: 'plan_release',
    label: '投放计划订单',
    description: BUSINESS_DESCRIPTIONS.plan_release!,
    kind: 'write',
    permission: 'confirm-plan',
    feature: 'plan-execution',
    requiresApproval: true,
  },
  {
    name: 'plan_change',
    label: '计划改期/变更',
    description: BUSINESS_DESCRIPTIONS.plan_change!,
    kind: 'write',
    permission: 'confirm-plan',
    feature: 'plan-execution',
    requiresApproval: true,
  },
];

export function findAgentToolSpec(name: string): AgentToolSpec | null {
  return AGENT_TOOL_SPECS.find((spec) => spec.name === name) ?? null;
}

function unavailableReasonFor(
  verify: VerifyResult,
  user: User | null,
  feature: Feature,
  permission: Permission,
): string | null {
  if (!hasFeature(verify, 'mrp', feature)) {
    return feature === 'plan-execution' ? '当前版本未包含计划执行能力' : '当前版本未包含智能助手能力';
  }
  if (user === null || !userCan(user, permission)) return '当前角色无权使用该能力';
  return null;
}

export interface AgentCapabilityCatalog {
  readonly assistantAvailable: boolean;
  readonly availabilityMessage: string | null;
  readonly capabilities: readonly AgentCapabilityView[];
}

/** 当前角色 / 许可可见的能力目录（可用性按真实判定；不可用原因业务化） */
export function buildAgentCapabilityCatalog(verify: VerifyResult, user: User | null): AgentCapabilityCatalog {
  const assistantAvailable = hasFeature(verify, 'mrp', 'mcp') && user !== null && userCan(user, 'read');
  const availabilityMessage = !hasFeature(verify, 'mrp', 'mcp')
    ? '当前版本未包含智能助手能力'
    : user === null || !userCan(user, 'read')
      ? '当前角色无权使用智能助手'
      : null;
  const capabilities = AGENT_TOOL_SPECS.map((spec) => {
    const reason = unavailableReasonFor(verify, user, spec.feature, spec.permission);
    return {
      name: spec.name,
      label: spec.label,
      description: spec.description,
      kind: spec.kind,
      available: reason === null,
      unavailableReason: reason,
      requiresApproval: spec.requiresApproval,
    } satisfies AgentCapabilityView;
  });
  return { assistantAvailable, availabilityMessage, capabilities };
}
