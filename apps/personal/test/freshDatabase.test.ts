/**
 * docs/73 · **全新建库路径**防回归（空目录 → 迁移 → 首次 setup → login → 带令牌访问受保护路由）。
 *
 * 为什么必须补：docs/69 的发布阻断缺陷（`app_session.org_id` 建表 NOT NULL，但 `setup`/`login`
 * 的 INSERT 没写这一列 → 全新库登录必炸）能存活至今，是因为**所有测试都跑在已迁移过的旧库上**
 * ——旧库靠 `ALTER TABLE` 兼容路径活着，「客户拿到代码从零装一遍」这条路零覆盖。
 *
 * 本文件三条腿：
 *  ① 个人版**全新库**完整链路（真实 HTTP，`listen(0)`）；
 *  ② 企业版**全新库**同链路（企业版共用 personal 的 accountStore，但装配/免登录清单不同——
 *    「一个端口的结果替另一个背书」在本仓反复出现过，两版都要各自走一遍）；
 *  ③ **结构性机检**：解析 app 级自建表源码（`accountStore.ts`，不进迁移、启动时自建——正是
 *    docs/69 缺陷类）里所有 `CREATE TABLE` 与 `INSERT INTO`，断言 INSERT 显式列覆盖该表
 *    **所有 NOT NULL 且无默认值**的列；反向探针：合成漏列 INSERT 必须判红。
 *    （包级迁移建的业务/许可表由 `runMigrations` 在①②里真实执行，另有全仓迁移测试覆盖；
 *    本机检聚焦「启动时自建表」这一无迁移保护的高危面。）
 *
 * **只加测试、零实现改动**；不触碰现场库（`apps/personal/data/`）、dev 口令文件与 5099。
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, runMigrations } from '@mrp/data';
import {
  buildRouter,
  createSessionResolver,
  createRoleGuard,
  createLicenseGuard,
  createServer,
  registerOrgRoutes,
  registerUserRoutes,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, ENTERPRISE_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
/**
 * docs/90 · C-6 **断言迁移**：app 级自建表（`app_account` / `app_session`）的实现文件已迁到
 * `packages/server/src/account/accountStore.ts`；原 app 路径只剩薄再导出壳（不含 SQL）。
 * 机检的扫描范围随**实现落点**一起迁移（docs/73 §「机检扫描范围为 app 级自建表所在文件」），
 * 判定意图与逐条断言不变 —— 只换读取路径，不弱化任何判定。
 */
const ACCOUNT_STORE_SRC = readFileSync(resolve(REPO, 'packages/server/src/account/accountStore.ts'), 'utf8');
const ACCOUNT_SHIM_SRC = readFileSync(resolve(REPO, 'apps/personal/server/accountStore.ts'), 'utf8');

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

/* ───────────── ③ 结构性机检：INSERT 显式列必须覆盖 NOT NULL 且无默认值的列 ───────────── */

export interface InsertCoverage {
  readonly ok: boolean;
  readonly problems: readonly string[];
}

/**
 * 解析源码中（同一文件内的）`CREATE TABLE [IF NOT EXISTS]` 与 `INSERT INTO <表> (列…)`：
 * 对每张被 INSERT 的表，断言其建表语句里所有 `NOT NULL` 且无 `DEFAULT` 的列都被显式写入。
 * SQLite 的 `TEXT PRIMARY KEY` 不隐含 NOT NULL，因此不算「必须有默认值的必写列」——
 * 但这同时意味着**漏写主键列会静默插入 NULL 主键**，由调用侧的写入断言另行钉住（见①）。
 */
export function appInsertsCoverNotNull(src: string): InsertCoverage {
  const code = stripComments(src);
  const problems: string[] = [];

  // ① 建表：NOT NULL 且无 DEFAULT 的必写列集合
  const required = new Map<string, Set<string>>();
  const createHead = /CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(/g;
  for (let m = createHead.exec(code); m !== null; m = createHead.exec(code)) {
    const table = m[1]!;
    const bodyStart = m.index + m[0].length;
    const bodyEnd = code.indexOf(');', bodyStart);
    if (bodyEnd < 0) continue;
    const body = code.slice(bodyStart, bodyEnd);
    const cols = new Set<string>();
    for (const rawLine of body.split(/\,(?![^(]*\))/)) {
      const line = rawLine.trim();
      if (line === '') continue;
      if (/^(PRIMARY KEY|FOREIGN KEY|UNIQUE|CHECK|CONSTRAINT)\b/i.test(line)) continue; // 表级约束
      const name = /^(\w+)/.exec(line)?.[1];
      if (!name) continue;
      if (/\bNOT NULL\b/i.test(line) && !/\bDEFAULT\b/i.test(line)) cols.add(name);
    }
    required.set(table, cols);
  }

  // ② 逐条 INSERT 判定（docs/74 修正：此前按「同表并集」判定，单条 INSERT 漏 NOT NULL 列会被
  //    另一条全列 INSERT 掩盖 —— 正是 docs/73 缺陷 #1（setup 漏 updated_at）逃过机检的口径盲区）
  const insertRe = /INSERT INTO (\w+)\s*\(([^)]*)\)/g;
  let insertCount = 0;
  for (let m = insertRe.exec(code); m !== null; m = insertRe.exec(code)) {
    insertCount += 1;
    const table = m[1]!;
    const req = required.get(table);
    if (!req) {
      problems.push(`${table}: 源码内未找到 CREATE TABLE（跨文件建表时请把两者放同一文件或扩展扫描范围）`);
      continue;
    }
    const cols = new Set<string>();
    for (const c of m[2]!.split(',')) {
      const name = c.trim();
      if (name !== '') cols.add(name);
    }
    for (const col of req) {
      if (!cols.has(col)) problems.push(`${table}.${col}: 建表为 NOT NULL 且无默认值，但该条 INSERT 未显式写入`);
    }
  }
  if (insertCount === 0 && required.size > 0) {
    problems.push('源码里有建表却没有任何 INSERT（扫描口径失效）');
  }
  return { ok: problems.length === 0, problems };
}

/* ───────────── 全新库链路（真实 HTTP，listen(0)） ───────────── */

const dirs: string[] = [];
const cleanup: (() => void)[] = [];

afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

interface Fresh {
  base: string;
  connection: SqliteConnection;
  accounts: ReturnType<typeof createAccountStore>;
  close(): Promise<void>;
}

/** 空目录 → 迁移 → 全新 accountStore → 与 main.ts 同构的装配（listen(0)） */
async function startFresh(variant: 'personal' | 'enterprise'): Promise<Fresh> {
  const dir = mkdtempSync(join(tmpdir(), `fresh-${variant}-`));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' }); // 全新库：从零跑迁移
  const repos = createBusinessRepositoriesSafe(connection);
  const accounts = createAccountStore(connection.database); // app 级表在此**首次**建出
  const ids = createIdGenerator();

  const router = buildRouter({
    ...createAdapters(repos, connection),
    ids,
    clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => ({
      status: 'active',
      edition: variant === 'personal' ? 'personal' : 'enterprise',
      readOnly: false,
      reasonCode: 'ACTIVE',
      reasonMessage: '许可有效',
    }),
  } as never);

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
    verify: () => ({
      status: 'active',
      edition: variant === 'personal' ? 'personal' : 'enterprise',
      entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
      limits: { orgLimit: variant === 'personal' ? 1 : 50, userLimit: 10, snapshotRetention: 12, instanceLimit: 5 },
      readOnly: false,
      reasonCode: 'ACTIVE',
      reasonMessage: '许可有效',
    } as never),
  });
  registerUserRoutes(router, {
    listUsers: () => accounts.listUsers(),
    findUser: (account) => accounts.findUser(account),
    saveUser: (user, passwordHash) => accounts.saveUser(user, passwordHash),
    currentUser: () => accounts.currentUser(),
    nextUserId: () => ids.next('USR'),
    verify: () => ({
      status: 'active',
      edition: variant === 'personal' ? 'personal' : 'enterprise',
      entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
      limits: { orgLimit: variant === 'personal' ? 1 : 50, userLimit: 10, snapshotRetention: 12, instanceLimit: 5 },
      readOnly: false,
      reasonCode: 'ACTIVE',
      reasonMessage: '许可有效',
    } as never),
  });

  const publicNames = publicPathNames(variant === 'personal' ? PERSONAL_PUBLIC_PATHS : ENTERPRISE_PUBLIC_PATHS);
  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicNames,
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({
      routes: MRP_ROLE_RULES,
      publicPaths: variant === 'personal' ? PERSONAL_PUBLIC_PATHS : ENTERPRISE_PUBLIC_PATHS,
    }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => ({
      status: 'active',
      edition: variant === 'personal' ? 'personal' : 'enterprise',
      entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
      limits: { orgLimit: variant === 'personal' ? 1 : 50, userLimit: 10, snapshotRetention: 12, instanceLimit: 5 },
      readOnly: false,
      reasonCode: 'ACTIVE',
      reasonMessage: '许可有效',
    } as never),
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    connection,
    accounts,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((r) => server.close(() => r())),
        new Promise<void>((r) => setTimeout(r, 2000)),
      ]);
      connection.close();
    },
  };
}

// createBusinessRepositories 在 @mrp/data；避免顶层重复 import 混乱，这里局部转引
import { createBusinessRepositories } from '@mrp/data';
function createBusinessRepositoriesSafe(c: SqliteConnection) {
  return createBusinessRepositories(c);
}

async function post(base: string, path: string, body: unknown, token?: string): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-session': token } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : (JSON.parse(text) as Record<string, unknown>) };
}

async function get(base: string, path: string, token?: string): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(`${base}${path}`, { headers: token ? { 'x-session': token } : {} });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : (JSON.parse(text) as Record<string, unknown>) };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('docs/73 · 全新建库路径（空目录 → 迁移 → setup → login → 带令牌访问）', { timeout: 20_000 }, () => {
  for (const variant of ['personal', 'enterprise'] as const) {
    it(`②${variant === 'personal' ? 'a' : 'b'} ${variant}：全新库 setup → 拿令牌 → 带令牌访问受保护路由 → 关键列写入断言 → 重开同库会话仍恢复`, async () => {
      const fresh = await startFresh(variant);
      try {
        // docs/74：全新库 setup 必须成功（docs/73 缺陷 #1 已修复——INSERT 补齐
        // user_id / updated_at，与 saveUser/seed 同一口径；修复前此处为 500，由钉住断言翻转为 200）
        const setupRes = await post(fresh.base, '/api/v1/auth/setup', {
          account: 'owner',
          password: 'first-setup-pw',
          displayName: '首次初始化管理员',
        });
        expect(setupRes.status, `全新库 setup 应成功：${JSON.stringify(setupRes.json)}`).toBe(200);
        const setupToken = (setupRes.json as { token?: string }).token;
        expect(setupToken, 'setup 响应必须携带会话令牌（docs/71）').toBeTruthy();

        // setup 令牌立即可用（受保护路由 200），login 再签发同样可用
        expect((await get(fresh.base, '/api/v1/orgs', setupToken)).status).toBe(200);
        const token = ((await fresh.accounts.login('owner', 'first-setup-pw', false)) as { token?: string }).token;
        expect(token, 'login 响应必须携带会话令牌（docs/71）').toBeTruthy();

        // 带令牌访问受保护路由（无头/错令牌在 docs/71 已钉，这里验「从零装一遍后凭据链路通」）
        const orgs = await get(fresh.base, '/api/v1/orgs', token as string);
        expect(orgs.status).toBe(200);
        const session = await get(fresh.base, '/api/v1/session', token as string);
        expect(session.status).toBe(200);
        expect((session.json as { accountId?: string }).accountId).toBe('owner');

        // 关键列写入断言：同类缺陷（NOT NULL 列 INSERT 漏写）换个列也不许重现
        const sessionRows = fresh.connection.all<{ org_id: string | null; created_at: string }>(
          'SELECT org_id, created_at FROM app_session',
        );
        expect(sessionRows.length).toBeGreaterThan(0);
        for (const row of sessionRows) {
          expect(row.org_id, 'app_session.org_id 必须在 INSERT 时写入（docs/69 缺陷类）').not.toBeNull();
          expect(row.org_id).toBe(SAMPLE_ORG_ID);
        }
        const accountRows = fresh.connection.all<{ org_ids: unknown; granted_permissions: unknown; user_id: unknown; updated_at: unknown }>(
          'SELECT org_ids, granted_permissions, user_id, updated_at FROM app_account',
        );
        expect(accountRows.length).toBe(1);
        for (const row of accountRows) {
          expect(row.org_ids, 'app_account.org_ids 必须非 NULL（有 DEFAULT 也算被显式建行覆盖）').not.toBeNull();
          expect(row.granted_permissions).not.toBeNull();
          // docs/74：setup 路径必须写 user_id（SQLite TEXT PRIMARY KEY 不隐含 NOT NULL，
          // 漏写会静默插入 NULL 主键）与 updated_at（NOT NULL 无默认，漏写即 500）
          expect(row.user_id, 'app_account.user_id 必须写入（不得插 NULL 主键）').not.toBeNull();
          expect(row.updated_at, 'app_account.updated_at 必须写入（docs/73 缺陷 #1 的列）').not.toBeNull();
        }

        // 「重启」：关闭后以同一库文件重开（新进程），令牌从库恢复
        await fresh.close();
        const reopened = SqliteConnection.open(join(dirs[dirs.length - 1]!, 'business.db'));
        const accounts = createAccountStore(reopened.database);
        expect(accounts.findSession(token as string)?.operator).toBe('owner');
        const relogin = (await accounts.login('owner', 'first-setup-pw', false)) as { token?: string };
        expect(relogin.token).toBeTruthy();
        reopened.close();
      } catch (error) {
        await fresh.close().catch(() => {});
        throw error;
      }
    });
  }

  it('③ saveUser 路径（seed / 建号 API 同源）写入 org_ids 与 user_id 全列', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fresh-saveuser-'));
    dirs.push(dir);
    const connection = SqliteConnection.open(join(dir, 'business.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    const accounts = createAccountStore(connection.database);
    const stamp = new Date().toISOString();
    accounts.saveUser(
      {
        userId: 'USR-X1', account: 'seeded', displayName: '种子账号', role: 'admin',
        orgIds: [SAMPLE_ORG_ID], grantedPermissions: [], status: 'enabled',
        createdAt: stamp, updatedAt: stamp,
      },
      'salt:hash',
    );
    const row = connection.get<{ user_id: string; org_ids: string }>(
      'SELECT user_id, org_ids FROM app_account WHERE account = ?',
      ['seeded'],
    )!;
    expect(row.user_id).toBe('USR-X1');
    expect(row.org_ids.split(',')[0]).toBe(SAMPLE_ORG_ID);
    connection.close();
  });
});

/* ───────────── 机检与反向探针 ───────────── */

describe('③ 结构性机检：app 级表 INSERT 必须覆盖 NOT NULL 且无默认值的列', { timeout: 20_000 }, () => {
  it('正向（docs/90 · C-6）：app 级自建表的 SQL 只在包内一份，原 app 路径只剩薄壳', () => {
    // 实现落点：包内那一份仍然自建两张表（2.6「应用层不直接写 SQL」）
    expect(ACCOUNT_STORE_SRC).toContain('CREATE TABLE IF NOT EXISTS app_account');
    expect(ACCOUNT_STORE_SRC).toContain('CREATE TABLE IF NOT EXISTS app_session');
    // 原路径：只有再导出，不含任何 DDL / DML 字面量（否则就是「第二份实现」的温床）
    const shim = stripComments(ACCOUNT_SHIM_SRC);
    expect(shim, '薄壳里不应再有 SQL').not.toMatch(/CREATE TABLE|INSERT INTO|ALTER TABLE|db\.prepare/);
    expect(shim).toContain("from '@mrp/server'");
    expect(shim).toContain('createAccountStore');
  });

  it('正向：accountStore.ts 的全部 INSERT 覆盖各自建表的必写列', () => {
    const result = appInsertsCoverNotNull(ACCOUNT_STORE_SRC);
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('反向探针：合成漏掉 NOT NULL 列的 INSERT → 判红', () => {
    const synthetic = `
      CREATE TABLE IF NOT EXISTS demo_thing (
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS other_thing (
        ref TEXT NOT NULL,
        label TEXT NOT NULL
      );
      INSERT INTO demo_thing (id, created_at) VALUES ('1', '2026-12-10');
      INSERT INTO other_thing (label) VALUES ('y');
    `;
    const result = appInsertsCoverNotNull(synthetic);
    expect(result.ok).toBe(false);
    // 两处漏列都要被抓出来（demo_thing.name 漏、other_thing.ref 漏）
    expect(result.problems).toContain('demo_thing.name: 建表为 NOT NULL 且无默认值，但该条 INSERT 未显式写入');
    expect(result.problems).toContain('other_thing.ref: 建表为 NOT NULL 且无默认值，但该条 INSERT 未显式写入');
  });

  it('反向探针：把 accountStore 的 login INSERT 摘掉 org_id（docs/69 缺陷形态）→ 判红', () => {
    // docs/89 C-1：会话表新增 `expires_at` 列（会话过期），探针的列清单同步更新 ——
    // 判定意图不变：仍从**真实的** INSERT 里摘掉 `org_id`，机检必须报出 `app_session.org_id`。
    const corrupted = ACCOUNT_STORE_SRC.replace(
      /INSERT INTO app_session \(token, account, org_id, created_at, expires_at\)/g,
      'INSERT INTO app_session (token, account, created_at, expires_at)',
    );
    expect(corrupted).not.toBe(ACCOUNT_STORE_SRC);
    const result = appInsertsCoverNotNull(corrupted);
    expect(result.ok).toBe(false);
    expect(result.problems.join('\n')).toContain('app_session.org_id');
  });

  it('反向探针（机检自身盲区）：同表并集覆盖但单条 INSERT 漏列 → 判红（docs/73 缺陷 #1 的口径根因）', () => {
    // 复刻修复前的缺陷形态：saveUser 全列 + setup 漏 updated_at —— 旧「并集判定」会漏过它
    const corrupted = ACCOUNT_STORE_SRC.replace(
      'INSERT INTO app_account (user_id, account, password_hash, display_name, role, org_ids, granted_permissions, status, created_at, updated_at)',
      'INSERT INTO app_account (account, password_hash, display_name, created_at)',
    );
    expect(corrupted).not.toBe(ACCOUNT_STORE_SRC);
    const result = appInsertsCoverNotNull(corrupted);
    expect(result.ok).toBe(false);
    // 只报 updated_at 一条：漏写的合成 INSERT 同时漏了 user_id，但 user_id 是 TEXT PRIMARY KEY
    //（SQLite 不隐含 NOT NULL），不在机检的必写列集合里——该缺口由①里的写入断言另行看守
    expect(result.problems.filter((x) => x.startsWith('app_account.updated_at')).length).toBe(1);
  });

  it('机检覆盖性自证：扫描范围内确实存在 app_account 与 app_session 的建表与 INSERT（防口径空转）', () => {
    const code = stripComments(ACCOUNT_STORE_SRC);
    expect(code).toContain('CREATE TABLE IF NOT EXISTS app_account');
    expect(code).toContain('CREATE TABLE IF NOT EXISTS app_session');
    expect((code.match(/INSERT INTO app_account \(/g) ?? []).length).toBe(2); // setup + saveUser
    expect((code.match(/INSERT INTO app_session \(/g) ?? []).length).toBe(3); // setup + login + sso（批12 doc 103）
  });
});
