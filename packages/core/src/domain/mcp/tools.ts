/**
 * MCP 六工具领域口径 —— PRD `shared/mod_ai_mcp.md` §5.8.2；18 号 §2 / §3.4 案 (c)。
 *
 * 本文件只做**纯函数**：调用结果四值枚举、六工具唯一注册表、入参必填校验、失败归类。
 * 落库在 `@mrp/data`（`mcp_call_log`），统一调用入口与日志写入在 `@mrp/server`。
 *
 * 硬口径：
 *  - 调用结果四值逐字对齐 PRD：成功 `success` / 无权限 `no-permission` /
 *    参数错误 `param-error` / 执行失败 `exec-failed`；
 *  - 权限位**复用平台 13 位矩阵**（`Permission`），不自创权限位：
 *    查询物料 / 查询计划 / 查询缺口 / 解释归因 → `read`；
 *    触发运算 → `trigger-run`；导出结果 → `export`；
 *  - 查询类工具只读；写类工具仅 `trigger_run` 与 `export_results`（PRD 1.4 说明列）；
 *  - 六工具全部真实可执行，不留「未实现」占位；
 *  - `trigger_run` 复用既有 `POST /api/v1/runs` 入参契约：组织与操作人来自服务端会话、
 *    运算参数来自组织已存参数（`run_parameter`）、快照日按组织时区取当日——**不猜客户端默认值**，
 *    因此该工具 `requiredParams` 为空数组（本线既有契约即无请求体必填项）；
 *  - 功能位方案案 (c)：0 新增功能位，挂既有 `mcp` 功能位（不进 `MRP_LICENSE_RULES`）。
 */
import type { Permission } from '../platform/roles';
import { DomainError } from '../errors/codes';

/** 调用结果（PRD 字段表「调用结果」四值，逐字对齐） */
export const MCP_RESULTS = ['success', 'no-permission', 'param-error', 'exec-failed'] as const;
export type McpResult = (typeof MCP_RESULTS)[number];

export const MCP_RESULT_LABELS: Readonly<Record<McpResult, string>> = {
  success: '成功',
  'no-permission': '无权限',
  'param-error': '参数错误',
  'exec-failed': '执行失败',
};

/** 查询类工具只读；写类工具仅触发运算与导出（PRD 5.8.2 / 1.4） */
export type McpToolKind = 'read' | 'write';

/** 权限位复用平台矩阵（`Permission`），不另造一套 */
export type McpPermission = 'read' | 'export' | 'trigger-run';

export interface McpToolDef {
  readonly name: string;
  readonly kind: McpToolKind;
  readonly permission: McpPermission;
  /** PRD 字段表「工具名」的中文名（界面直接渲染） */
  readonly label: string;
  readonly description: string;
  /** 必填入参名（缺任一项即判 `param-error`，不去猜默认值） */
  readonly requiredParams: readonly string[];
}

/** MRP 线六工具唯一注册表（PRD 5.8.2 工具名清单逐项落地） */
export const MRP_MCP_TOOLS: readonly McpToolDef[] = [
  {
    name: 'query_materials',
    kind: 'read',
    permission: 'read',
    label: '查询物料',
    description: '查询当前会话组织范围内的物料主数据（支持可选 materialCode 精确筛选、keyword 关键字筛选）',
    requiredParams: [],
  },
  {
    name: 'query_plans',
    kind: 'read',
    permission: 'read',
    label: '查询计划',
    description: '按运算编号读本次运算的计划订单行（仅限当前会话组织）',
    requiredParams: ['runId'],
  },
  {
    name: 'query_kitting',
    kind: 'read',
    permission: 'read',
    label: '查询缺口',
    description: '按运算编号读齐套与缺口结果（需求 / 供应 / 缺口 / 缺口需求日 / 影响父件）',
    requiredParams: ['runId'],
  },
  {
    name: 'explain_attribution',
    kind: 'read',
    permission: 'read',
    label: '解释归因',
    description:
      '按运算编号逐行解释净需求与建议量的计算过程（毛需求→冲销→净需求→安全库存→批量规则→建议量→倒排日期），不返回滚动线差异归因',
    requiredParams: ['runId'],
  },
  {
    name: 'trigger_run',
    kind: 'write',
    permission: 'trigger-run',
    label: '触发运算',
    description:
      '真实触发一次 MRP 运算；复用 POST /api/v1/runs 契约：组织与操作人取会话、参数取组织已存参数、快照日按组织时区取当日，不猜客户端默认值',
    requiredParams: [],
  },
  {
    name: 'export_results',
    kind: 'write',
    permission: 'export',
    label: '导出结果',
    description: '按运算编号导出当前会话组织范围内的计划结果（CSV / JSON 文件内容，不写业务表；不算数据接口）',
    requiredParams: ['runId'],
  },
];

export function findMcpTool(name: string): McpToolDef | null {
  return MRP_MCP_TOOLS.find((tool) => tool.name === name) ?? null;
}

/** 入参校验：缺字段返回缺失项清单（接入层据此记 `param-error`） */
export function missingMcpParams(tool: McpToolDef, params: Record<string, unknown>): string[] {
  return tool.requiredParams.filter((name) => {
    const value = params[name];
    return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
  });
}

/**
 * 把执行期异常归到 PRD 的四值结果。
 * 权限类错误**不得**被吞成空结果（PRD 验收标准原文）。
 */
export function classifyMcpFailure(error: unknown): McpResult {
  const code = (error as { code?: string } | null)?.code ?? '';
  if (
    code === 'FORBIDDEN' ||
    code === 'UNAUTHORIZED' ||
    code === 'NO_PERMISSION' ||
    code === 'FEATURE_NOT_ENTITLED' ||
    code === 'LICENSE_READ_ONLY' ||
    code === 'LICENSE_NOT_CONFIGURED'
  ) {
    return 'no-permission';
  }
  if (code === 'VALIDATION_FAILED' || code === 'NOT_FOUND' || code === 'UNKNOWN_TOOL' || code === 'MISSING_PARAM') {
    return 'param-error';
  }
  return 'exec-failed';
}


/** MCP 调用日志默认保留期（天）。PRD 未定义保留天数；与滚动线同口径默认 90 天，可显式传 retentionDays 覆盖。 */
export const MCP_LOG_DEFAULT_RETENTION_DAYS = 90;

/**
 * 保留期裁剪边界：早于 cutoff 的日志应被清理（不是无条件清空）。
 * `retentionDays` 必须为正整数（包含显式传 0 / 负数 / 非数字都拒绝，不静默兜底）。
 */
export function mcpLogCutoff(nowIso: string, retentionDays: number): string {
  if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
    throw new DomainError('VALIDATION_FAILED', `MCP 日志保留期必须为正整数天，收到 ${String(retentionDays)}。`, {
      field: 'retentionDays',
      retentionDays,
    });
  }
  const nowMs = new Date(nowIso).getTime();
  if (!Number.isFinite(nowMs)) {
    throw new DomainError('VALIDATION_FAILED', `nowIso 不是合法时间：${String(nowIso)}。`, { nowIso });
  }
  return new Date(nowMs - retentionDays * 86_400_000).toISOString();
}

/** 工具权限位（复用 `Permission` 词表，供类型层校验） */
export function assertMcpPermissionVocabulary(): readonly Permission[] {
  return MRP_MCP_TOOLS.map((tool) => tool.permission);
}
