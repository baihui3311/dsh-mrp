/**
 * MRP-16 · MCP 调用日志屏的契约类型、筛选查询、展示口径与清理执行器（docs/96 §3.3）。
 *
 * 硬口径：
 *  - 列表只接 `GET /api/v1/mcp/logs`（旧空态桩路由已删除，严禁再调）；
 *  - 六工具注册表优先读 `GET /api/v1/mcp/tools`（或 logs 响应的 `toolNames`），不自造第七个工具；
 *  - 调用结果四值：成功 `success`（绿）/ 无权限 `no-permission`（红）/ 参数错误 `param-error`（黄）/ 执行失败 `exec-failed`（红）；
 *  - `no-permission` 必须醒目展示缺失权限原因，严禁渲染成「0 条结果」空数据；
 *  - 清理走 `POST /api/v1/mcp/logs:purge` `{ retentionDays }`（正整数，默认 90 天，按保留期清理过期日志而非清空）；
 *    仅 `manage-orgs` 角色可见入口，许可只读禁清理；两版读日志均受 `mcp` 功能位门禁（403 走 `LicenseErrorState`）。
 */
import { ApiError, createApiClient, type ApiClient } from '@mrp/api-client';
import { humanizeInternalKeys, permissionLabel, safeBusinessMessage, type BadgeTone, type TagTone } from '@mrp/ui';

export const MCP_LOGS_PATH = '/api/v1/mcp/logs';
export const MCP_TOOLS_PATH = '/api/v1/mcp/tools';
export const MCP_PURGE_PATH = '/api/v1/mcp/logs:purge';
export const MCP_FEATURE = 'mcp';
export const MANAGE_ORGS_PERMISSION = 'manage-orgs';
export const DEFAULT_RETENTION_DAYS = 90;

export const MCP_LOGS_SUBTITLE =
  '记录 AI 助手对六类 MCP 工具的每次调用、入参、耗时与结果；查询类只读，写操作仅限触发运算与导出。';
export const MCP_PERSONAL_BOUNDARY_NOTE =
  '当前为标准版：MCP 服务仅支持本机已登录会话身份调用（单组织）；向外部智能体签发访问令牌属企业版「开放接口」能力，「导出结果」为本机文件下载，不受数据接口限制。';

export type McpResult = 'success' | 'no-permission' | 'param-error' | 'exec-failed';
export type McpToolKind = 'read' | 'write';

export const MCP_RESULTS: readonly McpResult[] = ['success', 'no-permission', 'param-error', 'exec-failed'];
export const MCP_RESULT_LABELS: Readonly<Record<McpResult, string>> = {
  success: '成功',
  'no-permission': '无权限',
  'param-error': '参数错误',
  'exec-failed': '执行失败',
};

export const MCP_RESULT_BADGE_TONE: Readonly<Record<McpResult, BadgeTone>> = {
  success: 'success',
  'no-permission': 'danger',
  'param-error': 'warning',
  'exec-failed': 'danger',
};

export const MCP_RESULT_TAG_TONES: Record<string, TagTone> = {
  成功: 'green',
  无权限: 'pink',
  参数错误: 'amber',
  执行失败: 'pink',
};

export interface McpToolInfo {
  readonly name: string;
  readonly kind: McpToolKind;
  readonly permission: string;
  readonly label: string;
  readonly description: string;
  readonly requiredParams: readonly string[];
}

/** 六工具展示字典（与 `MRP_MCP_TOOLS` 逐字对齐；仅作中文名兜底，工具清单优先读 `/api/v1/mcp/tools`） */
export const MCP_TOOL_LABELS: Readonly<Record<string, string>> = {
  query_materials: '查询物料',
  query_plans: '查询计划',
  query_kitting: '查询缺口',
  explain_attribution: '解释归因',
  trigger_run: '触发运算',
  export_results: '导出结果',
};

export const MCP_KNOWN_TOOLS: readonly McpToolInfo[] = [
  { name: 'query_materials', kind: 'read', permission: 'read', label: '查询物料', description: '查询当前会话组织物料主数据', requiredParams: [] },
  { name: 'query_plans', kind: 'read', permission: 'read', label: '查询计划', description: '按运算编号读计划订单行', requiredParams: ['runId'] },
  { name: 'query_kitting', kind: 'read', permission: 'read', label: '查询缺口', description: '按运算编号读齐套与缺口结果', requiredParams: ['runId'] },
  { name: 'explain_attribution', kind: 'read', permission: 'read', label: '解释归因', description: '逐行解释净需求与建议量计算过程', requiredParams: ['runId'] },
  { name: 'trigger_run', kind: 'write', permission: 'trigger-run', label: '触发运算', description: '真实触发一次 MRP 运算', requiredParams: [] },
  { name: 'export_results', kind: 'write', permission: 'export', label: '导出结果', description: '导出计划结果 CSV / JSON 文件内容', requiredParams: ['runId'] },
];

export interface McpLogEntry {
  readonly logId: string;
  readonly organizationId: string;
  readonly caller: string;
  readonly operator: string;
  readonly toolName: string;
  readonly toolKind: McpToolKind;
  readonly paramsJson: string | null;
  readonly result: McpResult;
  readonly resultLabel: string;
  readonly rowCount: number;
  readonly durationMs: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly occurredAt: string;
}

export interface McpLogsResponse {
  readonly items: readonly McpLogEntry[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly results?: readonly McpResult[];
  readonly resultLabels?: Record<string, string>;
  readonly toolNames?: readonly string[];
}

export interface McpToolsResponse {
  readonly organizationId: string;
  readonly feature: string;
  readonly tools: readonly McpToolInfo[];
}

export interface McpPurgeResponse {
  readonly organizationId: string;
  readonly cutoff: string;
  readonly retentionDays: number;
  readonly deletedLogs: number;
  readonly remaining: number;
  readonly now: string;
}

export interface McpLogFilters {
  readonly tool: string;
  readonly result: McpResult | '';
  readonly kind: McpToolKind | '';
  readonly caller: string;
}

export const DEFAULT_MCP_FILTERS: McpLogFilters = { tool: '', result: '', kind: '', caller: '' };

export interface McpLogQuery {
  readonly filters: McpLogFilters;
  readonly page: number;
  readonly pageSize: number;
}

export interface McpLogsApi {
  list(query: McpLogQuery): Promise<McpLogsResponse>;
  tools(): Promise<McpToolsResponse>;
  purge(body: { retentionDays: number }): Promise<McpPurgeResponse>;
}

export function buildMcpLogsPath(query: McpLogQuery): string {
  const params = new URLSearchParams();
  if (query.filters.tool !== '') params.set('tool', query.filters.tool);
  if (query.filters.result !== '') params.set('result', query.filters.result);
  if (query.filters.caller.trim() !== '') params.set('caller', query.filters.caller.trim());
  params.set('page', String(query.page));
  params.set('pageSize', String(query.pageSize));
  return `${MCP_LOGS_PATH}?${params.toString()}`;
}

export function createMcpLogsApi(client: ApiClient = createApiClient()): McpLogsApi {
  return {
    list: (query) => client.request<McpLogsResponse>(buildMcpLogsPath(query)),
    tools: () => client.request<McpToolsResponse>(MCP_TOOLS_PATH),
    purge: (body) => client.request<McpPurgeResponse>(MCP_PURGE_PATH, { method: 'POST', body }),
  };
}

/* ───────────── 展示与校验（纯函数） ───────────── */

export function mcpToolLabel(toolName: string, tools?: readonly McpToolInfo[]): string {
  const hit = tools?.find((t) => t.name === toolName);
  return hit?.label ?? MCP_TOOL_LABELS[toolName] ?? toolName;
}

/** 表格「工具」列：只展示中文业务名 + 写操作标记，不把内部工具标识拼上屏 */
export function mcpToolCellText(
  log: Pick<McpLogEntry, 'toolName' | 'toolKind'>,
  tools?: readonly McpToolInfo[],
): string {
  const base = mcpToolLabel(log.toolName, tools);
  return log.toolKind === 'write' ? `${base}（写操作）` : base;
}

/** 耗时：`xxx ms`（<1000ms）/ `x.xx s`（≥1000ms）；非法值 `—` */
export function formatMcpDuration(durationMs: number | null | undefined): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return '—';
  if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
  return `${(durationMs / 1000).toFixed(2)} s`;
}

/** 等宽格式化 `paramsJson`：合法 JSON 美化缩进，非法字符串原样展示，空值 `{}` */
export function formatMcpParamsJson(raw: string | null | undefined): string {
  if (raw === null || raw === undefined || raw.trim() === '') return '{}';
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

export function hasCustomMcpFilters(filters: McpLogFilters): boolean {
  return (
    filters.tool !== '' ||
    filters.result !== '' ||
    filters.kind !== '' ||
    filters.caller.trim() !== ''
  );
}

/** 读写类型为前端当前页过滤（`GET /api/v1/mcp/logs` 查询参数无 `kind`） */
export function filterLogsByKind(
  items: readonly McpLogEntry[],
  kind: McpToolKind | '',
): readonly McpLogEntry[] {
  if (kind === '') return items;
  return items.filter((item) => item.toolKind === kind);
}

export function mcpResultBadgeTone(result: McpResult): BadgeTone {
  return MCP_RESULT_BADGE_TONE[result] ?? 'neutral';
}

export function mcpResultLabel(result: McpResult, labels?: Record<string, string>): string {
  return labels?.[result] ?? MCP_RESULT_LABELS[result] ?? result;
}

/** 把 MCP 调用错误消息里的内部工具名 / 权限键 / 角色名换成业务说法 */
export function humanizeMcpMessage(message: string | null | undefined, tools?: readonly McpToolInfo[]): string {
  if (typeof message !== 'string' || message.trim() === '') return '';
  let out = message;
  const list = tools ?? MCP_KNOWN_TOOLS;
  for (const tool of list) out = out.replaceAll(tool.name, tool.label);
  for (const [name, label] of Object.entries(MCP_TOOL_LABELS)) out = out.replaceAll(name, label);
  out = humanizeInternalKeys(out);
  const safe = safeBusinessMessage(out);
  return safe ?? out;
}

/** `no-permission` 的缺失权限原因（业务化，不出现许可功能键/错误码，绝不退化成空数据） */
export function mcpNoPermissionReason(
  log: Pick<McpLogEntry, 'errorMessage' | 'errorCode'>,
  tools?: readonly McpToolInfo[],
): string {
  if (log.errorCode === 'FEATURE_NOT_ENTITLED') {
    return '当前许可未包含「MCP 服务」能力，调用被拒绝；可在「许可与版本」页查看当前许可范围。';
  }
  const safe = humanizeMcpMessage(log.errorMessage, tools);
  if (safe !== '') return safe;
  return '调用方缺少该工具所需权限，请求被拒绝，未返回任何业务数据；请联系管理员为你的角色开通。';
}

const MCP_PARAM_LABEL: Readonly<Record<string, string>> = {
  runId: '运算',
  format: '导出格式',
  view: '视图',
  from: '开始日期',
  to: '结束日期',
  granularity: '粒度',
  locale: '语言',
  tool: '工具',
  limit: '条数',
  caller: '调用方',
  orgId: '组织',
  organizationId: '组织',
};

export interface McpParamRow {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

/** 调用入参 → 业务可读键值行（不裸出内部标识与运行编号值） */
export function mcpParamRows(raw: string | null): McpParamRow[] {
  if (raw === null || raw === undefined || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [{ key: 'raw', label: '调用参数', value: '参数内容格式无法识别，已记录原始内容。' }];
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return [{ key: 'value', label: '调用参数', value: String(parsed) }];
  }
  return Object.entries(parsed as Record<string, unknown>).map(([key, value]) => {
    const label = MCP_PARAM_LABEL[key] ?? (key.toLowerCase().includes('id') ? '标识' : '参数');
    const internal =
      key.toLowerCase().endsWith('id') ||
      key === 'runId' ||
      (typeof value === 'string' && /^RUN-/i.test(value));
    let shown: string;
    if (internal) shown = '已记录';
    else if (typeof value === 'boolean') shown = value ? '是' : '否';
    else if (value === null || value === undefined) shown = '—';
    else if (typeof value === 'object') shown = '已记录';
    else shown = String(value);
    return { key, label, value: shown };
  });
}

export function validateRetentionDays(raw: string | number): {
  readonly ok: boolean;
  readonly value: number | null;
  readonly error: string | null;
} {
  const text = String(raw).trim();
  if (text === '') {
    return { ok: false, value: null, error: '保留天数必填（正整数，默认 90 天）。' };
  }
  const n = Number(text);
  if (!Number.isInteger(n) || n <= 0) {
    return { ok: false, value: null, error: '保留天数必须为正整数（大于 0 的整数天）。' };
  }
  return { ok: true, value: n, error: null };
}

export function canManageMcpLogs(permissions: readonly string[] | undefined): boolean {
  return permissions?.includes(MANAGE_ORGS_PERMISSION) === true;
}

export async function executePurgeMcpLogs(input: {
  readonly api: McpLogsApi;
  readonly retentionDays: number;
  readonly permissions?: readonly string[];
  readonly readOnly: boolean;
}): Promise<McpPurgeResponse> {
  const { api, retentionDays, permissions, readOnly } = input;
  if (readOnly) throw new Error('许可已到期或处于只读状态，当前只能查看，不能清理日志；续期或重新激活许可后即可继续操作。');
  if (!canManageMcpLogs(permissions)) throw new Error(`清理 MCP 调用日志需要${permissionLabel(MANAGE_ORGS_PERMISSION)}权限。`);
  const check = validateRetentionDays(retentionDays);
  if (!check.ok || check.value === null) throw new Error(check.error ?? '保留天数非法。');
  return api.purge({ retentionDays: check.value });
}

export function toMcpApiError(error: unknown, path: string): ApiError {
  if (error instanceof ApiError) return error;
  return new ApiError(path, 0, 'UNAVAILABLE', error instanceof Error ? error.message : '网络不可达，请确认服务已启动。');
}
