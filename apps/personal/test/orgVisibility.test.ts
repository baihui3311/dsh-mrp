/**
 * docs/76 · 「新建组织成功落库但对所有人不可见」修复的端到端回归。
 *
 * 缺陷（第 4 轮真实点击验收）：`GET /api/v1/orgs` 按 `user.orgIds` 过滤可见范围
 * （PRD 2.3「用户只能访问授权组织的数据」），但 `POST /api/v1/orgs` 落库后**没有任何一步**
 * 把新组织写进创建者的 `org_ids` → 创建成功却对所有人不可见（`total` 不增），
 * 且 `GET /api/v1/session` 不返回 `orgIds`（前端拿到 undefined）——徽标「列表已刷新」与事实不一致。
 *
 * 修复口径（**PRD 授权口径**，非「admin 天然见全部」——后者无 PRD 依据，见 docs/76 待裁决清单）：
 *  - `POST /api/v1/orgs` 落库后由 `deps.grantOrgToCreator` 把新组织写进**创建者本人**的授权范围
 *    （幂等；其它账号的可见范围不变）；
 *  - `GET /api/v1/session` 返回 `orgIds`，与 `GET /api/v1/orgs` 可见集合一致。
 *
 * 六条验证：①创建后 total 增加且新组在 items；②session.orgIds === /orgs 可见集合；
 * ③切换进入新组织后 currentOrgId 生效；④planner/readonly 可见范围不变宽；
 * ⑤机检 + 反向探针（处理链里必须存在授予步骤，抹掉判红）；
 * ⑥双装配（personal / enterprise）都接线（机检），不另测第二遍行为（同一实现）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, createBusinessRepositories, runMigrations } from '@mrp/data';
import type { VerifyResult } from '@mrp/core';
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
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
const ORGS_ROUTE = readFileSync(resolve(REPO, 'packages/server/src/routes/orgs.ts'), 'utf8');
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

/** 机检：POST /orgs 的处理链必须存在「把新组织授予创建者」这一步，且两版装配都接线 */
function grantWired(orgsSrc: string, personalMain: string): boolean {
  const orgs = stripComments(orgsSrc);
  if (!orgs.includes('deps.grantOrgToCreator?.(user.account, record.organizationId);')) return false;
  for (const main of [stripComments(personalMain)]) {
    if (!main.includes('grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId)')) {
      return false;
    }
  }
  return true;
}

/* ───────────── 真实链路隔离实例（与 main.ts 同构，预置 1 组织 + admin/planner/readonly） ───────────── */

const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

interface Instance {
  base: string;
  connection: SqliteConnection;
  close(): Promise<void>;
}

async function startInstance(): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'org-visibility-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  const repos = createBusinessRepositories(connection);
  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();

  const stamp = new Date().toISOString();
  repos.organization.save({
    organizationId: SAMPLE_ORG_ID, orgCode: 'HZ01', orgName: '杭州基地',
    parentOrganizationId: null, timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    erpOrgCode: null, status: 'enabled', createdAt: stamp, updatedAt: stamp,
  } as never);
  for (const [id, account, role, orgIds, granted] of [
    ['USR-ADMIN', 'admin', 'admin', [SAMPLE_ORG_ID], []],
    // docs/77 关键场景：org_ids 为**空**的 admin——「管理员可见全部」不依赖授权清单
    ['USR-ADMIN2', 'admin2', 'admin', [], []],
    // docs/77 统一口径：被单独授予 manage-orgs 的非 admin（planner）
    ['USR-PLANNER-G', 'u-planner-g', 'planner', [SAMPLE_ORG_ID], ['manage-orgs']],
    ['USR-PLANNER', 'u-planner', 'planner', [SAMPLE_ORG_ID], []],
    ['USR-RO', 'u-readonly', 'readonly', [SAMPLE_ORG_ID], []],
  ] as const) {
    accounts.saveUser(
      {
        userId: id, account, displayName: account, role,
        orgIds: [...orgIds], grantedPermissions: [...granted], status: 'enabled',
        createdAt: stamp, updatedAt: stamp,
      },
      hashPassword('pw-0000', randomSalt()),
    );
  }

  const activeVerify: VerifyResult = {
    status: 'active',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 5, userLimit: 10, snapshotRetention: 12, instanceLimit: 5 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: '许可有效',
  } as VerifyResult;

  const router = buildRouter({
    ...createAdapters(repos, connection),
    ids,
    clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => activeVerify,
  } as never);

  registerOrgRoutes(router, {
    listOrgs: () => repos.organization.list(),
    findOrg: (id) => repos.organization.findById(id),
    findOrgByCode: (code) => repos.organization.findByCode(code),
    saveOrg: (record) =>
      // 与 main.ts 装配同口径：落库补时间戳（organization.created_at/updated_at NOT NULL）
      repos.organization.save({
        ...record,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as never),
    currentUser: () => accounts.currentUser(),
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
    switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
    grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId),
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

  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => activeVerify,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    connection,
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

function randomSalt(): string {
  return randomBytes(16).toString('hex');
}

async function login(base: string, account: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account, password: 'pw-0000' }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function call(base: string, method: 'GET' | 'POST', path: string, token?: string, body?: unknown): Promise<{
  status: number;
  json: Record<string, unknown> | null;
}> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { 'x-session': token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : (JSON.parse(text) as Record<string, unknown>) };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('docs/76 · 创建组织 → 可见范围与会话一致（真实 HTTP）', { timeout: 20_000 }, () => {
  it('① admin 创建第 2 个组织 → 200 → GET /orgs total 增加且新组在 items', async () => {
    const inst = await startInstance();
    const token = await login(inst.base, 'admin');
    const before = await call(inst.base, 'GET', '/api/v1/orgs', token);
    expect((before.json as { total: number }).total).toBe(1);
    const created = await call(inst.base, 'POST', '/api/v1/orgs', token, {
      orgCode: 'SZFAC1', orgName: '苏州工厂', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    expect(created.status).toBe(200);
    const newId = (created.json as { organizationId: string }).organizationId;
    const after = await call(inst.base, 'GET', '/api/v1/orgs', token);
    const items = (after.json as { items: { organizationId: string }[] }).items;
    expect((after.json as { total: number }).total).toBe(2);
    expect(items.map((o) => o.organizationId)).toContain(newId);
  });

  it('② GET /session 的 orgIds 与 GET /orgs 可见集合一致（不再是 undefined/None）', async () => {
    const inst = await startInstance();
    const token = await login(inst.base, 'admin');
    const created = await call(inst.base, 'POST', '/api/v1/orgs', token, {
      orgCode: 'SZFAC2', orgName: '苏州工厂二号', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    expect(created.status).toBe(200);
    const orgs = await call(inst.base, 'GET', '/api/v1/orgs', token);
    const visibleSet = ((orgs.json as { items: { organizationId: string }[] }).items.map((o) => o.organizationId)).sort();
    const session = await call(inst.base, 'GET', '/api/v1/session', token);
    const sessionOrgIds = [...((session.json as { orgIds?: string[] }).orgIds ?? [])].sort();
    expect(sessionOrgIds, 'session.orgIds 必须存在且与 /orgs 可见集合一致').toEqual(visibleSet);
  });

  it('③ 切换进入新组织后 currentOrgId 生效（switchOrg 回归）', async () => {
    const inst = await startInstance();
    const token = await login(inst.base, 'admin');
    const created = await call(inst.base, 'POST', '/api/v1/orgs', token, {
      orgCode: 'SZFAC3', orgName: '苏州工厂三号', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    const newId = (created.json as { organizationId: string }).organizationId;
    const switched = await call(inst.base, 'POST', '/api/v1/session/org', token, { orgId: newId });
    expect(switched.status).toBe(200);
    const orgs = await call(inst.base, 'GET', '/api/v1/orgs', token);
    expect((orgs.json as { currentOrgId: string }).currentOrgId).toBe(newId);
    const session = await call(inst.base, 'GET', '/api/v1/session', token);
    expect((session.json as { orgId: string }).orgId).toBe(newId);
  });

  it('④ planner / readonly 的可见范围不得变宽（仍只看到自己的授权组织）', async () => {
    const inst = await startInstance();
    const adminToken = await login(inst.base, 'admin');
    const plannerToken = await login(inst.base, 'u-planner');
    const roToken = await login(inst.base, 'u-readonly');
    await call(inst.base, 'POST', '/api/v1/orgs', adminToken, {
      orgCode: 'SZFAC4', orgName: '苏州工厂四号', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    for (const [name, tk] of [['planner', plannerToken], ['readonly', roToken]] as const) {
      const orgs = await call(inst.base, 'GET', '/api/v1/orgs', tk);
      const items = (orgs.json as { items: { organizationId: string }[] }).items;
      expect(items.map((o) => o.organizationId), `${name} 可见范围`).toEqual([SAMPLE_ORG_ID]);
      const session = await call(inst.base, 'GET', '/api/v1/session', tk);
      expect((session.json as { orgIds?: string[] }).orgIds ?? []).toEqual([SAMPLE_ORG_ID]);
    }
    // 直读表确认：planner/readonly 的 org_ids 未被改动（授予只发生在创建者账号上）
    const rows = inst.connection.all<{ account: string; org_ids: string }>(
      'SELECT account, org_ids FROM app_account ORDER BY account',
    );
    const plannerRow = rows.find((r) => r.account === 'u-planner')!;
    expect(plannerRow.org_ids).toBe(SAMPLE_ORG_ID);
  });
});

/* ───────────── ⑤ 机检 + 反向探针 ───────────── */

describe('docs/76 · 机检与反向探针', { timeout: 20_000 }, () => {
  it('⑤ 正向：orgs.ts 处理链存在授予步骤，装配已接线（doc 86 · 开源子集：企业版对照剔除）', () => {
    expect(grantWired(ORGS_ROUTE, PERSONAL_MAIN)).toBe(true);
  });

  it('⑤ 反向探针：抹掉「授予创建者」这一步的合成版 → 判红', () => {
    const corrupted = ORGS_ROUTE.replace(
      'deps.grantOrgToCreator?.(user.account, record.organizationId);',
      'void 0; // 合成缺陷：创建后不授予任何人',
    );
    expect(corrupted).not.toBe(ORGS_ROUTE);
    expect(grantWired(corrupted, PERSONAL_MAIN)).toBe(false);
  });

  it('⑤ 反向探针：装配不接线的合成版（个人版）→ 判红', () => {
    const corrupted = PERSONAL_MAIN.replace(
      'grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId),',
      '',
    );
    expect(corrupted).not.toBe(PERSONAL_MAIN);
    expect(grantWired(ORGS_ROUTE, corrupted)).toBe(false);
  });

  it('单元：grantOrgToAccount 幂等（重复授予不产生重复 orgId）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'org-grant-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const connection = SqliteConnection.open(join(dir, 'business.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    const accounts = createAccountStore(connection.database);
    const stamp = new Date().toISOString();
    accounts.saveUser(
      {
        userId: 'USR-G1', account: 'g1', displayName: 'g1', role: 'admin',
        orgIds: ['ORG-A'], grantedPermissions: [], status: 'enabled',
        createdAt: stamp, updatedAt: stamp,
      },
      hashPassword('pw-0000', randomSalt()),
    );
    accounts.grantOrgToAccount('g1', 'ORG-B');
    accounts.grantOrgToAccount('g1', 'ORG-B'); // 幂等
    const row = connection.all<{ org_ids: string }>(
      'SELECT org_ids FROM app_account WHERE account = ?',
      ['g1'],
    )[0]!;
    expect(row.org_ids).toBe('ORG-A,ORG-B');
    connection.close();
  });
});


/* ───────────── docs/77 · 管理员可见全部（用户产品决策）+ 两套权限表述统一 ───────────── */

describe('docs/77 · 管理员可见全部组织（权限位口径，用户产品决策非 PRD 推导）', { timeout: 20_000 }, () => {
  it('关键新断言：org_ids 为空的 admin → GET /orgs 仍返回全部组织（不依赖授权清单）', async () => {
    const inst = await startInstance();
    const token = await login(inst.base, 'admin2'); // org_ids = []
    const orgs = await call(inst.base, 'GET', '/api/v1/orgs', token);
    expect(orgs.status).toBe(200);
    // 库里已有预置组织 1 行 + 前序用例互不相干（本实例独立）：admin 看到全部 = 预置的 1 行
    expect((orgs.json as { total: number }).total).toBe(1);
    // 建一个新组织（不经授权步骤）→ 立即可见（admin 路径不依赖 grantOrgToCreator）
    const created = await call(inst.base, 'POST', '/api/v1/orgs', token, {
      orgCode: 'ADMINVIEW', orgName: '空授权清单管理员的新组织', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    expect(created.status).toBe(200);
    const after = await call(inst.base, 'GET', '/api/v1/orgs', token);
    expect((after.json as { total: number }).total).toBe(2);
    expect((after.json as { items: { organizationId: string }[] }).items.map((o) => o.organizationId))
      .toContain((created.json as { organizationId: string }).organizationId);
    // session 与 /orgs 集合相等
    const session = await call(inst.base, 'GET', '/api/v1/session', token);
    expect([...((session.json as { orgIds?: string[] }).orgIds ?? [])].sort()).toEqual(
      ((after.json as { items: { organizationId: string }[] }).items.map((o) => o.organizationId)).sort(),
    );
  });

  it('被单独授予 manage-orgs 的非 admin → 能建组织（两套权限表述统一为权限位）', async () => {
    const inst = await startInstance();
    const token = await login(inst.base, 'u-planner-g'); // planner + grantedPermissions:['manage-orgs']
    const created = await call(inst.base, 'POST', '/api/v1/orgs', token, {
      orgCode: 'GRANTED1', orgName: '被授权计划员的新组织', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    expect(created.status, '有 manage-orgs 权限位的非 admin 必须能建组织（口径统一）').toBe(200);
    // 创建者被授予（非 admin 创建者仍需要 grantOrgToCreator 才能看见自己建的组织）
    const orgs = await call(inst.base, 'GET', '/api/v1/orgs', token);
    expect((orgs.json as { items: { organizationId: string }[] }).items.map((o) => o.organizationId))
      .toContain((created.json as { organizationId: string }).organizationId);
  });

  it('无 manage-orgs 权限位的非 admin → POST /orgs 仍 403 FORBIDDEN（requiredPermission）', async () => {
    const inst = await startInstance();
    const token = await login(inst.base, 'u-planner');
    const r = await call(inst.base, 'POST', '/api/v1/orgs', token, {
      orgCode: 'NOPE01', orgName: '无权计划员', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    expect(r.status).toBe(403);
    expect((r.json?.error as { code?: string }).code).toBe('FORBIDDEN');
    expect((r.json?.error as { details?: { requiredPermission?: string } }).details?.requiredPermission).toBe('manage-orgs');
  });

  it('admin 可切换到任意组织（org_ids 不含也放行）；非 admin 切到未授权组织 → 拒绝', async () => {
    const inst = await startInstance();
    // admin（org_ids 仅初始组织）建一个新组织，再切过去——依赖「可见全部」而非授权
    const adminToken = await login(inst.base, 'admin2'); // org_ids = []
    const created = await call(inst.base, 'POST', '/api/v1/orgs', adminToken, {
      orgCode: 'ADMINORG', orgName: 'admin 的新组织', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    const newId = (created.json as { organizationId: string }).organizationId;
    expect(newId).not.toBe(SAMPLE_ORG_ID);
    const switchRes = await call(inst.base, 'POST', '/api/v1/session/org', adminToken, { orgId: newId });
    expect(switchRes.status, 'admin 可切换到任意组织（org_ids 不含也放行）').toBe(200);
    // 非 admin 切到未授权组织 → 403（不越权）
    const plannerToken = await login(inst.base, 'u-planner'); // org_ids 仅初始组织
    const denied = await call(inst.base, 'POST', '/api/v1/session/org', plannerToken, { orgId: newId });
    expect(denied.status).toBe(403);
    expect((denied.json?.error as { code?: string } | undefined)?.code).toBe('FORBIDDEN');
  });
});

describe('docs/77 · 机检与反向探针（可见范围必须按权限位，不硬判角色、不全员放行）', { timeout: 20_000 }, () => {
  function visibilityPermissionBit(orgsSrc: string): boolean {
    const code = stripComments(orgsSrc);
    // ① 口径 helper 在场且用权限位
    if (!code.includes('const canSeeAllOrgs = (user: User): boolean =>')) return false;
    if (!code.includes("effectivePermissions(user).includes('manage-orgs')")) return false;
    // ② GET /orgs 的 visible 行必须由该口径决定（精确行）；详情/切换/建权至少再有三处调用
    if (!code.includes('const visible = canSeeAllOrgs(user)')) return false;
    if ((code.match(/canSeeAllOrgs\(user\)/g) ?? []).length < 3) return false;
    // ③ 不再硬判角色字符串（旧两套表述之一）
    if (code.includes("user.role !== 'admin'")) return false;
    // ④ 授予步骤仍在（非 admin 创建者依赖它）
    if (!code.includes('deps.grantOrgToCreator?.(user.account, record.organizationId);')) return false;
    return true;
  }

  it('⑤ 正向：orgs.ts 可见/可切/建权三处统一为权限位口径', () => {
    expect(visibilityPermissionBit(ORGS_ROUTE)).toBe(true);
  });

  it('⑤ 反向探针①：可见范围改回硬判角色（user.role === admin）的合成版 → 判红', () => {
    const corrupted = ORGS_ROUTE.replace(
      'const visible = canSeeAllOrgs(user)',
      "const visible = user.role === 'admin'",
    );
    expect(corrupted).not.toBe(ORGS_ROUTE);
    expect(visibilityPermissionBit(corrupted)).toBe(false);
  });

  it('⑤ 反向探针②：改成「所有人都见全部」的合成版 → 判红', () => {
    const corrupted = ORGS_ROUTE.replace(
      'const visible = canSeeAllOrgs(user)',
      'const visible = all; // 所有人可见全部',
    );
    expect(corrupted).not.toBe(ORGS_ROUTE);
    expect(visibilityPermissionBit(corrupted)).toBe(false);
  });

  it('⑤ 反向探针③：requireManageOrgs 退回硬判角色字符串（两套表述回归）→ 判红', () => {
    const corrupted = ORGS_ROUTE.replace(
      "  const requireManageOrgs = (user: User): void => {\n    if (!canSeeAllOrgs(user)) {",
      "  const requireManageOrgs = (user: User): void => {\n    if (user.role !== 'admin') {",
    );
    expect(corrupted).not.toBe(ORGS_ROUTE);
    expect(visibilityPermissionBit(corrupted)).toBe(false);
  });
});
