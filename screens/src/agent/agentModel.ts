/**
 * AI 原生会话前端模型（item 40 · R1 前端第一批）。
 *
 * 纯函数/纯数据：建议问题映射、会话标题、上下文摘要、SSE 事件归约、基础转录状态。
 * 不读 DOM、不直接发请求，便于在 node 环境 vitest 里直接断言（SSR / 纯函数）。
 *
 * 口径：
 *  - 建议问题 4 个，一一映射后端确定性 5 类意图中的四类只读/写准备入口（写操作只准备审批，不直接执行）；
 *  - 会话标题缺省用业务默认名「新会话」或首问摘要，不裸内部编号；
 *  - SSE 事件状态模型保留工具调用 / 审批请求 / 来源等完整信息，供 item 41 富组件直接扩展；
 *  - 本项基础转录只展示用户消息 + 助手回答文本 + 来源摘要 + 审批待确认提示（不伪造已执行）。
 */
import type {
  AgentApprovalRequestData,
  AgentApprovalView,
  AgentAnswerDeltaData,
  AgentDoneData,
  AgentMessageView,
  AgentSessionDetail,
  AgentSessionView,
  AgentSourceRef,
  AgentSseEvent,
  AgentToolCallData,
  AgentToolResultData,
  AgentToolCallView,
  PlanIssue,
  RunTask,
} from '@mrp/api-client';
import { orgDate, orgDateTime } from '@mrp/ui';

/* ───────────── 建议问题（4 个，映射确定性意图） ───────────── */

export type AgentSuggestionTone = 'red' | 'blue' | 'violet' | 'green';

export interface AgentSuggestion {
  readonly id: string;
  readonly intent: string;
  readonly title: string;
  readonly description: string;
  readonly prompt: string;
  readonly tone: AgentSuggestionTone;
}

export const AGENT_MODE_CHIP = '自动 · 写操作需审批';
export const AGENT_RULES_FALLBACK_NOTICE = '当前使用规则助手，模型接入稍后开放';
export const AGENT_DEFAULT_SESSION_TITLE = '新会话';

export const AGENT_SUGGESTIONS: readonly AgentSuggestion[] = [
  {
    id: 'shortage-impact',
    intent: 'shortage_impact',
    title: '本周哪些料会影响交期？',
    description: '列出缺料与受影响订单、交期，并给出建议动作',
    prompt: '本周哪些料会影响交期？',
    tone: 'red',
  },
  {
    id: 'material-why',
    intent: 'material_shortage_reason',
    title: '某个物料为什么缺料？',
    description: '查看某颗物料的计算过程、来源单据与影响订单；把物料编号写进问题里更准确',
    prompt: '某个物料为什么缺料？',
    tone: 'blue',
  },
  {
    id: 'rerun-changes',
    intent: 'rerun_changes',
    title: '重新运算并告诉我变了什么',
    description: '先准备运算审批，批准后对比上一版并汇总新增、消失与变化',
    prompt: '重新运算并告诉我变了什么',
    tone: 'violet',
  },
  {
    id: 'export-shortage',
    intent: 'export_shortage_list',
    title: '导出缺料清单',
    description: '按最新已完成运算整理缺料清单；批准后生成可下载文件',
    prompt: '导出缺料清单',
    tone: 'green',
  },
];

/** 建议问题覆盖的确定性意图集合（测试钉住 4 个且意图不重复） */
export const AGENT_SUGGESTION_INTENTS: readonly string[] = AGENT_SUGGESTIONS.map((s) => s.intent);

/* ───────────── 会话标题（不裸内部编号） ───────────── */

const INTERNAL_ID_RE = /^(?:AGSESS|AGMSG|AGTC|AGAP)-/i;

export function formatSessionTitle(title: string | null | undefined): string {
  const raw = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  if (raw === '' || INTERNAL_ID_RE.test(raw)) return AGENT_DEFAULT_SESSION_TITLE;
  if (raw.length <= 40) return raw;
  return `${raw.slice(0, 39)}…`;
}

/** 用首问摘要作为会话标题（创建会话时写入；上限 30 字，去掉换行） */
export function summarizeQuestionAsTitle(question: string): string {
  const cleaned = question.replace(/\s+/g, ' ').trim();
  if (cleaned === '') return AGENT_DEFAULT_SESSION_TITLE;
  if (cleaned.length <= 30) return cleaned;
  return `${cleaned.slice(0, 29)}…`;
}

/* ───────────── 对话状态（可扩展到 item 41 富组件） ───────────── */

export type AgentMessageStatus = 'completed' | 'streaming' | 'error' | 'aborted';

export interface AgentChatMessage {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly content: string;
  readonly status: AgentMessageStatus;
  readonly sources: readonly AgentSourceRef[];
  /** 会话详情里的来源摘要是否因存储上限被截断（诚实提示，不伪造来源） */
  readonly sourcesTruncated: boolean;
  readonly intent: string | null;
  readonly approvalPending: boolean;
  readonly createdAt?: string;
}

export interface AgentToolCallState {
  readonly id: string;
  readonly toolName: string;
  readonly label: string;
  readonly kind: string;
  readonly summary: string;
  readonly status: string;
  readonly resultSummary: string | null;
  readonly resultRef: string | null;
  readonly durationMs: number | null;
  readonly errorMessage: string | null;
}

export interface AgentApprovalState {
  readonly approvalId: string | null;
  readonly action: string;
  readonly actionLabel: string;
  readonly title: string;
  readonly status: string;
  readonly expiresAt: string | null;
  readonly preview: unknown;
}

export interface AgentThinkingState {
  readonly message: string;
  readonly step: string | null;
}

export type AgentConversationPhase = 'idle' | 'sending' | 'streaming' | 'completed' | 'error' | 'aborted';

export interface AgentConversationState {
  readonly messages: readonly AgentChatMessage[];
  readonly phase: AgentConversationPhase;
  readonly thinking: AgentThinkingState | null;
  readonly toolCalls: readonly AgentToolCallState[];
  readonly approvals: readonly AgentApprovalState[];
  readonly sources: readonly AgentSourceRef[];
  readonly errorMessage: string | null;
  readonly lastQuestion: string | null;
  readonly lastIntent: string | null;
  readonly malformedEvents: number;
}

export function createEmptyConversation(): AgentConversationState {
  return {
    messages: [],
    phase: 'idle',
    thinking: null,
    toolCalls: [],
    approvals: [],
    sources: [],
    errorMessage: null,
    lastQuestion: null,
    lastIntent: null,
    malformedEvents: 0,
  };
}

function metadataSourcesInfo(metadata: unknown): { readonly sources: readonly AgentSourceRef[]; readonly truncated: boolean } {
  if (metadata === null || typeof metadata !== 'object') return { sources: [], truncated: false };
  const record = metadata as Record<string, unknown>;
  if (record.truncated === true) return { sources: [], truncated: true };
  const raw = record.sources;
  if (!Array.isArray(raw)) return { sources: [], truncated: false };
  const out: AgentSourceRef[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.ref !== 'string' || rec.ref.trim() === '') continue;
    out.push({
      type: typeof rec.type === 'string' ? rec.type : 'other',
      ref: rec.ref,
      label: typeof rec.label === 'string' && rec.label.trim() !== '' ? rec.label : rec.ref,
    });
  }
  return { sources: out, truncated: false };
}

function metadataApprovalId(metadata: unknown): string | null {
  if (metadata === null || typeof metadata !== 'object') return null;
  const raw = (metadata as Record<string, unknown>).approvalId;
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null;
}

/** 把后端会话详情转成前端状态（基础转录 + 工具调用 / 审批历史留给 item 41 富组件） */
export function createConversationFromDetail(detail: AgentSessionDetail): AgentConversationState {
  const messages: AgentChatMessage[] = detail.messages.map((m: AgentMessageView) => {
    const info = m.role === 'assistant' ? metadataSourcesInfo(m.metadata) : { sources: [], truncated: false };
    return {
      id: m.messageId,
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: m.content,
      status: m.role === 'assistant' && m.status === 'error' ? 'error' : 'completed',
      sources: info.sources,
      sourcesTruncated: info.truncated,
      intent: m.intent,
      approvalPending: m.role === 'assistant' && metadataApprovalId(m.metadata) !== null,
      createdAt: m.createdAt,
    };
  });
  const toolCalls: AgentToolCallState[] = detail.toolCalls.map((call: AgentToolCallView) => ({
    id: call.callId,
    toolName: call.toolName,
    label: call.toolName,
    kind: call.toolKind,
    summary: call.resultSummary ?? '',
    status: call.status,
    resultSummary: call.resultSummary,
    resultRef: call.resultRef,
    durationMs: call.durationMs,
    errorMessage: call.errorMessage,
  }));
  const approvals: AgentApprovalState[] = detail.approvals.map((a: AgentApprovalView) => ({
    approvalId: a.approvalId,
    action: a.action,
    actionLabel: a.actionLabel,
    title: approvalPreviewTitle(a.preview, a.actionLabel),
    status: a.status,
    expiresAt: a.expiresAt,
    preview: a.preview,
  }));
  const assistantMessages = messages.filter((m) => m.role === 'assistant');
  const last = assistantMessages[assistantMessages.length - 1];
  return {
    messages,
    phase: last?.status === 'error' ? 'error' : 'completed',
    thinking: null,
    toolCalls,
    approvals,
    sources: last?.sources ?? [],
    errorMessage: last?.status === 'error' ? last.content : null,
    lastQuestion: null,
    lastIntent: last?.intent ?? null,
    malformedEvents: 0,
  };
}

function approvalPreviewTitle(preview: unknown, fallback: string): string {
  if (preview !== null && typeof preview === 'object') {
    const title = (preview as Record<string, unknown>).title;
    if (typeof title === 'string' && title.trim() !== '') return title;
  }
  return fallback;
}

function nextLocalId(prefix: string): string {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

/** 开始一轮提问：追加用户消息与助手占位；保留上一轮工具调用/审批历史 */
export function beginSend(
  state: AgentConversationState,
  question: string,
  intent?: string | null,
): AgentConversationState {
  const userMessage: AgentChatMessage = {
    id: nextLocalId('user'),
    role: 'user',
    content: question,
    status: 'completed',
    sources: [],
    sourcesTruncated: false,
    intent: null,
    approvalPending: false,
  };
  const assistantMessage: AgentChatMessage = {
    id: nextLocalId('assistant'),
    role: 'assistant',
    content: '',
    status: 'streaming',
    sources: [],
    sourcesTruncated: false,
    intent: null,
    approvalPending: false,
  };
  return {
    ...state,
    messages: [...state.messages, userMessage, assistantMessage],
    phase: 'sending',
    thinking: null,
    sources: [],
    errorMessage: null,
    lastQuestion: question,
    lastIntent: intent ?? null,
  };
}

function updateLastAssistant(
  state: AgentConversationState,
  updater: (message: AgentChatMessage) => AgentChatMessage,
): AgentChatMessage[] {
  const messages = [...state.messages];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === 'assistant') {
      messages[i] = updater(messages[i]!);
      break;
    }
  }
  return messages;
}

function upsertToolCall(
  list: readonly AgentToolCallState[],
  id: string,
  patch: Partial<AgentToolCallState> & { toolName: string; label: string; kind: string; summary: string; status: string },
): AgentToolCallState[] {
  const index = list.findIndex((c) => c.id === id);
  if (index < 0) {
    return [
      ...list,
      {
        id,
        toolName: patch.toolName,
        label: patch.label,
        kind: patch.kind,
        summary: patch.summary,
        status: patch.status,
        resultSummary: patch.resultSummary ?? null,
        resultRef: patch.resultRef ?? null,
        durationMs: patch.durationMs ?? null,
        errorMessage: patch.errorMessage ?? null,
      },
    ];
  }
  const next = [...list];
  next[index] = { ...next[index]!, ...patch };
  return next;
}

/** SSE 事件归约（纯函数）：异常 JSON 不崩溃，只累计计数并继续 */
export function reduceAgentSseEvent(state: AgentConversationState, event: AgentSseEvent): AgentConversationState {
  if (!event.valid || event.data === null) {
    return { ...state, malformedEvents: state.malformedEvents + 1 };
  }
  const data = event.data;
  switch (event.event) {
    case 'thinking': {
      const message = typeof data.message === 'string' && data.message.trim() !== '' ? data.message : '正在理解你的问题…';
      const step = typeof data.step === 'string' ? data.step : null;
      return {
        ...state,
        phase: 'streaming',
        thinking: { message, step },
        messages: state.messages.map((m) =>
          m.role === 'assistant' && m.status === 'streaming' ? { ...m, status: 'streaming' } : m,
        ),
      };
    }
    case 'tool_call': {
      const payload = data as AgentToolCallData;
      const id = payload.toolCallId ?? payload.toolName ?? payload.tool ?? nextLocalId('tool');
      const toolName = payload.toolName ?? payload.tool ?? '工具调用';
      const label = payload.label ?? toolName;
      return {
        ...state,
        phase: 'streaming',
        toolCalls: upsertToolCall(state.toolCalls, id, {
          toolName,
          label,
          kind: payload.kind ?? 'read',
          summary: payload.summary ?? label,
          status: payload.status ?? 'running',
          errorMessage: null,
        }),
      };
    }
    case 'tool_result': {
      const payload = data as AgentToolResultData;
      const id = payload.toolCallId ?? payload.toolName ?? payload.tool ?? nextLocalId('tool');
      const toolName = payload.toolName ?? payload.tool ?? '工具调用';
      const label = payload.label ?? toolName;
      const existing = state.toolCalls.find((c) => c.id === id);
      return {
        ...state,
        phase: 'streaming',
        toolCalls: upsertToolCall(state.toolCalls, id, {
          toolName: existing?.toolName ?? toolName,
          label: existing?.label ?? label,
          kind: existing?.kind ?? 'read',
          summary: existing?.summary ?? label,
          status: payload.status ?? (payload.ok === false ? 'exec-failed' : 'success'),
          resultSummary: payload.summary ?? existing?.resultSummary ?? null,
          resultRef: payload.resultRef ?? existing?.resultRef ?? null,
          durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : existing?.durationMs ?? null,
          errorMessage: payload.error ?? null,
        }),
      };
    }
    case 'answer_delta': {
      const payload = data as AgentAnswerDeltaData;
      const chunk = typeof payload.delta === 'string' ? payload.delta : typeof payload.text === 'string' ? payload.text : '';
      if (chunk === '') return state;
      return {
        ...state,
        phase: 'streaming',
        messages: updateLastAssistant(state, (m) => ({ ...m, content: m.content + chunk, status: 'streaming' })),
      };
    }
    case 'approval_request': {
      const payload = data as AgentApprovalRequestData;
      const approvalId = payload.approvalId ?? null;
      const action = payload.action ?? 'unknown';
      const actionLabel = payload.actionLabel ?? '写操作';
      const title = payload.title ?? approvalPreviewTitle(payload.preview, actionLabel);
      const nextApproval: AgentApprovalState = {
        approvalId,
        action,
        actionLabel,
        title,
        status: payload.status ?? 'pending',
        expiresAt: payload.expiresAt ?? null,
        preview: payload.preview ?? null,
      };
      return {
        ...state,
        phase: 'streaming',
        approvals: [...state.approvals, nextApproval],
        messages: updateLastAssistant(state, (m) => ({ ...m, approvalPending: true })),
      };
    }
    case 'done': {
      const payload = data as AgentDoneData;
      const sources = Array.isArray(payload.sources) ? [...payload.sources] : [];
      const assistantStatus: AgentMessageStatus = payload.status === 'error' ? 'error' : 'completed';
      const intent = payload.intent ?? null;
      const nextMessages = updateLastAssistant(state, (m) => ({
        ...m,
        status: assistantStatus,
        sources,
        intent,
      }));
      const approvals =
        typeof payload.approvalId === 'string' && payload.approvalId !== ''
          ? state.approvals.some((a) => a.approvalId === payload.approvalId)
            ? state.approvals
            : [
                ...state.approvals,
                {
                  approvalId: payload.approvalId,
                  action: 'unknown',
                  actionLabel: '写操作',
                  title: '写操作审批',
                  status: 'pending',
                  expiresAt: null,
                  preview: null,
                },
              ]
          : state.approvals;
      return {
        ...state,
        phase: assistantStatus === 'error' ? 'error' : 'completed',
        thinking: null,
        messages: nextMessages,
        sources,
        approvals,
        errorMessage: assistantStatus === 'error' ? '本次回答未完成，请稍后重试。' : null,
      };
    }
    case 'error': {
      const message =
        typeof data.message === 'string' && data.message.trim() !== ''
          ? data.message
          : '本次回答未能完成，请稍后重试。';
      return {
        ...state,
        phase: 'error',
        thinking: null,
        errorMessage: message,
        messages: updateLastAssistant(state, (m) => ({
          ...m,
          content: m.content.trim() === '' ? message : m.content,
          status: 'error',
        })),
      };
    }
    default:
      return state;
  }
}

/** 流结束收口：确保界面状态与客户端汇总结果一致（已完成的 done/error 不重复改写） */
export function finalizeStream(
  state: AgentConversationState,
  result: { readonly status: 'completed' | 'error' | 'aborted' | 'incomplete'; readonly errorMessage?: string | null },
): AgentConversationState {
  if (result.status === 'completed') {
    return { ...state, phase: 'completed', thinking: null };
  }
  if (result.status === 'aborted') {
    return applyAborted(state);
  }
  if (result.status === 'incomplete') {
    const message = '回答在传输过程中中断，请重试。';
    return {
      ...state,
      phase: 'error',
      thinking: null,
      errorMessage: message,
      messages: updateLastAssistant(state, (m) => ({
        ...m,
        status: 'error',
        content: m.content.trim() === '' ? message : `${m.content}\n\n${message}`,
      })),
    };
  }
  if (state.phase === 'error') return { ...state, thinking: null };
  const message = result.errorMessage ?? '本次回答未能完成，请稍后重试。';
  return {
    ...state,
    phase: 'error',
    thinking: null,
    errorMessage: message,
    messages: updateLastAssistant(state, (m) => ({
      ...m,
      status: 'error',
      content: m.content.trim() === '' ? message : m.content,
    })),
  };
}

export function applyAborted(state: AgentConversationState): AgentConversationState {
  if (state.phase !== 'sending' && state.phase !== 'streaming') return state;
  return {
    ...state,
    phase: 'aborted',
    thinking: null,
    errorMessage: null,
    messages: updateLastAssistant(state, (m) => ({
      ...m,
      status: 'aborted',
      content: m.content.trim() === '' ? '已停止生成。' : m.content,
    })),
  };
}

export function failStream(state: AgentConversationState, message: string): AgentConversationState {
  return {
    ...state,
    phase: 'error',
    thinking: null,
    errorMessage: message,
    messages: updateLastAssistant(state, (m) => ({
      ...m,
      status: 'error',
      content: m.content.trim() === '' ? message : m.content,
    })),
  };
}

/** 是否正在等待回答（发送中 / 流式输出） */
export function isConversationBusy(state: AgentConversationState): boolean {
  return state.phase === 'sending' || state.phase === 'streaming';
}

/** 找到最后一条待审批（基础展示用；完整审批卡由 item 41 接入） */
export function pendingApprovalOf(state: AgentConversationState): AgentApprovalState | null {
  for (let i = state.approvals.length - 1; i >= 0; i -= 1) {
    if (state.approvals[i]!.status === 'pending') return state.approvals[i]!;
  }
  return null;
}

/* ───────────── 来源展示（业务标签优先，不裸内部字段名） ───────────── */

const SOURCE_TYPE_LABELS: Readonly<Record<string, string>> = {
  material: '物料档案',
  kitting: '齐套结果',
  plan: '计划行',
  planOrder: '计划行',
  'source-document': '来源单据',
  issue: '问题清单',
  run: '运算记录',
  approval: '审批请求',
  other: '来源',
};

export function sourceTypeLabel(type: string | null | undefined): string {
  if (typeof type !== 'string' || type === '') return '来源';
  return SOURCE_TYPE_LABELS[type] ?? '来源';
}

export function sourceDisplayText(source: AgentSourceRef): string {
  const label = source.label.trim();
  if (label !== '') return label;
  return `${sourceTypeLabel(source.type)} ${source.ref}`;
}

/* ───────────── 当前上下文条（真实数据派生） ───────────── */

export type ResourcePhase = 'loading' | 'ready' | 'unavailable' | 'error';

export interface AgentContextInput {
  readonly orgName: string | null;
  readonly orgId: string | null;
  readonly timeZone?: string | null;
  readonly runsPhase: ResourcePhase;
  readonly runs: readonly RunTask[] | null;
  readonly issuesPhase: ResourcePhase;
  readonly issues: readonly PlanIssue[] | null;
}

export interface AgentContextSummary {
  readonly orgLine: string;
  readonly runLine: string;
  readonly issuesLine: string;
  readonly showGoRuns: boolean;
  readonly latestRunId: string | null;
  readonly hasCompletedRun: boolean;
}

export function pickLatestCompletedRun(runs: readonly RunTask[] | null | undefined): RunTask | null {
  if (!Array.isArray(runs)) return null;
  const completed = runs.filter((r) => r.stage === 'completed');
  if (completed.length === 0) return null;
  const time = (r: RunTask): number => {
    const raw = r.endedAt ?? r.startedAt;
    if (typeof raw !== 'string' || raw === '') return 0;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? 0 : ms;
  };
  return [...completed].sort((a, b) => time(b) - time(a))[0] ?? null;
}

function truncateRunId(id: string): string {
  // 业务展示不裸完整内部编号：保留可核对前缀即可
  return id.length <= 18 ? id : `${id.slice(0, 18)}…`;
}

export function deriveContextSummary(input: AgentContextInput): AgentContextSummary {
  const orgLabel = input.orgName?.trim() ? input.orgName.trim() : input.orgId ? '当前账套' : '账套未确认';
  const orgLine = `当前账套：${orgLabel}`;

  let runLine = '最近运算：正在读取…';
  let showGoRuns = false;
  let latestRunId: string | null = null;
  let hasCompletedRun = false;

  if (input.runsPhase === 'loading') {
    runLine = '最近运算：正在读取…';
  } else if (input.runsPhase === 'unavailable') {
    runLine = '最近运算：暂时无法读取运算记录';
  } else if (input.runsPhase === 'error') {
    runLine = '最近运算：暂时无法确认最近一次运算';
  } else {
    const latest = pickLatestCompletedRun(input.runs);
    if (latest === null) {
      runLine = '尚未完成运算';
      showGoRuns = true;
    } else {
      hasCompletedRun = true;
      latestRunId = latest.runId;
      const when = orgDateTime(latest.endedAt ?? latest.startedAt, input.timeZone ?? null);
      const snapshot = latest.snapshotDate || '—';
      const sampleNote = latest.inputContainsSampleData ? '（含示例数据）' : '';
      runLine = `最近运算：${when} · 快照日 ${snapshot} · 运算编号 ${truncateRunId(latest.runId)}${sampleNote}`;
    }
  }

  let issuesLine: string;
  if (!hasCompletedRun) {
    issuesLine = '数据问题：等待首次运算后汇总';
  } else if (input.issuesPhase === 'loading') {
    issuesLine = '数据问题：正在读取…';
  } else if (input.issuesPhase === 'unavailable' || input.issuesPhase === 'error') {
    issuesLine = '数据问题：暂时无法读取';
  } else if (!Array.isArray(input.issues)) {
    issuesLine = '数据问题：暂时无法读取';
  } else if (input.issues.length === 0) {
    issuesLine = '数据问题 0 项';
  } else {
    issuesLine = `数据问题 ${input.issues.length} 项`;
  }

  return { orgLine, runLine, issuesLine, showGoRuns, latestRunId, hasCompletedRun };
}

/* ───────────── 规则助手 / 能力提示（单条，业务化） ───────────── */

export type AgentNoticeTone = 'info' | 'warning' | 'error';

export interface AgentAssistantNotice {
  readonly tone: AgentNoticeTone;
  readonly text: string;
  readonly canAsk: boolean;
  readonly retryable: boolean;
}

export interface AgentToolsStateInput {
  readonly phase: ResourcePhase;
  readonly tools: {
    readonly assistantAvailable: boolean;
    readonly availabilityMessage: string | null;
    readonly assistantMode: string;
    readonly modelNotice: string | null;
  } | null;
  readonly errorText: string | null;
}

export function deriveAssistantNotice(input: AgentToolsStateInput): AgentAssistantNotice | null {
  if (input.phase === 'loading') {
    return { tone: 'info', text: '正在确认助手能力…', canAsk: true, retryable: false };
  }
  if (input.phase === 'unavailable') {
    return {
      tone: 'error',
      text: '本机服务尚未启动，暂时无法确认助手能力；请启动本机服务后重试。',
      canAsk: false,
      retryable: true,
    };
  }
  if (input.phase === 'error') {
    return {
      tone: 'error',
      text: input.errorText ?? '当前无法读取助手能力，请稍后重试。',
      canAsk: false,
      retryable: true,
    };
  }
  const tools = input.tools;
  if (tools === null) return null;
  if (!tools.assistantAvailable) {
    return {
      tone: 'warning',
      text: tools.availabilityMessage ?? '当前无法使用智能助手，请联系管理员确认许可与角色权限。',
      canAsk: false,
      retryable: false,
    };
  }
  if (tools.assistantMode === 'rules') {
    return {
      tone: 'info',
      text: tools.modelNotice ?? AGENT_RULES_FALLBACK_NOTICE,
      canAsk: true,
      retryable: false,
    };
  }
  if (typeof tools.modelNotice === 'string' && tools.modelNotice.trim() !== '') {
    return { tone: 'info', text: tools.modelNotice, canAsk: true, retryable: false };
  }
  return null;
}

/* ───────────── 会话列表展示 ───────────── */

export interface AgentSessionListDisplay {
  readonly kind: 'loading' | 'unavailable' | 'error' | 'empty' | 'ready';
  readonly text: string;
}

export function deriveSessionListDisplay(input: {
  readonly loading: boolean;
  readonly unavailable: boolean;
  readonly errorText: string | null;
  readonly items: readonly AgentSessionView[] | null;
}): AgentSessionListDisplay {
  if (input.loading) return { kind: 'loading', text: '正在加载会话历史…' };
  if (input.unavailable) {
    return { kind: 'unavailable', text: '本机服务尚未启动，暂时无法读取会话历史。' };
  }
  if (input.errorText !== null) return { kind: 'error', text: input.errorText };
  if (!Array.isArray(input.items) || input.items.length === 0) {
    return { kind: 'empty', text: '还没有会话，输入一个计划问题开始吧。' };
  }
  return { kind: 'ready', text: '会话历史' };
}

/* ───────────── 回答正文分段（按空行/换行保持结构） ───────────── */

export function answerParagraphs(text: string): string[] {
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized.trim() === '') return [];
  return normalized
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

/* ════════════════════════════════════════════════════════════════════════
 * 助手首屏「四卡」派生（doc 68 · Agent 页 S02 对齐批）
 *
 * 纪律（与 S02 的差异必须说清，不许为了像而造数）：
 *  - S02 的热力按**消息**时间聚合；MRP 侧只有 `GET /api/v1/agent/sessions` 的会话级时间戳
 *    （消息时间在会话详情里，逐会话取要 N 次请求）⇒ 本卡按**会话更新时间**聚合，
 *    卡片副标题就把口径写出来，不冒充消息级热力；
 *  - 跨会话「待审批总数」**没有接口**（审批只随会话详情返回）⇒ 审批卡只看**当前会话**，
 *    入口页给诚实空态并说明为什么，不做假 0；
 *  - 全部函数接受注入的 `now` 与 `timeZone`，日期桶用 `orgDate` 的组织时区日历键，
 *    于是单测可在无 DOM、无服务环境下逐值断言（仓内壳包同一可测性口径）。
 * ════════════════════════════════════════════════════════════════════════ */

/** 活跃轨迹窗口：12 周 × 7 天（与 S02 的 40 周不同形——MRP 是工作日工具，12 周足够且一屏放得下） */
export const AGENT_ACTIVITY_WEEKS = 12;
const DAY_MS = 86_400_000;

export interface AgentActivityDay {
  /** 组织时区下的日历日 `YYYY-MM-DD` */
  readonly date: string;
  readonly count: number;
}

export interface AgentActivitySummary {
  /** 旧 → 新，长度恒为 weeks*7（不足前补 0，避免「只有 3 天有数据」被读成「只跑了 3 天」） */
  readonly days: readonly AgentActivityDay[];
  readonly total: number;
  readonly activeDays: number;
  readonly max: number;
  readonly weeks: number;
  /** 数据不可用时卡片显式说明，不画一张全 0 的假热力 */
  readonly state: 'loading' | 'unavailable' | 'ready';
  readonly scopeNote: string;
}

export function buildSessionActivity(input: {
  readonly sessions: readonly AgentSessionView[] | null;
  readonly loading: boolean;
  readonly unavailable: boolean;
  readonly now: Date;
  readonly timeZone: string | null;
  readonly weeks?: number;
}): AgentActivitySummary {
  const weeks = input.weeks ?? AGENT_ACTIVITY_WEEKS;
  const state: AgentActivitySummary['state'] = input.loading
    ? 'loading'
    : input.unavailable
      ? 'unavailable'
      : 'ready';
  const scopeNote = `按会话更新时间聚合 · 近 ${String(weeks)} 周`;
  if (state !== 'ready') {
    return { days: [], total: 0, activeDays: 0, max: 0, weeks, state, scopeNote };
  }
  const counts = new Map<string, number>();
  for (const session of input.sessions ?? []) {
    const key = orgDate(session.updatedAt, input.timeZone);
    if (key === '—') continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const todayKey = orgDate(input.now, input.timeZone);
  const anchor = todayKey === '—' ? input.now.toISOString().slice(0, 10) : todayKey;
  const base = Date.parse(`${anchor}T00:00:00Z`);
  const days: AgentActivityDay[] = [];
  for (let i = weeks * 7 - 1; i >= 0; i -= 1) {
    const date = new Date(base - i * DAY_MS).toISOString().slice(0, 10);
    days.push({ date, count: counts.get(date) ?? 0 });
  }
  const total = days.reduce((sum, day) => sum + day.count, 0);
  return {
    days,
    total,
    activeDays: days.filter((day) => day.count > 0).length,
    max: days.reduce((m, day) => (day.count > m ? day.count : m), 0),
    weeks,
    state,
    scopeNote,
  };
}

export interface AgentRecentItem {
  readonly sessionId: string;
  readonly title: string;
  /** 相对时间文案（刚刚 / N 分钟前 / N 小时前 / N 天前 / 日期） */
  readonly at: string;
}

export function pickRecentSessions(
  sessions: readonly AgentSessionView[] | null,
  input: { readonly now: Date; readonly limit?: number },
): AgentRecentItem[] {
  const limit = input.limit ?? 3;
  return [...(sessions ?? [])]
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, limit)
    .map((session) => ({
      sessionId: session.sessionId,
      title: formatSessionTitle(session.title),
      at: relativeTimeText(session.updatedAt, input.now),
    }));
}

/** 相对时间（不显示裸时间戳；跨年退到日期） */
export function relativeTimeText(iso: string | null | undefined, now: Date): string {
  const ms = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(ms)) return '时间未知';
  const diff = now.getTime() - ms;
  if (diff < 0) return '刚刚';
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${String(Math.floor(diff / 60_000))} 分钟前`;
  if (diff < 86_400_000) return `${String(Math.floor(diff / 3_600_000))} 小时前`;
  if (diff < 30 * 86_400_000) return `${String(Math.floor(diff / 86_400_000))} 天前`;
  return new Date(ms).toISOString().slice(0, 10);
}

export interface AgentApprovalQueue {
  readonly pending: number;
  readonly approved: number;
  readonly rejected: number;
  readonly total: number;
  /** 进度文案：已处置 / 总数（无审批时 null ⇒ 卡片走诚实空态，不画 0% 进度条） */
  readonly progressText: string | null;
}

export function summarizeApprovalQueue(
  approvals: readonly AgentApprovalState[] | null | undefined,
): AgentApprovalQueue {
  const rows = approvals ?? [];
  const pending = rows.filter((a) => a.status === 'pending').length;
  const approved = rows.filter((a) => a.status === 'approved').length;
  const rejected = rows.filter((a) => a.status === 'rejected').length;
  const decided = approved + rejected;
  return {
    pending,
    approved,
    rejected,
    total: rows.length,
    progressText: rows.length === 0 ? null : `已处置 ${String(decided)} / 共 ${String(rows.length)} 项`,
  };
}

export interface AgentMonthRunSummary {
  readonly state: 'loading' | 'unavailable' | 'ready';
  readonly monthLabel: string;
  readonly monthCount: number;
  readonly completed: number;
  readonly failed: number;
  readonly running: number;
  /** 最近一次完成运算的快照日（组织时区日历日）；无则 null */
  readonly latestSnapshotDate: string | null;
  /** 该次运算的数据问题数；接口未取到 = null（**不是 0**，0 与未知必须分开） */
  readonly issuesCount: number | null;
  readonly issuesState: 'loading' | 'unavailable' | 'error' | 'ready' | 'none';
}

export function buildMonthRunSummary(input: {
  readonly runs: readonly RunTask[] | null;
  readonly loading: boolean;
  readonly unavailable: boolean;
  readonly now: Date;
  readonly timeZone: string | null;
  readonly issuesPhase: 'loading' | 'unavailable' | 'error' | 'ready' | 'none';
  readonly issues: readonly PlanIssue[] | number[] | null;
}): AgentMonthRunSummary {
  const monthKey = orgDate(input.now, input.timeZone).slice(0, 7);
  const base: AgentMonthRunSummary = {
    state: input.loading ? 'loading' : input.unavailable ? 'unavailable' : 'ready',
    monthLabel: `本月（${monthKey}）`,
    monthCount: 0,
    completed: 0,
    failed: 0,
    running: 0,
    latestSnapshotDate: null,
    issuesCount: null,
    issuesState: input.issuesPhase,
  };
  const runs = input.runs ?? [];
  const inMonth = runs.filter((run) => orgDate(run.startedAt, input.timeZone).slice(0, 7) === monthKey);
  const latest = pickLatestCompletedRun(runs);
  return {
    ...base,
    monthCount: inMonth.length,
    completed: inMonth.filter((run) => run.stage === 'completed').length,
    failed: inMonth.filter((run) => run.stage === 'failed').length,
    // 未走完的（排队 / 各阶段进行中被读到的）都算「进行中」，与 RunStage 枚举同源、不自造状态值
    running: inMonth.filter((run) => run.stage !== 'completed' && run.stage !== 'failed').length,
    latestSnapshotDate: latest?.snapshotDate ?? null,
    // 「等待首次运算」与「读不到」是两件事：前者 issuesState='none'，后者保持 loading/unavailable
    issuesCount:
      input.issuesPhase !== 'ready' || !Array.isArray(input.issues)
        ? null
        : (input.issues as readonly unknown[]).length,
  };
}

/* ───────────── 快捷 chips：预填 composer（不直接发送） ───────────── */

export interface AgentComposerPrefill {
  readonly text: string;
  readonly intent: string | null;
  /** 递增令牌：同一条 chip 连点两次也要重新聚焦（值相同不会被 React 当成无变化） */
  readonly token: number;
}

/** chip 点击 → 预填载荷（保留 intent，于是预填后按发送与原先直接发送走同一条通道） */
export function prefillFromSuggestion(suggestion: AgentSuggestion, token: number): AgentComposerPrefill {
  return { text: suggestion.prompt, intent: suggestion.intent ?? null, token };
}

/**
 * 把文本写进受控 textarea（affectUI composer 内部是 React 受控 input，只能走原生 setter + input 事件）。
 * 目标对象与事件派发**全部注入**，因此可在无 DOM 环境单测（见 agentUi.test.ts 的 fake textarea 断言）。
 */
export function applyComposerText(
  target: { value: string } | null,
  text: string,
  deps: {
    readonly nativeSetter?: (target: { value: string }, value: string) => void;
    readonly dispatch?: (target: { value: string }) => void;
    readonly focus?: () => void;
  } = {},
): { readonly applied: boolean; readonly value: string } {
  if (target === null || target === undefined) return { applied: false, value: '' };
  const setter = deps.nativeSetter ?? defaultNativeSetter;
  setter(target, text);
  (deps.dispatch ?? defaultDispatch)?.(target);
  deps.focus?.();
  return { applied: true, value: text };
}

function defaultNativeSetter(target: { value: string }, value: string): void {
  const proto = Object.getPrototypeOf(target) as { value?: unknown } | null;
  const descriptor = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : undefined;
  const setter = descriptor && typeof descriptor.set === 'function' ? descriptor.set : undefined;
  if (setter) setter.call(target, value);
  else target.value = value;
}

function defaultDispatch(target: { value: string }): void {
  const dispatchable = target as unknown as { dispatchEvent?: (event: Event) => void; Event?: typeof Event };
  dispatchable.dispatchEvent?.(new Event('input', { bubbles: true }));
}


/* ───────────── 角色与工作区入口清单（doc 68：从退役壳搬来，避免活代码引用退役文件） ───────────── */

const ROLE_LABELS: Readonly<Record<string, string>> = {
  admin: '管理员',
  approver: '审批人',
  planner: '计划员',
  readonly: '只读',
  'api-caller': '接口调用方',
  solo: '单人账号',
};

export function agentRoleLabel(roles: readonly string[] | null | undefined): string {
  if (!Array.isArray(roles) || roles.length === 0) return '成员';
  const labels: string[] = [];
  for (const role of roles) {
    const label = ROLE_LABELS[role] ?? '成员';
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.join('、');
}

export type AgentLicenseState = 'ok' | 'readonly' | 'unknown';

export interface AgentWorkspaceLink {
  readonly to: string;
  readonly label: string;
  readonly hint?: string;
}

/** 助手页「工作区」下钻清单（会话面板内使用；rail 导航项由 buildMrpNavItems 一处给出，不做第二套） */
export const AGENT_WORKSPACE_LINKS: readonly AgentWorkspaceLink[] = [
  { to: '/runs/current/plans', label: '计划结果', hint: '行动中心、五张详表与导出' },
  { to: '/runs', label: '运算', hint: '运算参数、任务与重试' },
  { to: '/master/materials', label: '数据维护', hint: '主数据与导入' },
  { to: '/settings/organizations', label: '设置', hint: '组织、用户、审计与许可' },
  { to: '/settings/license', label: '许可', hint: '许可状态与续期入口' },
];
