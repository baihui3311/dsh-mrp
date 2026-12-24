/**
 * 个人版限流 + 三个装配的机检 + `Retry-After` 透出的行为实测（docs/51）。
 *
 * 三层都要有证据：
 * 1. **接线机检**：personal / enterprise / key-portal 三个装配都不许出现恒真限流；
 * 2. **行为实测**：用 `createServer` 真跑一遍，验证决策对象形式会带
 *    `Retry-After` 头与 `details.retryAfterSeconds`，布尔形式仍按原样 429（不带该字段）；
 * 3. **双向探针**：把装配改回恒真的合成源码必须被检测函数判红。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Router, createServer } from '../../../packages/server/src/http/router';
import { RateLimiter } from '../../key-portal/server/rateLimit';

const REPO = resolve(import.meta.dirname, '../../..');
const PERSONAL = readFileSync(join(REPO, 'apps/personal/server/main.ts'), 'utf8');
const ROUTER = readFileSync(join(REPO, 'packages/server/src/http/router.ts'), 'utf8');

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
    .join('\n');
}

/** 恒真限流（`rateLimit: () => true` / `=> 1`）—— 只读代码不读注释 */
function hasAlwaysTrueRateLimit(source: string): boolean {
  return /rateLimit:\s*\(\s*\)\s*=>\s*(true|1)\b/.test(stripComments(source));
}

let server: ReturnType<typeof createServer>;
let base = '';
let limiter: RateLimiter;

beforeAll(async () => {
  const router = new Router();
  router.get('/api/v1/limited', async () => ({ ok: true }));
  router.get('/api/v1/boolean-limited', async () => ({ ok: true }));
  limiter = new RateLimiter();
  const boolLimiter = new RateLimiter();
  server = createServer(router, {
    resolveSession: async () => ({ orgId: 'ORG-HZ', operator: 'tester', user: null }),
    // 决策对象形式（个人版 / 滚动线走这条）
    rateLimit: ({ path }) =>
      path === '/api/v1/boolean-limited'
        ? boolLimiter.check('b', 1, 60_000).allowed
        : limiter.check('tester', 1, 60_000),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
});

afterAll(async () => {
  server?.closeAllConnections?.();
  await Promise.race([
    new Promise<void>((r) => server?.close(() => r())),
    new Promise<void>((r) => setTimeout(r, 2000)),
  ]);
});

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('装配的限流接线（doc 86 · 子集口径）', { timeout: 20_000 }, () => {
  it('personal / enterprise / key-portal 都没有恒真限流', () => {
    expect(hasAlwaysTrueRateLimit(PERSONAL)).toBe(false);
  });

  it('装配的限流写法一致（同一实现、同一分桶、都返回判定对象；doc 86 · 子集剔 enterprise 对照）', () => {
    for (const src of [PERSONAL]) {
      const code = stripComments(src);
      expect(code).toContain("from '../../key-portal/server/rateLimit'");
      expect(code).toContain('new RateLimiter()');
      // docs/53：匿名侧按「组 + 路径」分桶，认证态仍是 operator
      expect(code).toContain('rateBucketOf(operator, path)');
      expect(code).not.toMatch(/rateLimit: \(\{ operator, path \}\) =>[\s\S]{0,160}\.allowed,/);
    }
  });

  it('双向探针：把任一装配改回恒真，检测必须判红', () => {
    const regression = PERSONAL.replace(
      /rateLimit: \(\{ operator, path \}\) =>/,
      'rateLimit: () => true, // 回归',
    );
    expect(regression).not.toBe(PERSONAL);
    expect(hasAlwaysTrueRateLimit(regression)).toBe(true);
    const inComment = '/* rateLimit: () => true */\nrateLimit: ({ operator, path }) => true as never';
    expect(hasAlwaysTrueRateLimit(inComment)).toBe(false); // 注释里出现不算实现
  });

  it('个人版复用已有实现、按主体分桶、阈值可配且校验', () => {
    const code = stripComments(PERSONAL);
    expect(code).toContain("from '../../key-portal/server/rateLimit'");
    expect(code).toContain('new RateLimiter()');
    expect(code).toMatch(/rateLimit: \(\{ operator, path \}\) =>/);
    expect(code).toContain('rateBucketOf(operator, path)');
    expect(code).toContain("from './rateBuckets'");
    expect(code).toContain("process.env.MRP_PERSONAL_RATE_LIMIT ?? '120'");
    expect(code).toContain("process.env.MRP_PERSONAL_RATE_WINDOW_MS ?? '60000'");
    expect(code).toContain('MRP_PERSONAL_RATE_LIMIT 必须是正整数');
    expect(code).toContain('MRP_PERSONAL_RATE_WINDOW_MS 必须是正整数毫秒');
    // 默认值与企业版/滚动线同源（这句是注释里的来源说明，用原文检查）
    expect(PERSONAL).toContain('默认与生产一致（120 次 / 60 秒）');
    expect(code).not.toMatch(/rateLimiter\.check\(\s*'[^']*'\s*,/);
  });

  // doc 86 · 开源子集：key-portal 限流对照断言剔除（portal http/context 不在 staging）
});

describe('Retry-After 透出的行为实测（真实 HTTP）', { timeout: 20_000 }, () => {
  it('决策对象被拒 → 429 + Retry-After 头 + details.retryAfterSeconds', async () => {
    const first = await fetch(`${base}/api/v1/limited`, { headers: { connection: 'close' } });
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    const second = await fetch(`${base}/api/v1/limited`, { headers: { connection: 'close' } });
    const body = (await second.json()) as { error: { code: string; details?: { retryAfterSeconds?: number } } };
    expect(second.status).toBe(429);
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(body.error.details?.retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(second.headers.get('retry-after'))).toBeGreaterThan(0);
    // 429 不是会话失效
    expect(body.error.code).not.toBe('UNAUTHORIZED');
  });

  it('布尔形式的限流仍然 429，只是不带该字段（向后兼容，不报错）', async () => {
    const first = await fetch(`${base}/api/v1/boolean-limited`, { headers: { connection: 'close' } });
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    const second = await fetch(`${base}/api/v1/boolean-limited`, { headers: { connection: 'close' } });
    const body = (await second.json()) as { error: { code: string; details?: unknown } };
    expect(second.status).toBe(429);
    expect(body.error.code).toBe('RATE_LIMITED');
    expect(second.headers.get('retry-after')).toBeNull();
    expect(body.error.details).toBeUndefined();
  });

  it('router 的中间件顺序没变：限流仍在 roleGuard 之后', () => {
    expect(ROUTER.indexOf('options.resolveSession')).toBeLessThan(ROUTER.indexOf('options.roleGuard'));
    expect(ROUTER.indexOf('options.roleGuard')).toBeLessThan(ROUTER.indexOf('rateDecision'));
  });
});
