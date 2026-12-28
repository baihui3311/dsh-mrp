/**
 * 批12（doc 102 §2 · doc 103）· DSH SSO 绑定登录真 HTTP 用例（隔离实例 + 签名请求）。
 *
 * 覆盖矩阵（与报告 102 §3 清单对齐）：
 *  ① 密钥未配 → 路由不注册（404），standalone 行为不变；
 *  ② 正确签名 → 绑定唯一启用账号并签发会话（token 可用：x-session 调 /api/v1/session 通过）；
 *  ③ 绑定幂等 → 二次握手换新 token，仍同一账号（不重复建绑定）；
 *  ④ 篡改签名 → UNAUTHORIZED 拒；
 *  ⑤ 时钟窗外 → VALIDATION_FAILED 拒；
 *  ⑥ subject 不受支持 → VALIDATION_FAILED 拒；
 *  ⑦ 手动登录通道不受影响（login 照常，会话并行互不干扰）；
 *  ⑧ 审计在位 → auth-sso 行含 subject 与账号（密钥/签名零出现——脱敏口径）；
 *  ⑨ 多账号无绑定 → CONFLICT（企业版映射预留语义）。
 *
 * 形状与 docFourStateHttp / w1SessionProbe 同法：真实 HTTP + 真实 SQLite（临时库 + listen(0)）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, createBusinessRepositories, runMigrations, seedSampleData } from '@mrp/data';
import type { VerifyResult } from '@mrp/core';
import { buildRouter, createLicenseGuard, createRoleGuard, createServer, createSessionResolver, type ServerDeps } from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../../apps/personal/server/adapters';
import { createAccountStore, hashPassword } from '../../../apps/personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../../apps/personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../../apps/personal/server/licenseRules';

const SECRET = 'b12-sso-test-secret-0123456789abcdef';
const TS_WINDOW = 300;

const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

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
  database: SqliteConnection;
  secret: string;
  close(): Promise<void>;
}

type SeedAccount = readonly [string, 'admin' | 'approver' | 'planner' | 'readonly' | 'api-caller' | 'solo'];
async function startInstance(options: { sso: boolean; accounts?: readonly SeedAccount[] } = { sso: true }): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'b12-sso-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);
  const secret = options.sso ? SECRET : '';
  const accounts = createAccountStore(connection.database);
  const stamp = '2026-12-28T00:00:00.000Z';
  for (const [account, role] of options.accounts ?? [['d12-admin', 'solo']] as const) {
    accounts.saveUser(
      {
        userId: `USR-${account}`,
        account,
        displayName: account,
        role,
        orgIds: [SAMPLE_ORG_ID],
        grantedPermissions: [],
        status: 'enabled',
        createdAt: stamp,
        updatedAt: stamp,
      },
      hashPassword('pw-0000', randomBytes(16).toString('hex')),
    );
  }
  const adapted = createAdapters(repos, connection);
  const router = buildRouter({
    ...adapted,
    resolveVerify: () => VERIFY,
    ids: createIdGenerator(),
    clock: { now: () => new Date('2026-12-28T02:00:00.000Z') },
    orgTimeZone: () => 'UTC',
    hasher: { sha256Hex: (input: string) => createHmac('sha256', 'test').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => VERIFY,
    ...(options.sso ? { ssoSecret: secret } : {}),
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
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    database: connection,
    secret,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 2000)),
      ]);
      connection.close();
    },
  };
}

function ssoHeaders(inst: Instance, overrides: Record<string, string> = {}, tsOffsetSeconds = 0): Record<string, string> {
  const ts = String(Math.floor(Date.now() / 1000) + tsOffsetSeconds);
  const subject = overrides['x-bhmrp-sso-subject'] ?? 'dsh-host';
  const sign = overrides['x-bhmrp-sso-sign'] ?? createHmac('sha256', inst.secret).update(`${ts}\n${subject}`).digest('hex');
  return {
    'content-type': 'application/json',
    'x-bhmrp-sso': overrides['x-bhmrp-sso'] ?? 'v1',
    'x-bhmrp-sso-ts': overrides['x-bhmrp-sso-ts'] ?? ts,
    'x-bhmrp-sso-subject': subject,
    'x-bhmrp-sso-sign': sign,
  };
}

async function post(base: string, path: string, headers: Record<string, string>, body: unknown = {}): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

describe('批12 · DSH SSO 绑定登录（真实 HTTP + 隔离实例）', { timeout: 30_000 }, () => {
  it('①⑦⑧ 密钥未配 404；配钥后签名握手绑定唯一启用账号、token 可用、手动登录并行不受影响、审计含 subject 且零密钥', async () => {
    const off = await startInstance({ sso: false });
    try {
      const off1 = await post(off.base, '/api/v1/auth/sso', ssoHeaders(off));
      expect(off1.status, '密钥未配 → 路由不注册（404 化）').toBe(404);
    } finally {
      await off.close();
    }

    const inst = await startInstance({ sso: true });
    try {
      const ok = await post(inst.base, '/api/v1/auth/sso', ssoHeaders(inst));
      expect(ok.status, JSON.stringify(ok.json)).toBe(200);
      expect(ok.json.accountId).toBe('d12-admin');
      expect(ok.json.token).toBeTruthy();
      // token 可用（x-session 调只读会话接口）
      const who = await fetch(`${inst.base}/api/v1/session`, { headers: { 'x-session': ok.json.token } });
      expect(who.status).toBe(200);
      // 手动登录通道不受影响（并行会话互不干扰）
      const manual = await post(inst.base, '/api/v1/auth/login', { 'content-type': 'application/json' }, { account: 'd12-admin', password: 'pw-0000' });
      expect(manual.status).toBe(200);
      expect(manual.json.token).not.toBe(ok.json.token);
      const manualWho = await fetch(`${inst.base}/api/v1/session`, { headers: { 'x-session': manual.json.token } });
      expect(manualWho.status).toBe(200);
      // 绑定落库可查
      const bound = inst.database.get<{ dsh_subject: string }>(
        "SELECT dsh_subject FROM app_account WHERE account = 'd12-admin'",
        [],
      );
      expect(bound?.dsh_subject).toBe('dsh-host');
      // 审计：auth-sso 行含 subject 与账号；密钥/签名零出现（脱敏口径）
      const audit = inst.database.get<{ object_type: string; after_value: string }>(
        "SELECT object_type, after_value FROM audit_log WHERE object_type = 'auth-sso' ORDER BY rowid DESC LIMIT 1",
        [],
      );
      expect(audit?.object_type).toBe('auth-sso');
      expect(String(audit?.after_value)).toContain('dsh-host');
      expect(String(audit?.after_value)).toContain('d12-admin');
      expect(String(audit?.after_value)).not.toContain(SECRET);
    } finally {
      await inst.close();
    }
  });

  it('②③ 绑定幂等（二次握手换新 token、同一账号、绑定不重复）；④ 篡改签名拒；⑤ 时钟窗外拒；⑥ subject 不受支持拒', async () => {
    const inst = await startInstance({ sso: true });
    try {
      const first = await post(inst.base, '/api/v1/auth/sso', ssoHeaders(inst));
      expect(first.status).toBe(200);
      const second = await post(inst.base, '/api/v1/auth/sso', ssoHeaders(inst));
      expect(second.status).toBe(200);
      expect(second.json.accountId).toBe('d12-admin');
      expect(second.json.token).not.toBe(first.json.token);
      const boundRows = inst.database.all<{ account: string }>(
        "SELECT account FROM app_account WHERE dsh_subject = 'dsh-host'",
        [],
      );
      expect(boundRows).toHaveLength(1);

      const tampered = await post(inst.base, '/api/v1/auth/sso', ssoHeaders(inst, { 'x-bhmrp-sso-sign': 'f'.repeat(64) }));
      expect(tampered.status, JSON.stringify(tampered.json)).toBe(401);
      expect(tampered.json.error.code).toBe('UNAUTHORIZED');

      const stale = await post(inst.base, '/api/v1/auth/sso', ssoHeaders(inst, {}, -(TS_WINDOW + 5)));
      expect(stale.status).toBe(400);
      expect(stale.json.error.code).toBe('VALIDATION_FAILED');

      const alien = await post(inst.base, '/api/v1/auth/sso', ssoHeaders(inst, { 'x-bhmrp-sso-subject': 'someone-else' }));
      expect(alien.status).toBe(400);
      expect(alien.json.error.code).toBe('VALIDATION_FAILED');
    } finally {
      await inst.close();
    }
  });

  it('⑨ 多账号且无绑定 → CONFLICT（绑定语义 v1：不自动挑选）', async () => {
    const inst = await startInstance({ sso: true, accounts: [['d12-a', 'admin'], ['d12-b', 'readonly']] });
    try {
      const res = await post(inst.base, '/api/v1/auth/sso', ssoHeaders(inst));
      expect(res.status, JSON.stringify(res.json)).toBe(409);
      expect(res.json.error.code).toBe('CONFLICT');
    } finally {
      await inst.close();
    }
  });
});
