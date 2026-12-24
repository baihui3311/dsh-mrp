/**
 * Agent 会话 API 客户端（item 40 · AI 原生 R1 前端第一批）。
 *
 * 纯增量：不改变 `createApiClient` 既有 `request` 语义；SSE 走 `client.stream`
 * （复用同一套 `x-session` 头、401 清令牌 + X-01 统一跳转与错误体解析，不重复实现 401 跳转）。
 *
 * 契约来源：docs/110（item 46 后端）——
 *  - `POST /api/v1/agent/sessions`（新建会话）
 *  - `GET  /api/v1/agent/sessions`（当前组织 + 用户历史）
 *  - `GET  /api/v1/agent/sessions/{id}`（详情 + 消息 / 工具调用 / 审批）
 *  - `POST /api/v1/agent/sessions/{id}/messages`（SSE：`thinking → tool_call → tool_result →
 *    answer_delta* → (approval_request) → done`；异常 `error`）
 *  - `POST /api/v1/agent/sessions/{sessionId}/approvals/{approvalId}`（审批决定）
 *  - `GET  /api/v1/agent/tools`（能力目录 / 规则助手提示）
 *
 * 本文件不伪造任何数据：SSE 逐事件解析并回调；异常 JSON 容错为 `valid:false` 事件并继续读流；
 * 流中断 / 无 done 时如实返回 `incomplete`，由界面给业务化诚实提示。
 */
import { ApiUnavailableError, type ApiClient } from './client';

/* ───────────── 响应实体（与 docs/110 序列化形状一致） ───────────── */

export interface AgentSessionView {
  readonly sessionId: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly title: string;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentSourceRef {
  readonly type: string;
  readonly ref: string;
  readonly label: string;
}

export interface AgentMessageView {
  readonly messageId: string;
  readonly sessionId: string;
  readonly sequence: number;
  readonly role: string;
  readonly content: string;
  readonly intent: string | null;
  readonly status: string;
  readonly metadata: unknown;
  readonly createdAt: string;
}

export interface AgentToolCallView {
  readonly callId: string;
  readonly sessionId: string;
  readonly messageId: string | null;
  readonly toolName: string;
  readonly toolKind: string;
  readonly tool?: string;
  readonly params: unknown;
  readonly resultSummary: string | null;
  readonly resultRef: string | null;
  readonly result: unknown;
  readonly status: string;
  readonly durationMs: number;
  readonly errorMessage: string | null;
  readonly createdAt: string;
}

export interface AgentApprovalView {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly messageId: string | null;
  readonly action: string;
  readonly actionLabel: string;
  readonly tool?: string;
  readonly toolName?: string;
  readonly params: unknown;
  readonly preview: unknown;
  readonly status: string;
  readonly statusLabel: string;
  readonly decisionBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionReason: string | null;
  readonly idempotencyKey: string | null;
  readonly decisionIdempotencyKey: string | null;
  readonly executionResult: unknown;
  readonly errorMessage: string | null;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentSessionDetail extends AgentSessionView {
  readonly session: AgentSessionView;
  readonly messages: readonly AgentMessageView[];
  readonly toolCalls: readonly AgentToolCallView[];
  readonly approvals: readonly AgentApprovalView[];
}

export interface AgentSessionListResponse {
  readonly items: readonly AgentSessionView[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

export interface AgentCapabilityView {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly kind: string;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly requiresApproval: boolean;
}

export interface AgentToolsResponse {
  readonly organizationId: string;
  readonly assistantAvailable: boolean;
  readonly availabilityMessage: string | null;
  readonly assistantMode: string;
  readonly modelNotice: string | null;
  readonly capabilities: readonly AgentCapabilityView[];
}

export interface AgentApprovalDecisionResponse {
  readonly approvalId: string;
  readonly status: string;
  readonly statusLabel: string;
  readonly executionResult: unknown;
  readonly changeSummary?: unknown;
  readonly approval: AgentApprovalView;
  readonly idempotent: boolean;
}

/* ───────────── SSE 解析（纯函数 / 分块边界 / 多行 data / 异常 JSON 容错） ───────────── */

export interface RawSseFrame {
  readonly event: string;
  readonly data: string;
}

export interface SseParserState {
  readonly buffer: string;
  readonly eventName: string;
  readonly dataLines: readonly string[];
}

export const EMPTY_SSE_PARSER_STATE: SseParserState = {
  buffer: '',
  eventName: '',
  dataLines: [],
};

export interface SseFeedResult {
  readonly state: SseParserState;
  readonly frames: readonly RawSseFrame[];
}

/**
 * 喂一段文本（任意分块边界）给 SSE 解析器，返回完整帧与新的解析状态（纯函数，不改入参）。
 *
 * 覆盖：`event:` / `data:` / 多行 `data:`（换行拼接）/ 注释行 `:` / CRLF 与跨块 CRLF /
 * 同一块多事件 / 事件被任意切开（行内、字段内、JSON 内）/ 空行触发派发。
 */
export function feedSseParser(state: SseParserState, chunk: string): SseFeedResult {
  let buffer = state.buffer + chunk;
  let eventName = state.eventName;
  const dataLines = [...state.dataLines];
  const frames: RawSseFrame[] = [];

  const dispatch = (): void => {
    if (dataLines.length > 0) {
      frames.push({ event: eventName === '' ? 'message' : eventName, data: dataLines.join('\n') });
    }
    eventName = '';
    dataLines.length = 0;
  };

  while (buffer.length > 0) {
    let lineEnd = -1;
    for (let i = 0; i < buffer.length; i += 1) {
      const ch = buffer[i];
      if (ch === '\n' || ch === '\r') {
        lineEnd = i;
        break;
      }
    }
    if (lineEnd < 0) break;

    const ch = buffer[lineEnd];
    // 跨块 CRLF：若 `\r` 恰在块尾，保留到下一块再判定（避免把 `\r\n` 误拆成两个换行）
    if (ch === '\r' && lineEnd === buffer.length - 1) break;

    let consume = 1;
    if (ch === '\r' && buffer[lineEnd + 1] === '\n') consume = 2;
    const line = buffer.slice(0, lineEnd);
    buffer = buffer.slice(lineEnd + consume);

    if (line === '') {
      dispatch();
      continue;
    }
    if (line.startsWith(':')) continue; // 注释 / 心跳（`: ping`）

    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
    // `id` / `retry` 等字段本前端不使用，按规范忽略
  }

  return { state: { buffer, eventName, dataLines }, frames };
}

/** 流结束时冲刷：把缓冲中未以空行结尾的最后一个事件也按规范尽量派发 */
export function finishSseParser(state: SseParserState): RawSseFrame[] {
  const frames: RawSseFrame[] = [];
  let pending = state;
  if (pending.buffer !== '') {
    pending = feedSseParser(pending, '\n').state;
  }
  const flushed = feedSseParser(pending, '\n');
  frames.push(...flushed.frames);
  return frames;
}

export interface AgentSseEvent {
  readonly event: string;
  readonly data: Record<string, unknown> | null;
  readonly raw: string;
  /** data 是否为合法 JSON 对象（异常 JSON / 非对象 → false，不抛错） */
  readonly valid: boolean;
}

/** 把原始帧转为事件对象：非法 JSON 不抛错，标记 `valid:false` 由调用方诚实处理 */
export function parseAgentSseFrame(frame: RawSseFrame): AgentSseEvent {
  try {
    const parsed: unknown = JSON.parse(frame.data);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { event: frame.event, data: parsed as Record<string, unknown>, raw: frame.data, valid: true };
    }
    return { event: frame.event, data: null, raw: frame.data, valid: false };
  } catch {
    return { event: frame.event, data: null, raw: frame.data, valid: false };
  }
}

/* ───────────── SSE 事件数据形状（宽松读取，未知字段保留给 item 41 富组件使用） ───────────── */

export interface AgentThinkingData {
  readonly message?: string;
  readonly step?: string;
  readonly [key: string]: unknown;
}

export interface AgentToolCallData {
  readonly toolCallId?: string;
  readonly tool?: string;
  readonly toolName?: string;
  readonly label?: string;
  readonly kind?: string;
  readonly summary?: string;
  readonly params?: unknown;
  readonly status?: string;
  readonly [key: string]: unknown;
}

export interface AgentToolResultData {
  readonly toolCallId?: string;
  readonly tool?: string;
  readonly toolName?: string;
  readonly label?: string;
  readonly ok?: boolean;
  readonly status?: string;
  readonly summary?: string;
  readonly rowCount?: number;
  readonly resultRef?: string | null;
  readonly durationMs?: number;
  readonly error?: string | null;
  readonly [key: string]: unknown;
}

export interface AgentAnswerDeltaData {
  readonly delta?: string;
  readonly text?: string;
  readonly [key: string]: unknown;
}

export interface AgentApprovalRequestData {
  readonly approvalId?: string;
  readonly sessionId?: string;
  readonly action?: string;
  readonly actionLabel?: string;
  readonly tool?: string;
  readonly toolName?: string;
  readonly title?: string;
  readonly preview?: unknown;
  readonly status?: string;
  readonly expiresAt?: string;
  readonly createdAt?: string;
  readonly [key: string]: unknown;
}

export interface AgentDoneData {
  readonly sessionId?: string;
  readonly messageId?: string;
  readonly status?: string;
  readonly intent?: string;
  readonly approvalId?: string | null;
  readonly sources?: readonly AgentSourceRef[];
  readonly [key: string]: unknown;
}

export interface AgentSseErrorData {
  readonly message?: string;
  readonly sessionId?: string;
  readonly messageId?: string;
  readonly [key: string]: unknown;
}

export interface AgentSseHandlers {
  /** 所有事件（含异常 JSON 标记 valid:false）——供 item 41 富组件扩展 */
  readonly onEvent?: (event: AgentSseEvent) => void;
  /** 异常 JSON / 非对象事件（不中断读流，由界面决定诚实提示或忽略） */
  readonly onMalformedEvent?: (event: AgentSseEvent) => void;
  readonly onThinking?: (data: AgentThinkingData) => void;
  readonly onToolCall?: (data: AgentToolCallData) => void;
  readonly onToolResult?: (data: AgentToolResultData) => void;
  readonly onAnswerDelta?: (data: AgentAnswerDeltaData) => void;
  readonly onApprovalRequest?: (data: AgentApprovalRequestData) => void;
  readonly onDone?: (data: AgentDoneData) => void;
  readonly onError?: (data: AgentSseErrorData) => void;
}

export type AgentSendMessageOptions = {
  /** 事件回调（可选；也可只用返回值里的 events / answer） */
  readonly handlers?: AgentSseHandlers;
  /** 用户主动中断（停止生成 / 切换会话 / 登出） */
  readonly signal?: AbortSignal;
  /** 显式意图（建议问题映射；不传由后端确定性路由） */
  readonly intent?: string;
};

export interface AgentSendMessageResult {
  /** `completed`：收到 done 且非错误；`error`：收到 error；`aborted`：用户取消；`incomplete`：流结束但无 done/error */
  readonly status: 'completed' | 'error' | 'aborted' | 'incomplete';
  readonly events: readonly AgentSseEvent[];
  readonly answer: string;
  readonly done: AgentDoneData | null;
  readonly error: AgentSseErrorData | null;
  readonly malformedEvents: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAbortError(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError';
}

/** 读取取消态（避免 TS 对只读的 `AbortSignal.aborted` 做错误收窄） */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/* ───────────── Agent API 门面 ───────────── */

export interface AgentApi {
  createSession(title?: string): Promise<AgentSessionView>;
  listSessions(options?: { readonly page?: number; readonly pageSize?: number }): Promise<AgentSessionListResponse>;
  getSession(sessionId: string): Promise<AgentSessionDetail>;
  sendMessageStream(
    sessionId: string,
    content: string,
    options?: AgentSendMessageOptions,
  ): Promise<AgentSendMessageResult>;
  decideApproval(
    sessionId: string,
    approvalId: string,
    decision: 'approve' | 'reject',
    reason?: string,
  ): Promise<AgentApprovalDecisionResponse>;
  getTools(): Promise<AgentToolsResponse>;
}

/**
 * 读取 SSE 响应体，逐事件回调并汇总结果。
 * 不消费非 2xx（由 `client.stream` 抛 `ApiError` / `ApiUnavailableError`）。
 */
async function consumeAgentSse(
  response: Response,
  handlers: AgentSseHandlers | undefined,
  signal: AbortSignal | undefined,
): Promise<AgentSendMessageResult> {
  const events: AgentSseEvent[] = [];
  let malformedEvents = 0;
  let answer = '';
  let done: AgentDoneData | null = null;
  let error: AgentSseErrorData | null = null;
  let aborted = signalAborted(signal);

  const dispatchFrames = (frames: readonly RawSseFrame[]): void => {
    for (const frame of frames) {
      const parsed = parseAgentSseFrame(frame);
      events.push(parsed);
      handlers?.onEvent?.(parsed);
      if (!parsed.valid || parsed.data === null) {
        malformedEvents += 1;
        handlers?.onMalformedEvent?.(parsed);
        continue;
      }
      const data = parsed.data;
      switch (parsed.event) {
        case 'thinking':
          handlers?.onThinking?.(data as AgentThinkingData);
          break;
        case 'tool_call':
          handlers?.onToolCall?.(data as AgentToolCallData);
          break;
        case 'tool_result':
          handlers?.onToolResult?.(data as AgentToolResultData);
          break;
        case 'answer_delta': {
          const payload = data as AgentAnswerDeltaData;
          const chunk = typeof payload.delta === 'string' ? payload.delta : typeof payload.text === 'string' ? payload.text : '';
          answer += chunk;
          handlers?.onAnswerDelta?.(payload);
          break;
        }
        case 'approval_request':
          handlers?.onApprovalRequest?.(data as AgentApprovalRequestData);
          break;
        case 'done':
          done = data as AgentDoneData;
          handlers?.onDone?.(done);
          break;
        case 'error':
          error = data as AgentSseErrorData;
          handlers?.onError?.(error);
          break;
        default:
          // 未知事件保留在 events 中，交给 item 41 / 调试使用，不中断读流
          break;
      }
    }
  };

  if (response.body === null) {
    throw new ApiUnavailableError('/api/v1/agent/sessions/{id}/messages');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let parserState = EMPTY_SSE_PARSER_STATE;

  try {
    while (true) {
      if (signalAborted(signal)) {
        aborted = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      const { done: streamDone, value } = await reader.read();
      if (streamDone) break;
      if (value === undefined) continue;
      const text = decoder.decode(value, { stream: true });
      const fed = feedSseParser(parserState, text);
      parserState = fed.state;
      dispatchFrames(fed.frames);
      if (signalAborted(signal)) {
        aborted = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    if (!aborted) {
      const tail = decoder.decode();
      if (tail !== '') {
        const fed = feedSseParser(parserState, tail);
        parserState = fed.state;
        dispatchFrames(fed.frames);
      }
      dispatchFrames(finishSseParser(parserState));
    }
  } catch (err) {
    if (signalAborted(signal) || isAbortError(err)) {
      aborted = true;
    } else {
      throw err;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* 某些实现不支持手动释放锁：忽略 */
    }
  }

  let status: AgentSendMessageResult['status'];
  if (aborted) status = 'aborted';
  else if (error !== null) status = 'error';
  else if (done !== null) status = 'completed';
  else status = 'incomplete';

  return { status, events, answer, done, error, malformedEvents };
}

export function createAgentApi(client: ApiClient): AgentApi {
  return {
    createSession: (title) =>
      client.request<AgentSessionView>('/api/v1/agent/sessions', {
        method: 'POST',
        body: title === undefined || title.trim() === '' ? {} : { title },
      }),

    listSessions: (options) => {
      const page = options?.page;
      const pageSize = options?.pageSize;
      const query =
        page !== undefined || pageSize !== undefined
          ? `?page=${String(page ?? 1)}&pageSize=${String(pageSize ?? 50)}`
          : '';
      return client.request<AgentSessionListResponse>(`/api/v1/agent/sessions${query}`);
    },

    getSession: (sessionId) =>
      client.request<AgentSessionDetail>(`/api/v1/agent/sessions/${encodeURIComponent(sessionId)}`),

    sendMessageStream: async (sessionId, content, options) => {
      if (typeof client.stream !== 'function') {
        // 自定义测试桩未实现流式通道时诚实失败，不伪造回答
        throw new ApiUnavailableError(`/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/messages`);
      }
      let response: Response;
      try {
        response = await client.stream(
          `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/messages`,
          {
            method: 'POST',
            body: options?.intent === undefined ? { content } : { content, intent: options.intent },
            signal: options?.signal,
          },
        );
      } catch (err) {
        // 用户在请求发出阶段就取消：按 aborted 返回，不误报接口不可用
        if (signalAborted(options?.signal) || isAbortError(err)) {
          return { status: 'aborted', events: [], answer: '', done: null, error: null, malformedEvents: 0 };
        }
        throw err;
      }
      return consumeAgentSse(response, options?.handlers, options?.signal);
    },

    decideApproval: (sessionId, approvalId, decision, reason) =>
      client.request<AgentApprovalDecisionResponse>(
        `/api/v1/agent/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
        {
          method: 'POST',
          body: reason === undefined ? { decision } : { decision, reason },
        },
      ),

    getTools: () => client.request<AgentToolsResponse>('/api/v1/agent/tools'),
  };
}

/** 供外部（item 41 / 测试）判断对象是否为合法记录 */
export function isAgentRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}
