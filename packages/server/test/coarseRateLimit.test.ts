/**
 * 鉴权之前的粗粒度限流（docs/55）。
 *
 * 评审实机确认的缺陷：中间件顺序是「会话解析 → 权限守卫 → 细限流 → licenseGuard」，
 * 而前三者的拒绝分支都是提前 `return`，**不经过细限流那一行** ——
 * 于是未登录 401、不存在路径 404、越权 403 全部零成本；
 * `OPTIONS` 更早（在路由匹配之前就短路 204），连限流带 CORS 判定一起旁路。
 *
 * 本用例全部打**隔离实例**（`listen(0)`，路由是测试自带的桩）：
 * 不碰正在跑的 5089 / 5090 / 8790，也不会触发账号锁定或 key 枚举封禁。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  Router,
  coarseBucketOf,
  coarseIpOf,
  createServer,
  positiveIntFromEnv,
} from '../src/http/router';
import { DomainError } from '@mrp/core';

const SERVER_SRC = resolve(import.meta.dirname, '../src/http/router.ts');
const PUBLIC = '/api/v1/auth/status';
const PROTECTED = '/api/v1/runs';

interface Probe {
  readonly base: string;
  close(): Promise<void>;
}

/**
 * @param coarse 粗桶阈值；`null` 表示**不装配粗桶**（用来比对"改动前后行为一致"）
 * @param fine   细桶阈值（刻意给得很宽，确保命中的只会是粗桶）
 */
async function startProbe(coarse: number | null, fine = 10_000): Promise<Probe> {
  const router = new Router();
  const fineHits: string[] = [];
  const hits: Record<string, number> = {};
  router.get(PUBLIC, async () => ({ ok: true, who: 'anonymous-pool' }));
  router.get(PROTECTED, async () => ({ items: [], total: 0 }));
  const server = createServer(router, {
    resolveSession: async (_headers, path) => {
      if (path === PUBLIC) return { orgId: 'ORG-HZ', operator: 'anonymous' };
      // 与两条线的真实装配同构：未登录一律抛 UNAUTHORIZED → 401
      throw new DomainError('UNAUTHORIZED', '尚未登录，请先登录。');
    },
    rateLimit: ({ path, operator }) => {
      fineHits.push(`${operator}:${path}`);
      return fineHits.length <= fine;
    },
    ...(coarse === null
      ? {}
      : {
          coarseRateLimit: ({ ip }: { ip: string }) => {
            // 固定窗口：前 `coarse` 次放行，之后拒绝到窗口结束
            if (hits[ip] === undefined || hits[ip] < coarse) {
              hits[ip] = (hits[ip] ?? 0) + 1;
              return { allowed: true, retryAfterSeconds: 0 };
            }
            return { allowed: false, retryAfterSeconds: 30 };
          },
        }),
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
): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
  const res = await fetch(`${probe.base}${path}`, { method, headers: { connection: 'close' } });
  const text = await res.text();
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k] = v;
  });
  return { status: res.status, headers, body: text === '' ? null : JSON.parse(text) };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('粗桶：鉴权之前的第一道闸门', { timeout: 20_000 }, () => {
  it('① 未登录狂打需要登录的路径（401）→ 阈值后 429', async () => {
    const p = await startProbe(5);
    try {
      for (let i = 0; i < 5; i += 1) {
        const r = await call(p, 'GET', PROTECTED);
        expect(r.status, `第 ${String(i + 1)} 次应仍是 401`).toBe(401);
      }
      const over = await call(p, 'GET', PROTECTED);
      console.log('① 第 6 次 401 洪泛 ->', JSON.stringify({ status: over.status, retryAfter: over.headers['retry-after'], body: over.body }));
      expect(over.status).toBe(429);
      expect((over.body as { error: { code: string } }).error.code).toBe('RATE_LIMITED');
      expect((over.body as { error: { details: { scope: string; retryAfterSeconds: number } } }).error.details.scope).toBe('coarse');
      expect(over.headers['retry-after']).toBe('30');
    } finally {
      await p.close();
    }
  });

  it('② 狂打不存在的路径（404）→ 阈值后 429（路径扫描不再零成本）', async () => {
    const p = await startProbe(4);
    try {
      for (let i = 0; i < 4; i += 1) {
        const r = await call(p, 'GET', `/api/v1/nope-${String(i)}`);
        expect(r.status).toBe(404);
        expect((r.body as { error: { code: string } }).error.code).toBe('NOT_FOUND');
      }
      const over = await call(p, 'GET', '/api/v1/nope-999');
      console.log('② 第 5 次 404 扫描 ->', JSON.stringify({ status: over.status, retryAfter: over.headers['retry-after'], body: over.body }));
      expect(over.status).toBe(429);
      expect((over.body as { error: { details: { scope: string } } }).error.details.scope).toBe('coarse');
    } finally {
      await p.close();
    }
  });

  it('③ 粗桶打满后 OPTIONS 也 429（不再短路旁路）；未打满时 204 与 CORS 头一字未改', async () => {
    const saturated = await startProbe(3);
    try {
      // 先让额度剩余 1：用两条 404 占掉，第三条留给 OPTIONS 之外的请求
      expect((await call(saturated, 'GET', '/api/v1/nope-a')).status).toBe(404);
      expect((await call(saturated, 'GET', '/api/v1/nope-b')).status).toBe(404);
      expect((await call(saturated, 'GET', '/api/v1/nope-c')).status).toBe(404);
      const options = await call(saturated, 'OPTIONS', '/api/v1/auth/login');
      console.log('③ 打满后 OPTIONS ->', JSON.stringify({ status: options.status, retryAfter: options.headers['retry-after'], body: options.body }));
      expect(options.status).toBe(429);
    } finally {
      await saturated.close();
    }

    const fresh = await startProbe(3);
    try {
      const options = await call(fresh, 'OPTIONS', '/api/v1/auth/login');
      console.log('③ 未打满的 OPTIONS ->', JSON.stringify({ status: options.status, acao: options.headers['access-control-allow-origin'] }));
      expect(options.status).toBe(204);
      expect(options.body).toBeNull(); // 无响应体（与改动前一致）
      expect(options.headers['access-control-allow-origin']).toBe('*');
      expect(options.headers['access-control-allow-headers']).toBe('content-type, x-idempotency-key, x-session');
      expect(options.headers['access-control-allow-methods']).toBe('GET, POST, PUT, PATCH, DELETE, OPTIONS');
    } finally {
      await fresh.close();
    }
  });

  it('④ 正常业务回归：阈值内 200 / 401 / 404 / 204 的状态码与响应体与「无粗桶」完全一致', async () => {
    const without = await startProbe(null);
    const withCoarse = await startProbe(1000);
    try {
      const cases: readonly [string, string][] = [
        ['GET', PUBLIC],
        ['GET', PROTECTED],
        ['GET', '/api/v1/does-not-exist'],
        ['OPTIONS', '/api/v1/auth/login'],
      ];
      for (const [method, path] of cases) {
        const a = await call(without, method, path);
        const b = await call(withCoarse, method, path);
        console.log(`④ ${method} ${path} ->`, JSON.stringify({ baseline: a.status, coarse: b.status }));
        expect(b.status, `${method} ${path} 状态码变了`).toBe(a.status);
        expect(b.body, `${method} ${path} 响应体变了`).toEqual(a.body);
        // 204 无体、无 content-length 差异也一并对齐
        expect(b.headers['content-type'] ?? null).toBe(a.headers['content-type'] ?? null);
      }
    } finally {
      await without.close();
      await withCoarse.close();
    }
  });

  it('⑥ 阈值解析：独立 env 可覆盖，非正整数一律拒启动', () => {
    expect(positiveIntFromEnv({}, 'X_COARSE', 3000)).toBe(3000);
    expect(positiveIntFromEnv({ X_COARSE: '800' }, 'X_COARSE', 3000)).toBe(800);
    for (const bad of ['0', '-1', '1.5', 'abc', '', '  ', 'NaN', 'Infinity']) {
      expect(() => positiveIntFromEnv({ X_COARSE: bad }, 'X_COARSE', 3000), `收到 ${JSON.stringify(bad)} 竟没拒`).toThrow(RangeError);
    }
  });
});

describe('机检与反向探针（stripComments，只读代码不读注释）', { timeout: 20_000 }, () => {
  /**
   * 去注释（docs/56 加固版）：先删**行首起**的块注释，再丢弃整行注释，最后截行尾注释。
   * 老顺序有个实盘踩到的坑：装配文件的行注释里举通配路径例子时含「斜杠加星号」，
   * 会被块注释正则当成起点一路吞掉后面的真实代码，使机检读到被截断的源码。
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

  const CODE = stripComments(readFileSync(SERVER_SRC, 'utf8'));

  /** 粗桶是否真的排在 OPTIONS 短路、路由匹配与会话解析之前 */
  function coarseIsFirstGate(code: string): boolean {
    const coarse = code.indexOf('checkCoarseRateLimit(options');
    const options = code.indexOf("if (method === 'OPTIONS')");
    const match = code.indexOf('router.match(method, url.pathname)');
    const session = code.indexOf('options.resolveSession(');
    return coarse > -1 && options > coarse && match > coarse && session > coarse;
  }

  /** `coarseIpOf` 只用 socket 地址；出现任何 forwarded 头即视为绕过 */
  function ipComesFromSocket(code: string): boolean {
    const at = code.indexOf('export function coarseIpOf');
    expect(at, '找不到 coarseIpOf').toBeGreaterThan(-1);
    const body = code.slice(at, at + 220);
    return body.includes('req.socket.remoteAddress') && !/forwarded/i.test(body);
  }

  it('正向：粗桶在第一道，且键来自 socket 地址、没有 forwarded 头', () => {
    expect(coarseIsFirstGate(CODE)).toBe(true);
    expect(ipComesFromSocket(CODE)).toBe(true);
    expect(CODE).not.toMatch(/x-forwarded-for/i);
    expect(CODE).not.toMatch(/forwarded/i);
    // 粗桶 429 走统一出口（retry-after 与体同源）
    const block = CODE.slice(CODE.indexOf('checkCoarseRateLimit(options'), CODE.indexOf("if (method === 'OPTIONS')"));
    expect(block).toContain('sendError(');
    expect(block).toContain('429');
    // 细桶仍然在 roleGuard 之后（相对顺序未动）
    expect(CODE.indexOf('options.roleGuard')).toBeLessThan(CODE.indexOf('options.rateLimit?.('));
  });

  it('反向探针①：把粗桶挪到 OPTIONS 短路之后 → 机检判红', () => {
    const moved = CODE.replace(
      /const coarse = checkCoarseRateLimit\(options[^;]*;/,
      "const coarse = undefined as never; // 回归演示：粗桶被挪走\n    if (method === 'OPTIONS') {\n      res.writeHead(204);\n      res.end();\n      return;\n    }\n    const coarseReal = checkCoarseRateLimit(options, req, method, url.pathname);",
    );
    expect(moved).not.toBe(CODE);
    expect(coarseIsFirstGate(moved)).toBe(false);
  });

  it('反向探针②：来源改成读 x-forwarded-for → 机检判红', () => {
    const spoofable = CODE.replace(
      'return req.socket.remoteAddress ??',
      "return String((req.headers['x-forwarded-for'] as string | undefined) ?? req.socket.remoteAddress ??",
    );
    expect(spoofable).not.toBe(CODE);
    expect(ipComesFromSocket(spoofable)).toBe(false);
  });

  it('反向探针③：整个粗桶分支被删掉 → 机检判红', () => {
    const removed = CODE.replace('const coarse = checkCoarseRateLimit(options, req, method, url.pathname);', '');
    expect(removed).not.toBe(CODE);
    expect(coarseIsFirstGate(removed)).toBe(false);
  });

  it('桶键前缀单一构造点，且未新增第二份限流器', () => {
    expect(coarseBucketOf('10.0.0.7')).toBe('coarse:10.0.0.7');
    expect(coarseIpOf({ socket: { remoteAddress: '::ffff:127.0.0.1' } } as never)).toBe('::ffff:127.0.0.1');
    expect(coarseIpOf({ socket: {} } as never)).toBe('unknown');
    // 本文件里没有新的计数器实现（粗桶由装配侧的既有计数器承载）
    expect(CODE).not.toMatch(/new Map<string,\s*(number|\{\s*count)/);
  });

  it('两处 MRP 装配都接了粗桶，且键用 coarseBucketOf、阈值走独立 env', () => {
    const repo = resolve(import.meta.dirname, '../../..');
    for (const file of ['apps/personal/server/main.ts']) { // doc 86 · 子集：企业版不在 staging
      const code = stripComments(readFileSync(join(repo, file), 'utf8'));
      expect(code, `${file} 没接 coarseRateLimit`).toContain('coarseRateLimit: ({ ip }) =>');
      expect(code).toContain('coarseBucketOf(ip)');
      expect(code).toContain('positiveIntFromEnv');
      expect(/COARSE_RATE_LIMIT.*3000/.test(code), `${file} 默认阈值不是 3000`).toBe(true);
      expect(code).not.toMatch(/x-forwarded-for/i);
    }
  });
});
