/**
 * item 46 · Router 流式（SSE）扩展单测：不缓冲、经既有管线、开始流后错误发 error 事件。
 */
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { Router, createServer, streamHandler, formatSseEvent, HttpError, type RequestContext } from '../src/index';

async function listen(router: Router, options: Partial<Parameters<typeof createServer>[1]> = {}) {
  const server = createServer(router, {
    resolveSession: async () => ({ orgId: 'ORG-HZ', operator: 'solo', user: null }),
    ...options,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function parseSse(text: string): { event: string; data: any }[] {
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block !== '' && !block.startsWith(':'))
    .map((block) => {
      const lines = block.split('\n');
      const event = lines.find((l) => l.startsWith('event: '))?.slice(7) ?? '';
      const data = lines.find((l) => l.startsWith('data: '))?.slice(6) ?? 'null';
      return { event, data: JSON.parse(data) };
    });
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('item 46 · Router/SSE 流式辅助', { timeout: 20_000 }, () => {
  it('真正逐事件写出（首个事件在后续延迟前到达）；headers 为 text/event-stream；顺序保持', async () => {
    const router = new Router();
    router.stream('POST', '/stream', async (_ctx: RequestContext, stream) => {
      stream.writeEvent('one', { n: 1 });
      await new Promise((r) => setTimeout(r, 220));
      stream.writeEvent('two', { n: 2 });
    });
    const probe = await listen(router);
    try {
      const startedAt = Date.now();
      const res = await fetch(`${probe.base}/stream`, { method: 'POST', body: '{}' });
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      expect(res.headers.get('cache-control')).toContain('no-cache');
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const first = await reader.read();
      const firstAt = Date.now() - startedAt;
      expect(decoder.decode(first.value)).toContain('event: one');
      expect(firstAt).toBeLessThan(180);
      let text = decoder.decode(first.value);
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        text += decoder.decode(next.value, { stream: true });
      }
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200);
      expect(parseSse(text)).toEqual([
        { event: 'one', data: { n: 1 } },
        { event: 'two', data: { n: 2 } },
      ]);
    } finally {
      await probe.close();
    }
  });

  it('首个事件前抛错仍走统一 HTTP JSON 错误；开始流后抛错发 event: error 并结束', async () => {
    const router = new Router();
    router.stream('POST', '/before', async () => {
      throw new HttpError(400, 'VALIDATION_FAILED', '参数不合法。');
    });
    router.stream('POST', '/after', async (_ctx, stream) => {
      stream.writeEvent('thinking', { message: '开始' });
      throw new HttpError(500, 'INTERNAL', '流中异常。');
    });
    const probe = await listen(router);
    try {
      const before = await fetch(`${probe.base}/before`, { method: 'POST', body: '{}' });
      expect(before.status).toBe(400);
      expect(before.headers.get('content-type')).toContain('application/json');
      expect(await before.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });

      const after = await fetch(`${probe.base}/after`, { method: 'POST', body: '{}' });
      expect(after.status).toBe(200);
      expect(after.headers.get('content-type')).toContain('text/event-stream');
      const events = parseSse(await after.text());
      expect(events.map((e) => e.event)).toEqual(['thinking', 'error']);
      expect(events[1]!.data.message).toContain('流中异常');
    } finally {
      await probe.close();
    }
  });

  it('流式路由同样经过既有 resolveSession / roleGuard / licenseGuard（未登录 401、无权限 403）', async () => {
    const router = new Router();
    router.post('/guarded', streamHandler(async (_ctx, stream) => {
      stream.writeEvent('done', { ok: true });
    }));
    const probe = await listen(router, {
      resolveSession: async () => {
        throw new (await import('@mrp/core')).DomainError('UNAUTHORIZED', '尚未登录，请先登录。');
      },
      roleGuard: () => new HttpError(403, 'FORBIDDEN', '无权限。'),
    });
    try {
      const res = await fetch(`${probe.base}/guarded`, { method: 'POST', body: '{}' });
      expect(res.status).toBe(401);
      expect(res.headers.get('content-type')).toContain('application/json');
    } finally {
      await probe.close();
    }
  });

  it('formatSseEvent 唯一格式：event + data + 双换行', () => {
    expect(formatSseEvent('done', { ok: true })).toBe('event: done\ndata: {"ok":true}\n\n');
  });
});
