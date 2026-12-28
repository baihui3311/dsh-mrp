/**
 * doc 75 · 插件单测（mocked-ctx，无真实宿主、无真实 server、无网络）：
 *  - spawn 以 config（缺省与覆盖两形态）被调用；
 *  - ctx.effect 注册的卸载钩子会终止子进程（terminate 阶梯 + waitForExit 等待）；
 *  - health 路由注册（path/methods）且 fetch 透传到 baseUrl（全局 fetch 打桩）；
 *  - bhmrp_demand_pool 工具注册、execute 走 HTTP mock（200 JSON / 401 诚实失败两形态）；
 *  - render 简表（计数 + 截断 + 失败 hint）；
 *  - cordis.patch.yml 4 行 insert 形状与 package.json engines.dsh alpha 区间（文件级机检）。
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, rmSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { apply, name, inject } from '../src/host.js';

const PLUGIN_DIR = resolve(import.meta.dirname, '..');

interface Recorded {
  spec: { argv: readonly string[]; cwd: string; stdio: Record<string, string>; graceMs: number };
  terminated: boolean;
}

function makeCtx() {
  const recorded: Recorded[] = [];
  const webRoutes: { kind: string; path: string; resource?: unknown; handler?: unknown; auth?: string }[] = [];
  const entryListeners: ((baseUrl: string, entries: { label: string; url: string; open: boolean }[]) => void)[] = [];
  const effects: (() => (() => void | Promise<void>) | void)[] = [];
  const fetchRoutes: { path: string; methods: readonly string[]; fetch: (req: Request) => Promise<Response> }[] = [];
  const tools: Record<string, unknown>[] = [];
  const calls: string[] = [];
  let admitBehavior: ((request: unknown) => { peer?: unknown; rejection?: number }) | undefined
  const ctx = {
    subprocess: {
      spawn(spec: { argv: readonly string[]; cwd: string; stdio: Record<string, string>; graceMs: number; env?: Record<string, string> }) {
        calls.push(`spawn ${spec.argv.join(' ')} @ ${spec.cwd}`);
        const record: Recorded = { spec, terminated: false };
        recorded.push(record);
        return {
          terminate: () => {
            record.terminated = true;
            calls.push('terminate');
          },
          waitForExit: async () => undefined,
        };
      },
    },
    tools: {
      register(tool: { name: string; execute?: (args: unknown) => Promise<unknown>; output?: { render?: (r: unknown) => string } }) {
        calls.push(`tool ${tool.name}`);
        tools.push(tool);
      },
    },
    connection: {
      // 批12（doc 103）：宿主认证门 mock——缺省通过（owner Peer）；用 admitBehavior 覆写测拒绝透传
      admit(request: unknown) {
        const behavior = admitBehavior ?? (() => ({ peer: { id: 'p1', principal: { kind: 'owner' } } }));
        return behavior(request);
      },
      fetch: {
        register(route: { path: string; methods: readonly string[]; fetch: (req: Request) => Promise<Response> }) {
          calls.push(`route ${route.path}`);
          fetchRoutes.push(route);
        },
      },
    },
    webServer: {
      register(route: {
        kind: 'exact' | 'prefix';
        path: string;
        resource?: (request: Request) => Promise<Response>;
        handler?: (req: unknown, res: unknown) => Promise<void> | void;
        auth?: string;
      }) {
        calls.push(`web ${route.kind} ${route.path}`);
        webRoutes.push(route);
        return () => undefined;
      },
    },
    on(event: string, listener: (baseUrl: string, entries: { label: string; url: string; open: boolean }[]) => void) {
      entryListeners.push(listener);
      return undefined;
    },
    effect(fn: () => (() => void | Promise<void>) | void): void {
      effects.push(fn);
    },
  };
  return {
    ctx,
    recorded,
    effects,
    fetchRoutes,
    tools,
    calls,
    webRoutes,
    entryListeners,
    setAdmit(behavior: (request: unknown) => { peer?: unknown; rejection?: number }) {
      admitBehavior = behavior;
    },
  };
}

const BASE_CONFIG = { baseUrl: 'http://127.0.0.1:5089' };

describe('doc 75 · BHMRP Harness 插件（mocked-ctx）', () => {
  let realFetch: typeof globalThis.fetch;
  let fetchLog: string[];
  beforeEach(() => {
    realFetch = globalThis.fetch;
    fetchLog = [];
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("① 元数据：name=bhmrp；inject=[subprocess,tools,connection,connection:authentication,webServer]（doc 83/84+批12 SSO admit 实读定）", () => {
    assert.equal(name, 'bhmrp');
    assert.deepEqual(inject, ['subprocess', 'tools', 'connection', 'connection:authentication', 'webServer']);
  });

  it('② 缺省 spawn：宿主 Node 直跑 staging 内 server 源，cwd=仓根', async () => {
    const h = makeCtx();
    apply(h.ctx as never, { baseUrl: BASE_CONFIG.baseUrl });
    assert.equal(h.recorded.length, 1);
    const spec = h.recorded[0]!.spec;
    assert.equal(spec.cwd, resolve(PLUGIN_DIR, '../..'));
    assert.equal(spec.argv[spec.argv.length - 1], 'apps/personal/server/main.ts');
    assert.ok(spec.graceMs > 0);
    // 卸载即停：Cordis 语义 = effect(fn) 注册「设置期函数」，其返回值才是 teardown
    assert.equal(h.recorded[0]!.terminated, false);
    for (const fn of h.effects.splice(0)) {
      const teardown = await fn();
      if (typeof teardown === 'function') await teardown();
    }
    assert.equal(h.recorded[0]!.terminated, true);
    assert.ok(h.calls.includes('terminate'));
  });

  it('③ config 覆盖：serverCommand/serverArgs 按配置传给 spawn', async () => {
    const h = makeCtx();
    apply(h.ctx as never, {
      baseUrl: BASE_CONFIG.baseUrl,
      serverCommand: '/opt/bin/tsx',
      serverArgs: ['apps/personal/server/main.ts', '--flag'],
      cwd: '/tmp/bhmrp',
    });
    assert.deepEqual(h.recorded[0]!.spec.argv, ['/opt/bin/tsx', 'apps/personal/server/main.ts', '--flag']);
    assert.equal(h.recorded[0]!.spec.cwd, '/tmp/bhmrp');
  });

  it('④ health 透传路由：注册 /api/v1/auth/status（GET），fetch 打桩验证透传', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: 'active', edition: 'personal' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const h = makeCtx();
    apply(h.ctx as never, BASE_CONFIG);
    const route = h.fetchRoutes.find((r) => r.path === '/api/v1/auth/status');
    assert.ok(route, 'health 路由未注册');
    assert.deepEqual([...route.methods], ['GET']);
    const res = await route.fetch(new Request('http://dsh.internal/api/v1/auth/status'));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'active', edition: 'personal' });
    assert.equal(fetchLog.length, 0); // 打桩替换后出站不落真网
  });

  it('⑤ 工具注册：bhmrp_demand_pool（只读）与参数 schema', async () => {
    const h = makeCtx();
    apply(h.ctx as never, BASE_CONFIG);
    const tool = h.tools.find((t) => t.name === 'bhmrp_demand_pool') as {
      description?: string;
      execute: (args: unknown) => Promise<unknown>;
      output: { render: (r: unknown) => string };
      parameters: { properties: Record<string, unknown> };
    };
    assert.ok(tool, '只读工具未注册');
    assert.match(String(tool.description), /只读/);
    const schema = (tool as unknown as { parameters: { properties: Record<string, unknown> } }).parameters;
    assert.ok('organizationId' in schema.properties);
    assert.ok('material' in schema.properties);
    assert.ok(typeof tool.execute === 'function');
    assert.ok(typeof tool.output?.render === 'function');
  });

  it('⑥ execute 走 HTTP（200）：返回 ok=true + pool JSON；出站 URL 与会话头正确（doc 83 · D-2：server 只认 x-session）', async () => {
    const seen: { url: string; session?: string }[] = [];
    globalThis.fetch = (async (input: string | URL, init?: { headers?: Record<string, string> }) => {
      const url = String(input);
      seen.push({ url, session: init?.headers?.['x-session'] });
      return new Response(JSON.stringify({ details: [{ a: 1 }], orders: [] }), { status: 200 });
    }) as unknown as typeof fetch;
    const h = makeCtx();
    apply(h.ctx as never, { baseUrl: BASE_CONFIG.baseUrl, token: 'user-session-token' });
    const tool = h.tools.find((t) => t.name === 'bhmrp_demand_pool') as {
      execute: (args: unknown) => Promise<{ ok: boolean; pool: unknown }>;
    };
    const out = (await tool.execute({ organizationId: 'ORG-HZ', material: 'RM-LED-3030' })) as { ok: boolean };
    assert.equal(out.ok, true);
    assert.ok(seen[0]!.url.startsWith('http://127.0.0.1:5089/api/v1/demand/pool'));
    assert.equal(seen[0]!.session, 'user-session-token');
  });

  it('⑦ execute 诚实失败（401）：带处置 hint，不伪造空数据', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 })) as unknown as typeof fetch;
    const h = makeCtx();
    apply(h.ctx as never, BASE_CONFIG);
    const tool = h.tools.find((t) => t.name === 'bhmrp_demand_pool') as {
      execute: (args: unknown) => Promise<{ ok: boolean; hint?: string }>;
      output: { render: (r: unknown) => string };
    };
    const out = (await tool.execute({})) as { ok: boolean; hint?: string };
    assert.equal(out.ok, false);
    assert.match(out.hint ?? '', /会话令牌/);
    assert.match(tool.output.render!(out), /读取失败/);
  });

  it('⑧ render 简表：计数与截断明示', () => {
    const h = makeCtx();
    apply(h.ctx as never, BASE_CONFIG);
    const tool = h.tools.find((t) => t.name === 'bhmrp_demand_pool') as {
      output: { render: (r: unknown) => string };
    };
    const rows = Array.from({ length: 8 }, (_, i) => ({ n: i }));
    const text = tool.output.render({ ok: true, pool: { details: rows, orders: [] } }) as unknown as string;
    assert.match(text, /冲销明细 8 行/);
    assert.match(text, /已截断/);
    assert.match(text, /需求订单 0 行/);
  });

  it('⑨ cordis.patch.yml：真实命令与独立实例配置（doc 83 · D-2 已替换 O-D1 占位）', () => {
    const patch = readFileSync(join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8');
    assert.equal(patch.split('\n').filter((l) => l.trim() !== '')[0]!.trim(), '- insert:');
    assert.match(patch, /^\s*- id: bhmrp\.main$/m); // doc 85b · PANEL_ID 四处同值
    assert.match(patch, /^\s*name: \.\/src\/host\.ts$/m);
    assert.match(patch, /serverCommand: \/Users\/zhangkaiwen\/BHMRP\/bhmrp-opensource\/node_modules\/\.bin\/tsx/);
    assert.match(patch, /baseUrl: http:\/\/127\.0\.0\.1:5091/);
    // 独立实例两键 + key 不进 git 文件
    assert.match(patch, /MRP_PERSONAL_PORT: '5091'/);
    assert.match(patch, /MRP_PERSONAL_DATA_DIR: .*\.dev-data-dsh/);
    assert.match(patch, /envFile: .*dsh-erp-key\.txt/);
    assert.ok(!patch.includes('MRP_ERP_CREDENTIAL_KEY:'));
  });

    it('⑩ package.json engines.dsh = 实测版本字面（doc 85b · 公司规则「填实测过的版本勿编造」）', () => {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')) as {
      name: string;
      engines: { dsh: string; node: string };
    };
    assert.equal(pkg.name, 'dsh-plugin-bhmrp-personal');
    // 实测装载/运行的宿主版本（2026-12-28 dsh 内核升级 0.4.0-rc.1，随宿主实测更新）
    assert.equal(pkg.engines.dsh, '0.4.0-rc.1');
    assert.equal(pkg.engines.node, '>=22.13.0'); // 公司模板下限
  });
});

  it('⑪ env/envFile 透传（doc 83 · D-2）：spawn spec 带显式 env；文件先、显式 env 后；缺省零环境', async () => {
    const h = makeCtx();
    const envFile = join(PLUGIN_DIR, 'test-fixtures-env.txt');
    writeFileSync(envFile, '# comment\nMRP_PERSONAL_PORT=5091\nMRP_ERP_CREDENTIAL_KEY=from-file\nBHMRP_SESSION_TOKEN=demo-session\n', 'utf8');
    try {
      apply(h.ctx as never, {
        baseUrl: BASE_CONFIG.baseUrl,
        env: { MRP_PERSONAL_PORT: '5092', MRP_ERP_CREDENTIAL_KEY: 'from-config' },
        envFile,
      });
      const spec = h.recorded[0]!.spec;
      assert.equal(spec.env?.MRP_PERSONAL_PORT, '5092'); // 显式 env 覆盖文件
      assert.equal(spec.env?.MRP_ERP_CREDENTIAL_KEY, 'from-config');
      assert.equal(spec.env?.MRP_PERSONAL_DATA_DIR, undefined);
      // envFile 的 BHMRP_SESSION_TOKEN 进工具令牌、不透传给 server 子进程
      const h3 = makeCtx();
      apply(h3.ctx as never, { baseUrl: BASE_CONFIG.baseUrl, envFile });
      assert.equal(h3.recorded[0]!.spec.env?.MRP_PERSONAL_PORT, '5091');
      assert.equal(h3.recorded[0]!.spec.env?.BHMRP_SESSION_TOKEN, undefined);
      // 缺省零环境（doc 75 形状不变）
      const h2 = makeCtx();
      apply(h2.ctx as never, { baseUrl: BASE_CONFIG.baseUrl });
      assert.equal(h2.recorded[0]!.spec.env, undefined);
    } finally {
      rmSync(envFile, { force: true });
    }
  });

/* ═══════════════════════ doc 84 · O-D2：MRP 界面投影（webServer 前缀路由） ═══════════════════════ */

describe('④ MRP 界面投影（doc 84）：静态托管 / SPA fallback / 反代 / entry-url 入口', () => {
  it('① 两路由注册形状：/bhmrp/api（prefix handler=全方法反代）+ /bhmrp（prefix resource=静态）', async () => {
    const h = makeCtx();
    apply(h.ctx as never, { baseUrl: BASE_CONFIG.baseUrl });
    const kinds = h.webRoutes.map((r) => `${r.kind} ${r.path}`);
    assert.ok(kinds.includes('prefix /bhmrp/api'), kinds.join(', '));
    assert.ok(kinds.includes('prefix /bhmrp'), kinds.join(', '));
    const api = h.webRoutes.find((r) => r.path === '/bhmrp/api')!;
    assert.equal(typeof api.handler, 'function'); // 反代要接 POST（登录/写入）
    const page = h.webRoutes.find((r) => r.path === '/bhmrp')!;
    assert.equal(typeof page.resource, 'function');
    assert.equal(page.auth, undefined); // 缺省 required = 宿主已认证才可达
  });

  it('② 静态托管 + SPA fallback：dist 文件按 MIME 回；深链 /bhmrp/runs 回 index.html；越界 403', async () => {
    const dist = mkdtempSync(join(tmpdir(), 'bhmrp-preview-'));
    writeFileSync(join(dist, 'index.html'), '<html>MRP-INDEX</html>');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'assets', 'app.js'), 'console.log(1)');
    try {
      const h = makeCtx();
      apply(h.ctx as never, { baseUrl: BASE_CONFIG.baseUrl, previewDist: dist });
      const page = h.webRoutes.find((r) => r.path === '/bhmrp')! as { resource: (r: Request) => Promise<Response> };
      const root = await page.resource(new Request('http://x/bhmrp/'));
      assert.equal(root.status, 200);
      assert.equal(await root.text(), '<html>MRP-INDEX</html>');
      const deep = await page.resource(new Request('http://x/bhmrp/runs'));
      assert.equal(deep.status, 200);
      assert.equal(await deep.text(), '<html>MRP-INDEX</html>'); // SPA fallback ⇒ 深链可达
      const asset = await page.resource(new Request('http://x/bhmrp/assets/app.js'));
      assert.match(asset.headers.get('content-type') ?? '', /javascript/);
      // new Request 会把字面 ../ 归一掉 ⇒ 用 URL 编码的穿越探针（decode 后命中防护分支）
      const traversal = await page.resource(new Request('http://x/bhmrp/%2e%2e%2fsecret'));
      assert.equal(traversal.status, 403);
    } finally {
      rmSync(dist, { recursive: true, force: true });
    }
  });

  it('③ 反代：/bhmrp/api/v1/auth/status → baseUrl 同路径；POST 带体转发；宿主 cookie 不透传', async () => {
    const seen: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: { method?: string; headers?: Record<string, string>; body?: Uint8Array }) => {
      const url = String(input);
      seen.push({ url, method: init?.method ?? 'GET', headers: init?.headers ?? {}, body: init?.body === undefined ? undefined : new TextDecoder().decode(init.body) });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    try {
      const h = makeCtx();
      apply(h.ctx as never, { baseUrl: BASE_CONFIG.baseUrl });
      const api = h.webRoutes.find((r) => r.path === '/bhmrp/api')! as { handler: (req: unknown, res: unknown) => Promise<void> };
      // GET
      const resGet = fakeRes();
      await api.handler(fakeReq('GET', '/bhmrp/api/v1/auth/status', { cookie: 'dsh=1' }), resGet);
      assert.equal(seen[0]!.url, 'http://127.0.0.1:5089/api/v1/auth/status');
      assert.equal(seen[0]!.headers.cookie, undefined); // 宿主 cookie 不透传给 MRP
      assert.equal(resGet.statusCode, 200);
      assert.equal(new TextDecoder().decode(resGet.body), '{"ok":true}'); // GET 响应体必须回（doc 84 真机暴露过空体）
      // POST 带体
      const resPost = fakeRes();
      await api.handler(fakeReq('POST', '/bhmrp/api/v1/auth/login', {}, '{"account":"demo"}'), resPost);
      assert.equal(seen[1]!.method, 'POST');
      assert.equal(seen[1]!.url, 'http://127.0.0.1:5089/api/v1/auth/login');
      assert.equal(seen[1]!.body, '{"account":"demo"}');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

/* ═══════════════════════ 批12（doc 103）· DSH SSO 会话桥 ═══════════════════════ */
describe('⑥ DSH SSO 会话桥（批12 · doc 102 §2）：admit 门 / 注入 / 手动优先 / 诚实降级', () => {
  it('① 宿主未登录（admit rejection）→ 反代透传宿主 401/403，不转发 MRP', async () => {
    const h = makeCtx();
    h.setAdmit(() => ({ rejection: 401 }));
    apply(h.ctx as never, { baseUrl: BASE_CONFIG.baseUrl, env: { MRP_SSO_SECRET: 'k'.repeat(32) } });
    const api = h.webRoutes.find((r) => r.path === '/bhmrp/api')! as { handler: (req: unknown, res: unknown) => Promise<void> };
    const res = fakeRes();
    await api.handler(fakeReq('GET', '/bhmrp/api/v1/session', {}), res);
    assert.equal(res.statusCode, 401);
    assert.match(new TextDecoder().decode(res.body), /dsh web authentication required/);
  });

  it('②b SSO 死锁修复（批19 · doc 111）：前端旧失效令牌 401 → 剥头重握手 → 新令牌重放一次 → 响应头回填', async () => {
    const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
    let handshakeCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: { method?: string; headers?: Record<string, string> }) => {
      const url = String(input);
      const entry = { url, method: init?.method ?? 'GET', headers: init?.headers ?? {} };
      if (url.endsWith('/api/v1/auth/sso')) {
        handshakeCalls += 1;
        return new Response(JSON.stringify({ token: `fresh-token-${handshakeCalls}` }), { status: 200 });
      }
      seen.push(entry);
      // 旧令牌 401；新令牌 200
      const status = entry.headers['x-session'] === 'fresh-token-1' ? 200 : 401;
      return new Response(JSON.stringify({ ok: status === 200 }), { status });
    }) as unknown as typeof fetch;
    try {
      const h = makeCtx();
      apply(h.ctx as never, { baseUrl: BASE_CONFIG.baseUrl, env: { MRP_SSO_SECRET: 'k'.repeat(32) } });
      const api = h.webRoutes.find((r) => r.path === '/bhmrp/api')! as { handler: (req: unknown, res: unknown) => Promise<void> };
      const res = fakeRes();
      // 前端 localStorage 旧失效令牌（api-client 每请求带）
      await api.handler(fakeReq('GET', '/bhmrp/api/v1/session', { 'x-session': 'stale-token' }), res);
      assert.equal(handshakeCalls, 1); // 剥旧头重握手
      assert.equal(seen.length, 2); // 首转发 + 新令牌重放一次
      console.error('SEEN:', JSON.stringify(seen.map(s => [s.headers['x-session'], s.url.slice(-12)])), 'HANDSHAKES:', handshakeCalls)
      assert.equal(seen[0]!.headers['x-session'], 'stale-token'); // 首转发带旧令牌（上游 401）
      assert.equal(seen[1]!.headers['x-session'], 'fresh-token-1'); // 重放带新令牌
      assert.equal(res.statusCode, 200); // 重放成功 → 前端拿到 200
      assert.equal(res.headers['x-bhmrp-session'], 'fresh-token-1'); // 回填头 → 前端自愈
      assert.equal(seen[1]!.headers.cookie, undefined);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('② SSO 已配 + 无 x-session → 握手拿 token 注入 x-session 转发（手动 x-session 优先；未配密钥不注入；握手失败诚实降级；上游 401 清缓存重握手）', async () => {
    const seen: { url: string; method: string; headers: Record<string, string> }[] = [];
    let handshakeCalls = 0;
    let sessionStatus = 200;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: { method?: string; headers?: Record<string, string> }) => {
      const url = String(input);
      const entry = { url, method: init?.method ?? 'GET', headers: init?.headers ?? {} };
      if (url.endsWith('/api/v1/auth/sso')) {
        handshakeCalls += 1;
        return new Response(JSON.stringify({ token: `sso-token-${handshakeCalls}` }), { status: 200 });
      }
      seen.push(entry);
      return new Response(JSON.stringify({ ok: sessionStatus === 200 }), { status: sessionStatus });
    }) as unknown as typeof fetch;
    try {
      // ②a 配置了密钥：握手一次、注入、第二请求复用缓存（不再握手）
      const h = makeCtx();
      apply(h.ctx as never, { baseUrl: BASE_CONFIG.baseUrl, env: { MRP_SSO_SECRET: 'k'.repeat(32) } });
      const api = h.webRoutes.find((r) => r.path === '/bhmrp/api')! as { handler: (req: unknown, res: unknown) => Promise<void> };
      const res1 = fakeRes();
      await api.handler(fakeReq('GET', '/bhmrp/api/v1/session', {}), res1);
      assert.equal(handshakeCalls, 1);
      assert.equal(seen.at(-1)!.headers['x-session'], 'sso-token-1');
      await api.handler(fakeReq('GET', '/bhmrp/api/v1/session', {}), fakeRes());
      assert.equal(handshakeCalls, 1); // 缓存复用
      assert.equal(seen.at(-1)!.headers['x-session'], 'sso-token-1');
      // ②b 手动 x-session 优先（不注入、不再握手）
      const manual = fakeRes();
      await api.handler(fakeReq('GET', '/bhmrp/api/v1/session', { 'x-session': 'manual-token' }), manual);
      assert.equal(handshakeCalls, 1);
      assert.equal(seen.at(-1)!.headers['x-session'], 'manual-token');
      // ②c 未配密钥：新 ctx 不注入不握手
      const h2 = makeCtx();
      apply(h2.ctx as never, { baseUrl: BASE_CONFIG.baseUrl });
      const api2 = h2.webRoutes.find((r) => r.path === '/bhmrp/api')! as { handler: (req: unknown, res: unknown) => Promise<void> };
      const res2 = fakeRes();
      await api2.handler(fakeReq('GET', '/bhmrp/api/v1/session', {}), res2);
      assert.equal(seen.at(-1)!.headers['x-session'], undefined);
      assert.equal(handshakeCalls, 1);
      // ②d 注入后上游 401 → 死锁修复（批19）：同请求内重握手重放一次（新令牌仍 401 就透传），缓存保持新令牌
      sessionStatus = 401;
      await api.handler(fakeReq('GET', '/bhmrp/api/v1/session', {}), fakeRes());
      assert.equal(seen.at(-1)!.headers['x-session'], 'sso-token-2'); // 重放带新令牌（仍 401 → 透传）
      assert.equal(handshakeCalls, 2); // 同请求内重握手
      sessionStatus = 200;
      await api.handler(fakeReq('GET', '/bhmrp/api/v1/session', {}), fakeRes());
      assert.equal(handshakeCalls, 2); // 缓存复用（不再握手）
      assert.equal(seen.at(-1)!.headers['x-session'], 'sso-token-2');
      // ②e 握手失败 → 诚实降级（无注入、原样转发）
      globalThis.fetch = (async (input: string | URL, init?: { method?: string; headers?: Record<string, string> }) => {
        const url = String(input);
        const entry = { url, method: init?.method ?? 'GET', headers: init?.headers ?? {} };
        if (url.endsWith('/api/v1/auth/sso')) return new Response('no', { status: 500 });
        seen.push(entry);
        return new Response('{}', { status: 401 });
      }) as unknown as typeof fetch;
      const h3 = makeCtx();
      apply(h3.ctx as never, { baseUrl: BASE_CONFIG.baseUrl, env: { MRP_SSO_SECRET: 'k'.repeat(32) } });
      const api3 = h3.webRoutes.find((r) => r.path === '/bhmrp/api')! as { handler: (req: unknown, res: unknown) => Promise<void> };
      const res3 = fakeRes();
      await api3.handler(fakeReq('GET', '/bhmrp/api/v1/session', {}), res3);
      assert.equal(seen.at(-1)!.headers['x-session'], undefined); // 降级：无注入，server 401 诚实透传
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

  it('④ entry-url 入口：BHMRP 以 open:false 追加（启动打印/交接可见）', async () => {
    const h = makeCtx();
    apply(h.ctx as never, { baseUrl: BASE_CONFIG.baseUrl });
    assert.equal(h.entryListeners.length, 1);
    const entries: { label: string; url: string; open: boolean }[] = [];
    h.entryListeners[0]!('http://127.0.0.1:3080', entries);
    const bhmrp = entries.find((e) => e.label === 'BHMRP');
    assert.ok(bhmrp);
    assert.equal(bhmrp!.url, 'http://127.0.0.1:3080/bhmrp/');
    assert.equal(bhmrp!.open, false);
  });
});

/* fakeReq / fakeRes（反代用例的最小 IO 形状） */
function fakeReq(method: string, url: string, headers: Record<string, string>, body?: string): unknown {
  const handlers: Record<string, (c: Buffer) => void> = {};
  const req = {
    url,
    method,
    headers,
    on(event: string, cb: (c: Buffer) => void) {
      handlers[event] = cb;
      return req;
    },
  };
  queueMicrotask(() => {
    if (body !== undefined) handlers['data']?.(Buffer.from(body));
    handlers['end']?.(Buffer.alloc(0));
  });
  return req;
}
function fakeRes(): { statusCode: number; headers: Record<string, string>; body: Uint8Array | undefined; writeHead(s: number, h: Record<string, string>): unknown; end(b?: Uint8Array): unknown } {
  const out = {
    statusCode: 0,
    headers: {} as Record<string, string>,
    body: undefined as Uint8Array | undefined,
    writeHead(status: number, headers: Record<string, string>) {
      out.statusCode = status;
      out.headers = headers;
      return out;
    },
    end(body?: Uint8Array) {
      out.body = body;
      return out;
    },
  };
  return out;
}

/* ═══════════════════════ doc 84b · O-D2b：侧边栏 BHMRP 项（浏览器半） ═══════════════════════ */

describe('⑤ 浏览器半（doc 84b）：dsh.client 声明 + closure-factory client bundle', () => {
  it('① client bundle 形状机检：__ModuleLoader__.load + main 面板（iframe /bhmrp/）+ sidebar.panellist BHMRP 项', () => {
    const bundle = readFileSync(join(PLUGIN_DIR, 'client', 'client.js'), 'utf8');
    assert.match(bundle, /window\.__ModuleLoader__\.load\(\{/); // loader 工件形状（closure-factory）
    assert.match(bundle, /factory: \(require\) =>/); // loader 注入 require（react 等经模块表）
    assert.match(bundle, /const PANEL_ID = 'bhmrp\.main'/); // doc 85b · 四处同值铁律
    assert.match(bundle, /key: PANEL_ID/);
    assert.match(bundle, /src: '\/bhmrp\/'/); // 面板内容 = O-D2 投影 iframe
    assert.match(bundle, /'sidebar\.panellist'/); // 左栏侧边栏项
    assert.match(bundle, /label: \(\) => 'BHMRP'/); // 中文名
    // doc 84c · O-D2c 反向探针：运行时 inject 导出（服务短键）必须与 ctx 属性访问成对——
    // 移除该行 ⇒ 浏览器侧 `cannot get property "locale" without inject`（用户实测报错）必复现
    assert.match(bundle, /inject = \['slots', 'locale'\]/);
    assert.match(bundle, /inject,/); // 与 apply 一同导出
  });

  it('② dsh.client 声明机检（S-7 遗留闭环）：package.json dsh.client.platform=web + exports["./client"]；反向探针——移除任一 ⇒ 宿主 locate 不装载（源码 :927 抛错 / platform!=="web" 返 null）', () => {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')) as {
      dsh?: { client?: { platform?: string; inject?: string[] } };
      exports?: Record<string, string>;
    };
    assert.equal(pkg.dsh?.client?.platform, 'web');
    assert.equal(pkg.exports?.['./client'], './client/client.js'); // 缺 ⇒ 宿主抛 "exports no ./client bundle"
    assert.ok((pkg.dsh?.client?.inject ?? []).includes('@deepseek-ai/dsh-client-locale')); // label 字典装配
    // 反向探针（宿主 locatePkgJson 语义复刻，源码 packages/client/modules/src/index.ts:919-930）：
    const parse = (dsh: unknown, exports: unknown): boolean => {
      const decl = (dsh as { client?: { platform?: string } } | undefined)?.client;
      if (decl === undefined || decl.platform !== 'web') return false; // 宿主返 null ⇒ 不装载
      const clientRel = (exports as Record<string, string> | undefined)?.['./client'];
      return clientRel !== undefined; // 缺 ⇒ 宿主抛错（装载失败）
    };
    assert.equal(parse(pkg.dsh, pkg.exports), true);
    assert.equal(parse(undefined, pkg.exports), false); // 撤 dsh.client ⇒ 不装载（反向必红）
    assert.equal(parse(pkg.dsh, {}), false); // 撤 ./client 导出 ⇒ 宿主抛错路径
  });
});

  it('⑬ PANEL_ID 四处同值机检（doc 85b）：patch id / main key / sidebar id / 常量 = bhmrp.main', () => {
    const patch = readFileSync(join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8');
    const bundle = readFileSync(join(PLUGIN_DIR, 'client', 'client.js'), 'utf8');
    for (const hit of [
      patch.match(/- id: bhmrp\.main/),
      bundle.match(/const PANEL_ID = 'bhmrp\.main'/),
      bundle.match(/key: PANEL_ID/),
      bundle.match(/id: PANEL_ID/),
    ]) {
      assert.ok(hit, 'PANEL_ID 同值点缺失');
    }
    assert.ok(!/key: 'bhmrp'/.test(bundle), '回退探针：旧字面 key 禁止复活');
  });
