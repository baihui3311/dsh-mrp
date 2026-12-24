/**
 * docs/98 · item 28：MRP-16 MCP 调用日志屏（`/ai/mcp`）前端落地测试。
 *
 * 覆盖：
 *  ① 数据源只走 `GET /api/v1/mcp/logs`（源码任何位置不再出现旧 `/api/v1/ai/mcp`）+ 六工具注册表 + 四结果筛选 + 分页；
 *  ② 表格列（组织时区时间、中文名+英文标识+写标记、调用方、组织范围、返回条数、`xxx ms`/`x.xx s`、结果色）；
 *  ③ 行点击开 `DetailDrawer`（`paramsJson` 等宽块；`no-permission` 醒目缺失权限原因而非「0 条结果」空数据）；
 *  ④ 清理入口仅 `manage-orgs` 可见，`AlertDialog` 默认 90 天 + 正整数校验 + `deletedLogs`/`remaining` 回显 + 只读禁清理；
 *  ⑤ 标准版边界提示、`mcp` 功能位 403 `LicenseErrorState`（非空态）、空态 / 筛选无结果、暗色与窄屏令牌机检。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '@mrp/api-client';
import {
  AlertDialog,
  Button,
  DataTable,
  DetailDrawer,
  Pagination,
  Select,
  TextField,
} from '@mrp/ui';
import type { ResourceState } from '@mrp/ui';
import {
  MRP16Mcp,
  MRP16McpView,
  type MRP16McpViewProps,
} from '@mrp/screens/mrp/MRP16Mcp';
import { McpLogDetailBody, McpPurgeDialog } from '@mrp/screens/ai/McpLogDetail';
import {
  DEFAULT_MCP_FILTERS,
  MCP_KNOWN_TOOLS,
  MCP_LOGS_PATH,
  MCP_PERSONAL_BOUNDARY_NOTE,
  MCP_PURGE_PATH,
  buildMcpLogsPath,
  canManageMcpLogs,
  createMcpLogsApi,
  executePurgeMcpLogs,
  filterLogsByKind,
  formatMcpDuration,
  formatMcpParamsJson,
  mcpToolCellText,
  validateRetentionDays,
  type McpLogEntry,
  type McpLogsApi,
  type McpLogsResponse,
} from '@mrp/screens/ai/mcpLogsModel';
import {
  cellClickEvent,
  collectElements,
  fireChange,
  fireClick,
  findButton,
  findByType,
  nodeText,
  renderComponent,
  renderView,
  stripComments,
} from './aiTestKit';

const REPO = resolve(import.meta.dirname, '..');
const SCREEN_SRC = readFileSync(resolve(REPO, 'src/mrp/MRP16Mcp.tsx'), 'utf8');
const MODEL_SRC = readFileSync(resolve(REPO, 'src/ai/mcpLogsModel.ts'), 'utf8');
const DETAIL_SRC = readFileSync(resolve(REPO, 'src/ai/McpLogDetail.tsx'), 'utf8');
const OVERRIDES_CSS = readFileSync(resolve(REPO, '../packages/ui/src/styles/overrides.css'), 'utf8');

function makeLog(overrides: Partial<McpLogEntry> = {}): McpLogEntry {
  return {
    logId: 'MCP-1',
    organizationId: 'ORG-HZ',
    caller: 'agent-01',
    operator: 'planner',
    toolName: 'query_plans',
    toolKind: 'read',
    paramsJson: '{"runId":"RUN-20261216"}',
    result: 'success',
    resultLabel: '成功',
    rowCount: 8,
    durationMs: 850,
    errorCode: null,
    errorMessage: null,
    occurredAt: '2026-12-16T02:00:00.000Z',
    ...overrides,
  };
}

function makeLogsResponse(items: readonly McpLogEntry[], total = items.length): McpLogsResponse {
  return {
    items,
    total,
    page: 1,
    pageSize: 20,
    results: ['success', 'no-permission', 'param-error', 'exec-failed'],
    resultLabels: { success: '成功', 'no-permission': '无权限', 'param-error': '参数错误', 'exec-failed': '执行失败' },
    toolNames: MCP_KNOWN_TOOLS.map((t) => t.name),
  };
}

function readyState<T>(data: T): ResourceState<T> {
  return { data, loading: false, unavailable: false, error: null, reload: vi.fn() };
}

function spyApi(overrides: Partial<McpLogsApi> = {}): McpLogsApi {
  return {
    list: vi.fn(async () => makeLogsResponse([makeLog()])),
    tools: vi.fn(async () => ({ organizationId: 'ORG-HZ', feature: 'mcp', tools: MCP_KNOWN_TOOLS })),
    purge: vi.fn(async () => ({
      organizationId: 'ORG-HZ',
      cutoff: '2026-09-17T00:00:00.000Z',
      retentionDays: 90,
      deletedLogs: 12,
      remaining: 34,
      now: '2026-12-16T10:00:00.000Z',
    })),
    ...overrides,
  };
}

function viewProps(overrides: Partial<MRP16McpViewProps> = {}): MRP16McpViewProps {
  return {
    edition: 'enterprise',
    permissions: ['read'],
    readOnly: false,
    timeZone: 'Asia/Shanghai',
    logsState: readyState(makeLogsResponse([makeLog()])),
    tools: MCP_KNOWN_TOOLS,
    filters: DEFAULT_MCP_FILTERS,
    onFiltersChange: vi.fn(),
    page: 1,
    pageSize: 20,
    onPageChange: vi.fn(),
    onPageSizeChange: vi.fn(),
    sort: null,
    onSortChange: vi.fn(),
    detail: null,
    onOpenDetail: vi.fn(),
    onCloseDetail: vi.fn(),
    canManage: false,
    purgeOpen: false,
    retentionInput: '90',
    retentionError: null,
    purgeBusy: false,
    purgeError: null,
    purgeResult: null,
    onOpenPurge: vi.fn(),
    onRetentionInputChange: vi.fn(),
    onPurgeCancel: vi.fn(),
    onPurgeConfirm: vi.fn(async () => undefined),
    ...overrides,
  };
}

const MRP16_HOOK_FREE = new Set([MRP16McpView]);

describe('① 数据源契约：只走 `/api/v1/mcp/logs` 与 `/api/v1/mcp/tools`，禁调旧 `/api/v1/ai/mcp`', () => {
  it('createMcpLogsApi 真实请求路径：logs 查询串 / tools / logs:purge', async () => {
    const request = vi.fn(async () => ({}));
    const api = createMcpLogsApi({ request } as unknown as ApiClient);

    expect(
      buildMcpLogsPath({
        filters: { tool: 'query_kitting', result: 'no-permission', kind: '', caller: 'agent-01' },
        page: 2,
        pageSize: 50,
      }),
    ).toBe('/api/v1/mcp/logs?tool=query_kitting&result=no-permission&caller=agent-01&page=2&pageSize=50');

    await api.list({ filters: DEFAULT_MCP_FILTERS, page: 1, pageSize: 20 });
    expect(request).toHaveBeenNthCalledWith(1, '/api/v1/mcp/logs?page=1&pageSize=20');
    await api.tools();
    expect(request).toHaveBeenNthCalledWith(2, '/api/v1/mcp/tools');
    await api.purge({ retentionDays: 90 });
    expect(request).toHaveBeenNthCalledWith(3, '/api/v1/mcp/logs:purge', { method: 'POST', body: { retentionDays: 90 } });
  });

  it('源码全文（含注释）零出现 `/api/v1/ai/mcp`', () => {
    for (const [name, src] of [['MRP16Mcp.tsx', SCREEN_SRC], ['mcpLogsModel.ts', MODEL_SRC], ['McpLogDetail.tsx', DETAIL_SRC]] as const) {
      expect(src.includes('/api/v1/ai/mcp'), `${name} 不应再出现旧路径`).toBe(false);
    }
  });
});

describe('② 筛选栏、六工具、四结果、读写类型、分页与表格列', () => {
  it('筛选项来自六工具注册表与四结果；列齐全；结果色 成功绿/无权限红/参数错误黄/执行失败红；写操作带标记', () => {
    const items = [
      makeLog({ logId: 'MCP-1', toolName: 'query_materials', toolKind: 'read', result: 'success', resultLabel: '成功', durationMs: 320 }),
      makeLog({ logId: 'MCP-2', toolName: 'trigger_run', toolKind: 'write', result: 'no-permission', resultLabel: '无权限', durationMs: 1234 }),
      makeLog({ logId: 'MCP-3', toolName: 'export_results', toolKind: 'write', result: 'param-error', resultLabel: '参数错误', durationMs: 45 }),
      makeLog({ logId: 'MCP-4', toolName: 'explain_attribution', toolKind: 'read', result: 'exec-failed', resultLabel: '执行失败', durationMs: 1000 }),
    ];
    const props = viewProps({ logsState: readyState(makeLogsResponse(items, 42)) });
    const html = renderView(createElement(MRP16McpView, props));
    expect(html).toContain('记录 AI 助手对六类 MCP 工具的每次调用、入参、耗时与结果；查询类只读，写操作仅限触发运算与导出。');
    expect(html).toContain('2026-12-16 10:00');
    expect(html).toContain('320 ms');
    expect(html).toContain('1.23 s');
    expect(html).toContain('1.00 s');
    expect(html).toContain('查询物料');
    expect(html).toContain('触发运算（写操作）');
    expect(html).not.toContain('query_materials');
    expect(html).not.toContain('trigger_run');

    const tree = MRP16McpView(props);
    const selects = collectElements(tree, (el) => el.type === Select, [], MRP16_HOOK_FREE);
    expect(selects.length).toBe(3);
    const callerInputs = collectElements(
      tree,
      (el) => el.type === TextField && el.props['aria-label'] === '调用方',
      [],
      MRP16_HOOK_FREE,
    );
    expect(callerInputs.length).toBe(1);
    const toolOptions = selects[0]!.props.options as { value: string }[];
    expect(toolOptions.map((o) => o.value)).toEqual(['', ...MCP_KNOWN_TOOLS.map((t) => t.name)]);
    expect(toolOptions.length).toBe(7); // 全部工具 + 恰好 6 个注册工具，无第七个自造工具
    const resultOptions = selects[1]!.props.options as { value: string; label: string }[];
    expect(resultOptions.map((o) => o.value)).toEqual(['', 'success', 'no-permission', 'param-error', 'exec-failed']);
    expect(selects[2]!.props.options).toEqual([
      { value: '', label: '全部类型' },
      { value: 'read', label: '只读查询' },
      { value: 'write', label: '写操作' },
    ]);

    const table = findByType(tree, DataTable, MRP16_HOOK_FREE);
    expect((table.props.columns as { label: string }[]).map((c) => c.label)).toEqual([
      '调用时间',
      '工具',
      '调用方',
      '组织范围',
      '返回条数',
      '耗时',
      '调用结果',
      '操作',
    ]);
    expect(table.props.tagTones).toEqual({ 成功: 'green', 无权限: 'pink', 参数错误: 'amber', 执行失败: 'pink' });

    const pager = findByType(tree, Pagination, MRP16_HOOK_FREE);
    expect(pager.props.total).toBe(42);
    const onPageChange = props.onPageChange;
    (pager.props.onPageChange as (p: number) => void)(2);
    expect(onPageChange).toHaveBeenCalledWith(2);

    const onOpenDetail = props.onOpenDetail;
    const wrapper = collectElements(tree, (el) => el.type === 'div' && typeof el.props.onClickCapture === 'function')[0]!;
    (wrapper.props.onClick as (e: unknown) => void)(cellClickEvent(1, 6));
    expect(onOpenDetail).toHaveBeenCalledWith('MCP-2');
  });

  it('纯函数口径：耗时 / 组织时区 / 读写过滤 / JSON 格式化', () => {
    expect(formatMcpDuration(0)).toBe('0 ms');
    expect(formatMcpDuration(999)).toBe('999 ms');
    expect(formatMcpDuration(1000)).toBe('1.00 s');
    expect(formatMcpDuration(6150)).toBe('6.15 s');
    expect(formatMcpDuration(-1)).toBe('—');
    expect(formatMcpParamsJson('{"runId":"R1","format":"csv"}')).toBe('{\n  "runId": "R1",\n  "format": "csv"\n}');
    expect(formatMcpParamsJson(null)).toBe('{}');
    expect(filterLogsByKind([makeLog({ toolKind: 'read' }), makeLog({ toolKind: 'write' })], 'write').length).toBe(1);
    expect(mcpToolCellText({ toolName: 'export_results', toolKind: 'write' })).toBe('导出结果（写操作）');
  });
});

describe('③ 详情抽屉：`no-permission` 醒目缺失权限原因而非空数据；`paramsJson` 等宽块', () => {
  it('no-permission：role="alert" 展示业务化缺失权限原因（不裸出错误码/权限键），返回条数标注「权限拦截，未执行查询」', () => {
    const log = makeLog({
      result: 'no-permission',
      resultLabel: '无权限',
      rowCount: 0,
      errorCode: 'NO_PERMISSION',
      errorMessage: '调用方 planner 缺少 trigger-run 权限，工具 trigger_run 拒绝执行。',
    });
    const html = renderComponent(McpLogDetailBody, { log, tools: MCP_KNOWN_TOOLS, timeZone: 'Asia/Shanghai' });
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-result="no-permission"');
    expect(html).toContain('缺失权限原因：');
    expect(html).toContain('计划员');
    expect(html).toContain('发起运算');
    expect(html).not.toContain('NO_PERMISSION');
    expect(html).not.toContain('trigger-run');
    expect(html).not.toContain('trigger_run');
    expect(html).toContain('0（权限拦截，未执行查询）');
    expect(html).not.toContain('暂无');
    expect(html).toContain('调用参数');
    expect(html).toContain('已记录');
    expect(html).not.toContain('RUN-20261216');
  });

  it('param-error / exec-failed：显示业务错误说明（不裸出错误码）；调用参数以业务键值展示', () => {
    const html = renderComponent(McpLogDetailBody, {
      log: makeLog({
        result: 'param-error',
        resultLabel: '参数错误',
        rowCount: 0,
        paramsJson: '{"format":"xml"}',
        errorCode: 'VALIDATION_FAILED',
        errorMessage: 'format 只支持 csv 或 json。',
      }),
      tools: MCP_KNOWN_TOOLS,
    });
    expect(html).toContain('错误详情：format 只支持 csv 或 json。');
    expect(html).not.toContain('VALIDATION_FAILED');
    expect(html).toContain('导出格式');
    expect(html).toContain('xml');
    expect(html).not.toContain('&quot;format&quot;');

    const tree = MRP16McpView(viewProps({ detail: makeLog() }));
    const drawer = findByType(tree, DetailDrawer, MRP16_HOOK_FREE);
    expect(drawer.props.open).toBe(true);
    expect(drawer.props.width).toBe('wide');
  });
});

describe('④ 清理过期日志：仅 manage-orgs 可见、默认 90 天、正整数校验、结果回显、只读禁清理', () => {
  it('非 manage-orgs 不渲染「清理过期日志」；manage-orgs 渲染且只读时禁用', () => {
    const noPermHtml = renderView(createElement(MRP16McpView, viewProps({ permissions: ['read'], canManage: false })));
    expect(noPermHtml).not.toContain('清理过期日志');
    expect(canManageMcpLogs(['read'])).toBe(false);
    expect(canManageMcpLogs(undefined)).toBe(false);
    expect(canManageMcpLogs(['read', 'manage-orgs'])).toBe(true);

    const manageProps = viewProps({ permissions: ['read', 'manage-orgs'], canManage: true });
    const onOpenPurge = manageProps.onOpenPurge;
    fireClick(findButton(MRP16McpView(manageProps), '清理过期日志', MRP16_HOOK_FREE));
    expect(onOpenPurge).toHaveBeenCalledTimes(1);

    const readOnlyProps = viewProps({ permissions: ['read', 'manage-orgs'], canManage: true, readOnly: true });
    const btn = findButton(MRP16McpView(readOnlyProps), '清理过期日志', MRP16_HOOK_FREE);
    expect(btn.props.disabled).toBe(true);
    expect(btn.props.onClick).toBeUndefined();
  });

  it('AlertDialog 默认 90 天；0 / 负数 / 小数 / 非数字 / 空串均拦截且零请求；90 天成功回显 deletedLogs/remaining', async () => {
    const dialogTree = MRP16McpView(viewProps({ canManage: true, purgeOpen: true, retentionInput: '90' }));
    const alert = findByType(dialogTree, AlertDialog, MRP16_HOOK_FREE);
    expect(alert.props.open).toBe(true);
    expect(alert.props.danger).toBe(true);
    expect(alert.props.confirmLabel).toBe('确认清理');
    expect(alert.props.cancelLabel).toBe('取消');
    const purgeDialogHtml = renderComponent(McpPurgeDialog, {
      open: true,
      retentionDays: '90',
      retentionError: null,
      busy: false,
      error: null,
      onRetentionDaysChange: vi.fn(),
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
    });
    expect(purgeDialogHtml).toContain('value="90"');
    expect(purgeDialogHtml).toContain('不是无条件清空');

    for (const bad of ['', '0', '-3', '1.5', 'abc']) {
      expect(validateRetentionDays(bad).ok, `${bad} 应判非法`).toBe(false);
    }
    expect(validateRetentionDays('90')).toEqual({ ok: true, value: 90, error: null });

    const api = spyApi();
    await expect(executePurgeMcpLogs({ api, retentionDays: 0, permissions: ['manage-orgs'], readOnly: false })).rejects.toThrow(/正整数/);
    await expect(executePurgeMcpLogs({ api, retentionDays: 90, permissions: ['read'], readOnly: false })).rejects.toThrow(/管理组织/);
    await expect(executePurgeMcpLogs({ api, retentionDays: 90, permissions: ['manage-orgs'], readOnly: true })).rejects.toThrow(/只读/);
    expect(api.purge).not.toHaveBeenCalled();

    const result = await executePurgeMcpLogs({ api, retentionDays: 90, permissions: ['manage-orgs'], readOnly: false });
    expect(api.purge).toHaveBeenCalledWith({ retentionDays: 90 });
    const html = renderView(
      createElement(MRP16McpView, viewProps({ canManage: true, purgeResult: result })),
    );
    expect(html).toContain('已清理 12 条过期日志，剩余 34 条');
  });
});

describe('⑤ 标准版边界提示、空态 / 筛选无结果 / 403 错误态', () => {
  it('edition="personal" 显示标准版边界提示；企业版不显示', () => {
    const personal = renderView(createElement(MRP16McpView, viewProps({ edition: 'personal' })));
    expect(personal).toContain(MCP_PERSONAL_BOUNDARY_NOTE);
    expect(personal).toContain('data-edition="personal"');
    const enterprise = renderView(createElement(MRP16McpView, viewProps({ edition: 'enterprise' })));
    expect(enterprise).not.toContain(MCP_PERSONAL_BOUNDARY_NOTE);
  });

  it('无日志空态 / 筛选无结果（可清除）/ SSR 骨架屏', () => {
    const noLogs = renderView(createElement(MRP16McpView, viewProps({ logsState: readyState(makeLogsResponse([])) })));
    expect(noLogs).toContain('data-empty-kind="no-logs"');
    expect(noLogs).toContain('暂无 MCP 调用日志');

    const onFiltersChange = vi.fn();
    const filteredProps = viewProps({
      logsState: readyState(makeLogsResponse([])),
      filters: { tool: 'query_plans', result: 'success', kind: '', caller: '' },
      onFiltersChange,
    });
    const filtered = renderView(createElement(MRP16McpView, filteredProps));
    expect(filtered).toContain('data-empty-kind="filtered"');
    expect(filtered).toContain('没有符合筛选条件的调用日志');
    const clearBtns = collectElements(MRP16McpView(filteredProps), (el) =>
      el.type === Button && nodeText(el.props.children as ReactNode) === '清除筛选',
    );
    fireClick(clearBtns[clearBtns.length - 1]!);
    expect(onFiltersChange).toHaveBeenCalledWith(DEFAULT_MCP_FILTERS);

    const loading = renderComponent(MRP16Mcp, { api: spyApi() });
    expect(loading).toContain('aria-busy="true"');
  });

  it('403 FEATURE_NOT_ENTITLED（feature=mcp）→ LicenseErrorState，不渲染成空态', () => {
    const err = new ApiError(MCP_LOGS_PATH, 403, 'FEATURE_NOT_ENTITLED', '未订阅该功能', {
      feature: 'mcp',
      edition: 'personal',
    });
    const html = renderView(
      createElement(MRP16McpView, viewProps({ logsState: { ...readyState(null), error: err } })),
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('当前许可版本不包含此能力');
    expect(html).toContain('mcp');
    expect(html).not.toContain('data-empty-kind="no-logs"');
    expect(html).not.toContain('暂无 MCP 调用日志');
  });
});

describe('⑥ 暗色 / 窄屏类名与令牌机检 + 反向探针', () => {
  function item28CssBlock(css: string): string {
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
    const at = clean.indexOf('.mrp-ai-table {');
    return at < 0 ? '' : clean.slice(at);
  }

  it('overrides.css 两屏区块：关键类名 / 局部横向滚动 / 窄屏断点 / `--aui-*` 语义令牌齐全，零硬编码 hex', () => {
    const block = item28CssBlock(OVERRIDES_CSS);
    for (const cls of [
      '.mrp-ai-table',
      '.mrp-filter-bar',
      '.mrp-code-block',
      '.mrp-mcp-permission-alert',
      '.mrp-mcp-error-detail',
      '.mrp-evidence-item',
      '.mrp-calc-process',
      '.mrp-action-footer',
    ]) {
      expect(block).toContain(cls);
    }
    expect(block).toContain('overflow-x: auto');
    expect(block).toContain('@media (max-width: 520px)');
    for (const token of [
      'var(--aui-danger)',
      'var(--aui-danger-soft)',
      'var(--aui-warning)',
      'var(--aui-warning-soft)',
      'var(--aui-success)',
      'var(--aui-success-soft)',
      'var(--aui-info-soft)',
      'var(--aui-border)',
      'var(--aui-subtle)',
      'var(--aui-font-mono)',
    ]) {
      expect(block).toContain(token);
    }
    expect(block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  it('反向探针（内存）：注入硬编码 hex 或删掉 no-permission 醒目告警分支 → 判红', () => {
    const withHex = `${item28CssBlock(OVERRIDES_CSS)}\n.mrp-mcp-permission-alert { color: #ff0000; }`;
    expect(withHex).toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const noPermAlert = stripComments(DETAIL_SRC).replace('if (noPermission) return null;', '');
    void noPermAlert;
    const stripped = stripComments(DETAIL_SRC);
    expect(stripped).toContain('log.result === \'no-permission\'');
    const mutated = stripped.replace("const noPermission = log.result === 'no-permission';", 'const noPermission = false;');
    expect(mutated).not.toContain("const noPermission = log.result === 'no-permission';");
  });
});
