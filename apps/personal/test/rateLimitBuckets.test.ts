/**
 * 匿名限流分桶的实测与机检（docs/53）。
 *
 * 修的是评审在 5089 实机复现的问题：三处装配都写 `operator === '' ? 'anonymous' : operator`，
 * 所有未登录请求共用一格 —— 把 `GET /api/v1/auth/status` 打满，
 * `POST /api/v1/auth/login` 与 `POST /api/v1/activation/activate` 会一起变 429，
 * 而激活 / 续期 / 换机是许可到期或被吊销后唯一的自助恢复通道。
 *
 * 每条行为用例都用**独立实例**（`listen(0)` + 自己的限流器），
 * 不碰正在跑的 5089 / 8790；路由是本测试自带的桩，
 * 因此**不会真的锁账号或触发 key 枚举封禁**。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { Router, createServer } from '../../../packages/server/src/http/router';
import { RateLimiter } from '../../key-portal/server/rateLimit';
import { ANONYMOUS_GROUPS, anonymousGroupOf, rateBucketOf } from '../server/rateBuckets';

const REPO = resolve(import.meta.dirname, '../../..');
const LIMIT = 2;
const WINDOW_MS = 60_000;

interface Probe {
  readonly base: string;
  close(): Promise<void>;
}

/** 会话桩：`x-session` 的值映射成 operator（只为验证分桶，不做真实鉴权） */
const SESSION_OPERATORS: Readonly<Record<string, string>> = { 'tok-a': 'acct-a', 'tok-b': 'acct-b' };

const ROUTE_SPECS: readonly string[] = [
  'GET /api/v1/auth/status',
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/setup',
  'POST /api/v1/auth/logout',
  'POST /api/v1/activation/activate',
  'POST /api/v1/activation/renew',
  'GET /api/v1/open/plans',
  'GET /api/v1/open/attribution',
  'GET /api/v1/audit',
];

async function startProbe(limit = LIMIT): Promise<Probe> {
  const router = new Router();
  for (const spec of ROUTE_SPECS) {
    const [method, path] = spec.split(' ') as [string, string];
    router.add(method, path, async () => ({ handled: path }));
  }
  const limiter = new RateLimiter();
  const server = createServer(router, {
    resolveSession: async (headers) => {
      const token = (headers as Record<string, string>)['x-session'];
      const operator = token === undefined ? undefined : SESSION_OPERATORS[token];
      if (operator !== undefined) return { orgId: 'ORG-HZ', operator, user: null };
      return { orgId: '', operator: '', user: null };
    },
    rateLimit: ({ operator, path }) => limiter.check(rateBucketOf(operator, path), limit, WINDOW_MS),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
    },
  };
}

async function call(
  probe: Probe,
  method: string,
  path: string,
  session?: string,
): Promise<{ status: number; code: string | null }> {
  const res = await fetch(`${probe.base}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      connection: 'close',
      ...(session === undefined ? {} : { 'x-session': session }),
    },
    ...(method === 'GET' ? {} : { body: '{}' }),
  });
  const text = await res.text();
  let code: string | null = null;
  try {
    code = ((JSON.parse(text) as { error?: { code?: string } }).error?.code) ?? null;
  } catch {
    code = null;
  }
  return { status: res.status, code };
}

/** 反复打同一路径直到该格 429（最多再试 4 次，防止死循环） */
async function saturate(probe: Probe, method: string, path: string, session?: string) {
  let last = await call(probe, method, path, session);
  for (let i = 0; last.status !== 429 && i < 4; i += 1) last = await call(probe, method, path, session);
  return last;
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('分组规则（单元）', { timeout: 20_000 }, () => {
  it('未登录按「组 + 路径」建格，组名保留在键里', () => {
    expect(anonymousGroupOf('/api/v1/auth/status')).toBe(ANONYMOUS_GROUPS.auth);
    expect(anonymousGroupOf('/api/v1/activation/activate')).toBe(ANONYMOUS_GROUPS.activation);
    expect(anonymousGroupOf('/api/v1/open/plans')).toBe(ANONYMOUS_GROUPS.open);
    expect(anonymousGroupOf('/api/v1/whatever')).toBe(ANONYMOUS_GROUPS.other);
    expect(rateBucketOf('', '/api/v1/auth/status')).toBe('anonymous:auth:/api/v1/auth/status');
    expect(rateBucketOf('anonymous', '/api/v1/open/plans')).toBe('anonymous:open:/api/v1/open/plans');
  });

  it('认证态仍是 operator，与路径无关（行为未改）', () => {
    expect(rateBucketOf('alice', '/api/v1/auth/status')).toBe('alice');
    expect(rateBucketOf('alice', '/api/v1/activation/activate')).toBe('alice');
  });

  it('恢复通道不与登录共用一格；同一路径的键稳定', () => {
    expect(rateBucketOf('', '/api/v1/activation/activate')).not.toBe(rateBucketOf('', '/api/v1/auth/login'));
    expect(rateBucketOf('', '/api/v1/activation/activate')).toBe(rateBucketOf('', '/api/v1/activation/activate'));
  });
});

describe('真实 HTTP：一格打满不影响其他格', { timeout: 20_000 }, () => {
  it('① 打满 GET /api/v1/auth/status 后，POST /api/v1/auth/login 不是 429', async () => {
    const p = await startProbe();
    try {
      for (let i = 0; i < LIMIT; i += 1) expect((await call(p, 'GET', '/api/v1/auth/status')).status).toBe(200);
      expect((await call(p, 'GET', '/api/v1/auth/status')).status).toBe(429);
      const login = await call(p, 'POST', '/api/v1/auth/login');
      console.log('① status 打满后 login ->', JSON.stringify(login));
      expect(login.status).not.toBe(429);
      expect(login.status).toBe(200);
    } finally {
      await p.close();
    }
  });

  it('② 打满 auth/status 后，POST /api/v1/activation/activate 不是 429', async () => {
    const p = await startProbe();
    try {
      expect((await saturate(p, 'GET', '/api/v1/auth/status')).status).toBe(429);
      const activate = await call(p, 'POST', '/api/v1/activation/activate');
      console.log('② status 打满后 activate ->', JSON.stringify(activate));
      expect(activate.status).not.toBe(429);
      expect((await call(p, 'POST', '/api/v1/activation/renew')).status).not.toBe(429);
      expect((await call(p, 'POST', '/api/v1/auth/setup')).status).not.toBe(429);
    } finally {
      await p.close();
    }
  });

  it('③ 打满 activation/activate 后，GET /api/v1/auth/status 仍 200', async () => {
    const p = await startProbe();
    try {
      expect((await saturate(p, 'POST', '/api/v1/activation/activate')).status).toBe(429);
      const status = await call(p, 'GET', '/api/v1/auth/status');
      console.log('③ activate 打满后 auth/status ->', JSON.stringify(status));
      expect(status.status).toBe(200);
      expect((await call(p, 'POST', '/api/v1/activation/renew')).status).toBe(200);
    } finally {
      await p.close();
    }
  });

  it('④ open/* 与 auth/* 互不影响（双向都验，滚动线同口径）', async () => {
    const p = await startProbe();
    try {
      expect((await saturate(p, 'GET', '/api/v1/open/plans')).status).toBe(429);
      expect((await call(p, 'POST', '/api/v1/auth/login')).status).toBe(200);
      expect((await saturate(p, 'GET', '/api/v1/auth/status')).status).toBe(429);
      expect((await call(p, 'GET', '/api/v1/open/attribution')).status).toBe(200);
    } finally {
      await p.close();
    }
  });

  it('⑤ 认证态按 operator 分桶：A 打满不影响 B，且 A 跨路径仍是同一格', async () => {
    const p = await startProbe();
    try {
      expect((await saturate(p, 'GET', '/api/v1/audit', 'tok-a')).status).toBe(429);
      expect((await call(p, 'GET', '/api/v1/audit', 'tok-b')).status).toBe(200);
      expect((await call(p, 'POST', '/api/v1/auth/login', 'tok-a')).status).toBe(429);
    } finally {
      await p.close();
    }
  });

  it('⑤b 认证态与匿名态互不占用', async () => {
    const p = await startProbe();
    try {
      expect((await saturate(p, 'GET', '/api/v1/auth/status')).status).toBe(429);
      expect((await call(p, 'GET', '/api/v1/auth/status', 'tok-a')).status).toBe(200);
    } finally {
      await p.close();
    }
  });
});

describe('机检与反向探针：三处装配不得再用单一匿名常量桶', { timeout: 20_000 }, () => {
  const files: readonly string[] = [
    join(REPO, 'apps/personal/server/main.ts'),
  ];

  /**
   * 去注释（docs/56 加固版）：先删**行首起**的块注释，再丢弃整行注释，最后截行尾注释。
   * 老顺序会被装配文件行注释里举的通配路径例子带偏（其中的「斜杠加星号」被当成块注释起点，
   * 一路吞掉后面的真实代码）——本文件读取的正是那两处装配。
   */
  function stripComments(source: string): string {
    const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
    return blockRemoved
      .split('\n')
      .map((line) => {
        const t = line.trim();
        if (t.startsWith('//') || t.startsWith('*')) return '';
        const at = line.indexOf('//');
        if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
        return line;
      })
      .join('\n');
  }

  /** 取出装配里的 `rateLimit:` 回调片段（限流分桶只有这一处入口） */
  function rateLimitBlockOf(source: string): string {
    const code = stripComments(source);
    const at = code.indexOf('rateLimit: (');
    expect(at, '装配里找不到 rateLimit 回调').toBeGreaterThan(-1);
    return code.slice(at, at + 400);
  }

  /**
   * 命中即「匿名只有一格」：
   * - 回调里没有 `rateBucketOf(`（没走分组函数），或
   * - 回调里出现裸 `'anonymous'` 字面量（不管拼成三元还是直接当桶键传进去）
   */
  function hasSingleAnonymousBucket(source: string): boolean {
    const block = rateLimitBlockOf(source);
    return !block.includes('rateBucketOf(') || /'anonymous'/.test(block);
  }

  it('正向：三处都调 rateBucketOf(operator, path)', () => {
    for (const file of files) {
      const code = stripComments(readFileSync(file, 'utf8'));
      expect(hasSingleAnonymousBucket(code), file).toBe(false);
      expect(rateLimitBlockOf(code), file).toContain('rateBucketOf(');
    }
  });

  it('反向探针：改回单一常量桶，机检必须判红', () => {
    for (const file of files) {
      const real = readFileSync(file, 'utf8');
      expect(hasSingleAnonymousBucket(real), file).toBe(false);
      const regression = real.replace('rateBucketOf(operator, path)', "operator === '' ? 'anonymous' : operator");
      expect(regression, `没在 ${file} 找到 rateBucketOf 调用`).not.toBe(real);
      expect(hasSingleAnonymousBucket(regression), file).toBe(true);
      const constant = real.replace('rateBucketOf(operator, path)', "'anonymous'");
      expect(constant, `没在 ${file} 找到 rateBucketOf 调用（第二种写法）`).not.toBe(real);
      expect(hasSingleAnonymousBucket(constant), file).toBe(true);
    }
  });

  it('这三个服务不读 X-Forwarded-For（IP 维度不在这里开新口子）', () => {
    for (const file of files) {
      expect(stripComments(readFileSync(file, 'utf8'))).not.toMatch(/x-forwarded-for/i);
    }
  });
});
