/**
 * item 40 · Agent SSE 客户端与解析测试（无 jsdom、无真实 5089 / .dev-data）。
 *
 * 覆盖：
 *  - 纯函数 SSE 解析：分块边界（行内 / CRLF / JSON 内 / 逐字符）、多行 data、注释心跳、
 *    同块多事件、大事件、异常 JSON 容错；
 *  - mock ReadableStream/fetch 走 `createAgentApi` 全链路：x-session 头、POST body、
 *    事件顺序回调、answer 拼接、done/error/incomplete/aborted、异常事件继续读流；
 *  - 401 复用 X-01：清本地令牌 + 通知统一跳转 + 仍抛 ApiError；
 *  - 会话/审批/工具目录端点路径与请求体。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  ApiUnavailableError,
  EMPTY_SSE_PARSER_STATE,
  createAgentApi,
  createApiClient,
  feedSseParser,
  finishSseParser,
  getSessionToken,
  parseAgentSseFrame,
  setSessionToken,
  setUnauthorizedHandler,
  type AgentSseHandlers,
  type RawSseFrame,
  type SseParserState,
} from '../src/index';

afterEach(() => {
  setSessionToken('');
  setUnauthorizedHandler(null);
});

function enc(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function streamResponse(chunks: string[], init: { status?: number; headers?: Record<string, string> } = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(enc(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: init.status ?? 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', ...(init.headers ?? {}) },
  });
}

const SSE_OK = [
  `event: thinking\ndata: {"message":"正在理解你的问题","step":"understand"}\n\n`,
  `event: tool_call\ndata: {"toolCallId":"T1","toolName":"query_kitting","label":"查询齐套","kind":"read","summary":"查询齐套","status":"success"}\n\n`,
  `event: tool_result\ndata: {"toolCallId":"T1","toolName":"query_kitting","ok":true,"status":"success","summary":"2 条缺口","rowCount":2,"durationMs":12}\n\n`,
  `: ping\n\n`,
  `event: answer_delta\ndata: {"delta":"结论：","text":"结论："}\n\n`,
  `event: answer_delta\ndata: {"delta":"有 2 颗料影响交期。","text":"有 2 颗料影响交期。"}\n\n`,
  `event: approval_request\ndata: {"approvalId":"AGAP-1","action":"trigger_run","actionLabel":"重新运算","title":"重新运算并对比变化","status":"pending"}\n\n`,
  `event: done\ndata: {"sessionId":"AGSESS-1","messageId":"AGMSG-2","status":"completed","intent":"shortage_impact","sources":[{"type":"material","ref":"RM-LED-3030","label":"物料 RM-LED-3030"}]}\n\n`,
].join('');

describe('SSE 纯函数解析', () => {
  function feedAll(chunks: string[]): { frames: RawSseFrame[]; state: SseParserState } {
    let state: SseParserState = EMPTY_SSE_PARSER_STATE;
    const frames: RawSseFrame[] = [];
    for (const chunk of chunks) {
      const next = feedSseParser(state, chunk);
      state = next.state;
      frames.push(...next.frames);
    }
    return { frames, state };
  }

  it('完整事件逐条解析（event/data 成对、空行派发）', () => {
    const { frames } = feedAll([SSE_OK]);
    expect(frames.map((f) => f.event)).toEqual([
      'thinking',
      'tool_call',
      'tool_result',
      'answer_delta',
      'answer_delta',
      'approval_request',
      'done',
    ]);
    const first = parseAgentSseFrame(frames[0]!);
    expect(first.valid).toBe(true);
    expect(first.data?.message).toBe('正在理解你的问题');
    expect(frames[0]!.data).toBe('{"message":"正在理解你的问题","step":"understand"}');
  });

  it('任意分块边界（逐字符喂入）与整块喂入结果完全一致', () => {
    const whole = feedAll([SSE_OK]).frames;
    const charByChar = feedAll([...SSE_OK]).frames;
    expect(charByChar).toEqual(whole);
    // 逐字符喂入覆盖了 CRLF / 行内 / 字段内 / JSON 内所有切点
    expect(charByChar.length).toBe(whole.length);
  });

  it('CRLF 与跨块 CRLF 不产生空事件、不吞下一行', () => {
    const crlf = 'event: thinking\r\ndata: {"message":"甲"}\r\n\r\nevent: done\r\ndata: {"status":"completed"}\r\n\r\n';
    // 故意在每处 `\r` 与 `\n` 之间切开
    const chunks: string[] = [];
    for (let i = 0; i < crlf.length; i += 1) chunks.push(crlf[i]!);
    const { frames } = feedAll(chunks);
    expect(frames.map((f) => f.event)).toEqual(['thinking', 'done']);
    expect(frames[0]!.data).toBe('{"message":"甲"}');
  });

  it('多行 data 以换行拼接；注释行（心跳）被忽略', () => {
    const raw =
      ': ping\n' +
      'event: answer_delta\n' +
      'data: {"delta":"第一行"}\n' +
      'data: {"delta":"第二行"}\n' +
      '\n' +
      ': keep-alive\n' +
      'event: done\n' +
      'data: {"status":"completed"}\n\n';
    const { frames } = feedAll([raw.slice(0, 23), raw.slice(23)]);
    expect(frames.map((f) => f.event)).toEqual(['answer_delta', 'done']);
    expect(frames[0]!.data).toBe('{"delta":"第一行"}\n{"delta":"第二行"}');
    // 多行 data 拼出来不是单个 JSON 对象 → 容错为 valid:false，不抛错
    expect(parseAgentSseFrame(frames[0]!).valid).toBe(false);
  });

  it('坏 JSON / 非对象 JSON 容错为 valid:false，不抛错', () => {
    const bad = parseAgentSseFrame({ event: 'answer_delta', data: '{"delta":' });
    expect(bad.valid).toBe(false);
    expect(bad.data).toBeNull();
    expect(bad.raw).toBe('{"delta":');
    const arr = parseAgentSseFrame({ event: 'done', data: '[1,2]' });
    expect(arr.valid).toBe(false);
    const prim = parseAgentSseFrame({ event: 'done', data: '"str"' });
    expect(prim.valid).toBe(false);
  });

  it('大事件（>200KB）跨多块仍完整解析', () => {
    const big = 'x'.repeat(240_000);
    const raw = `event: answer_delta\ndata: {"delta":"${big}"}\n\n`;
    const chunks: string[] = [];
    for (let i = 0; i < raw.length; i += 4096) chunks.push(raw.slice(i, i + 4096));
    const { frames } = feedAll(chunks);
    expect(frames).toHaveLength(1);
    const parsed = parseAgentSseFrame(frames[0]!);
    expect(parsed.valid).toBe(true);
    expect((parsed.data?.delta as string).length).toBe(240_000);
  });

  it('流结束时未以空行收尾的最后一个事件也会被冲刷派发', () => {
    let state = feedSseParser(EMPTY_SSE_PARSER_STATE, 'event: done\ndata: {"status":"completed"}').state;
    const frames = finishSseParser(state);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.event).toBe('done');
    // 旧 state 不得被修改（纯函数）
    expect(EMPTY_SSE_PARSER_STATE).toEqual({ buffer: '', eventName: '', dataLines: [] });
    state = feedSseParser(state, '').state;
    expect(state.buffer).toBe('data: {"status":"completed"}');
  });
});

describe('sendMessageStream：mock ReadableStream/fetch 的 SSE 全链路', () => {
  it('按协议发送（x-session / POST / body / intent）并逐事件回调、拼接回答、汇总来源', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return streamResponse([SSE_OK.slice(0, 17), SSE_OK.slice(17, 90), SSE_OK.slice(90)]);
    }) as typeof fetch;
    const client = createApiClient({ baseUrl: 'http://127.0.0.1:9999', fetchImpl });
    setSessionToken('sess-token-1');
    const api = createAgentApi(client);
    const seen: string[] = [];
    const handlers: AgentSseHandlers = {
      onEvent: (ev) => seen.push(ev.event),
      onThinking: (d) => seen.push(`thinking:${String(d.message)}`),
      onToolCall: (d) => seen.push(`tool_call:${String(d.toolName)}`),
      onToolResult: (d) => seen.push(`tool_result:${String(d.status)}`),
      onAnswerDelta: (d) => seen.push(`delta:${String(d.delta)}`),
      onApprovalRequest: (d) => seen.push(`approval:${String(d.approvalId)}`),
      onDone: (d) => seen.push(`done:${String(d.status)}`),
      onError: () => seen.push('error'),
    };
    const result = await api.sendMessageStream('AGSESS-1', '本周哪些料会影响交期？', {
      handlers,
      intent: 'shortage_impact',
    });
    expect(result.status).toBe('completed');
    expect(result.answer).toBe('结论：有 2 颗料影响交期。');
    expect(result.done?.messageId).toBe('AGMSG-2');
    expect(result.done?.sources).toEqual([
      { type: 'material', ref: 'RM-LED-3030', label: '物料 RM-LED-3030' },
    ]);
    expect(result.error).toBeNull();
    expect(result.malformedEvents).toBe(0);
    expect(result.events.map((e) => e.event)).toEqual([
      'thinking',
      'tool_call',
      'tool_result',
      'answer_delta',
      'answer_delta',
      'approval_request',
      'done',
    ]);
    expect(seen).toContain('thinking:正在理解你的问题');
    expect(seen).toContain('tool_call:query_kitting');
    expect(seen).toContain('delta:结论：');
    expect(seen).toContain('approval:AGAP-1');
    expect(seen).toContain('done:completed');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:9999/api/v1/agent/sessions/AGSESS-1/messages');
    expect(calls[0]!.init.method).toBe('POST');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['x-session']).toBe('sess-token-1');
    expect(headers['content-type']).toBe('application/json');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      content: '本周哪些料会影响交期？',
      intent: 'shortage_impact',
    });
  });

  it('异常 JSON 事件不中断读流：记 malformedEvents，后续合法 done 仍完成', async () => {
    const raw =
      `event: answer_delta\ndata: {"delta": 坏掉的JSON\n\n` +
      `event: answer_delta\ndata: {"delta":"正常正文"}\n\n` +
      `event: done\ndata: {"status":"completed"}\n\n`;
    const fetchImpl = (async () => streamResponse([raw])) as typeof fetch;
    const api = createAgentApi(createApiClient({ baseUrl: 'http://x', fetchImpl }));
    const malformed: string[] = [];
    const result = await api.sendMessageStream('S1', '问题', {
      handlers: { onMalformedEvent: (ev) => malformed.push(ev.event) },
    });
    expect(result.status).toBe('completed');
    expect(result.malformedEvents).toBe(1);
    expect(malformed).toEqual(['answer_delta']);
    expect(result.answer).toBe('正常正文');
  });

  it('服务端 error 事件：status=error、error 文案保留、不伪造 done', async () => {
    const raw =
      `event: thinking\ndata: {"message":"正在理解你的问题"}\n\n` +
      `event: error\ndata: {"message":"当前版本未包含智能助手能力，暂无法执行查询与分析。"}\n\n`;
    const fetchImpl = (async () => streamResponse([raw])) as typeof fetch;
    const api = createAgentApi(createApiClient({ baseUrl: 'http://x', fetchImpl }));
    const result = await api.sendMessageStream('S1', '问题');
    expect(result.status).toBe('error');
    expect(result.error?.message).toContain('当前版本未包含智能助手能力');
    expect(result.done).toBeNull();
  });

  it('流结束但没有 done/error：诚实返回 incomplete（不伪造完成）', async () => {
    const raw = `event: thinking\ndata: {"message":"正在查询"}\n\n`;
    const fetchImpl = (async () => streamResponse([raw])) as typeof fetch;
    const api = createAgentApi(createApiClient({ baseUrl: 'http://x', fetchImpl }));
    const result = await api.sendMessageStream('S1', '问题');
    expect(result.status).toBe('incomplete');
    expect(result.done).toBeNull();
    expect(result.error).toBeNull();
  });

  it('AbortController：回调里中断 → status=aborted，不抛错、不继续处理后续事件', async () => {
    const controller = new AbortController();
    const chunks = [
      `event: thinking\ndata: {"message":"开始"}\n\n`,
      `event: answer_delta\ndata: {"delta":"不应该出现"}\n\n`,
      `event: done\ndata: {"status":"completed"}\n\n`,
    ];
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      // 模拟 fetch 立即返回已开始的流；中断由回调触发并取消 reader
      void init;
      return streamResponse(chunks);
    }) as typeof fetch;
    const api = createAgentApi(createApiClient({ baseUrl: 'http://x', fetchImpl }));
    const result = await api.sendMessageStream('S1', '问题', {
      signal: controller.signal,
      handlers: {
        onThinking: () => {
          controller.abort();
        },
      },
    });
    expect(result.status).toBe('aborted');
    expect(result.events.some((e) => e.event === 'answer_delta')).toBe(false);
  });

  it('fetch 抛 AbortError 且 signal 已取消 → 原样按 aborted 返回（不误报服务不可用）', async () => {
    const controller = new AbortController();
    const fetchImpl = (async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }) as typeof fetch;
    const api = createAgentApi(createApiClient({ baseUrl: 'http://x', fetchImpl }));
    controller.abort();
    const result = await api.sendMessageStream('S1', '问题', { signal: controller.signal });
    expect(result.status).toBe('aborted');
  });

  it('HTTP 401：复用 X-01（清本地令牌 + 通知统一跳转），仍抛 ApiError 且不回调事件', async () => {
    const unauthorized = vi.fn();
    setUnauthorizedHandler(unauthorized);
    setSessionToken('expired-token');
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: '请先登录。' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const api = createAgentApi(createApiClient({ baseUrl: 'http://x', fetchImpl }));
    const onEvent = vi.fn();
    await expect(api.sendMessageStream('S1', '问题', { handlers: { onEvent } })).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
      code: 'UNAUTHORIZED',
      message: '请先登录。',
    });
    expect(getSessionToken()).toBeNull();
    expect(unauthorized).toHaveBeenCalledTimes(1);
    expect(unauthorized).toHaveBeenCalledWith('/api/v1/agent/sessions/S1/messages');
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('HTTP 403 / 404：错误体 code/message 解析并抛 ApiError（不吞错）', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: '会话不存在。' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const api = createAgentApi(createApiClient({ baseUrl: 'http://x', fetchImpl }));
    const err = await api.sendMessageStream('missing', '问题').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(404);
    expect((err as ApiError).code).toBe('NOT_FOUND');
    expect((err as ApiError).message).toBe('会话不存在。');
  });

  it('网络失败：抛 ApiUnavailableError（不退回假数据）', async () => {
    const fetchImpl = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    const api = createAgentApi(createApiClient({ baseUrl: 'http://x', fetchImpl }));
    await expect(api.sendMessageStream('S1', '问题')).rejects.toBeInstanceOf(ApiUnavailableError);
  });
});

describe('createAgentApi：会话 / 审批 / 工具目录端点（mock fetch）', () => {
  function recordingFetch(body: unknown = {}) {
    const calls: { url: string; method: string; body: unknown; session: string | null }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({
        url: String(input),
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
        session: headers['x-session'] ?? null,
      });
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return { calls, fetchImpl };
  }

  it('createSession / listSessions / getSession / decideApproval / getTools 路径、方法与请求体', async () => {
    setSessionToken('tok-abc');
    const { calls, fetchImpl } = recordingFetch({ ok: true });
    const api = createAgentApi(createApiClient({ baseUrl: 'http://127.0.0.1:9999', fetchImpl }));

    await api.createSession();
    await api.createSession('本周缺料影响交期');
    await api.createSession('   ');
    await api.listSessions();
    await api.listSessions({ page: 2, pageSize: 20 });
    await api.getSession('AGSESS/带 空格');
    await api.decideApproval('AGSESS-1', 'AGAP-1', 'approve', '确认执行');
    await api.decideApproval('AGSESS-1', 'AGAP-1', 'reject');
    await api.getTools();

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST http://127.0.0.1:9999/api/v1/agent/sessions',
      'POST http://127.0.0.1:9999/api/v1/agent/sessions',
      'POST http://127.0.0.1:9999/api/v1/agent/sessions',
      'GET http://127.0.0.1:9999/api/v1/agent/sessions',
      'GET http://127.0.0.1:9999/api/v1/agent/sessions?page=2&pageSize=20',
      'GET http://127.0.0.1:9999/api/v1/agent/sessions/AGSESS%2F%E5%B8%A6%20%E7%A9%BA%E6%A0%BC',
      'POST http://127.0.0.1:9999/api/v1/agent/sessions/AGSESS-1/approvals/AGAP-1',
      'POST http://127.0.0.1:9999/api/v1/agent/sessions/AGSESS-1/approvals/AGAP-1',
      'GET http://127.0.0.1:9999/api/v1/agent/tools',
    ]);
    expect(calls[0]!.body).toEqual({});
    expect(calls[1]!.body).toEqual({ title: '本周缺料影响交期' });
    expect(calls[2]!.body).toEqual({});
    expect(calls[6]!.body).toEqual({ decision: 'approve', reason: '确认执行' });
    expect(calls[7]!.body).toEqual({ decision: 'reject' });
    for (const call of calls) expect(call.session).toBe('tok-abc');
  });

  it('非 2xx 响应：createSession 等普通请求仍复用同一错误体解析', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: { code: 'VALIDATION_FAILED', message: '会话标题不能超过 200 个字符。' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const api = createAgentApi(createApiClient({ baseUrl: 'http://x', fetchImpl }));
    await expect(api.createSession('x')).rejects.toMatchObject({
      status: 400,
      code: 'VALIDATION_FAILED',
      message: '会话标题不能超过 200 个字符。',
    });
  });
});
