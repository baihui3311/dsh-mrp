/**
 * doc 96 · W-1 根因复现探针（vitest 真库环境，与 94 复验同现场）：
 *  ① readonly 账号经 saveUser+hashPassword 建号 → login → 拿 token → 调接口；
 *  ② 同时 admin 会话在场，验证是否被挤；
 *  ③ 断言/打印关键中间值，判定「有意设计 vs 缺陷」。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, createBusinessRepositories, runMigrations, seedSampleData } from '@mrp/data';
import type { VerifyResult } from '@mrp/core';
import { buildRouter, createLicenseGuard, createRoleGuard, createServer, createSessionResolver, type ServerDeps } from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const VERIFY: VerifyResult = {
  status: 'active', edition: 'enterprise',
  entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'erp-adapter'] }],
  limits: { orgLimit: 10, userLimit: 20, snapshotRetention: 12, instanceLimit: 5 },
  readOnly: false, reasonCode: 'ACTIVE', reasonMessage: '许可有效',
} as VerifyResult;

const cleanup: (() => void)[] = [];
afterAll(() => { for (const fn of cleanup.splice(0)) fn(); });

function build() {
  const dir = mkdtempSync(join(tmpdir(), 'w1-probe-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);
  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();

  for (const [id, account, role] of [
    ['USR-ADMIN', 'w1-admin', 'admin'],
    ['USR-RO', 'w1-readonly', 'readonly'],
  ] as const) {
    accounts.saveUser(
      {
        userId: id, account, displayName: account, role,
        orgIds: [SAMPLE_ORG_ID], grantedPermissions: [], status: 'enabled',
        createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
      },
      hashPassword('pw-0000', randomBytes(16).toString('hex')),
    );
  }

  const adapted = createAdapters(repos, connection);
  const router = buildRouter({
    ...adapted,
    resolveVerify: () => VERIFY,
    ids, clock: { now: () => new Date('2026-12-27T02:00:00.000Z') },
    orgTimeZone: () => 'UTC',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => VERIFY,
  } as unknown as ServerDeps);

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
  return new Promise<{ base: string; close: () => void }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = String((server.address() as AddressInfo).port);
      resolve({ base: `http://127.0.0.1:${port}`, close: () => { server.closeAllConnections?.(); server.close(); connection.close(); } });
    });
  });
}

async function login(base: string, account: string): Promise<{ status: number; token: string; body: any }> {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account, password: 'pw-0000' }),
  });
  const body = await res.json();
  return { status: res.status, token: body.token, body };
}

async function call(base: string, path: string, token: string): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, { headers: { 'x-session': token } });
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* keep */ }
  return { status: res.status, body };
}

const FIXED_NOW = '2026-12-27T00:00:00.000Z';

describe('W-1 根因探针（readonly 登录 401 / admin 会话被挤）', () => {
  it('复现：readonly 建号 → admin 登录 → readonly 登录 → 双方各调只读接口', async () => {
    const inst = await build();
    // ① admin 先登录
    const admin1 = await login(inst.base, 'w1-admin');
    expect(admin1.status).toBe(200);
    // ② admin token 调只读接口（应 200）
    const adminCall1 = await call(inst.base, '/api/v1/demand/pool?page=1&pageSize=5', admin1.token);
    expect(adminCall1.status, 'W1-① admin 会话在场可用').toBe(200);
    // ③ readonly 登录
    const ro = await login(inst.base, 'w1-readonly');
    expect(ro.status, 'W1-② readonly 登录成功').toBe(200);
    // ④ readonly token 调只读接口（94 报告：401）
    const roCall = await call(inst.base, '/api/v1/demand/pool?page=1&pageSize=5', ro.token);
    expect(roCall.status, 'W1-③ readonly token 调只读接口可用（94-W1 不复现）').toBe(200);
    // ⑤ admin token 再调（94 报告：同时失效）
    const adminCall2 = await call(inst.base, '/api/v1/demand/pool?page=1&pageSize=5', admin1.token);
    expect(adminCall2.status, 'W1-④ admin 会话不被 readonly 建号/登录挤掉').toBe(200);
  });
});
