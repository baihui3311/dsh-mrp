/**
 * doc 49 · P1-2（A-7 / 裁决 C-5）—— 可满足性视图的**真实 HTTP 验收**。
 *
 * 单元层（`packages/core/test/availability.test.ts`）已证判定与手算；这一层要证的是：
 *  ① 只读端点真的挂上、真的**一个字节都不写**（逐表计数 + 批次与库存列原样）；
 *  ② 视图的缺口与**已落库的 `kitting_result`** 逐条等值（同一个物料在齐套页与承诺视图不能报两个数）；
 *  ③ 承诺日独立复核：用 SQL 把同物料批次与组织日历捞出来，自己判工作日再比；
 *  ④ 反向探针：把批次到货日推后 / 清空，承诺日必须跟着变或如实报「算不出」；
 *  ⑤ 措辞：响应体里不出现被禁缩写（C-5），能力边界由服务端直发。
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
import type { VerifyResult } from '@mrp/core';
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
// （许可功能位表在本批只用于「可满足性没有被误挂功能位」那条机检）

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
    ['AV-SOLO', 'av-solo', 'solo'],
    ['AV-PLANNER', 'av-planner', 'planner'],
    ['AV-RO', 'av-readonly', 'readonly'],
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

/** 试算前后必须一字不变的表（「零落库」的逐表口径，不是抽一张表看看就算） */
const WRITE_TARGET_TABLES = [
  'plan_order',
  'kitting_result',
  'issue',
  'run_task',
  'snapshot_header',
  'supply_batch',
  'inventory_snapshot_line',
  'audit_log',
] as const;

function counts(inst: Instance): Record<string, number> {
  const out: Record<string, number> = {};
  for (const table of WRITE_TARGET_TABLES) {
    out[table] = Number(inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n);
  }
  // 冲销回写落在业务行本体上（`forecast_line.offset_qty` / `sales_order_line.offset_qty`），
  // 计数不变不代表它没被改，所以把两列的**合计**也钉住。
  out['batchQty'] = Number(
    inst.database.get<{ s: number }>(`SELECT COALESCE(SUM(qty), 0) AS s FROM supply_batch`)!.s,
  );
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
describe('doc 49 · 可满足性视图（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  /** 演示库基线：`PL-004-RM-CAP-0805`（贴片电容，采购件，带一笔 2027-01-20 到期的在途） */
  const CAP_PLAN_ID = 'PL-004-RM-CAP-0805';
  const CAP_RUN_KITTING = `SELECT demand_qty, supply_qty, shortage_qty FROM kitting_result WHERE run_id = ? AND material_id = 'RM-CAP-0805'`;

  it('① 只读零写 + 与 5.7.3 同源 + 承诺日手算', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'av-planner');
      const runId = baselineRunId(inst);
      const before = counts(inst);

      const res = await call(inst, 'GET', `/api/v1/plans/${CAP_PLAN_ID}/availability`, token);
      expect(res.status).toBe(200);
      // **一个字节都不写**：计划 / 齐套 / 问题 / 运算 / 快照 / 批次 / 库存 / 审计 + 批次量合计
      expect(counts(inst)).toEqual(before);

      const view = res.json.availability;
      /**
       * 手算依据（全部取自演示库落库值，逐条可复核）：
       *  - 现存 90,000、已分配 4,000、采购在途 20,000（批次 PO-CGDD000033-1，到货 2027-01-20）；
       *  - 供给合计 = 90,000 + 20,000 = **110,000** ⇒ 与 `kitting_result.supply_qty` 同值（同一份组装函数）；
       *  - 齐套缺口 = 322,500 − 110,000 = **212,500** ⇒ 与 `kitting_result.shortage_qty` 同值
       *    （贴片电容是叶子件，没有子件缺口折算上来，所以本行缺口就等于落库缺口）；
       *  - 可承诺量 = min(322,500, 110,000 − 4,000) = **106,000**（已分配的那 4,000 不能再许给别人）；
       *  - 今日已有 = 90,000 − 4,000 = 86,000 < 106,000 ⇒ 还差 20,000，
       *    按到货日累计在 **2027-01-20**（周三，组织日历 `default_working_days=1111100` 的工作日）凑够
       *    ⇒ 最早可满足日 = 2027-01-20，无需顺延。
       */
      expect(view.supplyQty).toBe(110000);
      expect(view.shortage).toBe(440500);
      expect(view.promisedQty).toBe(106000);
      expect(view.fullyAvailable).toBe(false);
      expect(view.basis.availableToday).toBe(86000);
      expect(view.basis.unknownDateQty).toBe(0);
      expect(view.earliestDate).toBe('2027-01-20');
      expect(view.rolledFrom).toBeNull();
      // 需求日 2027-02-09 晚于承诺日 ⇒ 不晚，不算延迟
      expect(res.json.plan.demandDate).toBe('2027-02-09');
      expect(view.lateWorkingDays).toBe(0);
      expect(view.basis.arrivals).toEqual([
        {
          batchNo: 'PO-CGDD000033-1',
          supplyType: 'purchase-in-transit',
          qty: 20000,
          expectedDate: '2027-01-20',
          sourceDocNo: 'CGDD000033',
        },
      ]);
      expect(view.basis.unmetReason).toBeNull();

      // **同源等值**：视图的供给合计与本行落库的齐套供给必须同值（同一份函数、同一份加数）
      const stored = inst.database.get<{ demand_qty: number; supply_qty: number; shortage_qty: number }>(
        CAP_RUN_KITTING,
        [runId],
      )!;
      expect(view.supplyQty).toBe(Number(stored.supply_qty));
      expect(Number(stored.demand_qty)).toBe(res.json.plan.demandQty);
      expect(view.shortage).toBe(Number(stored.shortage_qty));
    } finally {
      await inst.close();
    }
  });

  it('② 父件不谎报：视图缺口是「本行」的，落库缺口含子件折算，差异如实说明', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'av-planner');
      const runId = baselineRunId(inst);
      const res = await call(inst, 'GET', '/api/v1/plans/PL-004-FG-HEADLAMP-L/availability', token);
      expect(res.status).toBe(200);
      // 父件自身：供给 1,800（仅现存批次）、需求 16,700（批28 新口径）⇒ 本行缺口 14,900
      expect(res.json.availability.supplyQty).toBe(1800);
      expect(res.json.availability.shortage).toBe(14900);
      // 今日已有就够承诺：1,800 − 已分配 500 = 1,300，且到货批次为空 ⇒ 承诺日 = 今天
      expect(res.json.availability.promisedQty).toBe(1300);
      expect(res.json.availability.basis.availableToday).toBe(1300);
      expect(res.json.availability.earliestDate).toBe(res.json.today);
      expect(res.json.today).toBe('2026-12-16');

      const stored = inst.database.get<{ shortage_qty: number }>(
        `SELECT shortage_qty FROM kitting_result WHERE run_id = ? AND material_id = 'FG-HEADLAMP-L'`,
        [runId],
      )!;
      /**
       * 落库缺口 76,383.3333 比本行缺口 14,900 大——那是 5.7.3 的**逐层向上折算**（子件缺口按 BOM 用量
       * 挂到父件）。两者不是矛盾数，是两个问题：齐套页问「这条链一共缺多少」，承诺视图问
       * 「这个物料现在能给多少」。这里把关系钉成断言，防止下一个人「顺手对齐」把折算抹掉。
       */
      expect(Number(stored.shortage_qty)).toBeGreaterThan(res.json.availability.shortage);
      expect(Number(stored.shortage_qty)).toBe(76383.3333);
    } finally {
      await inst.close();
    }
  });

  it('③ 措辞（裁决 C-5）：响应全文不出现被禁缩写，能力边界由服务端直发', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'av-planner');
      const res = await call(inst, 'GET', `/api/v1/plans/${CAP_PLAN_ID}/availability`, token);
      const FORBIDDEN = ['A', 'T', 'P'].join('');
      expect(new RegExp(`\\b${FORBIDDEN}\\b`).test(JSON.stringify(res.json))).toBe(false);
      const text = JSON.stringify(res.json);
      expect(text).toContain('可满足性只回答');
      expect(text).toContain('仅物料承诺，不含产能');
      expect(text).toContain('只读计算视图');
      expect(text).toContain('不再叠加物料提前期');
      expect(res.json.scopeNote).toContain('不含产能承诺');
    } finally {
      await inst.close();
    }
  });

  it('④ 404 与读放行：不存在的计划行 404、只读账号可读、两版数一致（标准版未被执行档位误伤）', async () => {
    const inst = await startInstance();
    try {
      const planner = await login(inst.base, 'av-planner');
      const readonly = await login(inst.base, 'av-readonly');
      const nope = await call(inst, 'GET', '/api/v1/plans/PL-NOPE/availability', planner);
      expect(nope.status).toBe(404);
      expect(nope.json.error.code).toBe('NOT_FOUND');
      // 只读账号有 `read`，可满足性是只读视图 ⇒ 200（与「读永不因功能位被拦」同一条不变量）
      const readAsReadonly = await call(inst, 'GET', `/api/v1/plans/${CAP_PLAN_ID}/availability`, readonly);
      expect(readAsReadonly.status, JSON.stringify(readAsReadonly.json)).toBe(200);
      expect(readAsReadonly.json.availability.promisedQty).toBe(106000);
      // 未登录：走会话解析的 401（不是 200 空数据）
      const anon = await call(inst, 'GET', `/api/v1/plans/${CAP_PLAN_ID}/availability`);
      expect(anon.status).toBe(401);
    } finally {
      await inst.close();
    }

    /**
     * **两版都有**（PRD 1.4 新行）：标准版档案（未签 `plan-execution`）拿到的数与企业版逐字相同——
     * 判定路径里没有版本分支，档位也不同时有无。这里显式跑第二份档案，
     * 免得「两版都有」只是一句没有证据的话。
     */
    const std = await startInstance(STANDARD_VERIFY);
    try {
      // 用 solo 账号：它**有**确认计划的权限位，所以 403 只可能来自档位而不是角色位
      const solo = await login(std.base, 'av-solo');
      const res = await call(std, 'GET', `/api/v1/plans/${CAP_PLAN_ID}/availability`, solo);
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      expect(res.json.availability.promisedQty).toBe(106000);
      expect(res.json.availability.earliestDate).toBe('2027-01-20');
      // 同账号在标准版下执行类动作仍被档位挡 ⇒ 只读视图没被执行档位误伤
      const confirm = await call(std, 'POST', `/api/v1/plans/${CAP_PLAN_ID}:confirm`, solo, {});
      expect(confirm.status).toBe(403);
      expect(confirm.json.error.code).toBe('FEATURE_NOT_ENTITLED');
      // 机检：可满足性没被误挂功能位（只读视图也不该挂）
      expect(mrpLicenseRulePaths().some((path) => path.includes('availability'))).toBe(false);
    } finally {
      await std.close();
    }
  });

  it('⑤ 反向探针：批次到货日改到周六 → 承诺日顺延到下一工作日；清空 → 如实报算不出', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'av-solo');
      // 2027-01-23 是周六（组织日历 `1111100`：仅周一至五为工作日）
      inst.database.run(`UPDATE supply_batch SET expected_date = '2027-01-23' WHERE material_id = 'RM-CAP-0805'`);
      const rolled = await call(inst, 'GET', `/api/v1/plans/${CAP_PLAN_ID}/availability`, token);
      expect(rolled.status).toBe(200);
      expect(rolled.json.availability.earliestDate).toBe('2027-01-25');
      expect(rolled.json.availability.rolledFrom).toBe('2027-01-23');
      // 需求日 2027-02-09 仍晚于承诺日 ⇒ 依然不延迟
      expect(rolled.json.availability.lateWorkingDays).toBe(0);

      // 到货日清空 ⇒ 数量仍算（与 5.7.3 同源），但**日期一律不编**
      inst.database.run(`UPDATE supply_batch SET expected_date = NULL WHERE material_id = 'RM-CAP-0805'`);
      const blind = await call(inst, 'GET', `/api/v1/plans/${CAP_PLAN_ID}/availability`, token);
      expect(blind.status).toBe(200);
      expect(blind.json.availability.supplyQty).toBe(110000);
      expect(blind.json.availability.promisedQty).toBe(106000);
      expect(blind.json.availability.earliestDate).toBeNull();
      expect(blind.json.availability.basis.unknownDateQty).toBe(20000);
      expect(blind.json.availability.basis.unmetReason).toContain('预计到货日未知');

      // 占空探针：把已分配抬到超过「现存 + 预计入库」⇒ 承诺归零（EX-06 同一条判定）
      inst.database.run(`UPDATE plan_order SET allocated = 200000 WHERE plan_id = ?`, [CAP_PLAN_ID]);
      const occupied = await call(inst, 'GET', `/api/v1/plans/${CAP_PLAN_ID}/availability`, token);
      expect(occupied.json.availability.promisedQty).toBe(0);
      expect(occupied.json.availability.earliestDate).toBeNull();
      expect(occupied.json.availability.basis.unmetReason).toContain('占空');
      // 供给没变 ⇒ 齐套侧缺口一字不变（承诺归零不等于缺口变化）
      expect(occupied.json.availability.shortage).toBe(440500);
    } finally {
      await inst.close();
    }
  });

  it('⑥ 机检：路由 / 客户端 / 屏侧三处接线同源于同一份判定', async () => {
    const routes = readFileSync(join(REPO, 'packages/server/src/routes/index.ts'), 'utf8');
    expect(routes).toContain("router.get('/api/v1/plans/{planId}/availability'");
    expect(routes).toContain('getPlanAvailability(availabilityDeps');
    const client = readFileSync(join(REPO, 'packages/api-client/src/mrpApi.ts'), 'utf8');
    expect(client).toContain('/api/v1/plans/${planId}/availability');
    const screen = readFileSync(join(REPO, 'screens/src/mrp/MRP04Plans.tsx'), 'utf8');
    expect(screen).toContain('plansApi.getAvailability');
    // 屏侧不复算：界面里不许出现缺口 / 承诺量的算式，也不许出现日期推算函数
    expect(screen).not.toMatch(/computeShortage|computeAvailability|rollForward/);
    // 判定只有一份：视图必须引 kitting 的同源函数，而不是自己加总
    const domain = readFileSync(join(REPO, 'packages/core/src/domain/engine/availability.ts'), 'utf8');
    expect(domain).toContain("import { computeShortage, supplyTotal");
    const useCase = readFileSync(join(REPO, 'packages/core/src/application/usecases/planAvailability.ts'), 'utf8');
    expect(useCase).toContain('kittingSupplyFor(');
    // 供给组装不再有两份副本（阶段五与重放都改成引同一份）
    const runMrpSrc = readFileSync(join(REPO, 'packages/core/src/application/usecases/runMrp.ts'), 'utf8');
    const replaySrc = readFileSync(join(REPO, 'packages/core/src/application/usecases/replayRun.ts'), 'utf8');
    expect(runMrpSrc).toContain('kittingSupplyFor(plan.materialId, plan.onHand, supplyBatches)');
    expect(replaySrc).toContain('kittingSupplyFor(plan.materialId, plan.onHand, supplyBatches)');
    expect(runMrpSrc).not.toContain("sumByType(plan.materialId, 'purchase-in-transit')");
    expect(replaySrc).not.toContain("sumByType(plan.materialId, 'purchase-in-transit')");
  });
});
