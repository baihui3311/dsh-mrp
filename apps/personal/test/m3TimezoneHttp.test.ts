/**
 * docs/97 · M3 · 决策 18 —— 服务端按组织时区解释业务日期 / 快照日（PRD 7.7）。
 *
 * 真实 HTTP + 真实 SQLite：组织时区可改（PUT /orgs），会话返回 timeZone 供展示层使用；
 * 快照日 = 发起运算的组织时区「当日」，同一 UTC 时刻纽约与上海可以是不同业务日。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, createBusinessRepositories, runMigrations } from '@mrp/data';
import type { VerifyResult } from '@mrp/core';
import {
  buildRouter,
  createLicenseGuard,
  createRoleGuard,
  createServer,
  createSessionResolver,
  registerOrgRoutes,
  registerUserRoutes,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

const FIXED_NOW = '2026-12-16T02:00:00.000Z';
const VERIFY: VerifyResult = {
  status: 'active',
  edition: 'enterprise',
  entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'plan-execution'] }],
  limits: { orgLimit: 10, userLimit: 20, snapshotRetention: 12, instanceLimit: 5 },
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
} as VerifyResult;

interface Instance {
  base: string;
  close(): Promise<void>;
}

async function startInstance(): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'm3-tz-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  const repos = createBusinessRepositories(connection);
  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW) };
  const stamp = FIXED_NOW;
  repos.organization.save({
    organizationId: SAMPLE_ORG_ID,
    orgCode: 'HZ01',
    orgName: '杭州基地',
    parentOrganizationId: null,
    timezone: 'Asia/Shanghai',
    defaultCalendarId: 'CAL-STD',
    erpOrgCode: null,
    status: 'enabled',
    createdAt: stamp,
    updatedAt: stamp,
  } as never);
  accounts.saveUser(
    {
      userId: 'USR-ADMIN',
      account: 'admin',
      displayName: 'admin',
      role: 'admin',
      orgIds: [SAMPLE_ORG_ID],
      grantedPermissions: [],
      status: 'enabled',
      createdAt: stamp,
      updatedAt: stamp,
    },
    hashPassword('pw-0000', randomBytes(16).toString('hex')),
  );
  const adapted = createAdapters(repos, connection);
  const router = buildRouter({
    ...adapted,
    resolveVerify: () => VERIFY,
    ids,
    clock,
    // 与两版 main 同一口径：按 orgId 读 organization.timezone，非法/缺失才回退默认
    orgTimeZone: (orgId: string) => repos.organization.findById(orgId)?.timezone ?? 'UTC',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => VERIFY,
  } as never);
  registerOrgRoutes(router, {
    listOrgs: () => repos.organization.list(),
    findOrg: (id) => repos.organization.findById(id),
    findOrgByCode: (code) => repos.organization.findByCode(code),
    saveOrg: (record) => repos.organization.save({ ...record, createdAt: stamp, updatedAt: stamp } as never),
    currentUser: () => accounts.currentUser(),
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
    switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
    grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId),
    newId: () => ids.next('ORG'),
    now: () => new Date(FIXED_NOW),
    verify: () => VERIFY,
  });
  registerUserRoutes(router, {
    listUsers: () => accounts.listUsers(),
    findUser: (account) => accounts.findUser(account),
    saveUser: (user, passwordHash) => accounts.saveUser(user, passwordHash),
    currentUser: () => accounts.currentUser(),
    nextUserId: () => ids.next('USR'),
    verify: () => VERIFY,
  });
  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => VERIFY,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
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

async function login(base: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: 'admin', password: 'pw-0000' }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function call(
  base: string,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'x-session': token,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('M3 · 服务端多时区（PRD 7.7）：快照日按当前组织时区解释', { timeout: 20_000 }, () => {
  it('同一 UTC 时刻：上海快照日 2026-12-16，纽约 2026-12-15；会话 timeZone 随组织时区更新', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base);
      const session0 = await call(inst.base, 'GET', '/api/v1/session', token);
      expect(session0.status).toBe(200);
      expect(session0.json.timeZone).toBe('Asia/Shanghai');

      const runSh = await call(inst.base, 'POST', '/api/v1/runs', token, {});
      expect(runSh.status).toBe(200);
      expect(runSh.json.snapshotDate).toBe('2026-12-16');

      // 组织时区改为纽约：会话展示时区与下一次运算快照日同时跟随
      const tzUpdate = await call(inst.base, 'PUT', `/api/v1/orgs/${SAMPLE_ORG_ID}`, token, {
        timezone: 'America/New_York',
      });
      expect(tzUpdate.status).toBe(200);
      expect(tzUpdate.json.timezone).toBe('America/New_York');
      const session1 = await call(inst.base, 'GET', '/api/v1/session', token);
      expect(session1.json.timeZone).toBe('America/New_York');

      const runNy = await call(inst.base, 'POST', '/api/v1/runs', token, {});
      expect(runNy.status).toBe(200);
      // FIXED_NOW = 2026-12-16T02:00:00Z → 纽约当地 2026-12-15 21:00
      expect(runNy.json.snapshotDate).toBe('2026-12-15');

      // 非法 IANA 时区被拒绝（不会被写进 organization.timezone）
      const bad = await call(inst.base, 'PUT', `/api/v1/orgs/${SAMPLE_ORG_ID}`, token, {
        timezone: 'Not/AZone',
      });
      expect(bad.status).toBe(400);
      expect(bad.json.error.code).toBe('VALIDATION_FAILED');
      expect(bad.json.error.details.field).toBe('timezone');
      const session2 = await call(inst.base, 'GET', '/api/v1/session', token);
      expect(session2.json.timeZone).toBe('America/New_York');
    } finally {
      await inst.close();
    }
  });
});
