/**
 * docs/78 · 功能位清单 I-1 前半：ERP 适配器配置写路由 + `erp-adapter` 功能位真拦。
 *
 * 三层闸与红线：
 *  - **licenseGuard（中间件）**：`MRP_LICENSE_RULES` 登记 `PUT/DELETE /api/v1/integration/erp/config`
 *    → `erp-adapter`（未签 → 403 FEATURE_NOT_ENTITLED，details 含 feature）；
 *  - **handler（业务层二次判定）**：`assertFeature` 读写都过（照滚动线 `integration/deps.ts:156`
 *    先例——已核实存在且行为如此：未签 → 同码 + details.feature；未装配许可来源 → LICENSE_NOT_CONFIGURED）；
 *  - **roleGuard**：PUT/DELETE 登记 `manage-integration`（fail-closed；未登录 401 在最前）。
 *
 * 凭据红线：任何响应体 / 错误 details / 日志都**不含明文或密文原文**，只回
 * `hasCredential` + 掩码尾号（密文摘要尾 4 位 hex）。加密沿用滚动线定稿口径：
 * AES-256-GCM + 外部密钥环境变量 + **缺主钥 fail-fast 拒装配（严禁自动生成）** + 支持轮换旧钥兜底。
 */
import { mkdtempSync, readFileSync } from 'node:fs';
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
  registerErpAdapterRoutes,
  registerOrgRoutes,
  registerUserRoutes,
  requireErpCredentialVaultFromEnv,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
const ERP_ROUTE_SRC = readFileSync(resolve(REPO, 'packages/server/src/routes/erpAdapter.ts'), 'utf8');
const LICENSE_RULES_SRC = readFileSync(resolve(REPO, 'apps/personal/server/licenseRules.ts'), 'utf8');
const GUARD_RULES_SRC = readFileSync(resolve(REPO, 'apps/personal/server/guardRules.ts'), 'utf8');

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

/** 许可夹具（结构照真实 VerifyResult；edition/features 为本测试变量） */
function verifyWith(edition: 'personal' | 'enterprise', features: readonly string[]): VerifyResult {
  return {
    status: 'active',
    edition,
    entitlements: [{ line: 'mrp', enabled: true, features: [...features] }],
    limits: { orgLimit: 5, userLimit: 20, snapshotRetention: 12, instanceLimit: 5 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: '许可有效',
  } as VerifyResult;
}

const PERSONAL_VERIFY = verifyWith('personal', ['mcp']); // 个人版：未签 erp-adapter
const ENTERPRISE_SIGNED = verifyWith('enterprise', ['mcp', 'multi-org', 'erp-adapter', 'open-api']); // 已签
const ENTERPRISE_UNSIGNED = verifyWith('enterprise', ['mcp', 'multi-org']); // 企业版但未签该位

const dirs: string[] = [];
const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

const TEST_KEY = randomBytes(32).toString('hex');

interface Instance {
  base: string;
  dbPath: string;
  close(): Promise<void>;
}

/** 全新库 + 同构装配（迁移含 0010；ERP 路由挂载 + 真实 vault） */
async function startInstance(verify: VerifyResult): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'erp-cfg-'));
  dirs.push(dir);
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
  for (const [id, account, role] of [
    ['USR-ADMIN', 'admin', 'admin'],
    ['USR-PLANNER', 'u-planner', 'planner'],
  ] as const) {
    accounts.saveUser(
      {
        userId: id, account, displayName: account, role,
        orgIds: [SAMPLE_ORG_ID], grantedPermissions: [], status: 'enabled',
        createdAt: stamp, updatedAt: stamp,
      },
      hashPassword('pw-0000', randomBytes(16).toString('hex')),
    );
  }

  const router = buildRouter({
    ...createAdapters(repos, connection),
    ids,
    clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => verify,
  } as never);

  registerErpAdapterRoutes(router, {
    resolveVerify: () => verify,
    vault: requireErpCredentialVaultFromEnv({ MRP_ERP_CREDENTIAL_KEY: TEST_KEY }),
    connection,
    newConfigId: () => ids.next('ERPCFG'),
    now: () => new Date(),
  });
  registerOrgRoutes(router, {
    listOrgs: () => repos.organization.list(),
    findOrg: (id) => repos.organization.findById(id),
    findOrgByCode: (code) => repos.organization.findByCode(code),
    saveOrg: (record) => repos.organization.save({ ...record } as never),
    currentUser: () => accounts.currentUser(),
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
    switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
    grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId),
    newId: () => ids.next('ORG'),
    now: () => new Date(),
    verify: () => verify,
  });
  registerUserRoutes(router, {
    listUsers: () => accounts.listUsers(),
    findUser: (account) => accounts.findUser(account),
    saveUser: (user, passwordHash) => accounts.saveUser(user, passwordHash),
    currentUser: () => accounts.currentUser(),
    nextUserId: () => ids.next('USR'),
    verify: () => verify,
  });

  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => verify,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    dbPath: join(dir, 'business.db'),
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

async function login(base: string, account: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // 测试夹具口令：与 saveUser 的真实 scrypt 摘要配套（docs/77 惯例用真实摘要）
    body: JSON.stringify({ account, password: 'pw-0000' }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

/** saveUser 存的摘要必须与口令匹配 —— 修正夹具：写入真实摘要（在 startInstance 内统一处理） */

const SECRET_CREDENTIAL = 'erp-super-secret-pass-9f3';

async function call(
  base: string,
  method: 'GET' | 'PUT' | 'DELETE' | 'POST',
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { 'x-session': token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : (JSON.parse(text) as Record<string, unknown>), text };
}

/* ───────────── 验证 1/3：功能位真拦（个人版 / 未签企业版） ───────────── */

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('docs/78 · erp-adapter 功能位真拦（licenseGuard 中间件 + handler 二次判定）', { timeout: 20_000 }, () => {
  it('验证1 个人版许可（未签 erp-adapter）PUT → 403 FEATURE_NOT_ENTITLED，details 含 feature', async () => {
    const inst = await startInstance(PERSONAL_VERIFY);
    const token = await login(inst.base, 'admin');
    const r = await call(inst.base, 'PUT', '/api/v1/integration/erp/config', token, {
      connector: '云星空', authType: 'API Key', direction: '双向',
      objects: ['物料', '计划订单'], credential: SECRET_CREDENTIAL,
    });
    console.log('验证1 个人版 PUT ->', JSON.stringify(r.json));
    expect(r.status).toBe(403);
    const err = (r.json?.error ?? {}) as { code?: string; details?: Record<string, unknown>; message?: string };
    expect(err.code).toBe('FEATURE_NOT_ENTITLED');
    expect(err.details).toMatchObject({ feature: 'erp-adapter', edition: 'personal', productLine: 'mrp' });
    // 四码不混淆：不是 FORBIDDEN / LICENSE_LIMIT_EXCEEDED / LICENSE_READ_ONLY
    expect(err.code).not.toBe('FORBIDDEN');
    expect(err.code).not.toBe('LICENSE_LIMIT_EXCEEDED');
    expect(err.code).not.toBe('LICENSE_READ_ONLY');
    // 凭据不得出现在错误体里
    expect(r.text).not.toContain(SECRET_CREDENTIAL);
    await inst.close();
  });

  it('验证3 未签 erp-adapter 的企业版许可 → 仍 403 FEATURE_NOT_ENTITLED（拦的是 feature 不是 edition）', async () => {
    const inst = await startInstance(ENTERPRISE_UNSIGNED);
    const token = await login(inst.base, 'admin');
    const r = await call(inst.base, 'PUT', '/api/v1/integration/erp/config', token, {
      connector: 'U9', authType: 'OAuth2', direction: '入向', objects: ['物料'],
    });
    console.log('验证3 未签企业版 ->', JSON.stringify(r.json));
    expect(r.status).toBe(403);
    expect((r.json?.error as { code?: string }).code).toBe('FEATURE_NOT_ENTITLED');
    expect((r.json?.error as { details?: { feature?: string; edition?: string } }).details).toMatchObject({
      feature: 'erp-adapter',
      edition: 'enterprise',
    });
    await inst.close();
  });
});

/* ───────────── 验证 2：企业版已签 → 200 落库 + 重启持久；验证 5：凭据不回显 ───────────── */

describe('docs/78 · 企业版已签 → 200 落库、重启持久、凭据不回显', { timeout: 20_000 }, () => {
  it('验证2+5 PUT → 200 落库；GET 只回 hasCredential + 掩码尾号（不含明文/密文）；同库重开读取一致', async () => {
    const first = await startInstance(ENTERPRISE_SIGNED);
    const token = await login(first.base, 'admin');
    const put = await call(first.base, 'PUT', '/api/v1/integration/erp/config', token, {
      connector: '云星空', authType: '用户名密码', direction: '双向',
      objects: ['物料', '计划订单'], credential: SECRET_CREDENTIAL,
    });
    console.log('验证2 企业版 PUT ->', JSON.stringify(put.json));
    expect(put.status).toBe(200);
    expect((put.json as { configured: boolean }).configured).toBe(true);
    // 凭据不回显（响应体不含明文，也不含密文原文片段 v1:）
    expect(put.text).not.toContain(SECRET_CREDENTIAL);
    expect(put.text).not.toContain('v1:');
    expect((put.json as { hasCredential: boolean }).hasCredential).toBe(true);
    expect(String((put.json as { credentialHint: string }).credentialHint)).toMatch(/^••••[0-9a-f]{4}$/);

    const got = await call(first.base, 'GET', '/api/v1/integration/erp/config', token);
    expect(got.status).toBe(200);
    expect(got.text).not.toContain(SECRET_CREDENTIAL);
    expect(got.text).not.toContain('v1:');
    expect((got.json as { configured: boolean; connector: string }).connector).toBe('云星空');
    expect((got.json as { objects: string[] }).objects).toEqual(['物料', '计划订单']);
    expect((got.json as { hasCredential: boolean }).hasCredential).toBe(true);
    await first.close();

    // 「重启装配」：以同一库文件重新装配（新进程的库侧等价）→ 配置仍在且脱敏一致
    const connection = SqliteConnection.open(first.dbPath);
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    const repos = createBusinessRepositories(connection);
    const accounts = createAccountStore(connection.database);
    const ids = createIdGenerator();
    const router = buildRouter({
      ...createAdapters(repos, connection), ids, clock: { now: () => new Date() },
      orgTimeZone: 'Asia/Shanghai',
      hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
      accounts, licenseStatus: async () => ENTERPRISE_SIGNED,
    } as never);
    registerErpAdapterRoutes(router, {
      resolveVerify: () => ENTERPRISE_SIGNED,
      vault: requireErpCredentialVaultFromEnv({ MRP_ERP_CREDENTIAL_KEY: TEST_KEY }),
      connection,
      newConfigId: () => ids.next('ERPCFG'),
      now: () => new Date(),
    });
    const server = createServer(router, {
      resolveSession: createSessionResolver({
        findSession: (t) => accounts.findSession(t),
        publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
        anonymousOrgId: SAMPLE_ORG_ID,
      }),
      roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
      licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
      resolveVerify: () => ENTERPRISE_SIGNED,
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base2 = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    try {
      const token2 = await login(base2, 'admin');
      const got2 = await call(base2, 'GET', '/api/v1/integration/erp/config', token2);
      expect(got2.status).toBe(200);
      expect((got2.json as { configured: boolean; connector: string }).configured).toBe(true);
      expect((got2.json as { connector: string }).connector).toBe('云星空');
      expect((got2.json as { hasCredential: boolean }).hasCredential).toBe(true);
      expect(got2.text).not.toContain(SECRET_CREDENTIAL);
      // 解密侧真实可解（vault 轮换兜底另测）——这里只证明密文在库且格式完整
      expect(got2.text).toContain('credentialHint');
    } finally {
      server.closeAllConnections?.();
      server.close();
      connection.close();
    }
  });
});

/* ───────────── 验证 4：roleGuard / 401；验证 6：缺密钥拒装配 ───────────── */

describe('docs/78 · 权限位与 fail-fast', { timeout: 20_000 }, () => {
  it('验证4 无 manage-integration 的账号 PUT → 403 FORBIDDEN；未登录 → 401', async () => {
    const inst = await startInstance(ENTERPRISE_SIGNED);
    const plannerToken = await login(inst.base, 'u-planner');
    const byPlanner = await call(inst.base, 'PUT', '/api/v1/integration/erp/config', plannerToken, {
      connector: '云星空', authType: 'API Key', direction: '双向', objects: ['物料'],
    });
    console.log('验证4 planner PUT ->', JSON.stringify(byPlanner.json));
    expect(byPlanner.status).toBe(403);
    const err = (byPlanner.json?.error ?? {}) as { code?: string; details?: Record<string, unknown> };
    expect(err.code).toBe('FORBIDDEN');
    expect(err.details).toMatchObject({ requiredPermission: 'manage-integration' });

    const anon = await call(inst.base, 'PUT', '/api/v1/integration/erp/config', undefined, {
      connector: '云星空', authType: 'API Key', direction: '双向', objects: ['物料'],
    });
    expect(anon.status).toBe(401);
    expect((anon.json?.error as { code?: string }).code).toBe('UNAUTHORIZED');
    await inst.close();
  });

  it('验证6 缺 MRP_ERP_CREDENTIAL_KEY → RangeError 拒装配（绝不自动生成）', () => {
    expect(() => requireErpCredentialVaultFromEnv({})).toThrow(RangeError);
    try {
      requireErpCredentialVaultFromEnv({});
      throw new Error('不应到达');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('MRP_ERP_CREDENTIAL_KEY');
      expect(message).toContain('不会自动生成');
      // 错误信息里也不得出现任何密钥材料（这里本就没有）
      expect(message).not.toContain(TEST_KEY);
    }
    // 错误长度（不是 32 字节）同样拒
    expect(() => requireErpCredentialVaultFromEnv({ MRP_ERP_CREDENTIAL_KEY: 'abcd' })).toThrow(RangeError);
  });

  it('轮换：旧钥密文在新钥（含 PREVIOUS 兜底）下可解；写入始终用主钥', () => {
    const oldKey = randomBytes(32).toString('hex');
    const newKey = randomBytes(32).toString('hex');
    const oldVault = requireErpCredentialVaultFromEnv({ MRP_ERP_CREDENTIAL_KEY: oldKey });
    const ciphertext = oldVault.encrypt('rotate-me-credential');
    // 只配新钥（无 PREVIOUS）→ 解不开
    const newOnly = requireErpCredentialVaultFromEnv({ MRP_ERP_CREDENTIAL_KEY: newKey });
    expect(() => newOnly.decrypt(ciphertext)).toThrow(/CREDENTIAL_UNDECRYPTABLE/);
    // 配 PREVIOUS 兜底 → 可解
    const rotating = requireErpCredentialVaultFromEnv({
      MRP_ERP_CREDENTIAL_KEY: newKey,
      MRP_ERP_CREDENTIAL_KEY_PREVIOUS: oldKey,
    });
    expect(rotating.decrypt(ciphertext)).toBe('rotate-me-credential');
    // 掩码尾号不含明文
    expect(rotating.hint(ciphertext)).toMatch(/^••••[0-9a-f]{4}$/);
    expect(rotating.hint(ciphertext)).not.toContain('rotate-me');
  });
});

/* ───────────── 验证 7：机检 + 反向探针（加固版 stripComments） ───────────── */

describe('docs/78 · 机检与反向探针', { timeout: 20_000 }, () => {
  function erpWired(routeSrc: string, licenseRulesSrc: string, guardRulesSrc: string): boolean {
    const route = stripComments(routeSrc);
    const rules = stripComments(licenseRulesSrc);
    const guard = stripComments(guardRulesSrc);
    // ① licenseRules 非空且两条 config 路由 → erp-adapter
    const registered = rules.match(/\{ path: '\/api\/v1\/integration\/erp\/config', method: '(?:PUT|DELETE)', feature: 'erp-adapter' \}/g) ?? [];
    if (registered.length !== 2) return false;
    // ② handler 内 assertFeature 调用点在（GET/PUT/DELETE 读写都过）
    if ((route.match(/await assertFeature\(deps, 'erp-adapter'\);/g) ?? []).length < 3) return false;
    // ③ roleGuard 两条 manage-integration 规则登记
    const roleRules = guard.match(/\{ path: '\/api\/v1\/integration\/erp\/config', method: '(?:PUT|DELETE)', permission: 'manage-integration' \}/g) ?? [];
    if (roleRules.length !== 2) return false;
    return true;
  }

  it('⑦ 正向：licenseRules 两条登记 + handler assertFeature 三处 + roleGuard 两条', () => {
    expect(erpWired(ERP_ROUTE_SRC, LICENSE_RULES_SRC, GUARD_RULES_SRC)).toBe(true);
    // 签发侧：KNOWN_FEATURES 必须含 erp-adapter（企业版许可可签入该位；源码断言，跨仓不 import）
    // doc 86 · 开源子集：key-portal 对照断言剔除（不在 staging）
  });

  it('⑦ 反向探针①：handler 抹掉 assertFeature（二次判定被绕）的合成版 → 判红', () => {
    const corrupted = ERP_ROUTE_SRC.replaceAll("await assertFeature(deps, 'erp-adapter');", 'void 0;');
    expect(corrupted).not.toBe(ERP_ROUTE_SRC);
    expect(erpWired(corrupted, LICENSE_RULES_SRC, GUARD_RULES_SRC)).toBe(false);
  });

  it('⑦ 反向探针②：licenseRules 摘掉两条 ERP 规则（功能位表回空）→ 判红', () => {
    const corrupted = LICENSE_RULES_SRC.replaceAll(
      /  \{ path: '\/api\/v1\/integration\/erp\/config', method: '(?:PUT|DELETE)', feature: 'erp-adapter' \},?\n/g,
      '',
    );
    expect(corrupted).not.toBe(LICENSE_RULES_SRC);
    expect(erpWired(ERP_ROUTE_SRC, corrupted, GUARD_RULES_SRC)).toBe(false);
  });

  it('⑦ 反向探针③：roleGuard 摘掉两条 manage-integration 规则（fail-closed 会回 ROUTE_RULE_MISSING）→ 判红', () => {
    const corrupted = GUARD_RULES_SRC.replaceAll(
      /  \{ path: '\/api\/v1\/integration\/erp\/config', method: '(?:PUT|DELETE)', permission: 'manage-integration' \},?\n/g,
      '',
    );
    expect(corrupted).not.toBe(GUARD_RULES_SRC);
    expect(erpWired(ERP_ROUTE_SRC, LICENSE_RULES_SRC, corrupted)).toBe(false);
  });
});
