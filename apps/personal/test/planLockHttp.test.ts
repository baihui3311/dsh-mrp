/**
 * doc 41 · A-5 —— 建议锁定的**真实 HTTP 验收**（临时库 + `listen(0)`，不启停服务）
 * 与例外视图导出（doc 40 §8② 的折入项）。
 *
 * 这一层要证明的是单元测证不到的四件事：
 *  ① `:lock` / `:unlock` 两条路由真的挂上、权限规则真的命中（fail-closed 守卫漏登记就是 403）；
 *  ② **两版都可锁定**（裁决 C-1）：标准版档案（未签 `plan-execution`）锁定 200，
 *     而**同一账号**的 `:void` 仍 403 `FEATURE_NOT_ENTITLED`——
 *     这一对同时是「没给标准版开执行后门」的反向探针；
 *  ③ 锁定不改状态、不递增版本，且只写审计一条（`plan-lock`）；
 *  ④ 例外导出视图与工作台端点**同源同条数**（同一装配函数，不存在两套判定）。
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
  seedSampleData,
} from '@mrp/data';
import { PLAN_EXECUTION_GATED_ACTIONS, type VerifyResult } from '@mrp/core';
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

const REPO = resolve(import.meta.dirname, '../..');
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

/** 标准版档案：**不签** `plan-execution`（锁定不该被它拦，执行类动作必须被它拦） */
const STANDARD_VERIFY: VerifyResult = {
  ...ENTERPRISE_VERIFY,
  edition: 'personal',
  entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
} as VerifyResult;

interface Instance {
  base: string;
  database: SqliteConnection;
  close(): Promise<void>;
}

async function startInstance(verify: VerifyResult = ENTERPRISE_VERIFY): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'a5-lock-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);

  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW) };
  for (const [id, account, role] of [
    ['USR-A5-SOLO', 'a5-solo', 'solo'],
    ['USR-A5-PLANNER', 'a5-planner', 'planner'],
    ['USR-A5-RO', 'a5-readonly', 'readonly'],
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
    resolveVerify: () => verify,
    ids,
    clock,
    orgTimeZone: (orgId: string) => repos.organization.findById(orgId)?.timezone ?? 'UTC',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => verify,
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
    verify: () => verify,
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
    resolveVerify: () => verify,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    database: connection,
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
  inst: Instance,
  method: 'GET' | 'POST',
  path: string,
  token?: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: any; raw: string }> {
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: { ...(token ? { 'x-session': token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  return { status: res.status, json: raw === '' ? null : JSON.parse(raw), raw };
}

function firstRunId(inst: Instance): string {
  return String(
    inst.database.get<{ run_id: string }>(
      `SELECT run_id FROM run_task WHERE organization_id = ? AND stage = 'completed' ORDER BY started_at DESC LIMIT 1`,
      [SAMPLE_ORG_ID],
    )!.run_id,
  );
}

function firstPlanId(inst: Instance, runId: string): { planId: string; status: string; version: number } {
  const row = inst.database.get<{ plan_id: string; status: string; version: number }>(
    `SELECT plan_id, status, version FROM plan_order WHERE run_id = ? ORDER BY plan_id LIMIT 1`,
    [runId],
  )!;
  return { planId: String(row.plan_id), status: String(row.status), version: Number(row.version) };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('doc 41 · A-5 锁定写通道（真实 HTTP）', { timeout: 20_000 }, () => {
  it('① 标准版（未签 plan-execution）：锁定 200 且落库；执行类动作仍被档位挡、处置类不再挡', async () => {
    const inst = await startInstance(STANDARD_VERIFY);
    try {
      const token = await login(inst.base, 'a5-solo');
      const runId = firstRunId(inst);
      const { planId, status, version } = firstPlanId(inst, runId);

      const locked = await call(inst, 'POST', `/api/v1/plans/${planId}:lock`, token, { reason: '本周手工调过' });
      expect(locked.status).toBe(200);
      expect(locked.json.locked).toBe(true);
      // 锁定不是状态迁移：状态与版本原样不动
      expect(locked.json.order.status).toBe(status);
      expect(locked.json.order.version).toBe(version);

      const row = inst.database.get<{ locked: number }>(`SELECT locked FROM plan_order WHERE plan_id = ?`, [planId])!;
      expect(Number(row.locked)).toBe(1);
      const audits = inst.database.all<Record<string, unknown>>(
        `SELECT object_type FROM audit_log WHERE object_type = 'plan-lock' AND object_id = ?`,
        [planId],
      );
      expect(audits).toHaveLength(1);

      /*
       * 反向探针（doc 41 原口径 + doc 42 订正）：**锁定没有给标准版开执行的后门**——
       * 提交确认属执行闭环，标准版仍 `403 FEATURE_NOT_ENTITLED`。
       */
      const denied = await call(inst, 'POST', `/api/v1/plans/${planId}:submit`, token, {});
      expect(denied.status).toBe(403);
      expect(denied.json.error.code).toBe('FEATURE_NOT_ENTITLED');
      const untouched = inst.database.get<{ status: string; version: number }>(
        `SELECT status, version FROM plan_order WHERE plan_id = ?`,
        [planId],
      )!;
      expect(String(untouched.status)).toBe(status);
      expect(Number(untouched.version)).toBe(version);
      // doc 42 · O4b「处置 ≠ 执行」：**同一行的作废现在标准版可做**（锁定态不受影响，仍留痕）
      const voided = await call(inst, 'POST', `/api/v1/plans/${planId}:void`, token, { reason: '处置不再受档位门禁' });
      expect(voided.status).toBe(200);
      expect(Number(voided.json.order?.voided ?? 1)).toBe(1);
      expect(
        inst.database.get<{ locked: number }>(`SELECT locked FROM plan_order WHERE plan_id = ?`, [planId])!.locked,
      ).toBe(1);
    } finally {
      await inst.close();
    }
  });

  it('② 解锁写 plan-unlock；重复锁定不假装产生变化（warnings 说得出）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a5-planner');
      const runId = firstRunId(inst);
      const { planId } = firstPlanId(inst, runId);

      const first = await call(inst, 'POST', `/api/v1/plans/${planId}:lock`, token, { reason: '锁一下' });
      expect(first.status).toBe(200);
      expect(first.json.warnings ?? []).toEqual([]);

      const again = await call(inst, 'POST', `/api/v1/plans/${planId}:lock`, token, {});
      expect(again.status).toBe(200);
      expect(again.json.warnings.join('')).toContain('原本就已锁定');

      const unlocked = await call(inst, 'POST', `/api/v1/plans/${planId}:unlock`, token, { reason: '接受新值' });
      expect(unlocked.json.locked).toBe(false);
      const kinds = inst.database
        // MF-A 同类修（报告 63 §4）：断言的是「锁→锁→解」的**发生序** ⇒ 显式按插入序（rowid）取，
        // 不依赖 SQLite 默认扫描序，也不按随机 audit_id 排（那会把用例本身变成概率红）
        .all<Record<string, unknown>>(`SELECT object_type FROM audit_log WHERE object_id = ? ORDER BY rowid`, [planId])
        .map((r) => String(r.object_type));
      expect(kinds).toEqual(['plan-lock', 'plan-lock', 'plan-unlock']);
    } finally {
      await inst.close();
    }
  });

  it('③ 只读账号锁定 403（权限位 trigger-run），只读许可同样拦写', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a5-readonly');
      const runId = firstRunId(inst);
      const { planId } = firstPlanId(inst, runId);
      const denied = await call(inst, 'POST', `/api/v1/plans/${planId}:lock`, token, { reason: '越权尝试' });
      expect(denied.status).toBe(403);
      const row = inst.database.get<{ locked: number }>(`SELECT locked FROM plan_order WHERE plan_id = ?`, [planId])!;
      expect(Number(row.locked)).toBe(0);
    } finally {
      await inst.close();
    }
  });

  it('④ 读通道带上锁定标记：计划清单可见、例外队列在未锁定时没有 EX-09', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a5-solo');
      const runId = firstRunId(inst);
      const { planId } = firstPlanId(inst, runId);

      const before = await call(inst, 'GET', `/api/v1/runs/${runId}/plans?page=1&pageSize=50`, token);
      expect(before.status).toBe(200);
      expect(before.json.items.every((item: { locked: boolean }) => item.locked === false)).toBe(true);

      await call(inst, 'POST', `/api/v1/plans/${planId}:lock`, token, { reason: '锁定一条' });
      const after = await call(inst, 'GET', `/api/v1/runs/${runId}/plans?page=1&pageSize=50`, token);
      expect(after.json.items.filter((item: { planId: string; locked: boolean }) => item.planId === planId)[0].locked).toBe(
        true,
      );

      const exceptions = await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, token);
      expect(exceptions.status).toBe(200);
      // 锁定本身不是冲突：只有「锁定 + 重算结果不一致」才产 EX-09（本库无第二次运算，必然 0 条）
      expect(exceptions.json.counts['EX-09']).toBe(0);
      expect(exceptions.json.rows.some((row: { code: string }) => row.code === 'EX-09')).toBe(false);
      // 九码仍齐全、EX-09 不再是保留位（A-5 已激活）
      expect(exceptions.json.reservedCodes).toEqual([]);
      expect(exceptions.json.codeTable.find((d: { code: string }) => d.code === 'EX-09').active).toBe(true);
    } finally {
      await inst.close();
    }
  });

  it('⑤ 折入②：例外视图导出与工作台端点同源同条数（三语表头齐备）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a5-solo');
      const runId = firstRunId(inst);
      const endpoint = await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, token);
      expect(endpoint.status).toBe(200);

      for (const locale of ['zh-CN', 'zh-TW', 'en-US'] as const) {
        const res = await call(
          inst,
          'GET',
          `/api/v1/export/view?view=exceptions&runId=${runId}&locale=${locale}&format=xlsx`,
          token,
        );
        expect(res.status, res.raw.slice(0, 200)).toBe(200);
        expect(res.json.fileName).toContain('exceptions');
        // 工作表名与屏上页签同名，便于对表
        expect(res.json.sheetName).toBe('例外工作台');
        // 三语表头齐备且互不相同（共用片段的表头口径在导出侧同样生效）
        expect(res.json.columns.length).toBeGreaterThan(0);
        expect(res.json.columns.every((header: string) => header.trim() !== '')).toBe(true);
        // 导出行数 == 端点行数（同一份装配函数，不存在两套判定）
        expect(res.json.rowCount).toBe(endpoint.json.rows.length);
        expect(res.json.contentBase64.length).toBeGreaterThan(100);
      }
    } finally {
      await inst.close();
    }
  });

  it('⑥ 机检 + 反向探针：两条写规则登记在案，且**没有**被登记进功能位表', () => {
    const guard = readFileSync(join(REPO, 'personal/server/guardRules.ts'), 'utf8');
    expect(guard).toContain("{ path: '/api/v1/plans/*:lock', method: 'POST', permission: 'trigger-run' }");
    expect(guard).toContain("{ path: '/api/v1/plans/*:unlock', method: 'POST', permission: 'trigger-run' }");

    // 反向探针：锁定路由若被误登记进 `MRP_LICENSE_RULES`，标准版就锁不了（违反裁决 C-1）。
    // ⚠️ 判定用**运行期规则表**而不是源码文本：licenseRules 的注释里会出现 `:lock` / `:unlock`
    //    字样（说明为什么不登记），文本匹配会假绿。
    const gatedPaths = MRP_LICENSE_RULES.filter((rule) => rule.path.startsWith('/api/v1/plans/')).map((rule) => rule.path);
    expect(gatedPaths.some((path) => path.includes(':lock')), '锁定被门禁 = 标准版锁不了').toBe(false);
    expect(gatedPaths.some((path) => path.includes(':unlock')), '解锁被门禁 = 标准版解不了锁').toBe(false);
    /**
     * doc 42 · O4b：功能位表里的计划动作**恰好等于** core 状态机标注的执行五条
     * （`approve` 的路由后缀是 `confirm`）。写死名单会漂，这里与唯一来源对账。
     */
    const ROUTE_SUFFIX: Readonly<Record<string, string>> = { approve: 'confirm' };
    const EXPECTED = PLAN_EXECUTION_GATED_ACTIONS.map(
      (action) => `/api/v1/plans/{planId}:${ROUTE_SUFFIX[action] ?? action}`,
    );
    expect(gatedPaths, '功能位表的计划动作与状态机 executionGated 不一致').toEqual(EXPECTED);
  });

  /* ───────────── doc 44 · O5 必须修 #2：锁定不生效要说得出（真实 HTTP + 真再跑一轮） ───────────── */

  it('⑦ 锁一条已作废的行：200 且留痕，但 warnings 点名不生效；再跑一轮既不继承也不产 EX-09', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a5-solo');
      const runId = firstRunId(inst);
      const { planId } = firstPlanId(inst, runId);
      const materialId = String(
        inst.database.get<{ material_id: string }>(`SELECT material_id FROM plan_order WHERE plan_id = ?`, [planId])!
          .material_id,
      );

      // 先作废（doc 42 后标准版也能做，这里用企业版实例避免掺入档位变量）
      const voided = await call(inst, 'POST', `/api/v1/plans/${planId}:void`, token, { reason: '重复下单' });
      expect(voided.status).toBe(200);

      const locked = await call(inst, 'POST', `/api/v1/plans/${planId}:lock`, token, { reason: '锁一条作废行' });
      expect(locked.status).toBe(200);
      expect(locked.json.locked).toBe(true);
      console.log('⑦ 锁作废行 warnings ->', JSON.stringify(locked.json.warnings));
      expect(String(locked.json.warnings.join(''))).toContain('已作废');
      expect(String(locked.json.warnings.join(''))).toContain('不会约束下一轮运算');
      // 动作照旧落库 + 留痕（不擅自拒）
      expect(Number(inst.database.get<{ locked: number }>(`SELECT locked FROM plan_order WHERE plan_id = ?`, [planId])!.locked)).toBe(1);
      expect(
        inst.database.all<Record<string, unknown>>(`SELECT 1 FROM audit_log WHERE object_type = 'plan-lock' AND object_id = ?`, [planId]),
      ).toHaveLength(1);

      // 再跑一轮：作废行不进基准 → 新轮该物料**不带**锁定标记，也没有 EX-09（此前是静默失效）
      const nextRun = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(nextRun.status).toBe(200);
      const newRunId = String(nextRun.json.runId ?? nextRun.json.run?.runId);
      expect(newRunId).toBeTruthy();
      const plans = await call(inst, 'GET', `/api/v1/runs/${newRunId}/plans?page=1&pageSize=50`, token);
      expect(plans.status).toBe(200);
      const successor = (plans.json.items as { materialId: string; locked?: boolean }[]).find(
        (item) => item.materialId === materialId,
      );
      expect(successor, '新一轮应有同物料计划行').toBeDefined();
      expect(successor!.locked, '作废行不作锁定基准 → 新轮不该继承锁定').toBe(false);
      const exceptions = await call(inst, 'GET', `/api/v1/runs/${newRunId}/exceptions`, token);
      expect(exceptions.json.rows.filter((row: { materialId: string; code: string }) => row.materialId === materialId && row.code === 'EX-09')).toEqual([]);
    } finally {
      await inst.close();
    }
  });

  it('⑧ 正面对照：锁最近一轮的活行不告警，再跑一轮锁定确实被继承（说明 ⑦ 的告警不是狼来了）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a5-solo');
      const runId = firstRunId(inst);
      const { planId } = firstPlanId(inst, runId);
      const materialId = String(
        inst.database.get<{ material_id: string }>(`SELECT material_id FROM plan_order WHERE plan_id = ?`, [planId])!
          .material_id,
      );

      const locked = await call(inst, 'POST', `/api/v1/plans/${planId}:lock`, token, { reason: '这轮的值要留住' });
      expect(locked.status).toBe(200);
      console.log('⑧ 锁活行 warnings ->', JSON.stringify(locked.json.warnings));
      expect(locked.json.warnings ?? [], '合法锁定不该有不生效告警').toEqual([]);

      const nextRun = await call(inst, 'POST', '/api/v1/runs', token, {});
      const newRunId = String(nextRun.json.runId ?? nextRun.json.run?.runId);
      const plans = await call(inst, 'GET', `/api/v1/runs/${newRunId}/plans?page=1&pageSize=50`, token);
      const successor = (plans.json.items as { materialId: string; locked?: boolean; roundingBasis?: string }[]).find(
        (item) => item.materialId === materialId,
      );
      expect(successor!.locked, '活锁定行是基准 → 新轮该物料应带上继承来的标记').toBe(true);
      // 继承说明串写进既有的取整依据列（不新增列，PRD 5.7.1 口径）
      expect(String(successor!.roundingBasis ?? '')).toContain('锁定保留');
    } finally {
      await inst.close();
    }
  });
});
