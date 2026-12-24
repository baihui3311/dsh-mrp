/**
 * item 27 · D：登录后 / 隔离实例测试（放在 apps/personal/test：与 personal 装配同 app，不产生 app→app 依赖） —— 组织切换后「数据重新绑定」与前端子树重挂。
 *
 * 硬边界：**不写 `.dev-data` 会话行**。本用例在系统临时目录（`mkdtempSync`）建一份全新库，
 * 用 `listen(0)` 起隔离实例，所有 setup/login/组织切换/读数据都打临时实例；结束后关闭并删除临时目录。
 * 不在日志/断言失败消息里输出令牌或口令（令牌只在局部变量里用于请求头）。
 *
 * 覆盖：
 *  ① 真实 HTTP：setup → login → 新建组织 B → `POST /api/v1/session/org` → `/api/v1/session` 组织变为 B
 *     → `/api/v1/setup/progress` 读到的进度 `orgId` 跟着变（切回 A 又变回 A）→ 服务端组织维度数据绑定成立；
 *  ② 前端装配：`<Routes key={orgId ?? 'org-unknown'}>` + 效果依赖 `[orgId]` / `[orgSession?.orgId]` →
 *     组织一变整棵路由子树重挂、引导进度与组织清单重取（源码机检，另见 orgSwitchWiring.test.ts）；
 *  ③ 错误边界「捕获一次后恢复且不暴露 stack」的实例级恢复流程（见 routeErrorBoundary.test.ts 交叉覆盖）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, createBusinessRepositories, runMigrations } from '@mrp/data';
import {
  buildRouter,
  createLicenseGuard,
  createRoleGuard,
  createServer,
  createSessionResolver,
  registerOrgRoutes,
  registerUserRoutes,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../server/adapters';
import { createAccountStore } from '../server/accountStore';
import { ENTERPRISE_PUBLIC_PATHS, MRP_ROLE_RULES, publicPathNames } from '../server/guardRules';
import { MRP_LICENSE_RULES } from '../server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');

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

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Isolated {
  readonly base: string;
  readonly dir: string;
  close(): Promise<void>;
}

/** 隔离实例：临时库 + 迁移 + app 级表 + 真实 server `listen(0)`（与 main.ts 同构，license 用企业版以允许两个组织） */
async function startIsolated(): Promise<Isolated> {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-item27-org-'));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  const repos = createBusinessRepositories(connection);
  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const verify = {
    status: 'active',
    edition: 'enterprise',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 50, userLimit: 10, snapshotRetention: 12, instanceLimit: 5 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: '许可有效',
  };

  const router = buildRouter({
    ...createAdapters(repos, connection),
    ids,
    clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => verify,
  } as never);

  registerOrgRoutes(router, {
    listOrgs: () => repos.organization.list(),
    findOrg: (id) => repos.organization.findById(id),
    findOrgByCode: (code) => repos.organization.findByCode(code),
    saveOrg: (record) =>
      repos.organization.save({
        ...record,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as never),
    currentUser: () => accounts.currentUser(),
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
    switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
    newId: () => ids.next('ORG'),
    now: () => new Date(),
    verify: () => verify as never,
  });
  registerUserRoutes(router, {
    listUsers: () => accounts.listUsers(),
    findUser: (account) => accounts.findUser(account),
    saveUser: (user, passwordHash) => accounts.saveUser(user, passwordHash),
    currentUser: () => accounts.currentUser(),
    nextUserId: () => ids.next('USR'),
    verify: () => verify as never,
  });

  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(ENTERPRISE_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: ENTERPRISE_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => verify as never,
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    dir,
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

async function call(
  base: string,
  method: 'GET' | 'POST',
  path: string,
  token: string | undefined,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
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
describe('隔离实例：登录后组织切换 → 会话与组织维度数据重新绑定（不写 .dev-data）', { timeout: 20_000 }, () => {
  it('setup → login → 建组织 B → 切换 → session/progress 跟随；切回 A 跟随返回', async () => {
    const iso = await startIsolated();
    try {
      // ① 首次初始化（临时库，口令仅在本用例局部变量内，不输出）
      const setup = await call(iso.base, 'POST', '/api/v1/auth/setup', undefined, {
        account: 'owner',
        password: 'first-setup-pw',
        displayName: '首次管理员',
      });
      expect(setup.status, `setup 失败：${JSON.stringify(setup.json)}`).toBe(200);

      // ② 真实登录（拿到会话令牌；断言只检查存在性，不打印值）
      const login = await call(iso.base, 'POST', '/api/v1/auth/login', undefined, {
        account: 'owner',
        password: 'first-setup-pw',
        remember: false,
      });
      expect(login.status).toBe(200);
      const token = (login.json as { token?: string } | null)?.token;
      expect(token, '登录响应必须带会话令牌').toBeTruthy();

      const s0 = await call(iso.base, 'GET', '/api/v1/session', token);
      expect(s0.status).toBe(200);
      const orgA = (s0.json as { orgId?: string } | null)?.orgId;
      expect(orgA).toBeTruthy();

      // ③ 新建组织 B（企业版许可允许 >1 组织）
      const created = await call(iso.base, 'POST', '/api/v1/orgs', token, {
        orgCode: 'ORG-B',
        orgName: '第二组织',
        timezone: 'Asia/Shanghai',
        defaultCalendarId: 'CAL-STD',
      });
      expect(created.status, `建组织失败：${JSON.stringify(created.json)}`).toBe(200);
      const orgB = (created.json as { organizationId?: string } | null)?.organizationId;
      expect(orgB).toBeTruthy();
      expect(orgB).not.toBe(orgA);

      // ④ 切换组织：以服务端回包 currentOrgId 为准
      const switched = await call(iso.base, 'POST', '/api/v1/session/org', token, { orgId: orgB });
      expect(switched.status).toBe(200);
      expect((switched.json as { currentOrgId?: string } | null)?.currentOrgId).toBe(orgB);
      const sB = await call(iso.base, 'GET', '/api/v1/session', token);
      expect((sB.json as { orgId?: string } | null)?.orgId).toBe(orgB);

      // ⑤ 数据重新绑定：进度接口按**会话组织**（ctx.orgId）返回，切到 B 后读到的就是 B 的进度
      const progressB = await call(iso.base, 'GET', '/api/v1/setup/progress', token);
      expect(progressB.status).toBe(200);
      expect((progressB.json as { orgId?: string } | null)?.orgId).toBe(orgB);

      // ⑥ 切回 A：会话与进度重新绑定回 A，且 A/B 两份进度不是同一份数据
      const back = await call(iso.base, 'POST', '/api/v1/session/org', token, { orgId: orgA });
      expect(back.status).toBe(200);
      const sA2 = await call(iso.base, 'GET', '/api/v1/session', token);
      expect((sA2.json as { orgId?: string } | null)?.orgId).toBe(orgA);
      const progressA2 = await call(iso.base, 'GET', '/api/v1/setup/progress', token);
      expect(progressA2.status).toBe(200);
      expect((progressA2.json as { orgId?: string } | null)?.orgId).toBe(orgA);
      expect(progressA2.json).not.toEqual(progressB.json);
    } finally {
      await iso.close();
    }
  }, 20000);
});

describe('前端装配：组织变化触发子树重挂与取数重绑（源码机检）', { timeout: 20_000 }, () => {
  const code = stripComments(APP_SRC);

  it('`<Routes key={orgId ?? \'org-unknown\'}>` 重挂键仍在；切组织写回以服务端回包为准', () => {
    expect(code).toMatch(/<Routes key=\{orgId \?\? 'org-unknown'\}>/);
    expect(code).toMatch(/setOrgSession\(\(s\) => \(s \? \{ \.\.\.s, orgId: r\.currentOrgId \} : s\)\)/);
  });

  it('引导进度与组织清单 effect 依赖组织（组织切换重取）；orgId 来源是会话派生', () => {
    expect(code).toMatch(/setupApi\s*\n?\s*\.getProgress\(orgId\)/);
    expect(code).toContain('}, [orgId]);');
    expect(code).toContain('}, [orgSession?.orgId]);');
    expect(code).toContain('buildOrgContext({');
    // 反向探针：把引导进度 effect 依赖改回空数组 → 断言判红
    const broken = code.replace(/setupApi\s*\n?\s*\.getProgress\(orgId\)[\s\S]*?\}, \[orgId\]\);/, (m) => m.replace('}, [orgId]);', '}, []);'));
    expect(broken).not.toBe(code);
    expect(broken).not.toContain('}, [orgId]);');
  });
});
