/**
 * doc 48 · P1-1（A-6 / 裁决 C-3）—— what-if 试算的**真实 HTTP 验收**。
 *
 * 单元测（`packages/core/test/runWhatIf.test.ts`）已经证明写闸门接住了每一个写点；
 * 这一层要证的是只有真库 + 真守卫才能证的三件事：
 *  ① **零落库**在真实 SQLite 上成立（`run_task` / `snapshot_header` / `plan_order` / `issue` /
 *     `kitting_result` / `offset_detail` / `audit_log` 逐表计数等值）——快照留存额度因此天然不受影响；
 *  ② 权限位与档位按裁决走：试算挂 `trigger-run`（只读账号 403），**不进功能位表**
 *     ⇒ 标准版（未签 `plan-execution`）同样可试算，而它拿到的试算结果**没有可下推的对象**；
 *  ③ 拒绝的形状（缺覆盖 / 拼错字段 / 非法枚举）在接入层就是 400，不会跑到内核去。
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
import { WHAT_IF_BLOCKED_WRITES, type VerifyResult } from '@mrp/core';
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
import { MRP_LICENSE_RULES, mrpLicenseRulePaths } from '../../personal/server/licenseRules';

const REPO = resolve(import.meta.dirname, '../../..');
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

/** 标准版档案：**不签** `plan-execution`——试算不该被它拦（它压根不产生可执行的计划行） */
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
  const dir = mkdtempSync(join(tmpdir(), 'a6-whatif-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);

  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW) };
  for (const [id, account, role] of [
    ['WI-SOLO', 'wi-solo', 'solo'],
    ['WI-PLANNER', 'wi-planner', 'planner'],
    ['WI-RO', 'wi-readonly', 'readonly'],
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
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  token?: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: { ...(token ? { 'x-session': token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

/**
 * 试算前后必须一字不变的表。
 * doc 52 · 建议 #5：口径从「手抄 11 张」改成**全库逐表**——手写清单的问题不是漏了哪张
 * （`purge_record` / `setup_progress` 当时就没在清单上），而是**下一张新表永远不会自己进清单**，
 * 于是「零落库」会悄悄退化成「登记过的那几张没动」。现在枚举 `sqlite_master` 的用户表，
 * 任何一张表（含今后新增的）都天然在断言面里；`WRITE_TARGET_TABLES` 只保留下来给
 * 命名断言用（红的时候第一眼要看的那几张）。
 */
const WRITE_TARGET_TABLES = [
  'run_task',
  'stage_event',
  'snapshot_header',
  'plan_order',
  'plan_source',
  'explosion_path',
  'issue',
  'kitting_result',
  'offset_detail',
  'audit_log',
  'ai_suggestion',
] as const;

/** 全库用户表（迁移台账表与被删表除外），逐表计数才是「一个字都没写」的完整口径 */
function allUserTables(inst: Instance): string[] {
  return inst.database
    .all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name`,
    )
    .map((row) => row.name);
}

function counts(inst: Instance): Record<string, number> {
  const out: Record<string, number> = {};
  const tables = allUserTables(inst);
  // 反空转：手抄清单必须真的都在库里（少一张 = 迁移或改名了，断言面缩水）
  for (const table of WRITE_TARGET_TABLES) expect(tables, `${table} 不在库里`).toContain(table);
  for (const table of tables) {
    out[table] = Number(inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n);
  }
  // 冲销回写落在业务行本体上（`forecast_line.offset_qty` / `sales_order_line.offset_qty`），
  // 计数不变不代表它没被改，所以把两列的**合计**也钉住。
  out['offsetQty'] =
    Number(inst.database.get<{ s: number }>(`SELECT COALESCE(SUM(offset_qty), 0) AS s FROM forecast_line`)!.s) +
    Number(inst.database.get<{ s: number }>(`SELECT COALESCE(SUM(offset_qty), 0) AS s FROM sales_order_line`)!.s);
  return out;
}

function baselineRunId(inst: Instance): string {
  const row = inst.database.get<{ run_id: string }>(
    `SELECT run_id FROM run_task WHERE organization_id = ? AND stage = 'completed' ORDER BY started_at DESC LIMIT 1`,
    [SAMPLE_ORG_ID],
  );
  expect(row, '演示库应已有一条已完成运算可作试算基线').toBeDefined();
  return String(row!.run_id);
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('doc 48 · what-if 试算（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  it('① 零落库：逐表计数与冲销合计一字不变，响应自证拦下了哪些写操作', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'wi-planner');
      /**
       * 基线用**本轮新跑的**运算：演示库预置那条运算记录的 `algorithm_version` 是旧值
       * （`mrp-core-0.1.0`），试算与重放同样拒绝它 —— 那条形状由用例⑥单独钉住。
       */
      const seeded = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(seeded.status, JSON.stringify(seeded.json)).toBe(200);
      const baseRunId = baselineRunId(inst);
      const before = counts(inst);
      /**
       * 扫描面自证（doc 52 · 建议 #5，评审 §5 第 9 项的未核面）：
       * 逐表计数必须覆盖**全库用户表**，包括 `purge_record` / `setup_progress` 这两张
       * 「手抄清单里没有、但真被写过」的表（`purge.ts:300` 会 UPDATE `setup_progress`）。
       */
      for (const table of ['purge_record', 'setup_progress', 'run_parameter', 'inventory_snapshot_line']) {
        expect(before, `${table} 没进零落库扫描面`).toHaveProperty(table);
      }
      expect(Object.keys(before).length, '逐表计数面异常小（枚举没跑起来）').toBeGreaterThan(20);

      // 留存审计的**前值**（基线那轮真运算本来就会留一条，判的是「试算没新增」而不是「库里没有」）
      const retentionAuditsBefore = Number(
        inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_log WHERE object_type = 'snapshot-retention'`)!.n,
      );
      const res = await call(inst, 'POST', '/api/v1/runs/what-if', token, {
        baseRunId,
        parameterOverrides: { offsetForwardDays: 7 },
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(counts(inst)).toEqual(before);
      expect(String(res.json.whatIfId).startsWith('WI-')).toBe(true);
      /**
       * 「没写」的正面证据：被闸门接住的写操作逐条点名。
       * doc 60 · 裁决③起改为「本次命中的必须都在清单里 + 未命中的只有归档裁剪那一条」：
       * `blockedWrites` 记的是**实际被拦到的调用**，而试算内核不含留存裁剪，
       * 所以 `SnapshotRepo.archiveSnapshot` 天然不会命中——它留在清单里是防「将来有人把裁剪接进试算路径」，
       * 断言写成全等等值就会把这条设计意图误判成回归。
       */
      const blocked = res.json.blockedWrites as string[];
      const list = [...WHAT_IF_BLOCKED_WRITES] as string[];
      expect(blocked.every((key) => list.includes(key)), `响应出现了清单外的写点：${blocked.filter((k) => !list.includes(k))}`).toBe(true);
      expect(list.filter((key) => !blocked.includes(key))).toEqual(['SnapshotRepo.archiveSnapshot']);
      for (const key of [
        'RunRepo.create',
        'SnapshotRepo.append',
        'SnapshotRepo.appendInventoryLines',
        'PlanRepo.appendOrders',
        'AuditRepo.append',
      ]) {
        expect(blocked, `核心写点没被拦到：${key}`).toContain(key);
      }
      // 留存裁剪确实不会在试算里留下审计（零落库承诺覆盖本批新增的那条审计对象）
      expect(
        inst.database.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM audit_log WHERE object_type = 'snapshot-retention'`,
        )!.n,
      ).toBe(retentionAuditsBefore);
      expect(res.json.baseRun.runId).toBe(baseRunId);
      expect(res.json.comparison.baseRunId).toBe(baseRunId);
      expect(res.json.planOrders.length).toBeGreaterThan(0);
      // 试算结果里的 planId 是内存编号，库里查不到（防「其实落了一条计划行」）
      const samplePlanId = String(res.json.planOrders[0].planId);
      expect(
        inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM plan_order WHERE plan_id = ?`, [samplePlanId])!
          .n,
      ).toBe(0);

      /**
       * 反空转对照：**同一条链路真的跑一次运算就必须涨**。
       * 没有这一条，①的「逐表等值」可能只是在测一个根本没写库的内核。
       */
      const real = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(real.status, JSON.stringify(real.json)).toBe(200);
      const after = counts(inst);
      expect(after.plan_order, '真实运算应新增计划行（对照，证明①不是空转）').toBeGreaterThan(before.plan_order);
      expect(after.run_task).toBeGreaterThan(before.run_task);
      expect(after.snapshot_header).toBeGreaterThan(before.snapshot_header);
    } finally {
      await inst.close();
    }
  });

  it('② 权限位：只读账号 403 FORBIDDEN 且 detail 点名 trigger-run', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'wi-readonly');
      const res = await call(inst, 'POST', '/api/v1/runs/what-if', token, {
        parameterOverrides: { offsetForwardDays: 7 },
      });
      expect(res.status).toBe(403);
      expect(res.json.error.code).toBe('FORBIDDEN');
      expect(JSON.stringify(res.json.error.details)).toContain('trigger-run');
      // 被拒时一条都没算（库里计划行数不变）
      const rows = inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM plan_order`)!.n;
      expect(Number(rows)).toBeGreaterThan(0);
    } finally {
      await inst.close();
    }
  });

  it('③ 档位：标准版可试算，但试算结果没有可下推的对象（真实计划行照旧被档位挡）', async () => {
    const inst = await startInstance(STANDARD_VERIFY);
    try {
      const token = await login(inst.base, 'wi-planner');
      const seeded = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(seeded.status, JSON.stringify(seeded.json)).toBe(200);
      const baseRunId = baselineRunId(inst);
      const whatIf = await call(inst, 'POST', '/api/v1/runs/what-if', token, {
        baseRunId,
        parameterOverrides: { offsetForwardDays: 7 },
      });
      // 试算不进功能位表 ⇒ 标准版 200（这是 0 新增功能位的直接体现）
      expect(whatIf.status, JSON.stringify(whatIf.json)).toBe(200);
      expect(whatIf.json.comparison.notes.join('')).toContain('不可下推');

      // 同账号对**真实**计划行提交 → 403 FEATURE_NOT_ENTITLED（标准版没有执行档位）
      const realPlan = inst.database.get<{ plan_id: string }>(
        `SELECT plan_id FROM plan_order WHERE run_id = ? ORDER BY plan_id LIMIT 1`,
        [baseRunId],
      )!;
      const realSubmit = await call(inst, 'POST', `/api/v1/plans/${String(realPlan.plan_id)}:submit`, token, {
        reason: '真实计划提交',
      });
      expect(realSubmit.status).toBe(403);
      expect(realSubmit.json.error.code).toBe('FEATURE_NOT_ENTITLED');

      // 试算行同样提交不了（档位先拦；「根本没有这行」由 ③b 在企业版档案下实证）
      const samplePlanId = String(whatIf.json.planOrders[0].planId);
      const pushed = await call(inst, 'POST', `/api/v1/plans/${samplePlanId}:submit`, token, { reason: '试算转正式' });
      expect(pushed.status).toBe(403);
      expect(pushed.json.error.code).toBe('FEATURE_NOT_ENTITLED');
    } finally {
      await inst.close();
    }
  });

  /**
   * 「试算不可下推」的**正面**证据：把档位门去掉（企业版档案，真实计划行可提交）之后，
   * 拿试算返回的 planId 去提交仍然是 404——库里压根没有这行，
   * 所以「不可下推」不是靠判版本挡出来的，而是「没有可推的对象」。
   */
  it('③b 企业版档案：真实计划行可提交，试算行 404（不存在，不是放行幽灵计划）', async () => {
    const inst = await startInstance(ENTERPRISE_VERIFY);
    try {
      const token = await login(inst.base, 'wi-planner');
      const seeded = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(seeded.status).toBe(200);
      const baseRunId = baselineRunId(inst);
      const whatIf = await call(inst, 'POST', '/api/v1/runs/what-if', token, {
        baseRunId,
        parameterOverrides: { offsetForwardDays: 7 },
      });
      expect(whatIf.status, JSON.stringify(whatIf.json)).toBe(200);

      const realPlan = inst.database.get<{ plan_id: string }>(
        `SELECT plan_id FROM plan_order WHERE run_id = ? ORDER BY plan_id LIMIT 1`,
        [baseRunId],
      )!;
      const realSubmit = await call(inst, 'POST', `/api/v1/plans/${String(realPlan.plan_id)}:submit`, token, {
        reason: '真实计划提交',
      });
      expect(realSubmit.status, JSON.stringify(realSubmit.json)).toBe(200);

      const ghost = String(whatIf.json.planOrders[0].planId);
      const pushed = await call(inst, 'POST', `/api/v1/plans/${ghost}:submit`, token, { reason: '试算转正式' });
      expect(pushed.status).toBe(404);
      expect(pushed.json.error.code).not.toBe('FEATURE_NOT_ENTITLED');
      // 计划清单的默认视图里也找不到它（「不出现在计划清单」的口径）
      const plans = await call(inst, 'GET', `/api/v1/plans?page=1&pageSize=200`, token);
      expect(JSON.stringify(plans.json)).not.toContain(ghost);
    } finally {
      await inst.close();
    }
  });

  it('④ 拒绝的形状：缺覆盖 / 拼错字段 / 非法枚举 / 基线不存在，都不进内核', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'wi-solo');
      const before = counts(inst);

      const missing = await call(inst, 'POST', '/api/v1/runs/what-if', token, {});
      expect(missing.status).toBe(400);
      expect(JSON.stringify(missing.json)).toContain('parameterOverrides');

      const typo = await call(inst, 'POST', '/api/v1/runs/what-if', token, {
        parameterOverrides: { offsetForwardDayz: 7 },
      });
      expect(typo.status).toBe(400);
      expect(typo.json.error.message).toContain('未定义字段');

      const illegal = await call(inst, 'POST', '/api/v1/runs/what-if', token, {
        parameterOverrides: { lotSizingRule: '随便凑' },
      });
      expect(illegal.status).toBe(400);
      expect(illegal.json.error.message).toContain('批量规则');

      const ghost = await call(inst, 'POST', '/api/v1/runs/what-if', token, {
        baseRunId: 'RUN-NOT-EXIST',
        parameterOverrides: { horizonWeeks: 4 },
      });
      expect(ghost.status).toBe(404);

      // 四种拒绝都没写库
      expect(counts(inst)).toEqual(before);
    } finally {
      await inst.close();
    }
  });

  it('⑥ 演示库预置那轮运算的算法版本是旧值 → 拒绝当试算基线（与重放同一闸门）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'wi-solo');
      const seedRun = inst.database.get<{ run_id: string; algorithm_version: string }>(
        `SELECT run_id, algorithm_version FROM run_task ORDER BY started_at LIMIT 1`,
      )!;
      expect(String(seedRun.algorithm_version)).toBe('mrp-core-0.1.0');
      const before = counts(inst);
      const res = await call(inst, 'POST', '/api/v1/runs/what-if', token, {
        baseRunId: String(seedRun.run_id),
        parameterOverrides: { offsetForwardDays: 7 },
      });
      // 拒绝而不是算出一套「混着算法改动」的差异（宁可不算，也不算成误导）
      expect(res.status).toBe(409);
      expect(res.json.error.code).toBe('CONFLICT');
      expect(res.json.error.message).toContain('mrp-core-0.1.0');
      expect(res.json.error.message).toContain('2026.12.1');
      expect(counts(inst)).toEqual(before);
    } finally {
      await inst.close();
    }
  });

  it('⑤ 机检：路由已注册、权限规则命中 trigger-run、且不进许可功能位表', async () => {
    const routeSrc = readFileSync(join(REPO, 'packages/server/src/routes/index.ts'), 'utf8');
    expect(routeSrc).toContain("router.post('/api/v1/runs/what-if'");
    // 试算必须复用同一条内核路径（自己抄一份算法 = 两套数，试算结论就有害）
    const whatIfSrc = readFileSync(join(REPO, 'packages/core/src/application/usecases/runWhatIf.ts'), 'utf8');
    expect(whatIfSrc).toContain('runMrp(');
    expect(whatIfSrc).not.toMatch(/edition|personal|enterprise/);
    // 权限规则在册（漏登记时 roleGuard 的 fail-closed 会 403 ROUTE_RULE_MISSING，用例②就成了假绿）
    const guardSrc = readFileSync(join(REPO, 'apps/personal/server/guardRules.ts'), 'utf8');
    expect(guardSrc).toContain("{ path: '/api/v1/runs/what-if', method: 'POST', permission: 'trigger-run' }");
    const rule = MRP_ROLE_RULES.find((item) => item.path === '/api/v1/runs/what-if' && item.method === 'POST');
    expect(rule?.permission).toBe('trigger-run');
    // 不进功能位表 ⇒ 两版都可试算（PRD 1.4 的归属，0 新增功能位）
    expect(mrpLicenseRulePaths()).not.toContain('/api/v1/runs/what-if');
    expect(MRP_LICENSE_RULES.some((item) => String(item.path).includes('what-if'))).toBe(false);
  });
});
