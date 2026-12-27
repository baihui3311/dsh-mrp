/**
 * docs/81 · I-2 开放接口令牌管理（签发/吊销/列表）的服务端回归。
 *
 * 七条验证：
 *  1. 个人版（未签 open-api）POST → 403 FEATURE_NOT_ENTITLED（details.feature='open-api'，非其余三码）；
 *  2. 企业版（已签）→ 200，响应含明文令牌**仅一次**；库内只存摘要（断言库与响应不含明文）；
 *  3. 吊销后旧令牌打开放读取路径 → **失效**——MRP 线尚无该令牌的消费方（见 docs/81 待裁决），
 *     本条以「digest 比对出口」替代验证：吊销后 `findActiveByDigest` 不再返回该摘要；
 *  4. 未签 open-api 的企业版 → 仍 403（拦的是 feature 不是 edition）；
 *  5. 无 manage-integration → 403 FORBIDDEN；未登录 → 401；
 *  6. 重启装配（同库重开）→ 列表仍在、吊销状态保留；
 *  7. 机检 + 反向探针（加固版 stripComments）：licenseRules 两条写规则、handler assertFeature 三处、
 *     roleGuard 三条 manage-integration；分别抹掉任一步均判红。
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
  registerOpenApiTokenRoutes,
  registerOrgRoutes,
  registerUserRoutes,
  digestToken,
  tokenPrefixOf,
  matchLicenseRoute,
  type LicenseRouteRule,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
const TOKENS_ROUTE_SRC = readFileSync(resolve(REPO, 'packages/server/src/routes/openApiTokens.ts'), 'utf8');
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

const PERSONAL_VERIFY = verifyWith('personal', ['mcp']);
const ENTERPRISE_SIGNED = verifyWith('enterprise', ['mcp', 'multi-org', 'erp-adapter', 'open-api']);
const ENTERPRISE_UNSIGNED = verifyWith('enterprise', ['mcp', 'multi-org']);

interface Instance {
  base: string;
  dbPath: string;
  /** 库连接（关键列写入断言用） */
  connection: SqliteConnection;
  close(): Promise<void>;
}

const dirs: string[] = [];
const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

/** 全新库 + 同构装配（迁移含 0011；令牌路由挂载 + 真实 vault 无关——令牌走摘要不经加密） */
async function startInstance(verify: VerifyResult): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'oatoken-'));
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
    ...createAdapters(repos, connection), ids, clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts, licenseStatus: async () => verify,
  } as never);

  registerOpenApiTokenRoutes(router, {
    resolveVerify: () => verify,
    connection,
    newTokenId: () => ids.next('OATKN'),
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

async function login(base: string, account: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account, password: 'pw-0000' }),
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

async function call(
  base: string,
  method: 'GET' | 'POST' | 'DELETE',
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

const TOKEN_BODY = {
  callerId: 'bi-report-01',
  orgScope: [SAMPLE_ORG_ID],
  rateLimitPerMin: 120,
};

/* ───────────── 验证 1 / 4：功能位真拦 ───────────── */

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('docs/81 · open-api 功能位真拦', { timeout: 20_000 }, () => {
  it('验证1 个人版（未签 open-api）POST → 403 FEATURE_NOT_ENTITLED，details 含 feature，非其余三码', async () => {
    const inst = await startInstance(PERSONAL_VERIFY);
    const token = await login(inst.base, 'admin');
    const r = await call(inst.base, 'POST', '/api/v1/integration/api/tokens', token, TOKEN_BODY);
    console.log('验证1 个人版签发 ->', JSON.stringify(r.json));
    expect(r.status).toBe(403);
    const err = (r.json?.error ?? {}) as { code?: string; details?: Record<string, unknown> };
    expect(err.code).toBe('FEATURE_NOT_ENTITLED');
    expect(err.details).toMatchObject({ feature: 'open-api', edition: 'personal', productLine: 'mrp' });
    expect(err.code).not.toBe('FORBIDDEN');
    expect(err.code).not.toBe('LICENSE_LIMIT_EXCEEDED');
    expect(err.code).not.toBe('LICENSE_READ_ONLY');
    await inst.close();
  });

  it('验证4 未签 open-api 的企业版 → 仍 403（拦的是 feature 不是 edition）', async () => {
    const inst = await startInstance(ENTERPRISE_UNSIGNED);
    const token = await login(inst.base, 'admin');
    const r = await call(inst.base, 'POST', '/api/v1/integration/api/tokens', token, TOKEN_BODY);
    console.log('验证4 未签企业版 ->', JSON.stringify(r.json));
    expect(r.status).toBe(403);
    expect((r.json?.error as { code?: string }).code).toBe('FEATURE_NOT_ENTITLED');
    expect((r.json?.error as { details?: { feature?: string; edition?: string } }).details).toMatchObject({
      feature: 'open-api',
      edition: 'enterprise',
    });
    await inst.close();
  });
});

/* ───────────── 验证 2 / 5：签发与权限 ───────────── */

describe('docs/81 · 签发（明文仅一次；库内只存摘要）与权限位', { timeout: 20_000 }, () => {
  it('验证2 企业版已签 → 200；响应含明文仅一次；库内只存摘要（不含明文）', async () => {
    const inst = await startInstance(ENTERPRISE_SIGNED);
    const token = await login(inst.base, 'admin');
    const r = await call(inst.base, 'POST', '/api/v1/integration/api/tokens', token, {
      ...TOKEN_BODY,
      webhookEventTypes: ['运算完成', '计划确认'],
    });
    console.log('验证2 企业版签发 ->', JSON.stringify({ status: r.status, body: r.json }));
    expect(r.status).toBe(200);
    const plaintext = String((r.json as { token?: string }).token ?? '');
    expect(plaintext).toMatch(/^oa_[0-9a-f]{48}$/);
    // 明文只在本次响应出现一次（整个响应体里恰好 1 处）
    expect(r.text.split(plaintext).length - 1).toBe(1);
    // 响应不含完整摘要（明文的 SHA-256 也不得回显）
    expect(r.text).not.toContain(digestToken(plaintext));
    // 库内只存摘要与掩码前缀，不含明文
    const row = inst.connection.all<{ token_digest: string; token_prefix: string }>(
      'SELECT token_digest, token_prefix FROM open_api_token WHERE caller_id = ?',
      [TOKEN_BODY.callerId],
    )[0]!;
    expect(row.token_digest).toBe(digestToken(plaintext));
    expect(row.token_prefix).toBe(tokenPrefixOf(plaintext));
    const rawAll = inst.connection.all<{ token_digest: string }>('SELECT token_digest FROM open_api_token');
    expect(rawAll.some((x) => x.token_digest === plaintext)).toBe(false);
    await inst.close();
  });

  it('验证5 无 manage-integration → 403 FORBIDDEN；未登录 → 401', async () => {
    const inst = await startInstance(ENTERPRISE_SIGNED);
    const plannerToken = await login(inst.base, 'u-planner');
    const byPlanner = await call(inst.base, 'POST', '/api/v1/integration/api/tokens', plannerToken, TOKEN_BODY);
    console.log('验证5 planner 签发 ->', JSON.stringify(byPlanner.json));
    expect(byPlanner.status).toBe(403);
    expect((byPlanner.json?.error as { code?: string }).code).toBe('FORBIDDEN');
    expect((byPlanner.json?.error as { details?: { requiredPermission?: string } }).details?.requiredPermission).toBe('manage-integration');
    const anon = await call(inst.base, 'POST', '/api/v1/integration/api/tokens', undefined, TOKEN_BODY);
    expect(anon.status).toBe(401);
    expect((anon.json?.error as { code?: string }).code).toBe('UNAUTHORIZED');
    await inst.close();
  });
});

/* ───────────── 验证 3：吊销失效（digest 比对出口）+ 列表不回显 ───────────── */

describe('docs/81 · 吊销立即失效（digest 出口）与列表脱敏', { timeout: 20_000 }, () => {
  it('验证3 签发 → 列表（脱敏）→ 吊销 → active 摘要比对出口不再命中该令牌', async () => {
    const inst = await startInstance(ENTERPRISE_SIGNED);
    const token = await login(inst.base, 'admin');
    const issued = await call(inst.base, 'POST', '/api/v1/integration/api/tokens', token, {
      callerId: 'bi-report-02', orgScope: [SAMPLE_ORG_ID], rateLimitPerMin: 60,
    });
    expect(issued.status).toBe(200);
    const plaintext = String((issued.json as { token: string }).token);
    const tokenId = String((issued.json as { tokenId: string }).tokenId);

    // 列表脱敏：不含明文、不含完整摘要
    const list = await call(inst.base, 'GET', '/api/v1/integration/api/tokens', token);
    expect(list.status).toBe(200);
    expect(list.text).not.toContain(plaintext);
    expect(list.text).not.toContain(digestToken(plaintext));
    expect(list.text).toContain(tokenPrefixOf(plaintext));
    expect((list.json as { total: number }).total).toBe(1);

    // 吊销 → 立即失效（digest 比对出口不再返回该令牌）
    const revoke = await call(inst.base, 'DELETE', `/api/v1/integration/api/tokens/${tokenId}`, token);
    expect(revoke.status).toBe(200);
    expect((revoke.json as { status: string }).status).toBe('revoked');
    const digest = digestToken(plaintext);
    const row = inst.connection.all<{ token_id: string; status: string }>(
      `SELECT token_id, status FROM open_api_token WHERE token_digest = ? AND status = 'active'`,
      [digest],
    );
    expect(row.length).toBe(0); // active 出口已关闭（消费方接入后此查询即鉴权判定）
    const revokedRow = inst.connection.all<{ status: string }>(
      'SELECT status FROM open_api_token WHERE token_digest = ?',
      [digest],
    )[0]!;
    expect(revokedRow.status).toBe('revoked');
    // 重复吊销 → 409（幂等拒绝，不做静默双吊销）
    const again = await call(inst.base, 'DELETE', `/api/v1/integration/api/tokens/${tokenId}`, token);
    expect(again.status).toBe(409);
    await inst.close();
  });
});

/* ───────────── 验证 6：重启装配持久 ───────────── */

describe('docs/81 · 重启装配（同库重开）后列表与吊销状态保留', { timeout: 20_000 }, () => {
  it('签发 → 吊销 → 重开同库：列表仍在、状态 revoked、active 出口仍关闭', async () => {
    const first = await startInstance(ENTERPRISE_SIGNED);
    const token = await login(first.base, 'admin');
    const issued = await call(first.base, 'POST', '/api/v1/integration/api/tokens', token, {
      callerId: 'bi-report-03', orgScope: [SAMPLE_ORG_ID], rateLimitPerMin: 60,
    });
    const plaintext = String((issued.json as { token: string }).token);
    await call(first.base, 'DELETE', `/api/v1/integration/api/tokens/${(issued.json as { tokenId: string }).tokenId}`, token);
    await first.close();

    const connection = SqliteConnection.open(first.dbPath);
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    const repos = createBusinessRepositories(connection);
    const accounts = createAccountStore(connection.database);
    const ids = createIdGenerator();
    const router = buildRouter({
      ...createAdapters(repos, connection), ids, clock: { now: () => new Date() },
      orgTimeZone: 'Asia/Shanghai',
      hasher: { sha256Hex: (i: string) => createHash('sha256').update(i).digest('hex') },
      accounts, licenseStatus: async () => ENTERPRISE_SIGNED,
    } as never);
    registerOpenApiTokenRoutes(router, {
      resolveVerify: () => ENTERPRISE_SIGNED,
      connection,
      newTokenId: () => ids.next('OATKN'),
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
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    try {
      const token2 = await login(base, 'admin');
      const list = await call(base, 'GET', '/api/v1/integration/api/tokens', token2);
      expect(list.status).toBe(200);
      const item = (list.json as { items: { callerId: string; status: string }[] }).items[0]!;
      expect(item.callerId).toBe('bi-report-03');
      expect(item.status).toBe('revoked'); // 吊销状态跨重启保留
      const activeRow = connection.all<{ token_id: string }>(
        `SELECT token_id FROM open_api_token WHERE token_digest = ? AND status = 'active'`,
        [digestToken(plaintext)],
      );
      expect(activeRow.length).toBe(0);
    } finally {
      server.closeAllConnections?.();
      server.close();
      connection.close();
    }
  });
});

/* ───────────── 验证 7：机检 + 反向探针 ───────────── */

describe('docs/81 · 机检与反向探针', { timeout: 20_000 }, () => {
  function tokensWired(routeSrc: string, licenseRulesSrc: string, guardRulesSrc: string): boolean {
    const route = stripComments(routeSrc);
    const rules = stripComments(licenseRulesSrc);
    const guard = stripComments(guardRulesSrc);
    // ① licenseRules：POST/DELETE 两条 → open-api（GET 按只登记写路由口径不登记）
    // docs/82：DELETE 规则的 path 带 `{id}` 参数段（真实写法），原正则要求两条都**不带** `{id}`，
    // 与实现不符 → 恒不匹配。这里允许可选的 `/{id}` 后缀，数量要求仍为 2（未放宽）。
    const licenseHits =
      rules.match(/\{ path: '\/api\/v1\/integration\/api\/tokens(?:\/\{id\})?', method: '(?:POST|DELETE)', feature: 'open-api' \}/g) ?? [];
    if (licenseHits.length !== 2) return false;
    // ② handler 内 assertFeature 三处（GET/POST/DELETE 读写都过）
    if ((route.match(/await assertFeature\(deps, 'open-api'\);/g) ?? []).length !== 3) return false;
    // ③ roleGuard 三条 manage-integration
    const roleHits = guard.match(/\{ path: '\/api\/v1\/integration\/api\/tokens(?:\/\{id\})?', method: '(?:POST|DELETE|GET)', permission: 'manage-integration' \}/g) ?? [];
    if (roleHits.length !== 3) return false;
    // ④ 摘要与 key-portal hashToken 同式（SHA-256 hex），不另建第二套算法
    if (!route.includes("createHash('sha256').update(token, 'utf8').digest('hex')")) return false;
    return true;
  }

  it('⑦ 正向：licenseRules 两条 + handler assertFeature 三处 + roleGuard 三条 + 摘要同式', () => {
    expect(tokensWired(TOKENS_ROUTE_SRC, LICENSE_RULES_SRC, GUARD_RULES_SRC)).toBe(true);
    // 签发侧：KNOWN_FEATURES 必须含 open-api（企业版许可可签入；源码断言，跨仓不 import）
    // doc 86 · 开源子集：key-portal 对照断言剔除（不在 staging）
  });

  it('⑦ 反向探针①：handler 抹掉 assertFeature（二次判定被绕）→ 判红', () => {
    const corrupted = TOKENS_ROUTE_SRC.replaceAll("await assertFeature(deps, 'open-api');", 'void 0;');
    expect(corrupted).not.toBe(TOKENS_ROUTE_SRC);
    expect(tokensWired(corrupted, LICENSE_RULES_SRC, GUARD_RULES_SRC)).toBe(false);
  });

  it('⑦ 反向探针②：licenseRules 摘掉两条 open-api 规则（功能位表少登记）→ 判红', () => {
    const corrupted = LICENSE_RULES_SRC.replaceAll(
      /  \{ path: '\/api\/v1\/integration\/api\/tokens', method: '(?:POST|DELETE)', feature: 'open-api' \},?\n/g,
      '',
    );
    expect(corrupted).not.toBe(LICENSE_RULES_SRC);
    expect(tokensWired(TOKENS_ROUTE_SRC, corrupted, GUARD_RULES_SRC)).toBe(false);
  });

  it('⑦ 反向探针③：roleGuard 摘掉三条 manage-integration 规则（fail-closed 回 ROUTE_RULE_MISSING）→ 判红', () => {
    const corrupted = GUARD_RULES_SRC.replaceAll(
      /  \{ path: '\/api\/v1\/integration\/api\/tokens(?:\/\{id\})?', method: '(?:POST|DELETE|GET)', permission: 'manage-integration' \},?\n/g,
      '',
    );
    expect(corrupted).not.toBe(GUARD_RULES_SRC);
    expect(tokensWired(TOKENS_ROUTE_SRC, LICENSE_RULES_SRC, corrupted)).toBe(false);
  });
});

/**
 * docs/82 · 路径匹配器统一（`roleGuard` 与 `licenseGuard` 共用唯一一份 `matchPath`）。
 *
 * 修的是真根因：此前 `licenseGuard` 另有一份只支持「尾部 `*`」与「完全相等」的匹配器，
 * 导致 `licenseRules` 里带 `{id}` 参数段的规则对真实请求路径**永不命中** ——
 * 功能位中间件闸静默失效（悬空规则机检抓到的正是这个）。
 */
describe('docs/82 · 匹配器语义与两守卫一致性', { timeout: 20_000 }, () => {
  const TOKENS_RULE: LicenseRouteRule[] = [
    { path: '/api/v1/integration/api/tokens', method: 'POST', feature: 'open-api' },
    { path: '/api/v1/integration/api/tokens/{id}', method: 'DELETE', feature: 'open-api' },
  ];

  it('参数段规则命中真实 id 路径（此前永不命中）', () => {
    expect(
      matchLicenseRoute(TOKENS_RULE, 'DELETE', '/api/v1/integration/api/tokens/OATKN-3f040741a180bc972f2642c08b608c29')
        ?.feature,
    ).toBe('open-api');
  });

  it('参数段规则**不得**误命中无参数段或多段路径', () => {
    // 无参数段：只能被 POST 规则命中，DELETE 必须不命中（否则吊销闸会误挂到列表接口上）
    expect(matchLicenseRoute(TOKENS_RULE, 'DELETE', '/api/v1/integration/api/tokens')).toBeUndefined();
    // 多一段：`{id}` 只匹配单段
    expect(matchLicenseRoute(TOKENS_RULE, 'DELETE', '/api/v1/integration/api/tokens/A/B')).toBeUndefined();
    // 方法不同不得命中
    expect(matchLicenseRoute(TOKENS_RULE, 'GET', '/api/v1/integration/api/tokens/X')).toBeUndefined();
  });

  it('两守卫复用同一份匹配器：均 import ./pathMatch，且各自文件内不得再定义匹配函数', () => {
    const strip = (text: string): string =>
      text
        .split('\n')
        .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
        .join('\n');
    const role = strip(readFileSync(resolve(REPO, 'packages/server/src/middleware/roleGuard.ts'), 'utf8'));
    const lic = strip(readFileSync(resolve(REPO, 'packages/server/src/middleware/licenseGuard.ts'), 'utf8'));
    const shared = strip(readFileSync(resolve(REPO, 'packages/server/src/middleware/pathMatch.ts'), 'utf8'));

    // 唯一实现存在于共用模块，且只有一处定义
    expect((shared.match(/export function matchPath\(/g) ?? []).length).toBe(1);
    // 两个守卫都必须从 ./pathMatch 引入，而不是自己写
    expect(role).toContain("import { matchPath } from './pathMatch'");
    expect(lic).toContain("import { matchPath } from './pathMatch'");
    // 反向探针口径：任何一侧再出现本地匹配器定义即视为分叉
    expect(role).not.toMatch(/function matchPath\s*\(/);
    expect(lic).not.toMatch(/function match(Path|esPath)\s*\(/);
    expect(lic).not.toContain('matchesPath');
  });

  it('同一组样本路径下两守卫判定一致（参数段 / 通配 / 字面量 / 多段）', () => {
    const samples: readonly [string, string][] = [
      ['DELETE', '/api/v1/integration/api/tokens/OATKN-abc'],
      ['DELETE', '/api/v1/integration/api/tokens'],
      ['DELETE', '/api/v1/integration/api/tokens/a/b'],
      ['POST', '/api/v1/integration/api/tokens'],
      ['POST', '/api/v1/auth/login'],
      ['GET', '/api/v1/integration/api/tokens/X'],
    ];
    for (const [method, path] of samples) {
      // licenseGuard 用 matchLicenseRoute（同一 matchPath）；roleGuard 侧以规则表实盘语义比对：
      // 带 `{id}` 的规则只应命中单段路径
      const licenseHit = matchLicenseRoute(TOKENS_RULE, method, path);
      const expectHit =
        (method === 'DELETE' && /^\/api\/v1\/integration\/api\/tokens\/[^/]+$/.test(path)) ||
        (method === 'POST' && path === '/api/v1/integration/api/tokens');
      expect(licenseHit !== undefined, `${method} ${path} 命中性不符`).toBe(expectHit);
    }
  });

  it('真实 HTTP：未签 open-api 的许可下吊销（带真实 id 的参数路由）→ 403 FEATURE_NOT_ENTITLED', async () => {
    // 这条是「修复真的生效」的行为级证据：参数路由在中间件层确实被命中并拦截，
    // 而不是只让悬空规则机检变绿。
    const inst = await startInstance(PERSONAL_VERIFY);
    const token = await login(inst.base, 'admin');
    const r = await call(inst.base, 'DELETE', '/api/v1/integration/api/tokens/OATKN-0123456789abcdef', token);
    console.log('docs/82 未签许可打吊销 ->', JSON.stringify(r.json));
    expect(r.status).toBe(403);
    const err = (r.json?.error ?? {}) as { code?: string; details?: Record<string, unknown> };
    expect(err.code).toBe('FEATURE_NOT_ENTITLED');
    expect(err.details).toMatchObject({ feature: 'open-api', productLine: 'mrp' });
    // 不得退化成 404（说明中间件在路由处理前就拦住了）
    expect(err.code).not.toBe('NOT_FOUND');
    await inst.close();
  });
});
