/**
 * item 40 · AI 原生 R1 前端第一批：模型纯函数 + 已安装 affectUI 组件 SSR + 壳/入口/会话视图 SSR 测试。
 * 无 jsdom、无真实服务；不接触 5089 / 4318 / .dev-data。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AGENT_SUGGESTIONS,
  AGENT_SUGGESTION_INTENTS,
  AgentConversationView,
  AgentEntryView,
  AgentSessionPanel,
  AgentOverviewCards,
  AgentWorkspace,
  ApprovalCard,
  AIAnswer,
  ChatComposer,
  CitedAnswer,
  MessageActions,
  PermissionRequest,
  PromptLibrary,
  ThinkingLoader,
  ThinkingState,
  ToolCallCard,
  ToolCallGroup,
  agentRoleLabel,
  answerParagraphs,
  applyAborted,
  beginSend,
  createConversationFromDetail,
  createEmptyConversation,
  deriveAssistantNotice,
  deriveContextSummary,
  deriveSessionListDisplay,
  failStream,
  finalizeStream,
  formatSessionTitle,
  isConversationBusy,
  pendingApprovalOf,
  pickLatestCompletedRun,
  reduceAgentSseEvent,
  sourceDisplayText,
  sourceTypeLabel,
  summarizeQuestionAsTitle,
  summarizeApprovalQueue,
  buildSessionActivity,
  buildMonthRunSummary,
  pickRecentSessions,
  prefillFromSuggestion,
  applyComposerText,
  activityLevelOf,
  relativeTimeText,
  type AgentConversationState,
} from '@mrp/screens';
import type { AgentSessionDetail, AgentSseEvent, PlanIssue, RunTask } from '@mrp/api-client';
import { setSessionToken } from '@mrp/api-client';
import { MrpShell } from '@mrp/ui-shell';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';

const REPO = resolve(import.meta.dirname, '../..');

function sse(event: string, data: unknown, valid = true): AgentSseEvent {
  return { event, data: (data ?? null) as Record<string, unknown> | null, raw: JSON.stringify(data), valid };
}

const RUN_OLD: RunTask = {
  runId: 'RUN-OLD-0001',
  orgId: 'ORG-1',
  snapshotNo: 1,
  snapshotDate: '2026-12-10',
  inputHash: 'h1',
  algorithmVersion: '1',
  parameterVersion: 'p1',
  stage: 'completed',
  progress: 100,
  errorMessage: null,
  inputContainsSampleData: false,
  startedAt: '2026-12-10T01:00:00.000Z',
  endedAt: '2026-12-10T01:02:00.000Z',
};

const RUN_NEW: RunTask = {
  ...RUN_OLD,
  runId: 'RUN-NEW-0002',
  snapshotNo: 2,
  snapshotDate: '2026-12-17',
  startedAt: '2026-12-17T01:00:00.000Z',
  endedAt: '2026-12-17T01:05:00.000Z',
  inputContainsSampleData: true,
};

const RUNNING: RunTask = {
  ...RUN_NEW,
  runId: 'RUN-RUNNING-0003',
  stage: 'offset',
  endedAt: null,
  startedAt: '2026-12-17T02:00:00.000Z',
};

function baseContext(overrides: Partial<Parameters<typeof deriveContextSummary>[0]> = {}) {
  return deriveContextSummary({
    orgName: '杭州演示账套',
    orgId: 'ORG-1',
    timeZone: 'Asia/Shanghai',
    runsPhase: 'ready',
    runs: [RUN_OLD, RUN_NEW, RUNNING],
    issuesPhase: 'ready',
    issues: [{ issueId: 'ISS-1' } as PlanIssue],
    ...overrides,
  });
}

/* ───────────── 建议问题映射 ───────────── */

describe('建议问题 4 个且真实映射确定性意图', () => {
  it('恰好 4 个、意图映射到后端白名单（缺料影响交期 / 某料为什么缺料 / 重新运算 / 导出缺料清单）', () => {
    expect(AGENT_SUGGESTIONS).toHaveLength(4);
    expect(AGENT_SUGGESTION_INTENTS).toEqual([
      'shortage_impact',
      'material_shortage_reason',
      'rerun_changes',
      'export_shortage_list',
    ]);
    expect(new Set(AGENT_SUGGESTION_INTENTS).size).toBe(4);
    for (const s of AGENT_SUGGESTIONS) {
      expect(s.prompt.trim().length).toBeGreaterThan(0);
      expect(s.title.trim().length).toBeGreaterThan(0);
      expect(s.description.trim().length).toBeGreaterThan(0);
    }
    // 文案业务化：不出现原始意图键/权限键/功能位/内部字段名
    const copy = AGENT_SUGGESTIONS.map((s) => `${s.title} ${s.description} ${s.prompt}`).join(' ');
    expect(copy).not.toMatch(/shortage_impact|material_shortage_reason|rerun_changes|export_shortage_list|trigger-run|plan-execution|功能位|权限位|runId|orgId/);
  });
});

/* ───────────── 标题与来源 ───────────── */

describe('会话标题与来源展示', () => {
  it('无标题 / 内部编号 → 默认业务名「新会话」；长标题截断', () => {
    expect(formatSessionTitle('')).toBe('新会话');
    expect(formatSessionTitle('   ')).toBe('新会话');
    expect(formatSessionTitle('AGSESS-123456')).toBe('新会话');
    expect(formatSessionTitle('本周哪些料会影响交期？')).toBe('本周哪些料会影响交期？');
    expect(formatSessionTitle('一'.repeat(60))).toContain('…');
    expect(formatSessionTitle('一'.repeat(60)).length).toBeLessThanOrEqual(40);
  });

  it('首问摘要作为标题：去换行、上限 30 字', () => {
    expect(summarizeQuestionAsTitle('  本周\n哪些料  ')).toBe('本周 哪些料');
    expect(summarizeQuestionAsTitle('')).toBe('新会话');
    expect(summarizeQuestionAsTitle('问'.repeat(50))).toContain('…');
    expect(summarizeQuestionAsTitle('问'.repeat(50)).length).toBeLessThanOrEqual(30);
  });

  it('来源展示优先业务标签，未知类型给「来源」', () => {
    expect(sourceTypeLabel('material')).toBe('物料档案');
    expect(sourceTypeLabel('unknown-type')).toBe('来源');
    expect(sourceDisplayText({ type: 'run', ref: 'RUN-1', label: '运算 RUN-1（快照日 2026-12-17）' })).toBe(
      '运算 RUN-1（快照日 2026-12-17）',
    );
    expect(sourceDisplayText({ type: 'planOrder', ref: 'PL-1', label: '' })).toBe('计划行 PL-1');
  });
});

/* ───────────── SSE 事件归约 / 基础转录状态机 ───────────── */

describe('SSE 事件归约状态机（基础转录）', () => {
  function runStream(events: AgentSseEvent[]): AgentConversationState {
    let state = beginSend(createEmptyConversation(), '本周哪些料会影响交期？', 'shortage_impact');
    for (const event of events) state = reduceAgentSseEvent(state, event);
    return state;
  }

  it('thinking → tool_call → tool_result → answer_delta* → approval_request → done', () => {
    let state = runStream([
      sse('thinking', { message: '正在理解你的问题', step: 'understand' }),
      sse('tool_call', { toolCallId: 'T1', toolName: 'query_kitting', label: '查询齐套', kind: 'read', summary: '查询齐套', status: 'success' }),
      sse('tool_result', { toolCallId: 'T1', ok: true, status: 'success', summary: '2 条缺口', durationMs: 12 }),
      sse('answer_delta', { delta: '结论：' }),
      sse('answer_delta', { text: '有 2 颗料影响交期。' }),
      sse('approval_request', {
        approvalId: 'AGAP-1',
        action: 'trigger_run',
        actionLabel: '重新运算',
        title: '重新运算并对比变化',
        status: 'pending',
      }),
    ]);
    expect(state.phase).toBe('streaming');
    expect(isConversationBusy(state)).toBe(true);
    expect(state.thinking?.message).toBe('正在理解你的问题');
    expect(state.toolCalls).toHaveLength(1);
    expect(state.toolCalls[0]?.toolName).toBe('query_kitting');
    expect(state.toolCalls[0]?.resultSummary).toBe('2 条缺口');
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0]?.role).toBe('user');
    expect(state.messages[1]?.content).toBe('结论：有 2 颗料影响交期。');
    expect(state.approvals).toHaveLength(1);
    expect(pendingApprovalOf(state)?.actionLabel).toBe('重新运算');
    expect(state.messages[1]?.approvalPending).toBe(true);

    state = reduceAgentSseEvent(
      state,
      sse('done', {
        sessionId: 'S1',
        messageId: 'M2',
        status: 'completed',
        intent: 'shortage_impact',
        approvalId: 'AGAP-1',
        sources: [{ type: 'material', ref: 'RM-LED-3030', label: '物料 RM-LED-3030' }],
      }),
    );
    expect(state.phase).toBe('completed');
    expect(isConversationBusy(state)).toBe(false);
    expect(state.thinking).toBeNull();
    expect(state.messages[1]?.status).toBe('completed');
    expect(state.messages[1]?.sources).toEqual([{ type: 'material', ref: 'RM-LED-3030', label: '物料 RM-LED-3030' }]);
    expect(state.errorMessage).toBeNull();
  });

  it('error 事件：phase=error、保留业务化错误文案、最后助手消息 status=error；可重试（lastQuestion 保留）', () => {
    let state = beginSend(createEmptyConversation(), '重新运算', 'rerun_changes');
    state = reduceAgentSseEvent(state, sse('error', { message: '处理超时，请稍后重试。' }));
    expect(state.phase).toBe('error');
    expect(state.errorMessage).toBe('处理超时，请稍后重试。');
    expect(state.messages[1]?.status).toBe('error');
    expect(state.messages[1]?.content).toBe('处理超时，请稍后重试。');
    expect(state.lastQuestion).toBe('重新运算');
    expect(state.lastIntent).toBe('rerun_changes');
    // 收口幂等，不重复覆盖已写入的错误
    const finalized = finalizeStream(state, { status: 'error', errorMessage: '另一条' });
    expect(finalized.errorMessage).toBe('处理超时，请稍后重试。');
  });

  it('异常 JSON 事件不崩溃：累计 malformedEvents，不影响后续合法事件', () => {
    let state = beginSend(createEmptyConversation(), '问题');
    state = reduceAgentSseEvent(state, { event: 'answer_delta', data: null, raw: '{bad', valid: false });
    state = reduceAgentSseEvent(state, sse('answer_delta', { delta: '正常正文' }));
    state = reduceAgentSseEvent(state, sse('done', { status: 'completed', sources: [] }));
    expect(state.malformedEvents).toBe(1);
    expect(state.phase).toBe('completed');
    expect(state.messages[1]?.content).toBe('正常正文');
  });

  it('中断（aborted）：保留已生成片段，空片段给「已停止生成。」；finalizeStream 收口', () => {
    let state = beginSend(createEmptyConversation(), '问题');
    state = reduceAgentSseEvent(state, sse('answer_delta', { delta: '部分回答' }));
    const aborted = applyAborted(state);
    expect(aborted.phase).toBe('aborted');
    expect(aborted.messages[1]?.status).toBe('aborted');
    expect(aborted.messages[1]?.content).toBe('部分回答');

    const empty = applyAborted(beginSend(createEmptyConversation(), '问题'));
    expect(empty.messages[1]?.content).toBe('已停止生成。');
    expect(finalizeStream(empty, { status: 'aborted' }).phase).toBe('aborted');
  });

  it('流意外中断（incomplete）：诚实追加中断提示，不伪造完成', () => {
    const state = failStream(beginSend(createEmptyConversation(), '问题'), '服务暂时不可用');
    expect(state.phase).toBe('error');
    expect(state.messages[1]?.status).toBe('error');
    const incomplete = finalizeStream(beginSend(createEmptyConversation(), '问题'), { status: 'incomplete' });
    expect(incomplete.phase).toBe('error');
    expect(incomplete.messages[1]?.content).toContain('断');
    expect(incomplete.messages[1]?.status).toBe('error');
  });

  it('会话详情还原：来源元数据、审批历史、错误消息映射（不伪造 lastQuestion）', () => {
    const detail: AgentSessionDetail = {
      sessionId: 'S1',
      organizationId: 'O1',
      userId: 'U1',
      title: '本周哪些料会影响交期？',
      status: 'active',
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:01:00.000Z',
      session: {
        sessionId: 'S1',
        organizationId: 'O1',
        userId: 'U1',
        title: '本周哪些料会影响交期？',
        status: 'active',
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:01:00.000Z',
      },
      messages: [
        {
          messageId: 'M1',
          sessionId: 'S1',
          sequence: 1,
          role: 'user',
          content: '本周哪些料会影响交期？',
          intent: 'shortage_impact',
          status: 'completed',
          metadata: null,
          createdAt: '2026-12-17T00:00:00.000Z',
        },
        {
          messageId: 'M2',
          sessionId: 'S1',
          sequence: 2,
          role: 'assistant',
          content: '结论：有 2 颗料影响交期。',
          intent: 'shortage_impact',
          status: 'completed',
          metadata: {
            intent: 'shortage_impact',
            sources: [{ type: 'material', ref: 'RM-LED-3030', label: '物料 RM-LED-3030' }],
            approvalId: 'AGAP-1',
          },
          createdAt: '2026-12-17T00:00:01.000Z',
        },
      ],
      toolCalls: [],
      approvals: [
        {
          approvalId: 'AGAP-1',
          sessionId: 'S1',
          messageId: 'M2',
          action: 'trigger_run',
          actionLabel: '重新运算',
          params: {},
          preview: { title: '重新运算并对比变化' },
          status: 'pending',
          statusLabel: '待审批',
          decisionBy: null,
          decidedAt: null,
          decisionReason: null,
          idempotencyKey: null,
          decisionIdempotencyKey: null,
          executionResult: null,
          errorMessage: null,
          expiresAt: '2026-12-17T00:10:00.000Z',
          createdAt: '2026-12-17T00:00:01.000Z',
          updatedAt: '2026-12-17T00:00:01.000Z',
        },
      ],
    };
    const state = createConversationFromDetail(detail);
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]?.sources[0]?.ref).toBe('RM-LED-3030');
    expect(state.messages[1]?.approvalPending).toBe(true);
    expect(state.approvals[0]?.title).toBe('重新运算并对比变化');
    expect(pendingApprovalOf(state)?.approvalId).toBe('AGAP-1');
    expect(state.lastQuestion).toBeNull();
  });
});

/* ───────────── 上下文条 / 规则助手提示 / 历史列表状态 ───────────── */

describe('当前上下文条（真实数据派生 / 诚实空态）', () => {
  it('无已完成运算 → 「尚未完成运算」并引导去运算；不把运行中的运算当已完成', () => {
    const none = baseContext({ runs: [], issues: [] });
    expect(none.runLine).toBe('尚未完成运算');
    expect(none.showGoRuns).toBe(true);
    expect(none.hasCompletedRun).toBe(false);
    expect(none.issuesLine).toContain('等待首次运算');
    expect(none.orgLine).toContain('杭州演示账套');

    const onlyRunning = baseContext({ runs: [RUNNING], issues: [] });
    expect(onlyRunning.runLine).toBe('尚未完成运算');
    expect(pickLatestCompletedRun([RUNNING])).toBeNull();
  });

  it('多条已完成运算按结束时间取最新；带快照日、含示例数据提示与真实问题数', () => {
    const ctx = baseContext();
    expect(ctx.hasCompletedRun).toBe(true);
    expect(ctx.latestRunId).toBe('RUN-NEW-0002');
    expect(ctx.showGoRuns).toBe(false);
    expect(ctx.runLine).toContain('2026-12-17 09:05');
    expect(ctx.runLine).toContain('快照日 2026-12-17');
    expect(ctx.runLine).toContain('（含示例数据）');
    expect(ctx.issuesLine).toBe('数据问题 1 项');
    expect(pickLatestCompletedRun([RUN_NEW, RUN_OLD])?.runId).toBe('RUN-NEW-0002');
  });

  it('加载 / 不可用 / 错误诚实展示，不编造数字', () => {
    expect(baseContext({ runsPhase: 'loading', runs: null }).runLine).toContain('正在读取');
    const unavailable = baseContext({ runsPhase: 'unavailable', runs: null });
    expect(unavailable.runLine).toContain('暂时无法读取');
    expect(unavailable.issuesLine).toContain('等待首次运算');
    const error = baseContext({ runsPhase: 'error', runs: null });
    expect(error.runLine).toContain('暂时无法确认');
    expect(baseContext({ issuesPhase: 'unavailable', issues: null }).issuesLine).toContain('暂时无法读取');
  });
});

describe('规则助手提示与能力/历史列表状态（业务化单条提示）', () => {
  it('rules 模式显示服务端 modelNotice；无 modelNotice 用统一业务兜底', () => {
    const rules = deriveAssistantNotice({
      phase: 'ready',
      tools: { assistantAvailable: true, availabilityMessage: null, assistantMode: 'rules', modelNotice: '当前使用规则助手，模型接入稍后开放' },
      errorText: null,
    });
    expect(rules?.text).toBe('当前使用规则助手，模型接入稍后开放');
    expect(rules?.canAsk).toBe(true);
    const fallback = deriveAssistantNotice({
      phase: 'ready',
      tools: { assistantAvailable: true, availabilityMessage: null, assistantMode: 'rules', modelNotice: null },
      errorText: null,
    });
    expect(fallback?.text).toBe('当前使用规则助手，模型接入稍后开放');
  });

  it('无权限 / 未包含能力（availabilityMessage）→ warning 且不可提问；接口不可用/错误 → error 可重试', () => {
    const noPerm = deriveAssistantNotice({
      phase: 'ready',
      tools: { assistantAvailable: false, availabilityMessage: '当前角色无权使用智能助手。', assistantMode: 'rules', modelNotice: null },
      errorText: null,
    });
    expect(noPerm?.tone).toBe('warning');
    expect(noPerm?.canAsk).toBe(false);
    expect(noPerm?.text).toBe('当前角色无权使用智能助手。');

    const unavailable = deriveAssistantNotice({
      phase: 'unavailable',
      tools: null,
      errorText: null,
    });
    expect(unavailable?.tone).toBe('error');
    expect(unavailable?.canAsk).toBe(false);
    expect(unavailable?.retryable).toBe(true);
    expect(unavailable?.text).toContain('本机服务尚未启动');

    const error = deriveAssistantNotice({
      phase: 'error',
      tools: null,
      errorText: '操作未完成，请稍后重试。',
    });
    expect(error?.text).toBe('操作未完成，请稍后重试。');

    const loading = deriveAssistantNotice({ phase: 'loading', tools: null, errorText: null });
    expect(loading?.tone).toBe('info');
  });

  it('会话历史五态：加载 / 不可用 / 错误 / 空 / 有列表', () => {
    expect(deriveSessionListDisplay({ loading: true, unavailable: false, errorText: null, items: null }).kind).toBe('loading');
    expect(deriveSessionListDisplay({ loading: false, unavailable: true, errorText: null, items: null }).text).toContain(
      '本机服务尚未启动',
    );
    expect(deriveSessionListDisplay({ loading: false, unavailable: false, errorText: '读取失败', items: null }).kind).toBe('error');
    const empty = deriveSessionListDisplay({ loading: false, unavailable: false, errorText: null, items: [] });
    expect(empty.kind).toBe('empty');
    expect(empty.text).toContain('还没有会话');
    expect(
      deriveSessionListDisplay({
        loading: false,
        unavailable: false,
        errorText: null,
        items: [{ sessionId: 'S1', organizationId: 'O1', userId: 'U1', title: '新会话', status: 'active', createdAt: '', updatedAt: '' }],
      }).kind,
    ).toBe('ready');
  });
});

/* ───────────── affectUI 官方组件：导出与 SSR 渲染可用 ───────────── */

describe('已安装 affectUI 官方组件：导出齐全且可 SSR 渲染（原样源码不改）', () => {
  it('10 个组件（含 Pro）导出为可渲染组件', () => {
    for (const component of [
      ChatComposer,
      AIAnswer,
      ThinkingState,
      ApprovalCard,
      PermissionRequest,
      PromptLibrary,
      CitedAnswer,
      ToolCallCard,
      ToolCallGroup,
      MessageActions,
      ThinkingLoader,
    ]) {
      expect(typeof component).toBe('function');
    }
  });

  it('SSR 渲染不抛错，业务化中文 props 上屏', () => {
    const html = renderToStaticMarkup(
      createElement('div', null, [
        createElement(ChatComposer, {
          key: 'composer',
          placeholder: '问我：本周哪些料会影响交期？',
          models: [{ id: 'auto', name: '自动 · 写操作需审批', description: '只读分析自动执行' }],
          apps: [],
          folders: [],
          connectedApps: [],
        }),
        createElement(AIAnswer, {
          key: 'answer',
          question: '本周哪些料会影响交期？',
          answer: '结论：有 2 颗料影响交期。',
          animate: false,
          sources: [{ title: '物料档案 RM-LED-3030', name: '物料档案' }],
        }),
        createElement(ThinkingState, {
          key: 'thinking',
          steps: [{ kind: 'step' as const, label: '正在理解你的问题' }],
          doneLabel: '分析完成',
        }),
        createElement(ThinkingLoader, {
          key: 'loader',
          phases: ['正在查询真实数据…'],
          phase: 0,
        }),
        createElement(ToolCallCard, {
          key: 'tool',
          name: 'query_kitting',
          summary: '查询齐套缺口',
          status: 'success',
          args: { runId: 'RUN-1' },
          result: { rowCount: 2 },
        }),
        createElement(MessageActions, { key: 'actions', text: '结论：有 2 颗料影响交期。' }),
        createElement(ApprovalCard, {
          key: 'approval',
          title: '重新运算并对比变化',
          description: '批准后才会真实执行运算',
          approveLabel: '批准',
          denyLabel: '拒绝',
        }),
        createElement(PermissionRequest, {
          key: 'permission',
          agent: { name: 'BHMRP 计划助手' },
          action: '执行重新运算',
          reason: '需要写入新的快照与计划结果',
          preview: [{ label: '影响范围', value: '当前账套' }],
        }),
        createElement(PromptLibrary, {
          key: 'prompt',
          templates: [{ id: 't1', title: '本周缺料', body: '本周哪些料会影响交期？' } as never],
        }),
        createElement(CitedAnswer, {
          key: 'cited',
          segments: [{ text: '有 2 颗料影响交期', cite: ['s1'] }],
          sources: [{ id: 's1', title: '物料档案', site: '物料档案', quote: 'RM-LED-3030' }],
        }),
      ]),
    );
    expect(html.length).toBeGreaterThan(1000);
    expect(html).toContain('问我：本周哪些料会影响交期？');
    expect(html).toContain('ui-ans');
    expect(html).toContain('自动 · 写操作需审批');
    expect(html).toContain('重新运算并对比变化');
    expect(html).toContain('批准');
    expect(html).toContain('拒绝');
    expect(html).toContain('BHMRP 计划助手');
    expect(html).toContain('物料档案');
  });

  it('组件清单与 manifest 一致，且安装目录不含 token 残留标记', () => {
    const dir = join(REPO, 'screens/src/agent/vendor/affectui');
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {
      components: { slug: string; targetPath: string; sha256: string }[];
    };
    expect(manifest.components.map((c) => c.slug)).toEqual([
      'chat-composer',
      'ai-answer',
      'thinking-state',
      'approval-card',
      'permission-request',
      'prompt-library',
      'cited-answer',
      'tool-call-card',
      'message-actions',
      'thinking-loader',
    ]);
    for (const item of manifest.components) {
      const src = readFileSync(join(REPO, item.targetPath), 'utf8');
      expect(src.length).toBeGreaterThan(1000);
      expect(src).not.toMatch(/Authorization\s*:\s*Bearer/i);
    }
    const index = readFileSync(join(dir, 'index.ts'), 'utf8');
    for (const slug of manifest.components.map((c) => c.slug)) {
      expect(index).toContain(`export * from './${slug}';`);
    }
  });
});

/* ───────────── SSR：壳 / 入口 / 会话视图 ───────────── */

const FORBIDDEN_HTML_RE =
  /功能位|权限位|plan-execution|ai-suggestion|FEATURE_NOT_ENTITLED|LICENSE_READ_ONLY|LICENSE_LIMIT_EXCEEDED|\breasonCode\b|\brunId\b|\borgId\b|\buserId\b|\/api\/v\d|HTTP_\d{3}|服务端|未订阅/;

describe('AgentEntryView SSR：新会话入口（Composer / 4 建议 / 上下文条 / 规则助手提示）', () => {
  const baseProps = {
    userName: '陈计划',
    notice: {
      tone: 'info' as const,
      text: '当前使用规则助手，模型接入稍后开放',
      canAsk: true,
      retryable: false,
    },
    busy: false,
    canAsk: true,
    attachNotice: null,
    inputError: null,
    onSend: () => undefined,
    onSendSuggestion: () => undefined,
    onAttach: () => undefined,
  };

  it('批13 三件套：问候（含用户名）、干净输入框（短 placeholder）、4 个能力 chips 直排；零说明零卡片', () => {
    const html = renderToStaticMarkup(createElement(AgentEntryView, baseProps));
    // ① 问候（用户名来自现有会话状态 displayName；未登录泛问候）
    // 批20（doc 112）：ui-as-start 权威标题——问候与「今天想先弄清楚哪件事」合并为单标题
    expect(html).toContain('你好，陈计划——今天想先弄清楚哪件事？');
    // ② 输入框：短 placeholder（批13），affectUI Composer 保留
    expect(html).toContain('data-testid="agent-composer"');
    expect(html).toContain('ui-chat-composer');
    expect(html).toContain('问计划、缺料、交期');
    expect(html).not.toContain('问我：本周哪些料会影响交期？');
    expect(html).toContain('自动 · 写操作需审批'); // 模式控件保留
    expect(html).toContain('Enter 发送 · Shift+Enter 换行'); // tooltip 承载（批11 口径）
    expect(html).toContain('当前使用规则助手，模型接入稍后开放'); // notice 红条/提示保留
    // ③ 批19（doc 111）：首屏 = hero（徽标+产品标题+问候副行）+ 输入框 + chips + 卡片网格（S02 标杆）
    expect(html).toContain('data-testid="agent-hero"');
    expect(html).toContain('BHMRP 计划助手');
    expect(html).toContain('你好'); // greeting 副行（未传 displayName 时泛问候）
    // 批19：卡片网格回首屏——由 Workspace 挂载（Entry 单测未传 overview ⇒ 不在场，见 Workspace SSR 用例）
    expect(html).not.toContain('data-testid="agent-overview-cards"');
    // chips 直排（4 条能力胶囊，只预填不发送）
    expect(html).toContain('本周哪些料会影响交期？');
    expect(html).toContain('某个物料为什么缺料？');
    expect(html).toContain('重新运算并告诉我变了什么');
    expect(html).toContain('导出缺料清单');
    // doc 68/批20：四条建议改成 KevinUI chips（ui-as-chip 权威形态），且**只预填不发送**
    expect((html.match(/class="ui-as-chip ui-as-chip--/g) ?? []).length).toBe(4);
    expect((html.match(/data-sends="false"/g) ?? []).length).toBe(4);
    expect(html).toContain('data-testid="agent-chips"');
    expect(html).toContain('（点击填入输入框，可改后再发送）');
    // 空输入时 affectUI 发送按钮禁用
    expect(html).toMatch(/aria-label="Send message"[^>]*disabled/);
    // 唯一 primary：本屏没有业务 primary 按钮（发送按钮在 affectUI Composer 内）
    expect(html).not.toContain('data-variant="primary"');
    expect(html).not.toMatch(FORBIDDEN_HTML_RE);
  });

  it('批13：入口视图不再渲染上下文条（「尚未完成运算」等状态由页头概览面板承载）', () => {
    const html = renderToStaticMarkup(createElement(AgentEntryView, baseProps));
    expect(html).not.toContain('尚未完成运算');
    expect(html).not.toContain('去运算');
  });

  it('能力不可用 / 接口不可用：提示业务化 + 建议问题禁用 + 重试入口（单条提示）', () => {
    const html = renderToStaticMarkup(
      createElement(AgentEntryView, {
        ...baseProps,
        canAsk: false,
        notice: {
          tone: 'error' as const,
          text: '本机服务尚未启动，暂时无法确认助手能力；请启动本机服务后重试。',
          canAsk: false,
          retryable: true,
        },
        onRetryTools: () => undefined,
      }),
    );
    expect(html).toContain('本机服务尚未启动');
    expect(html).toContain('重试');
    expect((html.match(/data-testid="agent-assistant-notice"/g) ?? []).length).toBe(1);
    expect((html.match(/<button[^>]*class="ui-as-chip[^"]*"[^>]*disabled/g) ?? []).length).toBe(4);
    expect(html).not.toMatch(FORBIDDEN_HTML_RE);
  });
});

describe('AgentConversationView SSR：基础转录 / 流式 / 错误 / 中断 / 审批基础提示', () => {
  function baseProps(state: AgentConversationState, overrides: Record<string, unknown> = {}) {
    return {
      sessionTitle: '本周哪些料会影响交期？',
      state,
      historyPhase: 'ready' as const,
      historyErrorText: null,
      notice: {
        tone: 'info' as const,
        text: '当前使用规则助手，模型接入稍后开放',
        canAsk: true,
        retryable: false,
      },
      context: baseContext(),
      canAsk: true,
      attachNotice: null,
      inputError: null,
      onSend: () => undefined,
      onSendSuggestion: () => undefined,
      onStop: () => undefined,
      onRetry: () => undefined,
      onAttach: () => undefined,
      onNewSession: () => undefined,
      onNavigate: () => undefined,
      ...overrides,
    };
  }

  it('基础转录：用户消息 + 助手回答分段 + 来源摘要 + 审批待确认提示（不伪造已执行）', () => {
    let state = beginSend(createEmptyConversation(), '重新运算并告诉我变了什么', 'rerun_changes');
    state = reduceAgentSseEvent(state, sse('answer_delta', { delta: '已为你准备审批请求。\n\n请确认后再执行。' }));
    state = reduceAgentSseEvent(
      state,
      sse('approval_request', {
        approvalId: 'AGAP-1',
        action: 'trigger_run',
        actionLabel: '重新运算',
        title: '重新运算并对比变化',
        status: 'pending',
      }),
    );
    state = reduceAgentSseEvent(
      state,
      sse('done', {
        status: 'completed',
        intent: 'rerun_changes',
        approvalId: 'AGAP-1',
        sources: [{ type: 'approval', ref: 'AGAP-1', label: '审批请求' }],
      }),
    );
    const html = renderToStaticMarkup(createElement(AgentConversationView, baseProps(state)));
    expect(html).toContain('重新运算并告诉我变了什么');
    expect(html).toContain('已为你准备审批请求。');
    expect(html).toContain('请确认后再执行。');
    expect(html).toContain('data-testid="approval-pending"');
    expect(html).toContain('重新运算');
    expect(html).toContain('尚未写入任何数据');
    expect(html).toContain('来源：');
    expect(html).toContain('审批请求');
    expect(html).toContain('继续问，例如：如果催不到，改期影响多大？');
    expect(html).toContain('当前使用规则助手，模型接入稍后开放');
    expect(html).not.toContain('已批准');
    expect(html).not.toMatch(FORBIDDEN_HTML_RE);
  });

  it('流式发送中：思考状态 + 停止生成；空会话给建议问题', () => {
    let state = beginSend(createEmptyConversation(), '本周哪些料会影响交期？');
    state = reduceAgentSseEvent(state, sse('thinking', { message: '正在查询真实数据…' }));
    const html = renderToStaticMarkup(createElement(AgentConversationView, baseProps(state)));
    expect(html).toContain('data-testid="agent-thinking"');
    expect(html).toContain('正在查询真实数据…');
    expect(html).toContain('停止生成');
    expect(html).toContain('正在回答');

    const emptyHtml = renderToStaticMarkup(
      createElement(AgentConversationView, baseProps(createEmptyConversation())),
    );
    expect(emptyHtml).toContain('这个会话还没有消息，继续提问吧。');
    expect(emptyHtml).toContain('本周哪些料会影响交期？');
  });

  it('错误 / 中断：显示诚实状态与重试；错误文案不裸技术；失败不显示「已完成」', () => {
    let state = beginSend(createEmptyConversation(), '本周哪些料会影响交期？');
    state = reduceAgentSseEvent(state, sse('error', { message: '处理超时，请稍后重试。' }));
    const errorHtml = renderToStaticMarkup(createElement(AgentConversationView, baseProps(state)));
    expect(errorHtml).toContain('处理超时，请稍后重试。');
    expect(errorHtml).toContain('data-testid="assistant-error"');
    expect(errorHtml).toContain('重试');

    let aborted = beginSend(createEmptyConversation(), '问题');
    aborted = reduceAgentSseEvent(aborted, sse('answer_delta', { delta: '部分回答' }));
    aborted = applyAborted(aborted);
    const abortedHtml = renderToStaticMarkup(createElement(AgentConversationView, baseProps(aborted)));
    expect(abortedHtml).toContain('部分回答');
    expect(abortedHtml).toContain('已停止生成。');
    expect(abortedHtml).toContain('重试');
  });

  it('历史加载 / 不存在 / 不可用 / 错误诚实态（可重试、新建会话）', () => {
    const state = createEmptyConversation();
    const loading = renderToStaticMarkup(
      createElement(AgentConversationView, baseProps(state, { historyPhase: 'loading' })),
    );
    expect(loading).toContain('正在读取会话…');

    const notFound = renderToStaticMarkup(
      createElement(AgentConversationView, baseProps(state, { historyPhase: 'not-found' })),
    );
    expect(notFound).toContain('会话不存在或已无权查看');
    expect(notFound).toContain('新建会话');
    expect(notFound).not.toContain('重试');

    const unavailable = renderToStaticMarkup(
      createElement(AgentConversationView, baseProps(state, { historyPhase: 'unavailable', onRetryHistory: () => undefined })),
    );
    expect(unavailable).toContain('本机服务尚未启动');
    expect(unavailable).toContain('重试');

    const error = renderToStaticMarkup(
      createElement(AgentConversationView, baseProps(state, {
        historyPhase: 'error',
        historyErrorText: '操作未完成，请稍后重试。',
        onRetryHistory: () => undefined,
      })),
    );
    expect(error).toContain('操作未完成，请稍后重试。');
  });
});

describe('AgentSessionPanel SSR（doc 68：会话列表从退役壳搬进页内面板）', () => {
  const sessions = [
    { sessionId: 'S1', organizationId: 'O1', userId: 'U1', title: '本周哪些料会影响交期？', status: 'active', createdAt: '', updatedAt: '2026-12-23T02:00:00.000Z' },
    { sessionId: 'S2', organizationId: 'O1', userId: 'U1', title: '', status: 'active', createdAt: '', updatedAt: '2026-12-22T02:00:00.000Z' },
  ];
  function props(overrides: Record<string, unknown> = {}) {
    return {
      open: true,
      onClose: () => undefined,
      sessions,
      sessionsLoading: false,
      sessionsUnavailable: false,
      sessionsErrorText: null,
      currentSessionId: 'S1',
      onNewSession: () => undefined,
      onSelectSession: () => undefined,
      onNavigate: () => undefined,
      canManage: true,
      licenseState: 'ok' as const,
    };
  }

  it('开启态：新会话 / 会话历史（当前项高亮）/ 工作区链接；关闭态不渲染任何东西', () => {
    const html = renderToStaticMarkup(createElement(AgentSessionPanel, props()));
    expect(html).toContain('data-testid="agent-session-panel"');
    expect(html).toContain('＋ 新会话');
    expect(html).toContain('本周哪些料会影响交期？');
    expect(html).toContain('新会话'); // 空标题回退业务默认名
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('data-testid="agent-session-history"');
    expect(html).toContain('data-testid="agent-workspace-links"');
    for (const href of ['/runs/current/plans', '/runs', '/master/materials', '/settings/organizations', '/settings/license']) {
      expect(html, `缺工作区入口 ${href}`).toContain(`href="${href}"`);
    }
    expect(renderToStaticMarkup(createElement(AgentSessionPanel, { ...props(), open: false }))).toBe('');
  });

  it('历史 加载/空/错误/不可用 与 权限/许可提示：业务化诚实展示', () => {
    const loading = renderToStaticMarkup(createElement(AgentSessionPanel, { ...props(), sessions: [], sessionsLoading: true }));
    expect(loading).toContain('正在加载会话历史');
    const empty = renderToStaticMarkup(createElement(AgentSessionPanel, { ...props(), sessions: [] }));
    expect(empty).toContain('还没有会话');
    const error = renderToStaticMarkup(
      createElement(AgentSessionPanel, {
        ...props(),
        sessions: [],
        sessionsErrorText: '读取会话历史失败，请稍后重试。',
        onRetrySessions: () => undefined,
      }),
    );
    expect(error).toContain('读取会话历史失败');
    expect(error).toContain('重试');
    const unavailable = renderToStaticMarkup(createElement(AgentSessionPanel, { ...props(), sessions: [], sessionsUnavailable: true }));
    expect(unavailable).toContain('本机服务尚未启动');
    const hints = renderToStaticMarkup(
      createElement(AgentSessionPanel, { ...props(), canManage: false, licenseState: 'readonly' }),
    );
    expect(hints).toContain('组织与用户设置需管理员权限');
    expect(hints).toContain('许可只读：可查看与导出');
    // 许可未知不冒充「正常」（决策 6 同口径）
    const unknown = renderToStaticMarkup(createElement(AgentSessionPanel, { ...props(), licenseState: 'unknown' }));
    expect(unknown).toContain('许可状态未知');
    expect(unknown).not.toContain('许可正常');
  });

  it('退役断言：面板里不再出现第二套壳位（品牌 / 账号 / 登出 / 主题 / 组织徽标 / 自有顶栏）', () => {
    const html = renderToStaticMarkup(createElement(AgentSessionPanel, props()));
    for (const banned of ['mrp-agent-brand', 'mrp-agent-topbar', 'mrp-agent-side-foot', '退出登录', 'mrp-agent-logo', 'mrp-agent-org']) {
      expect(html, `面板里出现了壳位残留 ${banned}`).not.toContain(banned);
    }
  });
});

describe('doc 68 · 首屏四卡与 chips 预填的纯逻辑（无 DOM、无服务、不造数）', () => {
  const NOW = new Date('2026-12-23T06:00:00.000Z');
  const session = (id: string, updatedAt: string, title = '问一件事') => ({
    sessionId: id,
    organizationId: 'O1',
    userId: 'U1',
    title,
    status: 'active',
    createdAt: updatedAt,
    updatedAt,
  });

  it('① 活跃轨迹：按组织时区日历日分桶，长度恒为 weeks*7，无数据时 state 明确而非画假热力', () => {
    const out = buildSessionActivity({
      sessions: [session('A', '2026-12-23T01:00:00.000Z'), session('B', '2026-12-23T03:00:00.000Z'), session('C', '2026-12-20T03:00:00.000Z')],
      loading: false,
      unavailable: false,
      now: NOW,
      timeZone: 'Asia/Shanghai',
      weeks: 2,
    });
    expect(out.days).toHaveLength(14);
    expect(out.total).toBe(3);
    expect(out.activeDays).toBe(2);
    expect(out.max).toBe(2);
    expect(out.days[out.days.length - 1]).toEqual({ date: '2026-12-23', count: 2 });
    // 批11 降噪：scopeNote 随卡片头低信息量标签一并移除（屏不再消费）
    const loading = buildSessionActivity({ sessions: null, loading: true, unavailable: false, now: NOW, timeZone: null });
    expect(loading.state).toBe('loading');
    expect(loading.days).toEqual([]);
    const down = buildSessionActivity({ sessions: null, loading: false, unavailable: true, now: NOW, timeZone: null });
    expect(down.state).toBe('unavailable');
  });

  it('② 亮度分档：0 档给空格子、峰值给 5 档，档位只依赖计数不依赖颜色', () => {
    expect(activityLevelOf(0, 5)).toBe(0);
    expect(activityLevelOf(5, 0)).toBe(0);
    expect(activityLevelOf(1, 5)).toBe(1);
    expect(activityLevelOf(3, 5)).toBe(3);
    expect(activityLevelOf(5, 5)).toBe(5);
  });

  it('③ 最近对话：按更新时间倒序取前 N，标题走业务化兜底，相对时间不裸时间戳', () => {
    const rows = pickRecentSessions(
      [session('A', '2026-12-20T00:00:00.000Z', '为什么缺料'), session('B', '2026-12-23T05:30:00.000Z', ''), session('C', '2026-12-22T00:00:00.000Z', '重算差异')],
      { now: NOW, limit: 2 },
    );
    expect(rows.map((r) => r.sessionId)).toEqual(['B', 'C']);
    expect(rows[0]?.title).toBe('新会话');
    expect(rows[0]?.at).toBe('30 分钟前'); // 05:30 → 06:00，相对时间不裸时间戳
    expect(relativeTimeText('2026-12-23T04:00:00.000Z', NOW)).toBe('2 小时前');
    expect(relativeTimeText('2026-12-18T06:00:00.000Z', NOW)).toBe('5 天前');
    expect(relativeTimeText('2026-06-01T00:00:00.000Z', NOW)).toBe('2026-06-01');
    expect(relativeTimeText(null, NOW)).toBe('时间未知');
  });

  it('④ 审批队列：只统计当前会话；无审批时 progressText=null（卡片走空态，不给 0% 假进度）', () => {
    const state: AgentConversationState = {
      ...createEmptyConversation(),
      approvals: [
        { approvalId: 'AGAP-1', action: 'trigger_run', actionLabel: '重新运算', title: 't', status: 'pending', expiresAt: null, preview: null },
        { approvalId: 'AGAP-2', action: 'export_plans', actionLabel: '导出', title: 't2', status: 'approved', expiresAt: null, preview: null },
        { approvalId: 'AGAP-3', action: 'trigger_run', actionLabel: '重新运算', title: 't3', status: 'rejected', expiresAt: null, preview: null },
      ],
    };
    const queue = summarizeApprovalQueue(state.approvals);
    expect(queue).toEqual({ pending: 1, approved: 1, rejected: 1, total: 3, progressText: '已处置 2 / 共 3 项' });
    expect(summarizeApprovalQueue([]).progressText).toBeNull();
    expect(summarizeApprovalQueue(null).total).toBe(0);
  });

  it('⑤ 本月概览：按组织时区取月，问题数「未知」与「0」分开，无运算时不编造快照日', () => {
    const run = (runId: string, stage: string, startedAt: string, snapshotDate: string): RunTask =>
      ({ runId, orgId: 'O1', snapshotNo: 1, snapshotDate, inputHash: 'h', algorithmVersion: 'v1', parameterVersion: 'P1', stage, progress: 100, errorMessage: null, inputContainsSampleData: false, startedAt, endedAt: startedAt }) as RunTask;
    const summary = buildMonthRunSummary({
      runs: [run('R1', 'completed', '2026-12-20T02:00:00.000Z', '2026-12-19'), run('R2', 'failed', '2026-12-21T02:00:00.000Z', '2026-12-20'), run('R3', 'exploding', '2026-12-22T02:00:00.000Z', '2026-12-21'), run('R4', 'completed', '2026-11-20T02:00:00.000Z', '2026-11-19')],
      loading: false,
      unavailable: false,
      now: NOW,
      timeZone: 'Asia/Shanghai',
      issuesPhase: 'ready',
      issues: [{}, {}, {}] as never,
    });
    expect(summary.monthCount).toBe(3);
    expect(summary.completed).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.running).toBe(1);
    expect(summary.issuesCount).toBe(3);
    // 最近**完成**轮是 R1（R3 还在展开中，不算完成）⇒ 快照日取 R1，不把进行中轮次冒充结果
    expect(summary.latestSnapshotDate).toBe('2026-12-19');
    expect(summary.monthLabel).toContain('2026-12');

    const noIssues = buildMonthRunSummary({ runs: [], loading: false, unavailable: false, now: NOW, timeZone: null, issuesPhase: 'none', issues: null });
    expect(noIssues.monthCount).toBe(0);
    expect(noIssues.latestSnapshotDate).toBeNull();
    expect(noIssues.issuesCount).toBeNull();
    // 读不到 ≠ 0 项问题
    const unreadable = buildMonthRunSummary({ runs: [run('R1', 'completed', '2026-12-20T02:00:00.000Z', '2026-12-19')], loading: false, unavailable: false, now: NOW, timeZone: null, issuesPhase: 'unavailable', issues: null });
    expect(unreadable.issuesCount).toBeNull();
  });

  it('⑥ chips 预填：保留 intent 与递增令牌；写入走注入 setter + input 事件，无目标时不抛错', () => {
    const first = prefillFromSuggestion(AGENT_SUGGESTIONS[0]!, 1);
    expect(first).toEqual({ text: AGENT_SUGGESTIONS[0]!.prompt, intent: AGENT_SUGGESTIONS[0]!.intent, token: 1 });
    const again = prefillFromSuggestion(AGENT_SUGGESTIONS[0]!, 2);
    expect(again.token).not.toBe(first.token);
    expect(again.text).toBe(first.text);

    const writes: string[] = [];
    let dispatched = 0;
    const fake = { value: '' };
    const out = applyComposerText(fake, '本周哪些料会影响交期？', {
      nativeSetter: (target, value) => {
        target.value = value;
        writes.push(value);
      },
      dispatch: () => {
        dispatched += 1;
      },
    });
    expect(out).toEqual({ applied: true, value: '本周哪些料会影响交期？' });
    expect(writes).toEqual(['本周哪些料会影响交期？']);
    expect(dispatched).toBe(1);
    expect(fake.value).toBe('本周哪些料会影响交期？');
    expect(applyComposerText(null, 'x')).toEqual({ applied: false, value: '' });
  });

  it('⑦ 卡片渲染：数据在场显示真值，缺数据只出现诚实空态，不出现造出来的数字', () => {
    const activity = buildSessionActivity({ sessions: null, loading: false, unavailable: true, now: NOW, timeZone: null });
    const month = buildMonthRunSummary({ runs: [], loading: false, unavailable: false, now: NOW, timeZone: null, issuesPhase: 'none', issues: null });
    const html = renderToStaticMarkup(
      createElement(AgentOverviewCards, {
        activity,
        recent: [],
        recentState: 'unavailable',
        approvals: null,
        month,
        currentSessionId: null,
        onOpenSession: () => undefined,
        onNavigate: () => undefined,
      }),
    );
    // 批18（doc 110）：ui-ov 四卡（activity/recent 跨 2 列 + usage/month 各 1 列）
    for (const card of ['ui-ov-card--activity', 'ui-ov-card--recent', 'ui-ov-card--usage', 'ui-ov-card--month']) {
      expect(html).toContain(`ui-ov-card ${card}`);
    }
    expect(html).toContain('暂时读不到会话记录');
    expect(html).toContain('本机服务尚未启动');
    expect(html).toContain('跨会话待审批总数暂无接口');
    expect(html).not.toContain('mrp-agent-heat-cell');
    expect(html).not.toContain('aria-label="Send message"');
  });

  it('⑧ 源码机检：AgentShell 退出装配路径、四卡不引入新令牌体系、无 mock 数据字面量', () => {
    const workspace = readFileSync(join(REPO, 'screens/src/agent/AgentWorkspace.tsx'), 'utf8');
    const entry = readFileSync(join(REPO, 'screens/src/agent/AgentEntry.tsx'), 'utf8');
    const css = readFileSync(join(REPO, 'screens/src/agent/agent.css'), 'utf8');
    // 装配层不再引用退役壳（import / JSX 都算）
    expect(workspace).not.toContain('AgentShell');
    expect(workspace).toContain('setPanelOpen((open) => !open)'); // 页头条的会话开关是真状态切换，不是死按钮
    expect(workspace).toContain('<AgentSessionPanel');
    expect(workspace).toContain('<AgentOverviewCards');
    expect(entry).toContain('data-sends="false"');
    // 反向探针：把壳接回来 → 同一 token 立刻在场
    const rewired = `${workspace}\nconst legacy = <AgentShell />;`;
    expect(rewired).toContain('AgentShell');
    // 四卡新增样式只用屏侧 --aui-*（壳包那套 --fde-* 不得渗进屏侧）
    const newSection = css.slice(css.indexOf('doc 68 · Agent 页 S02 对齐批'));
    expect(newSection).toContain('--aui-');
    // 只判**实际取值**（注释里提到 --fde-* 是口径说明，不算引用）
    expect(newSection, '屏侧样式混进了壳包的 --fde-* 令牌').not.toMatch(/var\(--fde-/);
    // 不造数：卡片里没有硬编码的会话数 / 运算数文案模板
    const cards = readFileSync(join(REPO, 'screens/src/agent/AgentOverviewCards.tsx'), 'utf8');
    expect(cards).not.toMatch(/(待审批|本月|活跃)\s*\d+/);
    expect(cards).toContain('待首次运算');
  });
});

describe('AgentWorkspace SSR：装配（默认新会话入口 / 会话路由）', () => {
  it('初始渲染含壳 + 新会话入口（加载期诚实提示），不抛错', () => {
    setSessionToken('');
    const api = {
      createSession: async () => ({}),
      listSessions: async () => ({ items: [], total: 0, page: 1, pageSize: 50 }),
      getSession: async () => ({}),
      sendMessageStream: async () => ({ status: 'completed', events: [], answer: '', done: null, error: null, malformedEvents: 0 }),
      decideApproval: async () => ({}),
      getTools: async () => ({ organizationId: 'O1', assistantAvailable: true, availabilityMessage: null, assistantMode: 'rules', modelNotice: null, capabilities: [] }),
    } as never;
    const runsApi = { list: async () => [] } as never;
    const html = renderToStaticMarkup(
      createElement(AgentWorkspace, {
        agentApi: api,
        runsApi,
        sessionId: null,
        orgId: 'ORG-1',
        orgContext: null,
        orgName: '杭州演示账套',
        sessionInfo: {
          accountId: 'admin',
          displayName: '管理员',
          orgId: 'ORG-1',
          roles: ['admin'],
          permissions: ['read', 'manage-orgs'],
          setupCompleted: true,
          locale: 'zh-CN',
          theme: 'light',
        },
        licenseVerify: null,
        onNavigate: () => undefined,
        onOpenSession: () => undefined,
        onNewSession: () => undefined,
      }),
    );
    // doc 68：装配层只剩「页」，壳位由 MrpShell 提供 ⇒ 页内不得再出现退役壳 / 第二套顶栏
    expect(html).toContain('data-testid="agent-page"');
    expect(html).not.toContain('data-testid="agent-shell"');
    expect(html).not.toContain('mrp-agent-topbar');
    expect(html).not.toContain('mrp-agent-brand');
    expect(html).toContain('你好'); // 批13：问候（装配层未传 displayName 时泛问候）
    expect(html).toContain('正在确认助手能力');
    expect(html).not.toContain('agent-overview-toggle'); // 批19：次级面板按钮撤除
    // 会话列表不再常驻渲染（面板默认收起，从页头条打开）
    expect(html).not.toContain('data-testid="agent-session-history"');
    expect(html).toContain('data-testid="agent-panel-toggle"');
    expect(html).toContain('会话（0）');
    // 批19：四卡回首屏（ui-ov 形态）；chips 仍在首屏直排
    expect(html).toContain('data-testid="agent-overview-cards"');
    expect(html).toContain('ui-ov-card ui-ov-card--activity');
    expect(html).toContain('data-testid="agent-chips"');
    expect(html).toContain('正在读取会话记录…'); // 批19：四卡回首屏（Recent loading 诚实态随卡回）
    expect(html).toContain('写操作先审批');
  });

  it('路由子标题/会话中初始态：会话 id 进入加载态', () => {
    const api = {
      listSessions: async () => ({ items: [], total: 0, page: 1, pageSize: 50 }),
      getSession: async () => ({}),
      getTools: async () => ({ organizationId: 'O1', assistantAvailable: true, availabilityMessage: null, assistantMode: 'rules', modelNotice: null, capabilities: [] }),
    } as never;
    const html = renderToStaticMarkup(
      createElement(AgentWorkspace, {
        agentApi: api,
        runsApi: { list: async () => [] } as never,
        sessionId: 'AGSESS-1',
        orgId: 'ORG-1',
        onNavigate: () => undefined,
        onOpenSession: () => undefined,
        onNewSession: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="agent-conversation"');
    expect(html).toContain('正在读取会话');
  });
});


/**
 * doc 68 的**收口证据**：把统一壳与助手页放在一起渲染——
 * 证明「助手页在壳里」不是只写在装配注释里，而是同一次渲染里 rail、顶栏（搜索⌘K / 组织 / 时区 /
 * 主题 / 账号）与页内 chips、四卡同时在场，且页内不再出现第二套壳位。
 */
describe('doc 68 · 组合渲染：MrpShell + 助手页同屏（rail/顶栏与页内容共存）', () => {
  it('壳的 rail 含「AI 助手」项，顶栏含搜索/组织/时区位，内容区是助手页而不是第二套壳', () => {
    setSessionToken('');
    const api = {
      listSessions: async () => ({ items: [], total: 0, page: 1, pageSize: 50 }),
      getSession: async () => ({}),
      getTools: async () => ({ organizationId: 'O1', assistantAvailable: true, availabilityMessage: null, assistantMode: 'rules', modelNotice: null, capabilities: [] }),
      createSession: async () => ({}),
      sendMessageStream: async () => ({ status: 'completed', events: [], answer: '', done: null, error: null, malformedEvents: 0 }),
      decideApproval: async () => ({}),
    } as never;
    const html = renderToStaticMarkup(
      createElement(
        MrpShell as never,
        {
          navItems: buildMrpNavItems({ edition: 'enterprise', currentPath: '/' }),
          session: null,
          orgContext: null,
          verify: null,
          currentPath: '/',
          theme: 'light',
          timezoneLabel: 'Asia/Shanghai',
          onOpenLocale: () => undefined,
          onNavigate: () => undefined,
        } as never,
        createElement(AgentWorkspace, {
          agentApi: api,
          runsApi: { list: async () => [] } as never,
          sessionId: null,
          orgId: 'ORG-1',
          orgName: '杭州演示账套',
          onNavigate: () => undefined,
          onOpenSession: () => undefined,
          onNewSession: () => undefined,
        }),
      ),
    );
    // 壳位在场（统一壳的形状就是 S02 那一套）
    expect(html).toContain('data-testid="mrp-shell"');
    expect(html).toContain('data-shell-search="true"');
    expect(html).toContain('data-shell-timezone="true"');
    expect(html).toContain('时区 Asia/Shanghai');
    // doc 71：缺省收起档下，「AI 助手」以分组图标按钮在场，当前项由分组激活态表达
    //（条目级 aria-current="page" 的唯一性在展开档 / flyout 由 railNarrow ④ 钉）
    expect(html).toContain('data-group-label="AI 助手"'); // 批10 · doc 100：AI 大类
    expect(html).toMatch(/railGroupBtnActive/);
    expect(html).toContain('aria-label="AI 助手 · 当前：AI 助手"'); // 批10 · doc 100：AI 大类
    // 页内容在场
    expect(html).toContain('data-testid="agent-page"');
    expect(html).toContain('data-testid="agent-chips"');
    expect(html).toContain('data-testid="agent-overview-cards"'); // 批19：卡片网格回首屏
    // 第二套壳位不得复发
    expect(html).not.toContain('data-testid="agent-shell"');
    expect(html).not.toContain('mrp-agent-topbar');
    expect(html).not.toContain('mrp-agent-brand');
  });
});

describe('会话详情来源摘要截断：诚实提示而不是静默丢失', () => {
  it('metadata 截断（truncated:true）→ 标记 sourcesTruncated 并渲染业务化提示', () => {
    const detail: AgentSessionDetail = {
      sessionId: 'S9',
      organizationId: 'O1',
      userId: 'U1',
      title: '长回答会话',
      status: 'active',
      createdAt: '',
      updatedAt: '',
      session: {
        sessionId: 'S9',
        organizationId: 'O1',
        userId: 'U1',
        title: '长回答会话',
        status: 'active',
        createdAt: '',
        updatedAt: '',
      },
      messages: [
        { messageId: 'M1', sessionId: 'S9', sequence: 1, role: 'user', content: '问题', intent: null, status: 'completed', metadata: null, createdAt: '' },
        {
          messageId: 'M2',
          sessionId: 'S9',
          sequence: 2,
          role: 'assistant',
          content: '长回答正文',
          intent: 'shortage_impact',
          status: 'completed',
          metadata: { truncated: true, preview: '{"intent":"shortage_impact","sources":[' },
          createdAt: '',
        },
      ],
      toolCalls: [],
      approvals: [],
    };
    const state = createConversationFromDetail(detail);
    expect(state.messages[1]?.sourcesTruncated).toBe(true);
    expect(state.messages[1]?.sources).toEqual([]);
    const html = renderToStaticMarkup(
      createElement(AgentConversationView, {
        sessionTitle: '长回答会话',
        state,
        historyPhase: 'ready',
        historyErrorText: null,
        notice: null,
        context: baseContext(),
        canAsk: true,
        attachNotice: null,
        inputError: null,
        onSend: () => undefined,
        onSendSuggestion: () => undefined,
        onStop: () => undefined,
        onRetry: () => undefined,
        onAttach: () => undefined,
        onNewSession: () => undefined,
        onNavigate: () => undefined,
      }),
    );
    expect(html).toContain('data-testid="assistant-sources-truncated"');
    expect(html).toContain('来源明细较多，已超出会话摘要存储上限；重新提问可查看完整来源。');
  });
});

describe('角色中文映射', () => {
  it('原始角色键不直接上屏', () => {
    expect(agentRoleLabel(['admin'])).toBe('管理员');
    expect(agentRoleLabel(['planner', 'approver'])).toBe('计划员、审批人');
    expect(agentRoleLabel(['unknown-role'])).toBe('成员');
    expect(agentRoleLabel([])).toBe('成员');
  });
});
