/**
 * doc 52 · O7a 必须修 #1 —— 运算参数**传输契约**的真 HTTP 验收。
 *
 * 这一层要证的是纯文本对账证不到的那件事：
 * **按 `@mrp/api-client` 的类型构造字面量，经真客户端发出、经真路由解析、落到真 SQLite 的列上，值必须对得上。**
 * 改造前契约里写的是库列名 `horizon` / `planLevels`，而 `PUT /api/v1/runs/parameters`
 * 按领域 `RUN_PARAMETER_FIELDS`（`horizonWeeks` / `planLevel`）解析后**忽略多余键**，
 * 于是那种字面量能干净编译、拿到 200，却一个字段都没存进去 ——
 * 用户以为存了 8 周展望期，实际还是老值（本仓最难被发现的那类错：静默成功）。
 *
 * 四条用例：
 *  ① 客户端类型字面量 PUT → 200、响应回显、**逐列核落库值**、参数版本升版、审计留中文标签；
 *  ② GET 回读：响应里出现的是契约字段名，旧列名一个都不出现；
 *  ③ 反向探针（旧字段名形状）：`{ horizon, planLevels }` 打过去 → **200 但值一字不变、版本不升**，
 *     这条就是「改回旧类型必红」的运行期证据（没有它，②只是同义反复）；
 *  ④ 无写权限位（planner 无 `save-parameters`）→ 403，且库里没留下半条参数。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  SAMPLE_ORG_ID,
  SqliteConnection,
  createBusinessRepositories,
  runMigrations,
  seedSampleData,
} from '@mrp/data';
import {
  createApiClient,
  createRunsApi,
  setSessionToken,
  type RunParametersInput,
  type VerifyResult,
} from '@mrp/api-client';
import {
  buildRouter,
  createAuditTrail,
  createLicenseGuard,
  createRoleGuard,
  createServer,
  createSessionResolver,
  registerOrgRoutes,
  type ServerDeps,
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

const ENTERPRISE_VERIFY: VerifyResult = {
  status: 'active',
  edition: 'enterprise',
  entitlements: [
    { line: 'mrp', enabled: true, features: ['mcp', 'erp-adapter', 'open-api', 'plan-execution', 'ai-suggestion'] },
  ],
  limits: { orgLimit: 10, userLimit: 20, snapshotRetention: 12, instanceLimit: 5 },
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
} as VerifyResult;

interface Instance {
  base: string;
  database: SqliteConnection;
  close(): Promise<void>;
}

async function startInstance(): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'o7a-params-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);

  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW) };
  for (const [id, account, role] of [
    ['PC-APPR', 'pc-approver', 'approver'],
    ['PC-PLAN', 'pc-planner', 'planner'],
  ] as const) {
    accounts.saveUser(
      {
        userId: id,
        account,
        displayName: account,
        role,
        orgIds: [SAMPLE_ORG_ID],
        grantedPermissions: [],
        status: 'enabled',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
      },
      hashPassword('pw-0000', randomBytes(16).toString('hex')),
    );
  }

  const adapted = createAdapters(repos, connection);
  const audit = createAuditTrail(adapted, ids, clock);
  const router = buildRouter({
    ...adapted,
    resolveVerify: () => ENTERPRISE_VERIFY,
    ids,
    clock,
    orgTimeZone: (orgId: string) => repos.organization.findById(orgId)?.timezone ?? 'UTC',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => ENTERPRISE_VERIFY,
  } as unknown as ServerDeps);
  registerOrgRoutes(router, {
    listOrgs: () => repos.organization.list(),
    findOrg: (id) => repos.organization.findById(id),
    findOrgByCode: (code) => repos.organization.findByCode(code),
    saveOrg: (record) => repos.organization.save({ ...record, createdAt: FIXED_NOW, updatedAt: FIXED_NOW } as never),
    currentUser: () => accounts.currentUser(),
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
    switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
    grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId),
    newId: () => ids.next('ORG'),
    now: () => new Date(FIXED_NOW),
    verify: () => ENTERPRISE_VERIFY,
    audit,
  });

  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => ENTERPRISE_VERIFY,
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    database: connection,
    close: async () => {
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((done) => server.close(() => done())),
        new Promise<void>((done) => setTimeout(done, 2000)),
      ]);
      connection.close();
    },
  };
}

async function loginAs(base: string, account: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account, password: 'pw-0000' }),
  });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { token: string };
  // 客户端只认 `x-session` 头（docs/71），令牌是模块级状态 → 每条用例开头显式设定
  setSessionToken(json.token);
  return json.token;
}

/** `run_parameter` 的**库列**视角（按参数版本取，不靠排序猜）：契约字段名 → 列名映射由端口负责，
 *  这里按列核，不信响应自述 */
function paramRow(inst: Instance, parameterVersion: string): Record<string, unknown> {
  const row = inst.database.get<Record<string, unknown>>(
    `SELECT * FROM run_parameter WHERE organization_id = ? AND parameter_version = ?`,
    [SAMPLE_ORG_ID, parameterVersion],
  );
  expect(row, `库里找不到参数版本 ${parameterVersion}`).toBeDefined();
  return row!;
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('doc 52 · O7a：运算参数契约（真 HTTP + 真 SQLite + 真 api-client）', { timeout: 20_000 }, () => {
  let inst!: Instance;
  let runsApi!: ReturnType<typeof createRunsApi>;

  beforeAll(async () => {
    inst = await startInstance();
    runsApi = createRunsApi(createApiClient({ baseUrl: inst.base }));
  });

  it('① 客户端类型字面量 PUT → 200、逐列落库值正确、参数版本升版', async () => {
    await loginAs(inst.base, 'pc-approver');
    const before = await runsApi.getParameters(SAMPLE_ORG_ID);
    expect(typeof before.horizonWeeks).toBe('number');
    expect(typeof before.planLevel).toBe('string');
    const beforeVersion = before.parameterVersion;

    /** 关键：**按契约类型构造字面量**（不是把服务端响应原样发回去），这正是历史上没人走过的路 */
    const payload: RunParametersInput = {
      horizonWeeks: 26,
      planLevel: 'mps',
      lotSizingRule: 'min-order',
      substituteStrategy: 'when-short',
      includeScrap: false,
      calendarId: before.calendarId,
      offsetBackwardDays: 3,
      offsetForwardDays: 5,
      periodLotBasis: 'week',
    };
    const saved = await runsApi.saveParameters(SAMPLE_ORG_ID, payload);
    expect(saved.horizonWeeks).toBe(26);
    expect(saved.planLevel).toBe('mps');
    expect(saved.periodLotBasis).toBe('week');
    expect(saved.parameterVersion, '有实际变更必须升参数版本（6.4）').not.toBe(beforeVersion);

    const row = paramRow(inst, saved.parameterVersion);
    expect(Number(row.horizon), '展望期没落到 horizon 列').toBe(26);
    // 计划层级在库里仍是历史数值列：`mps` ⇒ 0（`adapters.ts:383` 的端口映射）
    expect(Number(row.plan_levels), '计划层级没落到 plan_levels 列').toBe(0);
    expect(String(row.lot_sizing_rule)).toBe('min-order');
    expect(String(row.substitute_strategy)).toBe('when-short');
    expect(Number(row.include_scrap)).toBe(0);
    expect(Number(row.offset_backward_days)).toBe(3);
    expect(Number(row.offset_forward_days)).toBe(5);
    expect(String(row.period_lot_basis)).toBe('week');
    // 6.4：有实际变更必须升参数版本（旧字段名那条用例正是要证明它**不**升）
    expect(String(row.parameter_version)).not.toBe(beforeVersion);

    // 审计留的是中文标签（`RUN_PARAMETER_LABELS` 那份），不是裸字段名
    const audit = inst.database.get<{ before_value: string; after_value: string }>(
      `SELECT before_value, after_value FROM audit_log WHERE object_type = '运算参数'
        ORDER BY operated_at DESC, audit_id DESC LIMIT 1`,
    );
    expect(audit, '参数变更应有审计').toBeDefined();
    expect(String(audit!.after_value), '审计 after 应是新版本号').toMatch(/^PV-/);
    expect(String(audit!.before_value), '审计 before 应逐项写中文标签与新值').toContain('展望期');
    expect(String(audit!.before_value)).toContain('计划层级');
    expect(String(audit!.before_value)).not.toMatch(/\bhorizon\b|\bplanLevels\b/);
  });

  it('② GET 回读：只有契约字段名，旧库列名一个都不出现', async () => {
    const token = await loginAs(inst.base, 'pc-approver');
    const raw = await fetch(`${inst.base}/api/v1/runs/parameters?orgId=${SAMPLE_ORG_ID}`, {
      headers: { 'x-session': token },
    });
    expect(raw.status).toBe(200);
    const json = (await raw.json()) as Record<string, unknown>;
    expect(Object.keys(json).sort()).toEqual(
      [
        'calendarId',
        'horizonWeeks',
        'includeScrap',
        'lotSizingRule',
        'offsetBackwardDays',
        'offsetForwardDays',
        'orgId',
        'parameterVersion',
        'periodLotBasis',
        'planLevel',
        'substituteStrategy',
      ].sort(),
    );
    for (const legacy of ['horizon', 'planLevels', 'plan_levels', 'horizon_weeks']) {
      expect(json, `响应里出现了库列名 ${legacy}`).not.toHaveProperty(legacy);
    }
    // 回读值与 ① 落库值一致（同一条事实，不分两套）
    expect(json.horizonWeeks).toBe(26);
    expect(json.planLevel).toBe('mps');
  });

  it('③ 反向探针：旧契约字段名打过去 = 200 但什么都没存（这就是必须修的原因）', async () => {
    const token = await loginAs(inst.base, 'pc-approver');
    const before = await runsApi.getParameters(SAMPLE_ORG_ID);
    const beforeRow = paramRow(inst, before.parameterVersion);
    const rowCount = () =>
      inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM run_parameter WHERE organization_id = ?`, [
        SAMPLE_ORG_ID,
      ])!.n;
    const rowsBefore = rowCount();
    // 故意复刻改造前的那份契约形状（`{ horizon, planLevels }`），走**裸 fetch** 绕开客户端类型挡箭牌
    const res = await fetch(`${inst.base}/api/v1/runs/parameters`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-session': token },
      body: JSON.stringify({ orgId: SAMPLE_ORG_ID, horizon: 99, planLevels: 1 }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(200);
    const echoed = JSON.parse(text) as Record<string, unknown>;
    /**
     * **静默忽略**（比报错更坏的一种）：状态 200、回显的还是旧值、没生成新版本、库里那行没动。
     * 改造前任何按旧契约构造字面量的调用方都会停在这个形状上——所以契约必须改名，
     * 而不是让屏侧靠强转去猜哪一套名字生效。
     */
    expect(echoed.horizonWeeks).toBe(before.horizonWeeks);
    expect(echoed.planLevel).toBe(before.planLevel);
    expect(echoed.parameterVersion).toBe(before.parameterVersion);
    expect(rowCount()).toBe(rowsBefore);
    const afterRow = paramRow(inst, String(echoed.parameterVersion));
    expect(Number(afterRow.horizon)).toBe(Number(beforeRow.horizon));
    expect(Number(afterRow.plan_levels)).toBe(Number(beforeRow.plan_levels));
    expect(Number(afterRow.horizon)).not.toBe(99);
  });

  it('④ 权限位：planner 无 save-parameters → 403 且库里没留半条参数', async () => {
    await loginAs(inst.base, 'pc-planner');
    const before = await runsApi.getParameters(SAMPLE_ORG_ID);
    const count = inst.database.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM run_parameter WHERE organization_id = ?`,
      [SAMPLE_ORG_ID],
    )!;
    await expect(runsApi.saveParameters(SAMPLE_ORG_ID, { horizonWeeks: 4 })).rejects.toMatchObject({ status: 403 });
    expect(inst.database.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM run_parameter WHERE organization_id = ?`,
      [SAMPLE_ORG_ID],
    )!.n).toBe(count.n);
    // 拒绝不留半成品：那行的列值仍等于契约回读值（契约字段 ↔ 库列同一个数）
    expect(Number(paramRow(inst, before.parameterVersion).horizon)).toBe(before.horizonWeeks);
  });
});
