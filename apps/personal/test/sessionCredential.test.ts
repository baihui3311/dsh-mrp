/**
 * docs/71 · 会话凭据校验（最高优先级安全修复）的端到端回归。
 *
 * 修复前缺陷：个人版与企业版的 `resolveSession(_headers, path)` **完全不看请求头**，只返回
 * `accounts.currentSession()`（模块内单例 activeToken）——登录后任何打到端口的请求（含浏览器里
 * 任意网页发起的跨源请求：CORS 只拦读响应、不拦请求执行）都会被当成已登录账号执行写操作；
 * 服务重启后内存会话丢失、`app_session` 库行不恢复；多客户端互顶。
 *
 * 修复后（口径与滚动线 `rolling-server/src/index.ts:113` 对齐，共用 `createSessionResolver`）：
 * 只认 `x-session` 头 → `findSession(token)` 反查**库表**（重启可恢复）→ 未命中且不在
 * 免登录清单 → 401 UNAUTHORIZED。本文件钉七条：
 *  ① 无头 401 / 错令牌 401 / 正确令牌 200；
 *  ② 登出后原令牌 401（登出删库行，真正失效）；
 *  ③ 「重启」后令牌仍可用（同一库文件重新打开 = 进程重启的库侧等价）；
 *  ④ 两个账号的令牌互不串用（各自 /api/v1/session 返回各自身份）；
 *  ⑤ 跨源无凭据 POST /api/v1/orgs → 401（不是 200/403——写操作根本没有执行）；
 *  ⑥ `window.open` 类导出路径：无头 401、带头 200（前端已改 fetch+Blob 带头下载）；
 *  ⑦ 机检 + 反向探针：两版 main.ts 不得再出现「`_headers` 不读头就返回 `currentSession()`」
 *    的形态；把源码改回旧写法的合成版本必须判红。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  SAMPLE_ORG_ID,
  SqliteConnection,
  createBusinessRepositories,
  runMigrations,
} from '@mrp/data';
import { effectivePermissions, type User, type VerifyResult } from '@mrp/core';
import {
  buildRouter,
  createSessionResolver,
  createRoleGuard,
  createLicenseGuard,
  createServer,
  registerOrgRoutes,
  registerUserRoutes,
  registerExportBackupRoutes,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
const PERSONAL_MAIN = readFileSync(resolve(REPO, 'apps/personal/server/main.ts'), 'utf8');

/** 去注释（加固版，docs/56 起共用）：只删行首起的块注释 → 丢整行注释 → 截行尾注释并跳过 URL 的 :// */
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

/** 机检：两版装配的 resolveSession 必须是「createSessionResolver + findSession 接线」，旧形态必须消失 */
function sessionResolverWired(mainSrc: string): boolean {
  const src = stripComments(mainSrc);
  if (!src.includes('resolveSession: createSessionResolver({')) return false;
  if (!src.includes('findSession: (token) => accounts.findSession(token)')) return false;
  // 旧形态：不读头直接返回当前活动会话 —— 修复前缺陷的字面形态，不得回归
  if (/async resolveSession\(_headers, path\)/.test(src)) return false;
  if (/const session = accounts\.currentSession\(\);\s*if \(session\) return session;/.test(src)) return false;
  return true;
}

/* ───────────── 真实链路隔离实例（与 main.ts 同构的装配） ───────────── */

const dirs: string[] = [];

interface Instance {
  base: string;
  dbPath: string;
  close(): Promise<void>;
}

const cleanup: (() => Promise<void>)[] = [];

async function startInstance(): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'session-cred-'));
  dirs.push(dir);
  const dbPath = join(dir, 'business.db');
  const business = SqliteConnection.open(dbPath);
  runMigrations(business, BUSINESS_MIGRATIONS, { target: 'business' });
  const repos = createBusinessRepositories(business);
  const accounts = createAccountStore(business.database);
  const ids = createIdGenerator();

  // 种三个角色账号（真实 scrypt 摘要，与 seed-dev 同一摘要实现）
  const stamp = new Date().toISOString();
  for (const [id, account, role] of [
    ['USR-ADMIN', 'admin', 'admin'],
    ['USR-PLANNER', 'u-planner', 'planner'],
    ['USR-RO', 'u-readonly', 'readonly'],
  ] as const) {
    accounts.saveUser(
      {
        userId: id, account, displayName: account, role,
        orgIds: [SAMPLE_ORG_ID], grantedPermissions: [], status: 'enabled',
        createdAt: stamp, updatedAt: stamp,
      },
      hashPassword('pw-test-0000', randomBytes(16).toString('hex')),
    );
  }

  const activeVerify: VerifyResult = {
    status: 'active',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 10, snapshotRetention: 12, instanceLimit: 1 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: '许可有效',
  } as VerifyResult;

  const router = buildRouter({
    ...createAdapters(repos, business),
    ids,
    clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => activeVerify,
  } as never);

  registerExportBackupRoutes(router, {
    businessDbPath: dbPath,
    backupDir: join(dir, 'backups'),
    listTables: () => business.listTables(),
    queryAll: (sql: string) => business.all<Record<string, unknown>>(sql),
  });
  registerOrgRoutes(router, {
    listOrgs: () => repos.organization.list(),
    findOrg: (id) => repos.organization.findById(id),
    findOrgByCode: (code) => repos.organization.findByCode(code),
    saveOrg: (record) => repos.organization.save({ ...record } as never),
    currentUser: () => accounts.currentUser(),
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
    switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
    newId: () => ids.next('ORG'),
    now: () => new Date(),
    verify: () => activeVerify,
  });
  registerUserRoutes(router, {
    listUsers: () => accounts.listUsers(),
    findUser: (account) => accounts.findUser(account),
    saveUser: (user, passwordHash) => accounts.saveUser(user, passwordHash),
    currentUser: () => accounts.currentUser(),
    nextUserId: () => ids.next('USR'),
    verify: () => activeVerify,
  });

  const publicNames = publicPathNames(PERSONAL_PUBLIC_PATHS);
  const server = createServer(router, {
    // 与 main.ts **同一实现**（createSessionResolver），不是测试桩
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicNames,
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => activeVerify,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  const instance: Instance = {
    base,
    dbPath,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
      business.close();
    },
  };
  cleanup.push(async () => {
    rmSync(dir, { recursive: true, force: true });
  });
  return instance;
}

interface CallResult {
  status: number;
  code: string | null;
  body: Record<string, unknown> | null;
}

async function call(base: string, method: 'GET' | 'POST', path: string, body?: unknown, token?: string): Promise<CallResult> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      // 模拟跨源无凭据请求：不带任何身份头；带头时与前端 api-client 同名同值
      ...(token ? { 'x-session': token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const parsed = text === '' ? null : (JSON.parse(text) as Record<string, unknown>);
  const error = (parsed?.error ?? null) as { code?: string } | null;
  return { status: res.status, code: error?.code ?? null, body: parsed };
}

async function login(base: string, account: string): Promise<string> {
  const r = await call(base, 'POST', '/api/v1/auth/login', { account, password: 'pw-test-0000' });
  expect(r.status, `login ${account}`).toBe(200);
  const token = (r.body as { token?: string }).token;
  expect(token, 'login 响应必须携带会话令牌（docs/71）').toBeTruthy();
  return token as string;
}

afterAll(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

/* ───────────── ①③④⑤⑥ 行为验证（真实 HTTP） ───────────── */

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('docs/71 · 会话凭据校验（真实 HTTP）', { timeout: 20_000 }, () => {
  it('① 无头 401 / 错令牌 401 / 正确令牌 200', async () => {
    const inst = await startInstance();
    const noHead = await call(inst.base, 'GET', '/api/v1/orgs');
    expect(noHead.status).toBe(401);
    expect(noHead.code).toBe('UNAUTHORIZED');
    const badToken = await call(inst.base, 'GET', '/api/v1/orgs', undefined, 'deadbeef'.repeat(4));
    expect(badToken.status).toBe(401);
    expect(badToken.code).toBe('UNAUTHORIZED');
    const token = await login(inst.base, 'admin');
    const good = await call(inst.base, 'GET', '/api/v1/orgs', undefined, token);
    expect(good.status).toBe(200);
  });

  it('② 登出后原令牌 → 401（登出删库行，真正失效）', async () => {
    const inst = await startInstance();
    const token = await login(inst.base, 'admin');
    expect((await call(inst.base, 'GET', '/api/v1/orgs', undefined, token)).status).toBe(200);
    // 与前端同口径：logout 携带同一令牌（服务端按头删行）
    const out = await call(inst.base, 'POST', '/api/v1/auth/logout', undefined, token);
    expect(out.status).toBe(200);
    const after = await call(inst.base, 'GET', '/api/v1/orgs', undefined, token);
    expect(after.status).toBe(401);
    expect(after.code).toBe('UNAUTHORIZED');
  });

  it('③ 「重启」后令牌仍可用：同一库重新打开（进程重启的库侧等价）→ findSession 从库恢复', async () => {
    const first = await startInstance();
    const token = await login(first.base, 'admin');
    await first.close(); // 进程退出（内存会话丢失）
    // 以**同一库文件**重新装配一个实例 = 重启后的新进程
    const business = SqliteConnection.open(first.dbPath);
    runMigrations(business, BUSINESS_MIGRATIONS, { target: 'business' });
    const repos = createBusinessRepositories(business);
    const accounts = createAccountStore(business.database);
    const ids = createIdGenerator();
    const router = buildRouter({
      ...createAdapters(repos, business), ids, clock: { now: () => new Date() },
      orgTimeZone: 'Asia/Shanghai',
      hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
      accounts, licenseStatus: async () => null,
    } as never);
    const server = createServer(router, {
      resolveSession: createSessionResolver({
        findSession: (t) => accounts.findSession(t),
        publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
        anonymousOrgId: SAMPLE_ORG_ID,
      }),
      roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
      licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
      resolveVerify: () => ({
        status: 'active',
        edition: 'personal',
        entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
        limits: { orgLimit: 1, userLimit: 10, snapshotRetention: 12, instanceLimit: 1 },
        readOnly: false,
        reasonCode: 'ACTIVE',
        reasonMessage: '许可有效',
      } as VerifyResult),
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const session = await call(base, 'GET', '/api/v1/session', undefined, token);
    expect(session.status, '重启后令牌必须仍可用（app_session 行在库里）').toBe(200);
    expect((session.body as { accountId?: string }).accountId).toBe('admin');
    server.closeAllConnections?.();
    server.close();
    business.close();
  });

  it('④ 两个账号的令牌互不串用（各自 session 返回各自身份）', async () => {
    const inst = await startInstance();
    const adminToken = await login(inst.base, 'admin');
    const plannerToken = await login(inst.base, 'u-planner');
    const a = await call(inst.base, 'GET', '/api/v1/session', undefined, adminToken);
    const b = await call(inst.base, 'GET', '/api/v1/session', undefined, plannerToken);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect((a.body as { accountId: string }).accountId).toBe('admin');
    expect((b.body as { accountId: string }).accountId).toBe('u-planner');
    // 权限位也随令牌走（不是共享的「当前活动会话」）
    expect((a.body as { permissions: string[] }).permissions).toContain('manage-users');
    expect((b.body as { permissions: string[] }).permissions).not.toContain('manage-users');
    expect((b.body as { permissions: string[] }).permissions).toEqual(
      // planner 的权限位来自真实角色矩阵
      effectivePermissions({
        userId: '', account: '', displayName: '', role: 'planner',
        orgIds: [SAMPLE_ORG_ID], grantedPermissions: [], status: 'enabled',
        createdAt: '', updatedAt: '',
      } as User),
    );
  });

  it('⑤ 跨源无凭据 POST /api/v1/orgs → 401（写操作没有执行，不是 200/403）', async () => {
    const inst = await startInstance();
    const r = await call(inst.base, 'POST', '/api/v1/orgs', {
      orgCode: 'EVIL', orgName: '跨源伪造', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    expect(r.status).toBe(401);
    expect(r.code).toBe('UNAUTHORIZED');
  });

  it('⑥ 导出路径：无头 401；带头 200（前端 window.open 已改 fetch+Blob 带头下载）', async () => {
    const inst = await startInstance();
    const noHead = await fetch(`${inst.base}/api/v1/export?table=plan_order&format=csv`);
    expect(noHead.status).toBe(401);
    const token = await login(inst.base, 'admin');
    const withHead = await fetch(`${inst.base}/api/v1/export?table=plan_order&format=csv`, {
      headers: { 'x-session': token },
    });
    expect(withHead.status).toBe(200);
    const text = await withHead.text();
    expect(text.length).toBeGreaterThan(0);
  });
});

/* ───────────── ⑦ 机检 + 反向探针 ───────────── */

describe('⑦ 机检 + 反向探针：装配不得回退「不读头的隐式当前会话」（doc 86 · 开源子集：企业版对照剔除）', { timeout: 20_000 }, () => {
  it('正向：main.ts 接线 createSessionResolver + findSession，旧形态消失', () => {
    expect(sessionResolverWired(PERSONAL_MAIN)).toBe(true);
  });

  it('反向探针：个人版改回旧写法（_headers 不读头直接返回 currentSession）→ 判红', () => {
    const corrupted = PERSONAL_MAIN.replace(
      /  resolveSession: createSessionResolver\(\{[\s\S]*?\}\),/,
      `  async resolveSession(_headers, path) {
    const session = accounts.currentSession();
    if (session) return session;
    if (PUBLIC_PATHS.has(path)) return { orgId: SAMPLE_ORG_ID, operator: 'anonymous' };
    throw new DomainError('UNAUTHORIZED', '尚未登录，请先登录。');
  },`,
    );
    expect(corrupted).not.toBe(PERSONAL_MAIN);
    expect(sessionResolverWired(corrupted)).toBe(false);
  });

});
