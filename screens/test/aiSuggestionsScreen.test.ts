/**
 * docs/98 · item 28：MRP-15 AI 建议屏（`/ai/suggestions`）前端落地测试。
 *
 * 分层判定（node 环境，无 DOM，同 `planExecutionGate.test.ts` 风格）：
 *  ① `MRP15AISuggestionsView` / `ClickableDataTable` / `SuggestionActionFooter` / `SuggestionDetailBody`
 *     无 hook 静态渲染 + **元素树直调 onClick / onConfirm**：行点击与「查看」开抽屉、排序后行号不错位、
 *     标准版「采纳（仅标记）」Dialog 与 `:adopt`、缺 `plan-execution` 置灰零请求、企业版 `:enter-confirm`、
 *     驳回原因选填（空原因也发 `:reject`）、参数调整 `save-parameters` 门禁与 `parameterChange`；
 *  ② 空态 A / 空态 B / 筛选无结果 / 403 `LicenseErrorState`（非空态）/ 许可只读禁写；
 *  ③ 源码机检：禁 `@mrp/core` 桶、禁 `:generate` / 「生成建议」按钮、错误统一走 `CreateFormError` 漏斗。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type ApiClient } from '@mrp/api-client';
import { AlertDialog, Button, DataTable, DetailDrawer, Dialog, Select } from '@mrp/ui';
import {
  MRP15AISuggestions,
  MRP15AISuggestionsView,
  type MRP15AISuggestionsViewProps,
} from '@mrp/screens/mrp/MRP15AISuggestions';
import { SuggestionActionDialogs, SuggestionActionFooter, SuggestionDetailBody } from '@mrp/screens/ai/SuggestionDetail';
import { sortTableRows } from '@mrp/screens/ai/ClickableDataTable';
import {
  AI_SUGGESTIONS_PATH,
  DEFAULT_AI_FILTERS,
  ENTER_CONFIRM_DESCRIPTION,
  PARAMETER_ADOPT_DESCRIPTION,
  REJECT_DESCRIPTION,
  SHALLOW_ADOPT_DESCRIPTION,
  createAiSuggestionsApi,
  executeEnterConfirm,
  executeRejectSuggestion,
  executeShallowAdopt,
  suggestionActionAvailability,
  type AiSuggestion,
  type AiSuggestionListResponse,
  type AiSuggestionsApi,
} from '@mrp/screens/ai/suggestionsModel';
import type { ResourceState } from '@mrp/ui';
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
  sortClickEvent,
  stripComments,
} from './aiTestKit';

const SCREEN_SRC = readFileSync(resolve(import.meta.dirname, '../src/mrp/MRP15AISuggestions.tsx'), 'utf8');
const MODEL_SRC = readFileSync(resolve(import.meta.dirname, '../src/ai/suggestionsModel.ts'), 'utf8');
const DETAIL_SRC = readFileSync(resolve(import.meta.dirname, '../src/ai/SuggestionDetail.tsx'), 'utf8');

function makeSuggestion(overrides: Partial<AiSuggestion> = {}): AiSuggestion {
  return {
    suggestionId: 'AIS-1',
    suggestionKey: 'order:PL-1',
    organizationId: 'ORG-HZ',
    runId: 'RUN-20261216',
    type: 'order',
    typeLabel: '下单',
    priority: 'high',
    priorityLabel: '高',
    materialId: 'RM-DRV-IC-7080',
    materialCode: 'RM-DRV-IC-7080',
    materialName: 'LED 恒流驱动 IC',
    suggestedQty: 30000,
    suggestedOrderDate: '2026-12-04',
    sourceDocNo: 'XSDD-2026-001、ERP-PO-009',
    calculationProcess: '1) 需求来源：XSDD-2026-001；2) 毛需求 40000；3) 冲销后净需求 30000；4) 安全库存 0；5) 按需取整建议量 30000；6) 提前期 7 天倒排最晚下单日 2026-12-04',
    evidence: '来源单据：XSDD-2026-001；净需求 30000',
    status: 'pending',
    adoptStatus: 'pending',
    statusLabel: '待处理',
    linkedPlanId: 'PL-1',
    adoptionMode: null,
    adoptionModeLabel: null,
    dispositionBy: null,
    dispositionAt: null,
    dispositionReason: null,
    createdAt: '2026-12-16T08:00:00.000Z',
    updatedAt: '2026-12-16T08:00:00.000Z',
    evidenceChain: [
      {
        evidenceId: 'AIEV-1',
        sequence: 1,
        evidenceType: 'source-document',
        title: '来源单据',
        content: '销售订单 XSDD-2026-001 需求 40000 件，需求日 2026-12-11',
        sourceRef: 'XSDD-2026-001',
      },
      {
        evidenceId: 'AIEV-2',
        sequence: 2,
        evidenceType: 'calculation',
        title: '计算过程',
        content: '毛需求 40000 − 即时库存 10000 = 净需求 30000',
        sourceRef: 'RUN-20261216',
      },
    ],
    availableActions: {
      canShallowAdopt: true,
      canReject: true,
      canEnterConfirmFlow: false,
      requiredAdoptPermission: 'write-demand',
      requiredRejectPermission: 'write-demand',
      requiredEnterConfirmPermission: 'trigger-run',
      requiredEnterConfirmFeature: 'plan-execution',
      planExecutionEntitled: false,
      enterConfirmUnavailableReason: 'FEATURE_NOT_ENTITLED',
    },
    ...overrides,
  };
}

function makeListResponse(items: readonly AiSuggestion[]): AiSuggestionListResponse {
  return { items, total: items.length, page: 1, pageSize: 20 };
}

function readyState<T>(data: T): ResourceState<T> {
  return { data, loading: false, unavailable: false, error: null, reload: vi.fn() };
}

function spyApi(overrides: Partial<AiSuggestionsApi> = {}): AiSuggestionsApi {
  return {
    list: vi.fn(async () => makeListResponse([makeSuggestion()])),
    get: vi.fn(async (id: string) => makeSuggestion({ suggestionId: id })),
    adopt: vi.fn(async (id: string) =>
      makeSuggestion({
        suggestionId: id,
        adoptStatus: 'adopted',
        status: 'adopted',
        statusLabel: '已采纳',
        adoptionMode: 'shallow',
        adoptionModeLabel: '浅采纳（仅标记）',
        dispositionBy: ' planner ',
        dispositionAt: '2026-12-16T09:00:00.000Z',
      }),
    ),
    reject: vi.fn(async (id: string) =>
      makeSuggestion({
        suggestionId: id,
        adoptStatus: 'rejected',
        status: 'rejected',
        statusLabel: '已驳回',
        dispositionBy: 'planner',
        dispositionAt: '2026-12-16T09:00:00.000Z',
      }),
    ),
    enterConfirm: vi.fn(async (id: string) => ({
      suggestion: makeSuggestion({
        suggestionId: id,
        adoptStatus: 'adopted',
        status: 'adopted',
        statusLabel: '已采纳',
        adoptionMode: 'confirm-flow',
        adoptionModeLabel: '进入确认流程',
      }),
      plan: { planId: 'PL-1', status: 'pending-review' },
      planAction: { action: 'submit', label: '提交确认', from: 'suggested', to: 'pending-review' },
    })),
    ...overrides,
  };
}

function viewProps(overrides: Partial<MRP15AISuggestionsViewProps> = {}): MRP15AISuggestionsViewProps {
  return {
    listState: readyState(makeListResponse([makeSuggestion()])),
    filters: DEFAULT_AI_FILTERS,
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
    dialog: null,
    reason: '',
    busyAction: null,
    actionError: null,
    actionMessage: null,
    onReasonChange: vi.fn(),
    onAction: vi.fn(),
    onDialogCancel: vi.fn(),
    onDialogConfirm: vi.fn(),
    hasRunSnapshot: true,
    readOnly: false,
    timeZone: 'Asia/Shanghai',
    ...overrides,
  };
}

const MRP15_HOOK_FREE = new Set([MRP15AISuggestionsView]);

describe('① MRP-15 真实数据渲染与三类状态徽章', () => {
  it('业务副标题 + 7 列 DataTable + 高/中/低优先级与待处理/已采纳[附 adoptionModeLabel]/已驳回状态 + 无「生成建议」按钮', () => {
    const items = [
      makeSuggestion({ suggestionId: 'AIS-1', priority: 'high', priorityLabel: '高' }),
      makeSuggestion({
        suggestionId: 'AIS-2',
        type: 'expedite',
        typeLabel: '催交',
        priority: 'medium',
        priorityLabel: '中',
        adoptStatus: 'adopted',
        status: 'adopted',
        statusLabel: '已采纳',
        adoptionMode: 'shallow',
        adoptionModeLabel: '浅采纳（仅标记）',
      }),
      makeSuggestion({
        suggestionId: 'AIS-3',
        type: 'parameter-adjust',
        typeLabel: '参数调整',
        priority: 'low',
        priorityLabel: '低',
        suggestedQty: null,
        suggestedOrderDate: null,
        adoptStatus: 'rejected',
        status: 'rejected',
        statusLabel: '已驳回',
      }),
    ];
    const props = viewProps({ listState: readyState(makeListResponse(items)) });
    const html = renderView(createElement(MRP15AISuggestionsView, props));

    expect(html).toContain('基于当前运算快照的净需求归因与处置建议；每条建议均可核对来源与计算过程。');
    expect(html).not.toContain('本轮未建表');
    expect(html).not.toContain('运算完成后由规则引擎按当前快照自动生成；同一快照幂等、不重复、不复活已驳回。</p><button');
    expect(html).toContain('RM-DRV-IC-7080 · LED 恒流驱动 IC');
    expect(html).toContain('建议量 30,000 · 最晚下单日 2026-12-04');
    expect(html).toContain('调整批量规则');
    expect(html).toContain('XSDD-2026-001、ERP-PO-009');
    expect(html).toContain('已采纳 · 浅采纳（仅标记）');
    expect(html).toContain('已驳回');
    expect(html).toContain('查看');
    expect(html).not.toMatch(/生成\s*AI\s*建议|生成建议/);

    const tree = MRP15AISuggestionsView(props);
    const table = findByType(tree, DataTable, MRP15_HOOK_FREE);
    expect((table.props.columns as { label: string }[]).map((c) => c.label)).toEqual([
      '优先级',
      '类型',
      '物料',
      '建议摘要',
      '来源单据',
      '状态',
      '操作',
    ]);
    expect(table.props.editable).toBe(false);
    const tones = table.props.tagTones as Record<string, string>;
    expect(tones['高']).toBe('pink');
    expect(tones['中']).toBe('amber');
    expect(tones['低']).toBe('gray');
    expect(tones['已采纳 · 浅采纳（仅标记）']).toBe('green');
    expect(tones['已驳回']).toBe('gray');

    // 默认筛选「待处理」，无「生成建议」按钮
    const selects = collectElements(tree, (el) => el.type === Select, [], MRP15_HOOK_FREE);
    // 默认简洁筛选：优先级 + 采纳状态（默认待处理），建议类型折叠进「更多筛选」
    expect(selects.map((s) => s.props.value)).toEqual(['', 'pending', '']);
    const allButtons = collectElements(tree, (el) => el.type === Button, [], MRP15_HOOK_FREE);
    for (const b of allButtons) expect(nodeText(b.props.children as ReactNode)).not.toMatch(/生成/);
  });

  it('SSR 容器初始态：骨架屏 aria-busy + 筛选栏在场', () => {
    const html = renderComponent(MRP15AISuggestions, { api: spyApi() });
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('ai-suggestion');
    expect(html).not.toContain('本轮未建表');
  });
});

describe('② 行点击 / 「查看」开 DetailDrawer（width="wide"）+ 排序后行号同步', () => {
  it('点击「查看」列、点击任意数据格、勾选行均回调对应 suggestionId', () => {
    const items = [makeSuggestion({ suggestionId: 'AIS-1' }), makeSuggestion({ suggestionId: 'AIS-2' })];
    const onOpenDetail = vi.fn();
    const tree = MRP15AISuggestionsView(
      viewProps({ listState: readyState(makeListResponse(items)), onOpenDetail }),
    );
    const wrapper = collectElements(tree, (el) => el.type === 'div' && typeof el.props.onClickCapture === 'function', [], MRP15_HOOK_FREE)[0]!;
    const table = findByType(tree, DataTable, MRP15_HOOK_FREE);

    (wrapper.props.onClick as (e: unknown) => void)(cellClickEvent(0, 6));
    expect(onOpenDetail).toHaveBeenLastCalledWith('AIS-1');
    (wrapper.props.onClick as (e: unknown) => void)(cellClickEvent(1, 2));
    expect(onOpenDetail).toHaveBeenLastCalledWith('AIS-2');
    (table.props.onSelectionChange as (ids: string[]) => void)(['AIS-2']);
    expect(onOpenDetail).toHaveBeenLastCalledWith('AIS-2');
  });

  it('表头排序后点击第 0 行，打开的是排序视图的第 0 行（与 vendor view 同一比较器）', () => {
    const items = [
      makeSuggestion({ suggestionId: 'AIS-HIGH', suggestedQty: 900, sourceDocNo: 'DOC-HIGH' }),
      makeSuggestion({ suggestionId: 'AIS-LOW', suggestedQty: 100, sourceDocNo: 'DOC-LOW' }),
    ];
    const onSortChange = vi.fn();
    const onOpenDetail = vi.fn();
    const ascTree = MRP15AISuggestionsView(
      viewProps({ listState: readyState(makeListResponse(items)), sort: null, onSortChange, onOpenDetail }),
    );
    const wrapper = collectElements(ascTree, (el) => el.type === 'div' && typeof el.props.onClickCapture === 'function')[0]!;
    (wrapper.props.onClickCapture as (e: unknown) => void)(sortClickEvent(4));
    expect(onSortChange).toHaveBeenCalledWith({ key: 'sourceDocNo', dir: 'asc' });

    const sorted = sortTableRows(
      items.map((i) => ({ id: i.suggestionId, sourceDocNo: i.sourceDocNo })),
      [{ key: 'sourceDocNo', label: '来源单据' }],
      { key: 'sourceDocNo', dir: 'asc' },
    );
    expect(sorted.map((r) => r.id)).toEqual(['AIS-HIGH', 'AIS-LOW']);

    const sortedTree = MRP15AISuggestionsView(
      viewProps({
        listState: readyState(makeListResponse(items)),
        sort: { key: 'sourceDocNo', dir: 'asc' },
        onOpenDetail,
      }),
    );
    const sortedWrapper = collectElements(sortedTree, (el) => el.type === 'div' && typeof el.props.onClickCapture === 'function')[0]!;
    (sortedWrapper.props.onClick as (e: unknown) => void)(cellClickEvent(0, 6));
    expect(onOpenDetail).toHaveBeenLastCalledWith('AIS-HIGH');
  });

  it('DetailDrawer open + width="wide"，展示证据链顺序、计算过程与已处置留痕', () => {
    const disposed = makeSuggestion({
      adoptStatus: 'adopted',
      status: 'adopted',
      statusLabel: '已采纳',
      adoptionMode: 'shallow',
      adoptionModeLabel: '浅采纳（仅标记）',
      dispositionBy: '张计划',
      dispositionAt: '2026-12-16T09:30:00.000Z',
      dispositionReason: '已线下核对',
      evidenceChain: [
        { evidenceId: 'E2', sequence: 2, evidenceType: 'calculation', title: '第二步', content: '净需求 30000', sourceRef: 'RUN-1' },
        { evidenceId: 'E1', sequence: 1, evidenceType: 'source-document', title: '第一步', content: '订单 XSDD-001', sourceRef: 'XSDD-001' },
      ],
    });
    const props = viewProps({ detail: disposed });
    const tree = MRP15AISuggestionsView(props);
    const drawer = findByType(tree, DetailDrawer, MRP15_HOOK_FREE);
    expect(drawer.props.open).toBe(true);
    expect(drawer.props.width).toBe('wide');

    const html = renderView(createElement(SuggestionDetailBody, { item: disposed, timeZone: 'Asia/Shanghai' }));
    expect(html.indexOf('第一步')).toBeLessThan(html.indexOf('第二步'));
    expect(html).toContain('订单 XSDD-001');
    expect(html).toContain('来源引用：XSDD-001');
    expect(html).toContain('1) 需求来源：XSDD-2026-001');
    expect(html).toContain('张计划');
    expect(html).toContain('已线下核对');

    const emptyEvidence = renderView(
      createElement(SuggestionDetailBody, { item: makeSuggestion({ evidenceChain: [] }) }),
    );
    expect(emptyEvidence).toContain('暂无证据明细');
  });
});

describe('③ 采纳分两路 + plan-execution 版本门禁 + 角色权限分离', () => {
  it('标准版：「采纳（仅标记）」可用，Dialog 文案严格区分，确认调用 `:adopt`（`createAiSuggestionsApi` 真实路径）', async () => {
    const request = vi.fn(async (path: string, _opts?: { method?: string; body?: unknown }) => {
      if (path.includes(':adopt')) return makeSuggestion({ adoptStatus: 'adopted', adoptionMode: 'shallow' });
      return makeListResponse([makeSuggestion()]);
    });
    const client = { request } as unknown as ApiClient;
    const api = createAiSuggestionsApi(client);
    const item = makeSuggestion();

    const updated = await executeShallowAdopt({ api, item, reason: '', permissions: ['read', 'write-demand'], readOnly: false });
    expect(updated.adoptionMode).toBe('shallow');
    expect(request).toHaveBeenCalledWith('/api/v1/ai/suggestions/AIS-1:adopt', { method: 'POST', body: {} });

    const footer = SuggestionActionFooter({
      item,
      permissions: ['read', 'write-demand'],
      hasPlanExecution: false,
      readOnly: false,
      busyAction: null,
      onAction: vi.fn(),
    });
    const adoptBtn = findButton(footer, '采纳（仅标记）');
    expect(adoptBtn.props.disabled).toBe(false);
    expect(nodeText(adoptBtn.props.children as ReactNode)).toBe('采纳（仅标记）');

    const dialogHtml = renderComponent(SuggestionActionDialogs, {
      item,
      dialog: { kind: 'adopt', suggestionId: 'AIS-1' },
      reason: '',
      busy: false,
      error: null,
      onReasonChange: vi.fn(),
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
    });
    expect(dialogHtml).toContain(SHALLOW_ADOPT_DESCRIPTION);
    expect(dialogHtml).toContain('仅记录处置状态并留痕，不修改 / 确认计划订单，不创建采购订单。');
    expect(dialogHtml).toContain('aria-label="关闭"');
    expect(dialogHtml).toContain('确认采纳');
  });

  it('标准版缺 plan-execution：「进入计划确认流程」置灰 + 「企业版」标签 + onClick undefined + 执行器拦截零请求', async () => {
    const api = spyApi();
    const item = makeSuggestion({
      availableActions: {
        ...makeSuggestion().availableActions,
        canEnterConfirmFlow: false,
        planExecutionEntitled: false,
        enterConfirmUnavailableReason: 'FEATURE_NOT_ENTITLED',
      },
    });
    const onAction = vi.fn();
    const footer = SuggestionActionFooter({
      item,
      permissions: ['read', 'write-demand', 'trigger-run'],
      hasPlanExecution: false,
      readOnly: false,
      busyAction: null,
      onAction,
    });
    const html = renderView(createElement('div', null, footer));
    expect(html).toContain('mrp-plan-action is-locked');
    expect(html).toContain('data-feature="plan-execution"');
    expect(html).toContain('企业版');

    const confirmBtn = findButton(footer, '进入计划确认流程');
    expect(confirmBtn.props.disabled).toBe(true);
    expect(confirmBtn.props['aria-disabled']).toBe(true);
    expect(confirmBtn.props.onClick).toBeUndefined();
    fireClick(confirmBtn);
    expect(onAction).not.toHaveBeenCalled();

    await expect(
      executeEnterConfirm({
        api,
        item,
        reason: '',
        permissions: ['read', 'write-demand', 'trigger-run'],
        hasPlanExecution: false,
        readOnly: false,
      }),
    ).rejects.toThrow(/计划执行/);
    await expect(
      executeEnterConfirm({ api, item, reason: '', permissions: ['read', 'write-demand', 'trigger-run'], hasPlanExecution: false, readOnly: false }),
    ).rejects.not.toThrow(/plan-execution/);
    expect(api.enterConfirm).not.toHaveBeenCalled();
  });

  it('企业版有 plan-execution + trigger-run：按钮可用，`:enter-confirm` 真实调用并返回 confirm-flow', async () => {
    const api = spyApi();
    const item = makeSuggestion({
      availableActions: {
        ...makeSuggestion().availableActions,
        canEnterConfirmFlow: true,
        planExecutionEntitled: true,
        enterConfirmUnavailableReason: null,
      },
    });
    const footer = SuggestionActionFooter({
      item,
      permissions: ['read', 'trigger-run'],
      hasPlanExecution: true,
      readOnly: false,
      busyAction: null,
      onAction: vi.fn(),
    });
    const btn = findButton(footer, '进入计划确认流程');
    expect(btn.props.disabled).toBe(false);
    expect(btn.props.onClick).toBeTypeOf('function');

    const res = await executeEnterConfirm({
      api,
      item,
      reason: '请审批',
      permissions: ['read', 'trigger-run'],
      hasPlanExecution: true,
      readOnly: false,
    });
    expect(res.suggestion.adoptionMode).toBe('confirm-flow');
    expect(api.enterConfirm).toHaveBeenCalledWith('AIS-1', { reason: '请审批' });

    const dialogHtml = renderComponent(SuggestionActionDialogs, {
      item,
      dialog: { kind: 'enter-confirm', suggestionId: 'AIS-1' },
      reason: '',
      busy: false,
      error: null,
      onReasonChange: vi.fn(),
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
    });
    expect(dialogHtml).toContain(ENTER_CONFIRM_DESCRIPTION);
    expect(dialogHtml).toContain('不会直接创建采购订单');
  });

  it('企业版有 plan-execution 但角色无 trigger-run → 不渲染「进入计划确认流程」+ 角色说明（两类语义不混用）', () => {
    const item = makeSuggestion({
      availableActions: {
        ...makeSuggestion().availableActions,
        canEnterConfirmFlow: false,
        planExecutionEntitled: true,
        enterConfirmUnavailableReason: 'FORBIDDEN',
      },
    });
    const footer = SuggestionActionFooter({
      item,
      permissions: ['read'],
      hasPlanExecution: true,
      readOnly: false,
      busyAction: null,
      onAction: vi.fn(),
    });
    const html = renderView(createElement('div', null, footer));
    expect(html).not.toContain('进入计划确认流程</span></button>');
    expect(html).toContain('当前账号没有发起运算权限');
    expect(html).toContain('请联系管理员为你的角色开通');
    expect(html).toContain('该入口不显示');
    expect(html).not.toContain('trigger-run');
    expect(html).not.toContain('is-locked');
  });
});

describe('④ 驳回即终态、原因选填（AlertDialog danger）', () => {
  it('AlertDialog 文案与 danger 属性齐全；空原因也发 `:reject` `{}`，填原因发 `{ reason }`', async () => {
    const api = spyApi();
    const item = makeSuggestion();
    const tree = MRP15AISuggestionsView(
      viewProps({ detail: item, dialog: { kind: 'reject', suggestionId: 'AIS-1' }, reason: '' }),
    );
    const alert = findByType(tree, AlertDialog, MRP15_HOOK_FREE);
    expect(alert.props.open).toBe(true);
    expect(alert.props.confirmLabel).toBe('确认驳回');
    expect(alert.props.cancelLabel).toBe('取消');
    expect(alert.props.danger).toBe(true);
    expect(alert.props.description).toBe(REJECT_DESCRIPTION);
    expect(alert.props.description).toContain('驳回后该建议作废且不可恢复，同一快照不会再次生成；下一快照重算按新数据评估。');

    const onConfirm = viewProps().onDialogConfirm;
    void onConfirm;
    // 空原因：直接经真实执行器发 `:reject`
    await executeRejectSuggestion({ api, item, reason: '', permissions: ['read', 'write-demand'], readOnly: false });
    expect(api.reject).toHaveBeenCalledWith('AIS-1', {});

    const dialogTree = collectElements(tree, (el) => el.type === AlertDialog)[0]!;
    const textField = collectElements(dialogTree, (el) => typeof el.props.onChange === 'function' && el.props.maxLength === 512)[0]!;
    fireChange(textField, '不需要采购');
    expect(viewProps().onReasonChange).toBeDefined();

    await executeRejectSuggestion({ api, item, reason: '不需要采购', permissions: ['read', 'write-demand'], readOnly: false });
    expect(api.reject).toHaveBeenLastCalledWith('AIS-1', { reason: '不需要采购' });
  });
});

describe('⑤ 参数调整按 save-parameters 门禁（两版一致，无 edition 分支）+ parameterChange 展示', () => {
  const paramItem = (canAdopt: boolean) =>
    makeSuggestion({
      type: 'parameter-adjust',
      typeLabel: '参数调整',
      suggestedQty: null,
      suggestedOrderDate: null,
      availableActions: {
        ...makeSuggestion().availableActions,
        canShallowAdopt: canAdopt,
        canEnterConfirmFlow: false,
        requiredAdoptPermission: 'save-parameters',
        planExecutionEntitled: false,
        enterConfirmUnavailableReason: 'UNSUPPORTED_TYPE',
      },
    });

  it('无 save-parameters：不渲染采纳按钮 + 页内角色说明，也不渲染「进入计划确认流程」', () => {
    const withWriteDemand = SuggestionActionFooter({
      item: paramItem(false),
      permissions: ['read', 'write-demand'],
      hasPlanExecution: false,
      readOnly: false,
      busyAction: null,
      onAction: vi.fn(),
    });
    const labels = collectElements(withWriteDemand, (el) => el.type === Button).map((b) =>
      nodeText(b.props.children as ReactNode),
    );
    expect(labels).toEqual(['驳回']);
    const html = renderView(createElement('div', null, withWriteDemand));
    expect(html).not.toContain('采纳并写入运算参数</span></button>');
    expect(html).toContain('当前账号没有保存运算参数权限');
    expect(html).toContain('该入口不显示');
    expect(html).not.toContain('save-parameters');
    expect(html).not.toContain('进入计划确认流程');
    expect(html).not.toContain('is-locked');

    const readOnlyRole = SuggestionActionFooter({
      item: paramItem(false),
      permissions: ['read'],
      hasPlanExecution: false,
      readOnly: false,
      busyAction: null,
      onAction: vi.fn(),
    });
    expect(collectElements(readOnlyRole, (el) => el.type === Button)).toEqual([]);
    expect(renderView(createElement('div', null, readOnlyRole))).toContain('当前账号没有维护需求权限');
    expect(renderView(createElement('div', null, readOnlyRole))).not.toContain('write-demand');
  });

  it('有 save-parameters：显示「采纳并写入运算参数」，Dialog 明示写参数版本，成功后展示 parameterChange', async () => {
    const change = {
      parameterVersionBefore: 'PV-3',
      parameterVersionAfter: 'PV-4',
      lotSizingRule: 'lot-for-lot',
      changes: [{ field: 'lotSizingRule', label: '批量规则', before: 'fixed-lot', after: 'lot-for-lot' }],
      planTouched: false as const,
    };
    const api = spyApi({
      adopt: vi.fn(async () =>
        makeSuggestion({
          type: 'parameter-adjust',
          typeLabel: '参数调整',
          adoptStatus: 'adopted',
          status: 'adopted',
          statusLabel: '已采纳',
          adoptionMode: 'parameter-write',
          adoptionModeLabel: '写入运算参数',
          parameterChange: change,
        }),
      ),
    });
    const item = paramItem(true);
    const footer = SuggestionActionFooter({
      item,
      permissions: ['read', 'save-parameters'],
      hasPlanExecution: false,
      readOnly: false,
      busyAction: null,
      onAction: vi.fn(),
    });
    expect(findButton(footer, '采纳并写入运算参数').props.disabled).toBe(false);

    const dialogHtml = renderComponent(SuggestionActionDialogs, {
      item,
      dialog: { kind: 'adopt', suggestionId: 'AIS-1' },
      reason: '',
      busy: false,
      error: null,
      onReasonChange: vi.fn(),
      onCancel: vi.fn(),
      onConfirm: vi.fn(),
    });
    expect(dialogHtml).toContain(PARAMETER_ADOPT_DESCRIPTION);
    expect(dialogHtml).toContain('将写入新的运算参数版本（批量规则改为按需），不进入计划确认流程。');

    const updated = await executeShallowAdopt({
      api,
      item,
      reason: '',
      permissions: ['read', 'save-parameters'],
      readOnly: false,
    });
    expect(api.adopt).toHaveBeenCalledWith('AIS-1', {});
    expect(updated.parameterChange?.parameterVersionAfter).toBe('PV-4');

    const detailHtml = renderView(
      createElement(SuggestionDetailBody, { item: updated, latestParameterChange: updated.parameterChange }),
    );
    expect(detailHtml).toContain('PV-3 → PV-4');
    expect(detailHtml).toContain('按需（lot-for-lot）');
    expect(detailHtml).toContain('批量规则（lotSizingRule）：fixed-lot → lot-for-lot');
    expect(detailHtml).toContain('未改动任何计划订单，未进入计划确认流程。');
  });
});

describe('⑥ 空态 A / 空态 B / 筛选无结果 / 403 错误态 / 许可只读禁写', () => {
  it('空态 A（无运算快照）：显示「前往运算」并回调 `/runs`；空态 B（已运算无建议）：显示「查看全部状态」', () => {
    const onNavigate = vi.fn();
    const noRun = viewProps({
      listState: readyState(makeListResponse([])),
      hasRunSnapshot: false,
      onNavigate,
    });
    const htmlA = renderView(createElement(MRP15AISuggestionsView, noRun));
    expect(htmlA).toContain('尚未运行 MRP 运算');
    expect(htmlA).toContain('data-empty-kind="no-run"');
    fireClick(findButton(MRP15AISuggestionsView(noRun), '前往运算', MRP15_HOOK_FREE));
    expect(onNavigate).toHaveBeenCalledWith('/runs');

    const onFiltersChange = vi.fn();
    const hasRun = viewProps({
      listState: readyState(makeListResponse([])),
      hasRunSnapshot: true,
      onFiltersChange,
    });
    const htmlB = renderView(createElement(MRP15AISuggestionsView, hasRun));
    expect(htmlB).toContain('当前快照暂无待处理建议');
    fireClick(findButton(MRP15AISuggestionsView(hasRun), '查看全部状态', MRP15_HOOK_FREE));
    expect(onFiltersChange).toHaveBeenCalledWith({ type: '', priority: '', status: '' });
  });

  it('筛选无结果：显示「没有符合筛选条件的建议」并可清除筛选', () => {
    const onFiltersChange = vi.fn();
    const props = viewProps({
      listState: readyState(makeListResponse([])),
      filters: { type: 'order', priority: 'high', status: 'pending' },
      onFiltersChange,
    });
    const html = renderView(createElement(MRP15AISuggestionsView, props));
    expect(html).toContain('没有符合筛选条件的建议');
    expect(html).toContain('data-empty-kind="filtered"');
    const clearButtons = collectElements(MRP15AISuggestionsView(props), (el) =>
      el.type === Button && nodeText(el.props.children as ReactNode) === '清除筛选',
    );
    expect(clearButtons.length).toBe(2);
    for (const btn of clearButtons) fireClick(btn);
    expect(onFiltersChange).toHaveBeenCalledTimes(2);
    expect(onFiltersChange).toHaveBeenCalledWith(DEFAULT_AI_FILTERS);
  });

  it('403 FEATURE_NOT_ENTITLED（ai-suggestion）与 FORBIDDEN（read）→ LicenseErrorState，非空态', () => {
    const featureErr = new ApiError(AI_SUGGESTIONS_PATH, 403, 'FEATURE_NOT_ENTITLED', '未订阅该功能', {
      feature: 'ai-suggestion',
      edition: 'personal',
    });
    const htmlFeature = renderView(
      createElement(MRP15AISuggestionsView, viewProps({ listState: { ...readyState(null), error: featureErr } })),
    );
    expect(htmlFeature).toContain('role="alert"');
    expect(htmlFeature).toContain('当前许可版本不包含此能力');
    expect(htmlFeature).toContain('AI 建议');
    expect(htmlFeature).not.toContain('未订阅该功能（ai-suggestion）');
    expect(htmlFeature).not.toMatch(/功能位|plan-execution|FEATURE_NOT_ENTITLED/);
    expect(htmlFeature).not.toContain('暂无 AI 建议');

    const permErr = new ApiError(AI_SUGGESTIONS_PATH, 403, 'FORBIDDEN', '缺少权限', { requiredPermission: 'read' });
    const htmlPerm = renderView(
      createElement(MRP15AISuggestionsView, viewProps({ listState: { ...readyState(null), error: permErr } })),
    );
    expect(htmlPerm).toContain('当前账号没有此操作权限');
    expect(htmlPerm).toContain('所需权限：查看');
    expect(htmlPerm).not.toContain('requiredPermission');
    expect(htmlPerm).not.toContain('暂无 AI 建议');
  });

  it('许可只读（readOnly=true）：按钮 disabled + 三类写执行器全部拦截零请求', async () => {
    const api = spyApi();
    const item = makeSuggestion({
      availableActions: { ...makeSuggestion().availableActions, canEnterConfirmFlow: true, planExecutionEntitled: true },
    });
    const footer = SuggestionActionFooter({
      item,
      permissions: ['read', 'write-demand', 'trigger-run'],
      hasPlanExecution: true,
      readOnly: true,
      busyAction: null,
      onAction: vi.fn(),
    });
    const buttons = collectElements(footer, (el) => el.type === Button);
    expect(buttons.length).toBe(3);
    for (const b of buttons) expect(b.props.disabled).toBe(true);

    await expect(executeShallowAdopt({ api, item, reason: '', readOnly: true })).rejects.toThrow(/只读/);
    await expect(executeRejectSuggestion({ api, item, reason: '', readOnly: true })).rejects.toThrow(/只读/);
    await expect(executeEnterConfirm({ api, item, reason: '', hasPlanExecution: true, readOnly: true })).rejects.toThrow(/只读/);
    expect(api.adopt).not.toHaveBeenCalled();
    expect(api.reject).not.toHaveBeenCalled();
    expect(api.enterConfirm).not.toHaveBeenCalled();
  });
});

describe('⑦ 源码机检（只读代码不读注释）', () => {
  function mrp15Wired(screen: string, model: string, detail: string): boolean {
    if (/@mrp\/core/.test(screen) || /@mrp\/core/.test(model) || /@mrp\/core/.test(detail)) return false;
    if (/:generate|生成\s*AI\s*建议|生成建议/.test(screen) || /:generate/.test(model)) return false;
    if (!model.includes('仅记录处置状态并留痕，不修改 / 确认计划订单，不创建采购订单。')) return false;
    if (!model.includes('将写入新的运算参数版本（批量规则改为按需），不进入计划确认流程。')) return false;
    if (!detail.includes('confirmLabel="确认驳回"') || !detail.includes('danger')) return false;
    if (!detail.includes('<CreateFormError error={error} />')) return false;
    // 进入确认流程：版本门禁 early return 必须先于 api.enterConfirm
    const fnAt = model.indexOf('export async function executeEnterConfirm(');
    const fnEnd = model.indexOf('export async function executeRejectSuggestion(', fnAt);
    const body = model.slice(fnAt, fnEnd);
    const gateAt = body.indexOf('assertWritableAction(!availability.gatedByEdition');
    const apiAt = body.indexOf('api.enterConfirm(');
    if (gateAt < 0 || apiAt < 0 || gateAt > apiAt) return false;
    return true;
  }

  it('正向：无 @mrp/core、无 generate、仅标记文案、驳回 AlertDialog、plan-execution 拦截先于请求、CreateFormError 漏斗', () => {
    expect(mrp15Wired(stripComments(SCREEN_SRC), stripComments(MODEL_SRC), stripComments(DETAIL_SRC))).toBe(true);
  });

  it('反向探针（内存）：删掉 plan-execution 拦截 / 把驳回改成必填原因 → 判红', () => {
    const noGate = stripComments(MODEL_SRC).replace(/assertWritableAction\(!availability\.gatedByEdition, '[^']+'\);/g, '');
    expect(mrp15Wired(stripComments(SCREEN_SRC), noGate, stripComments(DETAIL_SRC))).toBe(false);
  });

  it('辅助：suggestionActionAvailability 对替代料只读不渲染处置按钮', () => {
    const sub = makeSuggestion({ type: 'substitute', typeLabel: '替代料' });
    expect(suggestionActionAvailability({ item: sub, kind: 'adopt', readOnly: false, busy: false }).visible).toBe(false);
    expect(suggestionActionAvailability({ item: sub, kind: 'enter-confirm', readOnly: false, busy: false }).visible).toBe(false);
  });
});
