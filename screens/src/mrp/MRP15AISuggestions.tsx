/**
 * MRP-15 · AI 建议（`/ai/suggestions`，PRD `shared/mod_ai_mcp.md` §5.8.1；docs/96 §3.2；docs/98 item 28）。
 *
 * 关键口径：
 *  ① **无手动「生成 AI 建议」按钮**：运算完成由规则引擎自动生成，同快照幂等、不复活已驳回；
 *  ② 列表接 `GET /api/v1/ai/suggestions`（类型 / 优先级 / 状态筛选，默认「待处理」；分页）；
 *  ③ 点击行 / 「查看」/ 勾选开 `DetailDrawer`（`width="wide"`）：建议与处置留痕、证据链、计算过程；
 *  ④ 采纳分两路：下单/催交「采纳（仅标记）」(`:adopt` → `shallow`) 与
 *     「进入计划确认流程」(`:enter-confirm`，受 `plan-execution` 功能位门禁，缺位置灰 + 「企业版」标签)；
 *     参数调整按 `save-parameters` 渲染「采纳并写入运算参数」（两版一致，无 edition 分支），展示 `parameterChange`；
 *  ⑤ 驳回即终态、原因选填（`AlertDialog` danger）；
 *  ⑥ 加载骨架 / 空态 A（无运算快照 → 前往运算）/ 空态 B（已运算无建议）/ 筛选无结果（可清除）/
 *     403 走 `LicenseErrorState`（非空态）/ 许可只读禁写。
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
  Skeleton,
  useResource,
  type DataColumn,
  type DataRow,
  type ResourceState,
} from '@mrp/ui';
import { ClickableDataTable, type DataTableSort } from '../ai/ClickableDataTable';
import { CreateFormError } from './createForms';
import {
  SuggestionActionDialogs,
  SuggestionActionFooter,
  SuggestionDetailBody,
  type SuggestionDialogKind,
  type SuggestionDialogState,
} from '../ai/SuggestionDetail';
import {
  AI_GENERATION_NOTE,
  AI_SUGGESTION_PRIORITIES,
  AI_SUGGESTION_PRIORITY_LABELS,
  AI_SUGGESTION_STATUSES,
  AI_SUGGESTION_STATUS_LABELS,
  AI_SUGGESTION_SUBTITLE,
  AI_SUGGESTION_TYPES,
  AI_SUGGESTION_TYPE_LABELS,
  DEFAULT_AI_FILTERS,
  aiTagTonesFor,
  createAiSuggestionsApi,
  executeEnterConfirm,
  executeRejectSuggestion,
  executeShallowAdopt,
  hasCustomAiFilters,
  suggestionStatusText,
  suggestionSummary,
  toApiError,
  type AiParameterChange,
  type AiSuggestion,
  type AiSuggestionFilters,
  type AiSuggestionListResponse,
  type AiSuggestionsApi,
  type SuggestionActionKind,
} from '../ai/suggestionsModel';

const client = createApiClient();

const SUGGESTION_COLUMNS: readonly DataColumn[] = [
  { key: 'priority', label: '优先级', type: 'tag', width: '76px' },
  { key: 'type', label: '类型', type: 'tag', width: '96px' },
  { key: 'material', label: '物料', type: 'title' },
  { key: 'summary', label: '建议摘要', type: 'text' },
  { key: 'sourceDocNo', label: '来源单据', type: 'text' },
  { key: 'status', label: '状态', type: 'tag' },
  { key: 'action', label: '操作', type: 'text', width: '72px' },
];

const defaultRunsProbe = (): Promise<readonly { runId: string; stage: string }[]> =>
  client.request<readonly { runId: string; stage: string }[]>('/api/v1/runs');

export interface MRP15AISuggestionsProps {
  /** 数据源注入（测试桩）；缺省走 `@mrp/api-client`（自动携带 `x-session`） */
  readonly api?: AiSuggestionsApi;
  /** 会话权限位（装配层传入）；未传时以服务端 `availableActions` 为准 */
  readonly permissions?: readonly string[];
  /** `plan-execution` 功能位三态（`derivePlanExecutionEntitlement`）：`false` 置灰 + 企业版标签；`undefined` 用 `availableActions.planExecutionEntitled` */
  readonly hasPlanExecution?: boolean;
  /** 许可只读态（`verify.readOnly`）：禁写 */
  readonly readOnly?: boolean;
  /** 组织时区（缺省 `Asia/Shanghai`） */
  readonly timeZone?: string | null;
  /** 是否已有运算快照；未传时经 `runsProbe` 探测（区分空态 A / 空态 B） */
  readonly hasRunSnapshot?: boolean;
  readonly runsProbe?: () => Promise<readonly { runId: string; stage: string }[]>;
  /** 「前往运算」跳转（装配层传 `navigate`；缺省渲染 `<a href="/runs">`） */
  readonly onNavigate?: (to: string) => void;
  readonly initialFilters?: AiSuggestionFilters;
}

export function MRP15AISuggestions(props: MRP15AISuggestionsProps = {}) {
  const {
    permissions,
    hasPlanExecution,
    readOnly = false,
    timeZone,
    hasRunSnapshot,
    runsProbe = defaultRunsProbe,
    onNavigate,
    initialFilters = DEFAULT_AI_FILTERS,
  } = props;
  const api = useMemo(() => props.api ?? createAiSuggestionsApi(client), [props.api]);

  const [filters, setFilters] = useState<AiSuggestionFilters>(initialFilters);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [sort, setSort] = useState<DataTableSort | null>(null);
  const [detail, setDetail] = useState<AiSuggestion | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [dialog, setDialog] = useState<SuggestionDialogState | null>(null);
  const [reason, setReason] = useState('');
  const [busyAction, setBusyAction] = useState<SuggestionActionKind | null>(null);
  const [actionError, setActionError] = useState<ApiError | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [latestParameterChange, setLatestParameterChange] = useState<AiParameterChange | null>(null);

  const list = useResource<AiSuggestionListResponse>(
    () => api.list({ filters, page, pageSize }),
    [api, filters, page, pageSize],
  );

  const needSnapshotProbe = hasRunSnapshot === undefined;
  const runs = useResource<readonly { runId: string; stage: string }[]>(
    () => (needSnapshotProbe ? runsProbe() : Promise.resolve([])),
    [needSnapshotProbe, runsProbe],
  );
  const resolvedHasRunSnapshot = hasRunSnapshot ?? (runs.data ? runs.data.length > 0 : undefined);
  const snapshotLoading = needSnapshotProbe && runs.loading;

  const resetView = () => {
    setPage(1);
    setSort(null);
  };

  const handleFiltersChange = (next: AiSuggestionFilters) => {
    setFilters(next);
    resetView();
  };

  const openDetail = (id: string) => {
    const fromList = list.data?.items.find((x) => x.suggestionId === id) ?? null;
    setDetail(fromList);
    setLatestParameterChange(null);
    setActionError(null);
    setDialog(null);
    setReason('');
    if (fromList === null) {
      setDetailLoading(true);
      api
        .get(id)
        .then((fresh) => setDetail(fresh))
        .catch((error: unknown) => setActionError(toApiError(error, `/api/v1/ai/suggestions/${id}`)))
        .finally(() => setDetailLoading(false));
    }
  };

  const closeDetail = () => {
    if (busyAction !== null) return;
    setDetail(null);
    setDialog(null);
    setReason('');
    setActionError(null);
    setLatestParameterChange(null);
  };

  const handleAction = (kind: SuggestionActionKind) => {
    if (!detail || busyAction !== null || readOnly) return;
    setActionError(null);
    setActionMessage(null);
    setReason('');
    setDialog({ kind, suggestionId: detail.suggestionId });
  };

  const handleDialogConfirm = async () => {
    if (!detail || !dialog || busyAction !== null || readOnly) return;
    if (dialog.kind === 'enter-confirm' && (hasPlanExecution ?? detail.availableActions.planExecutionEntitled) === false) {
      return;
    }
    setBusyAction(dialog.kind);
    setActionError(null);
    setActionMessage(null);
    const id = detail.suggestionId;
    try {
      if (dialog.kind === 'adopt') {
        const updated = await executeShallowAdopt({ api, item: detail, reason, permissions, readOnly });
        setDetail(updated);
        if (updated.parameterChange) {
          setLatestParameterChange(updated.parameterChange);
          setActionMessage(
            `已写入新的运算参数版本（${updated.parameterChange.parameterVersionBefore} → ${updated.parameterChange.parameterVersionAfter}），未进入计划确认流程。`,
          );
        } else {
          setActionMessage('已采纳（仅标记）：仅记录处置状态并留痕，未修改计划订单。');
        }
      } else if (dialog.kind === 'enter-confirm') {
        const result = await executeEnterConfirm({
          api,
          item: detail,
          reason,
          permissions,
          hasPlanExecution,
          readOnly,
        });
        setDetail(result.suggestion);
        setActionMessage(
          `已进入计划确认流程：关联计划 ${result.plan.planId} 已${result.planAction.label}（建议 → 待审核），未创建采购订单。`,
        );
      } else {
        const updated = await executeRejectSuggestion({ api, item: detail, reason, permissions, readOnly });
        setDetail(updated);
        setActionMessage('已驳回该建议（终态，同一快照不会再次生成）。');
      }
      setDialog(null);
      setReason('');
      list.reload();
    } catch (error) {
      setActionError(toApiError(error, `/api/v1/ai/suggestions/${id}`));
      throw error;
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <MRP15AISuggestionsView
      listState={list}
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
        resetView();
      }}
      sort={sort}
      onSortChange={setSort}
      detail={detail}
      detailLoading={detailLoading}
      onOpenDetail={openDetail}
      onCloseDetail={closeDetail}
      dialog={dialog}
      reason={reason}
      busyAction={busyAction}
      actionError={actionError}
      actionMessage={actionMessage}
      latestParameterChange={latestParameterChange}
      onReasonChange={setReason}
      onAction={handleAction}
      onDialogCancel={() => {
        if (busyAction === null) {
          setDialog(null);
          setReason('');
          setActionError(null);
        }
      }}
      onDialogConfirm={handleDialogConfirm}
      hasRunSnapshot={resolvedHasRunSnapshot}
      snapshotLoading={snapshotLoading}
      onNavigate={onNavigate}
      permissions={permissions}
      hasPlanExecution={hasPlanExecution}
      readOnly={readOnly}
      timeZone={timeZone}
    />
  );
}

export interface MRP15AISuggestionsViewProps {
  readonly listState: ResourceState<AiSuggestionListResponse>;
  readonly filters: AiSuggestionFilters;
  readonly onFiltersChange: (next: AiSuggestionFilters) => void;
  readonly page: number;
  readonly pageSize: number;
  readonly onPageChange: (page: number) => void;
  readonly onPageSizeChange: (pageSize: number) => void;
  readonly sort: DataTableSort | null;
  readonly onSortChange: (sort: DataTableSort | null) => void;
  readonly detail: AiSuggestion | null;
  readonly detailLoading?: boolean;
  readonly onOpenDetail: (id: string) => void;
  readonly onCloseDetail: () => void;
  readonly dialog: SuggestionDialogState | null;
  readonly reason: string;
  readonly busyAction: SuggestionActionKind | null;
  readonly actionError: ApiError | null;
  readonly actionMessage: string | null;
  readonly latestParameterChange?: AiParameterChange | null;
  readonly onReasonChange: (value: string) => void;
  readonly onAction: (kind: SuggestionActionKind) => void;
  readonly onDialogCancel: () => void;
  readonly onDialogConfirm: () => void | Promise<void>;
  readonly hasRunSnapshot?: boolean;
  readonly snapshotLoading?: boolean;
  readonly onNavigate?: (to: string) => void;
  readonly permissions?: readonly string[];
  readonly hasPlanExecution?: boolean;
  readonly readOnly: boolean;
  readonly timeZone?: string | null;
}

/** 无 hook 纯视图：列表 / 筛选 / 空态 / 错误态 / 详情抽屉 / 弹窗，全部可静态渲染与元素树直调 */
export function MRP15AISuggestionsView(props: MRP15AISuggestionsViewProps) {
  const {
    listState,
    filters,
    onFiltersChange,
    page,
    pageSize,
    onPageChange,
    onPageSizeChange,
    sort,
    onSortChange,
    detail,
    detailLoading,
    onOpenDetail,
    onCloseDetail,
    dialog,
    reason,
    busyAction,
    actionError,
    actionMessage,
    latestParameterChange,
    onReasonChange,
    onAction,
    onDialogCancel,
    onDialogConfirm,
    hasRunSnapshot,
    snapshotLoading,
    onNavigate,
    permissions,
    hasPlanExecution,
    readOnly,
    timeZone,
  } = props;

  const meta = listState.data?.meta;
  const typeLabels = meta?.typeLabels ?? AI_SUGGESTION_TYPE_LABELS;
  const priorityLabels = meta?.priorityLabels ?? AI_SUGGESTION_PRIORITY_LABELS;
  const statusLabels = meta?.statusLabels ?? AI_SUGGESTION_STATUS_LABELS;
  const generationNote = meta?.generation?.note ?? AI_GENERATION_NOTE;
  const customFilters = hasCustomAiFilters(filters);

  const clearFilters = () => onFiltersChange(DEFAULT_AI_FILTERS);

  const resetKey = `${filters.type}|${filters.priority}|${filters.status}|${page}|${pageSize}`;

  const renderEmpty = () => {
    if (customFilters) {
      return (
        <EmptyState
          data-empty-kind="filtered"
          title="没有符合筛选条件的建议"
          text="当前筛选条件下没有建议记录；可调整或清除筛选条件后重试。"
          action={
            <Button variant="secondary" size="sm" onClick={clearFilters}>
              清除筛选
            </Button>
          }
        />
      );
    }
    if (snapshotLoading) {
      return (
        <div style={{ display: 'grid', gap: 10 }} aria-busy="true">
          <Skeleton height={96} />
        </div>
      );
    }
    if (hasRunSnapshot === false) {
      return (
        <EmptyState
          data-empty-kind="no-run"
          title="尚未运行 MRP 运算"
          text="AI 建议在运算完成后由规则引擎按当前快照自动生成。请先前往「运算」页触发一次运算。"
          action={
            onNavigate ? (
              <Button variant="primary" size="sm" onClick={() => onNavigate('/runs')}>
                前往运算
              </Button>
            ) : (
              <a className="mrp-inline-link" href="/runs">
                前往运算
              </a>
            )
          }
        />
      );
    }
    return (
      <EmptyState
        data-empty-kind="no-suggestions"
        title="当前快照暂无待处理建议"
        text="本次运算未产生待处理建议；可切换「全部状态」查看已采纳或已驳回记录，或重新运算生成新快照建议。"
        action={
          <Button variant="secondary" size="sm" onClick={() => onFiltersChange({ ...filters, status: '' })}>
            查看全部状态
          </Button>
        }
      />
    );
  };

  return (
    <div className="mrp-page mrp-ai-suggestions">
      <PageHeader title="AI 建议" subtitle={AI_SUGGESTION_SUBTITLE} />

      {readOnly ? (
        <div className="mrp-mcp-edition-note" role="note" data-read-only="true">
          许可已到期或处于只读状态，当前只能查看：AI 建议与证据链可正常核对，采纳、写入参数、进入确认流程与驳回等操作已禁用；续期或重新激活许可后即可继续操作。
        </div>
      ) : null}

      <Card>
        <CardHeader title="建议清单" description={generationNote} />
        <CardContent>
          <div className="mrp-filter-bar">
            <FilterBar
              fields={[
                {
                  label: '优先级',
                  children: (
                    <Select
                      aria-label="优先级"
                      value={filters.priority}
                      options={[
                        { value: '', label: '全部优先级' },
                        ...(meta?.priorities ?? AI_SUGGESTION_PRIORITIES).map((p) => ({
                          value: p,
                          label: priorityLabels[p] ?? AI_SUGGESTION_PRIORITY_LABELS[p],
                        })),
                      ]}
                      onChange={(value) =>
                        onFiltersChange({ ...filters, priority: value as AiSuggestionFilters['priority'] })
                      }
                    />
                  ),
                },
                {
                  label: '采纳状态',
                  children: (
                    <Select
                      aria-label="采纳状态"
                      value={filters.status}
                      options={[
                        { value: '', label: '全部状态' },
                        ...(meta?.statuses ?? AI_SUGGESTION_STATUSES).map((s) => ({
                          value: s,
                          label: statusLabels[s] ?? AI_SUGGESTION_STATUS_LABELS[s],
                        })),
                      ]}
                      onChange={(value) =>
                        onFiltersChange({ ...filters, status: value as AiSuggestionFilters['status'] })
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
                      <span className="kfilter__label">建议类型</span>
                      <Select
                        aria-label="建议类型"
                        value={filters.type}
                        options={[
                          { value: '', label: '全部类型' },
                          ...(meta?.types ?? AI_SUGGESTION_TYPES).map((t) => ({
                            value: t,
                            label: typeLabels[t] ?? AI_SUGGESTION_TYPE_LABELS[t],
                          })),
                        ]}
                        onChange={(value) =>
                          onFiltersChange({ ...filters, type: value as AiSuggestionFilters['type'] })
                        }
                      />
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
            state={listState}
            emptyTitle="暂无 AI 建议"
            emptyText="当前没有 AI 建议。"
          >
            {(data) =>
              data.items.length === 0 ? (
                renderEmpty()
              ) : (
                <div className="mrp-table-stack">
                  <ClickableDataTable
                    title="AI 建议列表"
                    columns={SUGGESTION_COLUMNS}
                    rows={data.items.map(
                      (item): DataRow => ({
                        id: item.suggestionId,
                        priority: item.priorityLabel,
                        type: item.typeLabel,
                        material: `${item.materialCode} · ${item.materialName}`,
                        summary: suggestionSummary(item),
                        sourceDocNo: item.sourceDocNo || '—',
                        status: suggestionStatusText(item),
                        action: '查看',
                      }),
                    )}
                    tagTones={aiTagTonesFor(data.items)}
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
              )
            }
          </DataState>
        </CardContent>
      </Card>

      {actionMessage ? (
        <p role="status" className="mrp-action-message">
          {actionMessage}
        </p>
      ) : null}
      {detail === null ? <CreateFormError error={actionError} /> : null}

      <DetailDrawer
        open={detail !== null || detailLoading === true}
        width="wide"
        title={detail ? `${detail.materialCode} · ${detail.materialName}` : '建议详情'}
        subtitle={detail ? detail.typeLabel : undefined}
        onClose={onCloseDetail}
        footer={
          detail ? (
            <SuggestionActionFooter
              item={detail}
              permissions={permissions}
              hasPlanExecution={hasPlanExecution}
              readOnly={readOnly}
              busyAction={busyAction}
              onAction={onAction}
            />
          ) : undefined
        }
      >
        {detailLoading ? (
          <div style={{ display: 'grid', gap: 10 }} aria-busy="true">
            <Skeleton height={28} />
            <Skeleton height={120} />
          </div>
        ) : detail ? (
          <SuggestionDetailBody item={detail} timeZone={timeZone} latestParameterChange={latestParameterChange} />
        ) : null}
      </DetailDrawer>

      <SuggestionActionDialogs
        item={detail}
        dialog={dialog}
        reason={reason}
        busy={busyAction !== null}
        error={actionError}
        onReasonChange={onReasonChange}
        onCancel={onDialogCancel}
        onConfirm={onDialogConfirm}
      />
    </div>
  );
}

export { SUGGESTION_COLUMNS };
export type { SuggestionDialogKind };
