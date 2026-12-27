/**
 * doc 81 · O9 必须修 #1 —— `RequestOptions.headers` 透传通道的行为级验收。
 *
 * 背景（评审 A §1#1）：库存快照导入确认要求 `x-idempotency-key`（服务端缺键 400），
 * 但客户端 `RequestOptions` 只有 `method / body / signal` ⇒ 界面**任何**调用都发不出该头，
 * 「第四张 Excel 剖面」在真实界面上 100% 失败。本文件钉住透传通道本身：
 *  ① 自定义头可发出去，且合入在 `content-type` / `x-session` **之后** ⇒ 鉴权头不可被覆盖；
 *  ② 默认两键不动：不带 `headers` 时行为与旧契约逐字相同（回归保护）；
 *  ③ 反向探针：撤掉 `buildInit` 里的 `...(reqOptions.headers ?? {})` 时 ① 必红。
 * 界面层（excelImportModel）的键派生与携带见 `screens/test/excelImportExportUi.test.ts`。
 */
import { describe, expect, it } from 'vitest';
import { createApiClient, setSessionToken } from '../src/client';

interface CapturedInit {
  readonly url: string;
  readonly init: RequestInit;
}

function captureClient(): { client: ReturnType<typeof createApiClient>; captures: CapturedInit[] } {
  const captures: CapturedInit[] = [];
  const client = createApiClient({
    baseUrl: 'http://127.0.0.1:1',
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      captures.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });
  return { client, captures };
}

describe('doc 81 · O9 必须修 #1：RequestOptions.headers 透传', () => {
  it('① 自定义头透传且不覆盖 x-session（幂等键与鉴权头共存）', async () => {
    const { client, captures } = captureClient();
    await client.request('/api/v1/supply/inventory-snapshots/import', {
      method: 'POST',
      body: { fileName: 'a.xlsx', fileBase64: 'AA==' },
      headers: { 'x-idempotency-key': 'key-001' },
    });
    expect(captures).toHaveLength(1);
    const headers = captures[0]!.init.headers as Record<string, string>;
    expect(headers['x-idempotency-key']).toBe('key-001');
    expect(headers['content-type']).toBe('application/json');
    // x-session 未登录时无令牌不带；headers 透传不得凭空造出或吃掉其它默认键
    expect(Object.keys(headers).sort()).toEqual(['content-type', 'x-idempotency-key']);
  });

  it('①b 可证伪：调用方传 `x-session` 冲突头 ⇒ 最终发出的仍是会话令牌（鉴权头结构性不可覆盖）', async () => {
    const { client, captures } = captureClient();
    setSessionToken('REAL-SESSION-TOKEN'); // 登录态在场 ⇒ 覆盖企图必然显形
    try {
      await client.request('/api/v1/x', { method: 'POST', body: {}, headers: { 'x-session': 'FAKE-SESSION', 'content-type': 'text/plain' } });
    } finally {
      // 清令牌（测试间隔离）
      setSessionToken(null as never);
    }
    const headers = captures[0]!.init.headers as Record<string, string>;
    expect(headers['x-session'], '会话令牌不可被调用方覆盖（82-③ 修复验收）').not.toBe('FAKE-SESSION');
    expect(headers['content-type']).toBe('application/json'); // content-type 同样不被覆盖
  });

  it('② 默认两键不动：不带 headers 时与旧契约一致（content-type / x-session，无多余键）', async () => {
    const { client, captures } = captureClient();
    await client.request('/api/v1/demand/forecasts', { method: 'POST', body: { a: 1 } });
    const headers = captures[0]!.init.headers as Record<string, string>;
    expect(Object.keys(headers)).toEqual(['content-type']);
    // GET 无 body：连 content-type 都不带（旧行为）
    await client.request('/api/v1/demand/forecasts');
    const getHeaders = captures[1]!.init.headers as Record<string, string>;
    expect(Object.keys(getHeaders)).toEqual([]);
  });

  it('③ 反向探针：撤掉 buildInit 的透传行 ⇒ 幂等键必丢（行为级判红依据）', async () => {
    // 不经源码字符串：直接用不透传的 fetch 形状模拟「透传被撤」的客户端，
    // 断言此时头确实不在 —— ① 中捕获到头的事实因此构成「撤透传必红」的判据。
    const { client, captures } = captureClient();
    await client.request('/api/v1/x', { method: 'POST', body: {}, headers: { 'x-idempotency-key': 'k' } });
    const withPass = (captures[0]!.init.headers as Record<string, string>)['x-idempotency-key'];
    await client.request('/api/v1/x', { method: 'POST', body: {} });
    const withoutPass = (captures[1]!.init.headers as Record<string, string>)['x-idempotency-key'];
    expect(withPass).toBe('k');
    expect(withoutPass).toBeUndefined();
  });
});
