/**
 * MRP-16 · MCP 调用日志（`/ai/mcp`，PRD `shared/mod_ai_mcp.md` §5.8.2；docs/96 §3.3；docs/98 item 28）。
 *
 * 关键口径：
 *  ① 列表只接 `GET /api/v1/mcp/logs`，工具筛选项读 `GET /api/v1/mcp/tools`（或 logs `toolNames`）；
 *  ② 筛选：工具名（六工具）、调用结果四值（成功绿 / 无权限红 / 参数错误黄 / 执行失败红）、读写类型、调用方；分页；
 *  ③ 行点击 / 「查看」开 `DetailDrawer`（`width="wide"`）：基本信息 + `paramsJson` 等宽块 + 错误详情；
 *     `no-permission` 醒目显示缺失权限原因，绝不显示成「0 条结果」空数据；
 *  ④ 「清理过期日志」仅 `manage-orgs` 可见，`AlertDialog` 保留天数默认 90（正整数校验），
 *     成功显示「已清理 X 条过期日志，剩余 Y 条」并刷新列表；许可只读禁清理；
 *  ⑤ 两版受 `mcp` 功能位门禁：403 `FEATURE_NOT_ENTITLED` 走 `LicenseErrorState`，不渲染成空态；
 *  ⑥ 标准版显示单组织本机会话边界提示。
 */
import { useMemo, useState } from 'react';
import { ApiError, createApiClient } from '@mrp/api-client';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  DataState,
  DetailDrawer,
  EmptyState,
  FilterBar,
  PageHeader,
  Pagination,
  Select,
  TextField,
  useResource,
  type DataColumn,
  type DataRow,
  type ResourceState,
} from '@mrp/ui';
import { orgDateTime } from '@mrp/ui';
import { ClickableDataTable, type DataTableSort } from '../ai/ClickableDataTable';
import { McpLogDetailBody, McpPurgeDialog } from '../ai/McpLogDetail';
import {
  DEFAULT_MCP_FILTERS,
  DEFAULT_RETENTION_DAYS,
  MANAGE_ORGS_PERMISSION,
  MCP_KNOWN_TOOLS,
  MCP_LOGS_SUBTITLE,
  MCP_PERSONAL_BOUNDARY_NOTE,
  MCP_PURGE_PATH,
  MCP_RESULTS,
  MCP_RESULT_TAG_TONES,
  canManageMcpLogs,
  createMcpLogsApi,
  executePurgeMcpLogs,
  filterLogsByKind,
  formatMcpDuration,
  hasCustomMcpFilters,
  mcpResultLabel,
  mcpToolCellText,
  mcpToolLabel,
  toMcpApiError,
  validateRetentionDays,
  type McpLogEntry,
  type McpLogFilters,
  type McpLogsApi,
  type McpLogsResponse,
  type McpPurgeResponse,
  type McpResult,
  type McpToolInfo,
  type McpToolKind,
  type McpToolsResponse,
} from '../ai/mcpLogsModel';

const client = createApiClient();

const MCP_LOG_COLUMNS: readonly DataColumn[] = [
  { key: 'occurredAt', label: '调用时间', type: 'text', width: '136px' },
  { key: 'tool', label: '工具', type: 'title' },
  { key: 'caller', label: '调用方', type: 'text' },
  { key: 'organizationId', label: '组织范围', type: 'text' },
  { key: 'rowCount', label: '返回条数', type: 'number', width: '88px' },
  { key: 'duration', label: '耗时', type: 'text', width: '88px' },
  { key: 'result', label: '调用结果', type: 'tag', width: '96px' },
  { key: 'action', label: '操作', type: 'text', width: '72px' },
];

export interface MRP16McpProps {
  /** 当前许可版本（`personal` 显示标准版边界提示） */
  readonly edition?: string | null;
  /** 会话权限位；仅含 `manage-orgs` 时渲染「清理过期日志」 */
  readonly permissions?: readonly string[];
  /** 许可只读态：禁清理 */
  readonly readOnly?: boolean;
  /** 组织时区（缺省 `Asia/Shanghai`） */
  readonly timeZone?: string | null;
  readonly api?: McpLogsApi;
}

export function MRP16Mcp(props: MRP16McpProps = {}) {
  const { edition, permissions, readOnly = false, timeZone } = props;
  const api = useMemo(() => props.api ?? createMcpLogsApi(client), [props.api]);

  const [filters, setFilters] = useState<McpLogFilters>(DEFAULT_MCP_FILTERS);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [sort, setSort] = useState<DataTableSort | null>(null);
  const [detail, setDetail] = useState<McpLogEntry | null>(null);

  const [purgeOpen, setPurgeOpen] = useState(false);
  const [retentionInput, setRetentionInput] = useState(String(DEFAULT_RETENTION_DAYS));
  const [retentionError, setRetentionError] = useState<string | null>(null);
  const [purgeBusy, setPurgeBusy] = useState(false);
  const [purgeError, setPurgeError] = useState<ApiError | null>(null);
  const [purgeResult, setPurgeResult] = useState<McpPurgeResponse | null>(null);

  const logs = useResource<McpLogsResponse>(
    () => api.list({ filters, page, pageSize }),
    [api, filters, page, pageSize],
  );
  const toolsResource = useResource<McpToolsResponse>(() => api.tools(), [api]);

  const canManage = canManageMcpLogs(permissions);

  const handleFiltersChange = (next: McpLogFilters) => {
    setFilters(next);
    setPage(1);
    setSort(null);
  };

  const handlePurgeConfirm = async () => {
    if (purgeBusy || readOnly || !canManage) return;
    const check = validateRetentionDays(retentionInput);
    setRetentionError(check.error);
    if (!check.ok || check.value === null) {
      throw new Error(check.error ?? '保留天数非法。');
    }
    setPurgeBusy(true);
    setPurgeError(null);
    setPurgeResult(null);
    try {
      const result = await executePurgeMcpLogs({
        api,
        retentionDays: check.value,
        permissions,
        readOnly,
      });
      setPurgeResult(result);
      setPurgeOpen(false);
      setPage(1);
      setSort(null);
      logs.reload();
    } catch (error) {
      setPurgeError(toMcpApiError(error, MCP_PURGE_PATH));
      throw error;
    } finally {
      setPurgeBusy(false);
    }
  };

  return (
    <MRP16McpView
      edition={edition}
      permissions={permissions}
      readOnly={readOnly}
      timeZone={timeZone}
      logsState={logs}
      tools={toolsResource.data?.tools}
      filters={filters}
      onFiltersChange={handleFiltersChange}
      page={page}
      pageSize={pageSize}
      onPageChange={(next) => {
        setPage(next);
        setSort(null);
      }}
      onPageSizeChange={(next) => {
        setPageSize(next);
        setPage(1);
        setSort(null);
      }}
      sort={sort}
      onSortChange={setSort}
      detail={detail}
      onOpenDetail={(id) => {
        const hit = logs.data?.items.find((x) => x.logId === id) ?? null;
        setDetail(hit);
      }}
      onCloseDetail={() => setDetail(null)}
      canManage={canManage}
      purgeOpen={purgeOpen}
      retentionInput={retentionInput}
      retentionError={retentionError}
      purgeBusy={purgeBusy}
      purgeError={purgeError}
      purgeResult={purgeResult}
      onOpenPurge={() => {
        if (!canManage || readOnly) return;
        setRetentionInput(String(DEFAULT_RETENTION_DAYS));
        setRetentionError(null);
        setPurgeError(null);
        setPurgeResult(null);
        setPurgeOpen(true);
      }}
      onRetentionInputChange={(value) => {
        setRetentionInput(value);
        setRetentionError(validateRetentionDays(value).error);
      }}
      onPurgeCancel={() => {
        if (!purgeBusy) {
          setPurgeOpen(false);
          setPurgeError(null);
          setRetentionError(null);
        }
      }}
      onPurgeConfirm={handlePurgeConfirm}
    />
  );
}

export interface MRP16McpViewProps {
  readonly edition?: string | null;
  readonly permissions?: readonly string[];
  readonly readOnly: boolean;
  readonly timeZone?: string | null;
  readonly logsState: ResourceState<McpLogsResponse>;
  readonly tools?: readonly McpToolInfo[];
  readonly filters: McpLogFilters;
  readonly onFiltersChange: (next: McpLogFilters) => void;
  readonly page: number;
  readonly pageSize: number;
  readonly onPageChange: (page: number) => void;
  readonly onPageSizeChange: (pageSize: number) => void;
  readonly sort: DataTableSort | null;
  readonly onSortChange: (sort: DataTableSort | null) => void;
  readonly detail: McpLogEntry | null;
  readonly onOpenDetail: (id: string) => void;
  readonly onCloseDetail: () => void;
  readonly canManage: boolean;
  readonly purgeOpen: boolean;
  readonly retentionInput: string;
  readonly retentionError: string | null;
  readonly purgeBusy: boolean;
  readonly purgeError: ApiError | null;
  readonly purgeResult: McpPurgeResponse | null;
  readonly onOpenPurge: () => void;
  readonly onRetentionInputChange: (value: string) => void;
  readonly onPurgeCancel: () => void;
  readonly onPurgeConfirm: () => Promise<void>;
}

/** 无 hook 纯视图：筛选 / 分页 / 空态 / 错误态 / 详情抽屉 / 清理弹窗均可静态渲染与元素树直调 */
export function MRP16McpView(props: MRP16McpViewProps) {
  const {
    edition,
    readOnly,
    timeZone,
    logsState,
    tools,
    filters,
    onFiltersChange,
    page,
    pageSize,
    onPageChange,
    onPageSizeChange,
    sort,
    onSortChange,
    detail,
    onOpenDetail,
    onCloseDetail,
    canManage,
    purgeOpen,
    retentionInput,
    retentionError,
    purgeBusy,
    purgeError,
    purgeResult,
    onOpenPurge,
    onRetentionInputChange,
    onPurgeCancel,
    onPurgeConfirm,
  } = props;

  const customFilters = hasCustomMcpFilters(filters);
  const clearFilters = () => onFiltersChange(DEFAULT_MCP_FILTERS);

  const resultOptions = logsState.data?.results ?? MCP_RESULTS;
  const resultLabels = logsState.data?.resultLabels;
  const toolList = tools ?? MCP_KNOWN_TOOLS;
  const toolNames =
    tools?.map((t) => t.name) ??
    (logsState.data?.toolNames && logsState.data.toolNames.length > 0
      ? logsState.data.toolNames
      : MCP_KNOWN_TOOLS.map((t) => t.name));

  const resetKey = `${filters.tool}|${filters.result}|${filters.kind}|${filters.caller.trim()}|${page}|${pageSize}`;

  const renderEmpty = () =>
    customFilters ? (
      <EmptyState
        data-empty-kind="filtered"
        title="没有符合筛选条件的调用日志"
        text="当前筛选条件下没有调用日志；可调整或清除筛选条件后重试。"
        action={
          <Button variant="secondary" size="sm" onClick={clearFilters}>
            清除筛选
          </Button>
        }
      />
    ) : (
      <EmptyState
        data-empty-kind="no-logs"
        title="暂无 MCP 调用日志"
        text="AI Agent 调用六类 MCP 工具后，每次调用的入参、耗时与结果会记录在这里。"
      />
    );

  return (
    <div className="mrp-page mrp-mcp-logs">
      <PageHeader
        title="MCP 调用日志"
        subtitle={MCP_LOGS_SUBTITLE}
        actions={
          canManage ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={readOnly}
              aria-disabled={readOnly ? true : undefined}
              title={readOnly ? '许可处于只读态，不能清理日志' : undefined}
              onClick={readOnly ? undefined : onOpenPurge}
            >
              清理过期日志
            </Button>
          ) : undefined
        }
      />

      {edition === 'personal' || readOnly ? (
        <div
          className="mrp-mcp-edition-note"
          role="note"
          data-edition={edition === 'personal' ? 'personal' : undefined}
          data-read-only={readOnly ? 'true' : undefined}
        >
          {edition === 'personal' ? MCP_PERSONAL_BOUNDARY_NOTE : null}
          {edition === 'personal' && readOnly ? ' ' : null}
          {readOnly
            ? '许可已到期或处于只读状态，当前只能查看：调用日志可正常查询核对，清理过期日志等操作已禁用；续期或重新激活许可后即可继续操作。'
            : null}
        </div>
      ) : null}

      {purgeResult ? (
        <p role="status" className="mrp-action-message" data-deleted={purgeResult.deletedLogs} data-remaining={purgeResult.remaining}>
          已清理 {purgeResult.deletedLogs} 条过期日志，剩余 {purgeResult.remaining} 条（保留期 {purgeResult.retentionDays} 天）。
        </p>
      ) : null}

      <Card>
        <CardHeader title="调用记录" description="查询类工具只读；写操作仅限触发运算与导出结果。" />
        <CardContent>
          <div className="mrp-filter-bar">
            <FilterBar
              fields={[
                {
                  label: '工具名',
                  children: (
                    <Select
                      aria-label="工具名"
                      value={filters.tool}
                      options={[
                        { value: '', label: '全部工具' },
                        ...toolNames.map((name) => ({
                          value: name,
                          label: mcpToolCellText(
                            { toolName: name, toolKind: toolList.find((t) => t.name === name)?.kind ?? 'read' },
                            toolList,
                          ),
                        })),
                      ]}
                      onChange={(value) => onFiltersChange({ ...filters, tool: value })}
                    />
                  ),
                },
                {
                  label: '调用结果',
                  children: (
                    <Select
                      aria-label="调用结果"
                      value={filters.result}
                      options={[
                        { value: '', label: '全部结果' },
                        ...resultOptions.map((r) => ({ value: r, label: mcpResultLabel(r, resultLabels) })),
                      ]}
                      onChange={(value) =>
                        onFiltersChange({ ...filters, result: value as McpResult | '' })
                      }
                    />
                  ),
                },
              ]}
              actions={
                <>
                  <details className="mrp-more-filters">
                    <summary>更多筛选</summary>
                    <div className="mrp-more-filters__body">
                      <div className="kfilter__field">
                        <span className="kfilter__label">读写类型</span>
                        <Select
                          aria-label="读写类型"
                          value={filters.kind}
                          options={[
                            { value: '', label: '全部类型' },
                            { value: 'read', label: '只读查询' },
                            { value: 'write', label: '写操作' },
                          ]}
                          onChange={(value) =>
                            onFiltersChange({ ...filters, kind: value as McpToolKind | '' })
                          }
                        />
                      </div>
                      <div className="kfilter__field">
                        <span className="kfilter__label">调用方</span>
                        <TextField
                          aria-label="调用方"
                          placeholder="调用方标识"
                          value={filters.caller}
                          clearable
                          onChange={(event) => onFiltersChange({ ...filters, caller: event.target.value })}
                        />
                      </div>
                    </div>
                  </details>
                  <Button variant="secondary" size="sm" disabled={!customFilters} onClick={clearFilters}>
                    清除筛选
                  </Button>
                </>
              }
            />
          </div>

          <DataState
            state={logsState}
            emptyTitle="暂无 MCP 调用日志"
            emptyText="当前没有 MCP 调用日志。"
          >
            {(data) => {
              const visible = filterLogsByKind(data.items, filters.kind);
              return visible.length === 0 ? (
                renderEmpty()
              ) : (
                <div className="mrp-table-stack">
                  <ClickableDataTable
                    title="MCP 调用日志列表"
                    columns={MCP_LOG_COLUMNS}
                    rows={visible.map(
                      (log): DataRow => ({
                        id: log.logId,
                        occurredAt: orgDateTime(log.occurredAt, timeZone),
                        tool: mcpToolCellText(log, toolList),
                        caller: log.caller || '—',
                        organizationId: log.organizationId || '—',
                        rowCount: log.rowCount,
                        duration: formatMcpDuration(log.durationMs),
                        result: log.resultLabel,
                        action: '查看',
                      }),
                    )}
                    tagTones={MCP_RESULT_TAG_TONES}
                    resetKey={resetKey}
                    sort={sort}
                    onSortChange={onSortChange}
                    onOpenRow={onOpenDetail}
                  />
                  <Pagination
                    page={data.page}
                    pageSize={data.pageSize}
                    total={data.total}
                    onPageChange={onPageChange}
                    onPageSizeChange={onPageSizeChange}
                  />
                </div>
              );
            }}
          </DataState>
        </CardContent>
      </Card>

      <DetailDrawer
        open={detail !== null}
        width="wide"
        title={detail ? mcpToolLabel(detail.toolName, toolList) : '调用详情'}
        subtitle={detail ? orgDateTime(detail.occurredAt, timeZone) : undefined}
        onClose={onCloseDetail}
      >
        {detail ? (
          <McpLogDetailBody
            log={detail}
            tools={toolList}
            resultLabels={resultLabels}
            timeZone={timeZone}
          />
        ) : null}
      </DetailDrawer>

      <McpPurgeDialog
        open={purgeOpen}
        retentionDays={retentionInput}
        retentionError={retentionError}
        busy={purgeBusy}
        error={purgeError}
        onRetentionDaysChange={onRetentionInputChange}
        onCancel={onPurgeCancel}
        onConfirm={onPurgeConfirm}
      />
    </div>
  );
}

export { MCP_LOG_COLUMNS, MANAGE_ORGS_PERMISSION };
