/**
 * 429 的 `Retry-After` 响应头（口径见 `20-src/rolling/docs/49-滚动线限流Retry-After说明.md`
 * 与 `20-src/mrp/docs/51-个人版限流与Retry-After说明.md`）。
 *
 * 要修的不一致：`retry-after` 头原先只在接入层 `rateLimit` 回调拒绝时由 router 自己写，
 * 业务 handler 里 `throw new HttpError(429, 'RATE_LIMITED', …, {retryAfterSeconds})`
 * 走的是 catch 分支 → **同一个 429 有两种响应形态**（有体无头）。
 * 现在所有错误出口统一走 `sendError`：只要 `details.retryAfterSeconds` 是正整数就写头。
 *
 * 行为不变的两种既有分支也在这里钉住：
 * - `rateLimit` 返回 `boolean` → 429，**不带**该头（原本就如此，不许改）；
 * - `rateLimit` 返回 `{allowed:false, retryAfterSeconds}` → 头与体同源。
 */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpError, Router, createServer } from '../src/http/router';

let server: ReturnType<typeof createServer>;
let base = '';

beforeAll(async () => {
  const router = new Router();
  // handler 侧抛 429（本次要修的路径）
  router.get('/api/v1/integration-like/limited', async () => {
    throw new HttpError(429, 'RATE_LIMITED', '超出该令牌的限流阈值 3 次/分钟。', { retryAfterSeconds: 7 });
  });
  // handler 侧抛 429 但秒数不合法（0 / 负数 / 非数字 / 无 details）
  router.get('/api/v1/integration-like/bad-zero', async () => {
    throw new HttpError(429, 'RATE_LIMITED', 'x', { retryAfterSeconds: 0 });
  });
  router.get('/api/v1/integration-like/bad-string', async () => {
    throw new HttpError(429, 'RATE_LIMITED', 'x', { retryAfterSeconds: '7' });
  });
  router.get('/api/v1/integration-like/no-details', async () => {
    throw new HttpError(429, 'RATE_LIMITED', 'x');
  });
  router.get('/api/v1/integration-like/float', async () => {
    throw new HttpError(429, 'RATE_LIMITED', 'x', { retryAfterSeconds: 2.5 });
  });
  // 非 429 的错误即使带该字段也不该写头
  router.get('/api/v1/integration-like/other-status', async () => {
    throw new HttpError(409, 'CONFLICT', 'x', { retryAfterSeconds: 7 });
  });
  // 中间件限流：两种返回形式
  const boolState = { count: 0 };
  const decisionState = { count: 0 };
  router.get('/api/v1/mw-boolean', async () => ({ ok: true }));
  router.get('/api/v1/mw-decision', async () => ({ ok: true }));

  server = createServer(router, {
    resolveSession: async () => ({ orgId: 'ORG-HZ', operator: 'tester', user: null }),
    rateLimit: ({ path }) => {
      if (path === '/api/v1/mw-boolean') {
        boolState.count += 1;
        return boolState.count <= 1;
      }
      if (path === '/api/v1/mw-decision') {
        decisionState.count += 1;
        return decisionState.count <= 1 ? { allowed: true } : { allowed: false, retryAfterSeconds: 9 };
      }
      return true;
    },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await Promise.race([
    new Promise<void>((r) => server.close(() => r())),
    new Promise<void>((r) => setTimeout(r, 2000)),
  ]);
});

async function get(path: string) {
  const res = await fetch(`${base}${path}`, { headers: { connection: 'close' } });
  const body = (await res.json()) as { error: { code: string; details?: { retryAfterSeconds?: unknown } } };
  return { status: res.status, header: res.headers.get('retry-after'), body };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('handler 抛出的 429 也带 Retry-After', { timeout: 20_000 }, () => {
  it('details.retryAfterSeconds=7 → 头 "7"，且与体是同一个数', async () => {
    const r = await get('/api/v1/integration-like/limited');
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe('RATE_LIMITED');
    expect(r.header).toBe('7');
    expect(r.body.error.details?.retryAfterSeconds).toBe(7);
    expect(Number(r.header)).toBe(r.body.error.details?.retryAfterSeconds);
    expect(Number.isInteger(Number(r.header))).toBe(true);
    expect(Number(r.header)).toBeGreaterThan(0);
  });

  it('秒数不合法时不写头（不伪造 Retry-After: 0 / NaN / 小数）', async () => {
    for (const path of ['bad-zero', 'bad-string', 'no-details', 'float']) {
      const r = await get(`/api/v1/integration-like/${path}`);
      expect(r.status, path).toBe(429);
      expect(r.header, path).toBeNull();
    }
  });

  it('非 429 的错误不写该头', async () => {
    const r = await get('/api/v1/integration-like/other-status');
    expect(r.status).toBe(409);
    expect(r.header).toBeNull();
  });
});

describe('中间件限流的两种返回形式（行为不得变）', { timeout: 20_000 }, () => {
  it('返回 boolean → 429 且没有 retry-after 头', async () => {
    const ok = await get('/api/v1/mw-boolean');
    expect(ok.status).toBe(200);
    const blocked = await get('/api/v1/mw-boolean');
    expect(blocked.status).toBe(429);
    expect(blocked.header).toBeNull();
    expect(blocked.body.error.details).toBeUndefined();
  });

  it('返回 {allowed:false, retryAfterSeconds} → 头与体同源', async () => {
    await get('/api/v1/mw-decision');
    const blocked = await get('/api/v1/mw-decision');
    expect(blocked.status).toBe(429);
    expect(blocked.header).toBe('9');
    expect(blocked.body.error.details?.retryAfterSeconds).toBe(9);
  });
});
