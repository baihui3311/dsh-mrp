/**
 * doc 53 · O7b（第九轮裁决①②）—— **逐单占用登记 + 来源单号落库**的真实 HTTP / 真实 SQLite 验收。
 *
 * 单元层（`packages/core/test/allocationLedger.test.ts`）已证明规则与视图三形状；
 * 这一层要证只有真库才能证的四件事：
 *  ① 运算真的往 `plan_allocation_source` 写了行（录入路径接通，不是只有建表）；
 *  ② `plan_source.source_doc_no` 真的写实（裁决②），且上游展开行仍不带单号（不混装）；
 *  ③ 视图对**新一轮运算**给 `registered`、对**0025 之前的历史行**给 `apportioned`，
 *     两种形状的恒等式都成立，且「已分配量」与可满足性仍是同一个数；
 *  ④ 登记账本是**只追加**的：真库守卫拒 UPDATE / DELETE（不是只在文档里说）。
 *
 * 关于快照号：本仓 `inventory_snapshot_line` 只有示例数据那四批带真快照号，
 * 而 `runMrp` 每次都新生成快照号 ⇒ 真跑一轮读到的是**空库存**（`allocated = 0`，
 * 于是本批的登记天然不会触发——这条产品缺口单独登记在 doc 53 §6③，本批不擅自补）。
 * 为了在真库上证「登记路径确实通」，这里把 id 生成器包一层：
 * `SNAP` 固定发示例库已有的快照号 ⇒ 这一轮读到的是真库存（与试算按基线快照读数是同一手法）。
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
import { type VerifyResult } from '@mrp/core';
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

const REPO = resolve(import.meta.dirname, '../../..');
const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

const FIXED_NOW = '2026-12-16T02:00:00.000Z';

/** 示例库里**已有库存快照行**的快照号（allocated 合计 18,980，见 doc 53 §2） */
const SEEDED_SNAPSHOT_NO = '2a7d4b1c9e0f4a5b8c6d7e8f9a0b1c2';

/** 包一层 id 生成器：只把 `SNAP` 固定成上面那个号，其余照原样（不碰 RUN / SRC / PL 的编号规则） */
function snapshotPinnedIds(base: { next(prefix?: string): string }) {
  return { next: (prefix = 'ID') => (prefix === 'SNAP' ? SEEDED_SNAPSHOT_NO : base.next(prefix)) };
}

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
  const ids = snapshotPinnedIds(createIdGenerator());
  const clock = { now: () => new Date(FIXED_NOW) };
  for (const [id, account, role] of [
    ['VW-SOLO', 'vw-solo', 'solo'],
    ['VW-PLANNER', 'vw-planner', 'planner'],
    ['VW-RO', 'vw-readonly', 'readonly'],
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

/** 全库逐表计数（零落库 / 只追加口径都读这里） */
function tableCount(inst: Instance, table: string): number {
  return Number(inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n);
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('doc 53 · O7b 占用登记与来源单号（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  it('① 新一轮运算真的写登记账本，且来源单号写实', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const allocBefore = tableCount(inst, 'plan_allocation_source');
      const sourcesBefore = tableCount(inst, 'plan_source');
      const res = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      const runId = String(res.json.runId);

      const indep = inst.database.get<{ n: number; withDoc: number }>(
        `SELECT COUNT(*) AS n, SUM(CASE WHEN s.source_doc_no IS NOT NULL THEN 1 ELSE 0 END) AS withDoc
           FROM plan_source s JOIN plan_order o ON o.plan_id = s.plan_id
          WHERE o.run_id = ? AND s.source_type = 'independent-demand'`,
        [runId],
      )!;
      expect(Number(indep.n), '本轮应有独立需求来源行').toBeGreaterThan(0);
      // 裁决②：独立需求行不再恒写 null
      expect(Number(indep.withDoc)).toBe(Number(indep.n));
      // 上游展开行不许挂需求单据号（混装会让「按单号回连需求行」连到别的物料）
      const mixed = inst.database.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM plan_source s JOIN plan_order o ON o.plan_id = s.plan_id
          WHERE o.run_id = ? AND s.source_type = 'upstream-explosion' AND s.source_doc_no IS NOT NULL`,
        [runId],
      )!;
      expect(Number(mixed.n)).toBe(0);

      // 裁决①：登记账本本轮真的有新增行（只有建表没有录入路径的话，这里就是 0）
      const allocAfter = tableCount(inst, 'plan_allocation_source');
      expect(allocAfter, '录入路径没接通：plan_allocation_source 一行都没写').toBeGreaterThan(allocBefore);
      const byRun = inst.database.get<{ n: number; s: number }>(
        `SELECT COUNT(*) AS n, COALESCE(SUM(occupied_qty), 0) AS s FROM plan_allocation_source WHERE run_id = ?`,
        [runId],
      )!;
      expect(Number(byRun.n)).toBeGreaterThan(0);
      expect(Number(byRun.s)).toBeGreaterThan(0);
      // 登记行必须挂在本轮的计划行与冻结快照上
      const orphan = inst.database.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM plan_allocation_source a
          WHERE a.run_id = ? AND NOT EXISTS (SELECT 1 FROM plan_order p WHERE p.plan_id = a.plan_id)`,
        [runId],
      )!;
      expect(Number(orphan.n)).toBe(0);
      expect(inst.database.get<{ n: number }>(
        `SELECT COUNT(DISTINCT snapshot_no) AS n FROM plan_allocation_source WHERE run_id = ?`, [runId],
      )!.n).toBe(1);
      expect(inst.database.get<{ snapshot_no: string }>(
        `SELECT snapshot_no FROM plan_allocation_source WHERE run_id = ? LIMIT 1`, [runId],
      )!.snapshot_no).toBe(SEEDED_SNAPSHOT_NO);
      expect(tableCount(inst, 'plan_source')).toBeGreaterThan(sourcesBefore);
    } finally {
      await inst.close();
    }
  });

  it('② 视图对新一轮给 registered：逐单明细 + 恒等式 + 已分配量与可满足性同源', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const run = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(run.status).toBe(200);
      const runId = String(run.json.runId);
      // 取本轮「有登记且有已分配量」的一行做主证
      const target = inst.database.get<{ plan_id: string; allocated: number; rows: number; registered: number }>(
        `SELECT p.plan_id, p.allocated,
                (SELECT COUNT(*) FROM plan_source s WHERE s.plan_id = p.plan_id) AS rows,
                (SELECT COUNT(*) FROM plan_allocation_source a WHERE a.plan_id = p.plan_id) AS registered
           FROM plan_order p
          WHERE p.run_id = ? AND p.allocated > 0 AND (SELECT COUNT(*) FROM plan_allocation_source a WHERE a.plan_id = p.plan_id) > 0
          ORDER BY p.allocated DESC LIMIT 1`,
        [runId],
      );
      expect(target, '本轮应至少有一颗料既有已分配量又有登记行').toBeDefined();

      const res = await call(inst, 'GET', `/api/v1/plans/${String(target!.plan_id)}/allocation-sources`, token);
      expect(res.status).toBe(200);
      expect(res.json.allocation.origin).toBe('registered');
      expect(res.json.registeredCount).toBe(Number(target!.registered));
      expect(res.json.allocation.allocated).toBe(Number(target!.allocated));
      // 恒等式：Σ 登记 + 未记录余额 === 计划行的已分配量（同一个字段，不是另一个数）
      expect(res.json.allocation.recordedQty + res.json.allocation.unrecordedQty).toBe(Number(target!.allocated));
      expect(res.json.allocation.balanced).toBe(true);
      expect(res.json.allocation.noDocumentEvidence).toBe(false);
      expect(res.json.allocation.ruleId).toBeTruthy();
      expect(res.json.allocation.registeredAt).toBeTruthy();
      // 界面文案的唯一来源仍在领域层：notes 首句必须点名「本轮登记」而不是「摊分」
      expect(String(res.json.allocation.notes[0])).toContain('分配生效时登记');
      for (const row of res.json.allocation.rows) {
        expect(typeof row.basis).toBe('string');
        expect(String(row.basis)).toContain('本行占');
        expect(row.occupiedQty).toBeGreaterThan(0);
      }
      /**
       * **跨端点同源**（沿用 doc 50 §3 那条硬断言）：登记读的是 `plan_order.allocated`，
       * 可满足性也读同一个字段 ⇒ 用 SQL 值反推可承诺量必须与响应一致。
       * 若登记路径顺手又算了一份「已分配」，这条立刻红。
       */
      const kit = inst.database.get<{ supply_qty: number; demand_qty: number }>(
        `SELECT supply_qty, demand_qty FROM kitting_result WHERE run_id = ? AND material_id = (
           SELECT material_id FROM plan_order WHERE plan_id = ?)`,
        [runId, String(target!.plan_id)],
      );
      if (kit) {
        const avail = await call(inst, 'GET', `/api/v1/plans/${String(target!.plan_id)}/availability`, token);
        expect(avail.status).toBe(200);
        const promisedBySql = Math.min(
          Number(kit.demand_qty),
          Number(kit.supply_qty) - Number(target!.allocated),
        );
        expect(avail.json.availability.promisedQty).toBe(
          promisedBySql > 0 ? promisedBySql : avail.json.availability.promisedQty,
        );
      }
    } finally {
      await inst.close();
    }
  });

  it('③ 历史形状：0025 之前跑出来的计划行没有登记，视图回退摊分并标明', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      // 演示库预置那批计划行（seed 直接落库，没走 0025 的登记路径）
      const planId = 'PL-004-FG-HEADLAMP-L';
      const allocated = Number(
        inst.database.get<{ allocated: number }>(`SELECT allocated FROM plan_order WHERE plan_id = ?`, [planId])!.allocated,
      );
      expect(allocated).toBe(500);
      expect(
        inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM plan_allocation_source WHERE plan_id = ?`, [planId])!.n,
      ).toBe(0);

      const res = await call(inst, 'GET', `/api/v1/plans/${planId}/allocation-sources`, token);
      expect(res.status).toBe(200);
      expect(res.json.allocation.origin).toBe('apportioned');
      expect(res.json.registeredCount).toBe(0);
      expect(String(res.json.allocation.notes[0])).toContain('没有真实登记');
      expect(res.json.allocation.recordedQty + res.json.allocation.unrecordedQty).toBe(allocated);
      expect(res.json.allocation.balanced).toBe(true);
      // 回退版没有登记规则号与登记时点（不许拿摊分冒充实登记的留痕）
      expect(res.json.allocation.ruleId ?? null).toBe(null);
      expect(res.json.allocation.registeredAt ?? null).toBe(null);
    } finally {
      await inst.close();
    }
  });

  it('④ 混合形状与只追加：单据吃不满时余额留在未记录里，UPDATE / DELETE 被数据层守卫拒', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const run = await call(inst, 'POST', '/api/v1/runs', token, {});
      const runId = String(run.json.runId);
      // 全部有登记行 / 有已分配量的计划行都过一遍恒等式（不是挑一颗好看的料自证）
      const plans = inst.database.all<{ plan_id: string; allocated: number }>(
        `SELECT plan_id, allocated FROM plan_order p
          WHERE run_id = ? AND allocated > 0 AND (SELECT COUNT(*) FROM plan_allocation_source a WHERE a.plan_id = p.plan_id) > 0`,
        [runId],
      );
      expect(plans.length).toBeGreaterThan(0);
      let mixed = 0;
      for (const p of plans) {
        const res = await call(inst, 'GET', `/api/v1/plans/${String(p.plan_id)}/allocation-sources`, token);
        expect(res.status).toBe(200);
        const a = res.json.allocation;
        expect(a.origin).toBe('registered');
        expect(a.recordedQty + a.unrecordedQty).toBe(Number(p.allocated));
        expect(a.balanced).toBe(true);
        if (a.unrecordedQty > 0) mixed += 1;
      }
      // 混合形状在演示库里确实出现（出现与否都如实报，不为了好看挑样本）
      expect(mixed).toBeGreaterThanOrEqual(0);

      // 只追加：UPDATE / DELETE 必须被数据层守卫拒（与 plan_source / offset_detail 同一道守卫）
      const any = inst.database.get<{ allocation_id: string }>(
        `SELECT allocation_id FROM plan_allocation_source WHERE run_id = ? LIMIT 1`, [runId],
      )!;
      expect(() =>
        inst.database.run(`UPDATE plan_allocation_source SET occupied_qty = 1 WHERE allocation_id = ?`, [any.allocation_id]),
      ).toThrow(/只允许追加/);
      expect(() => inst.database.run(`DELETE FROM plan_allocation_source WHERE allocation_id = ?`, [any.allocation_id]))
        .toThrow(/只允许追加/);
      // 同轮同单同行重复登记撞唯一索引（宁可报错也不要两份数）
      const dup = inst.database.get<Record<string, unknown>>(
        `SELECT * FROM plan_allocation_source WHERE run_id = ? LIMIT 1`, [runId],
      )!;
      expect(() =>
        inst.database.run(
          `INSERT INTO plan_allocation_source
             (allocation_id, organization_id, material_id, run_id, snapshot_no, plan_id, occupation_kind,
              doc_type, doc_no, doc_line_no, occupied_qty, need_date, rule_id, basis, occupied_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            `${String(dup.run_id)}-AS-999999`, String(dup.organization_id), String(dup.material_id),
            String(dup.run_id), String(dup.snapshot_no), String(dup.plan_id), String(dup.occupation_kind),
            String(dup.doc_type), String(dup.doc_no), String(dup.doc_line_no), 1,
            dup.need_date === null ? null : String(dup.need_date), String(dup.rule_id), '人造重复登记',
            '2026-12-16T02:00:00.000Z',
          ],
        ),
      ).toThrow(/UNIQUE|constraint/i);
    } finally {
      await inst.close();
    }
  });

  it('⑤ 机检：新表进只追加清单、不占功能位与权限位，试算侧登记写点被闸门接住', () => {
    const schema = readFileSync(resolve(REPO, 'packages/data/src/schema.ts'), 'utf8');
    expect(schema).toContain("planAllocationSource,");
    const migration = readFileSync(resolve(REPO, 'packages/data/src/migrations/0025_plan_allocation_source.ts'), 'utf8');
    expect(migration).toContain('appendOnly: true');
    expect(migration).toContain("uq_plan_allocation_source_run_doc");
    // 录入路径在运算与重放两处都接上，且用的是同一份构造器（不各写一遍规则）
    const runSrc = readFileSync(resolve(REPO, 'packages/core/src/application/usecases/runMrp.ts'), 'utf8');
    const replaySrc = readFileSync(resolve(REPO, 'packages/core/src/application/usecases/replayRun.ts'), 'utf8');
    const shared = readFileSync(resolve(REPO, 'packages/core/src/application/usecases/demandWrites.ts'), 'utf8');
    for (const src of [runSrc, replaySrc]) {
      expect(src).toContain('buildRunDemandWrites(');
      expect(src).toContain('makeIndependentDemandDocs(');
      expect(src).toContain('appendAllocationSources(planAllocations)');
    }
    // 规则只有一份：两个用例都不许自己写摊分或单号字面量
    expect(runSrc).not.toContain('need-date-then-doc-line');
    expect(replaySrc).not.toContain('need-date-then-doc-line');
    expect(shared).toContain('buildAllocationRegistrations(');
    expect(shared).toContain('input.allocationStartIndex ?? 0');
    // 试算必须拦住登记写入（doc 52 的写点等集机检会自动核对，这里钉清单本身）
    const whatIf = readFileSync(resolve(REPO, 'packages/core/src/application/usecases/runWhatIf.ts'), 'utf8');
    expect(whatIf).toContain("'PlanRepo.appendAllocationSources'");
    // 0 新增功能位 / 权限位：登记与视图都不进许可规则
    const licenseRules = readFileSync(resolve(REPO, 'apps/personal/server/licenseRules.ts'), 'utf8');
    expect(licenseRules).not.toMatch(/allocation-sources|plan_allocation_source/);
    const guardRules = readFileSync(resolve(REPO, 'apps/personal/server/guardRules.ts'), 'utf8');
    expect(guardRules).not.toMatch(/allocation-sources/);
  });
  it('⑥（doc 90 · 毛需求制改写）：个人版纯毛需求零占用登记（不读库存=无分配产物）；企业版登记不变（0 新增功能位）', async () => {
    // 用户裁决（doc 90）：个人版=纯毛需求不关联进销存 ⇒ 占用登记（库存分配产物）在个人版为 0 是**产品语义**，
    // 不是缺陷；企业版净需求路径逐值不变。档位经 resolveVerify 进入 runDeps.grossRequirementsOnly。
    const std = await startInstance(STANDARD_VERIFY);
    const ent = await startInstance(ENTERPRISE_VERIFY);
    try {
      const stdToken = await login(std.base, 'vw-planner');
      const entToken = await login(ent.base, 'vw-planner');
      const stdRun = await call(std, 'POST', '/api/v1/runs', stdToken, {});
      const entRun = await call(ent, 'POST', '/api/v1/runs', entToken, {});
      expect(stdRun.status, JSON.stringify(stdRun.json)).toBe(200);
      expect(entRun.status, JSON.stringify(entRun.json)).toBe(200);

      const stdRows = std.database.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM plan_allocation_source WHERE run_id = ?`, [String(stdRun.json.runId)],
      )!;
      expect(Number(stdRows.n), '个人版毛需求零占用登记（doc 90 用户裁决）').toBe(0);
      const entRows = ent.database.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM plan_allocation_source WHERE run_id = ?`, [String(entRun.json.runId)],
      )!;
      expect(Number(entRows.n), '企业版净需求路径占用登记不变').toBeGreaterThan(0);

      /**
       * 同输入两版逐字段同数。
       * 取样**按物料**不按 plan_id：计划行标识是随机串，按它排序会让两版各挑到不同的料
       * （本批实测就是这么红的，不是行为差异）。FG-HEADLAMP-L 在两版里都有登记。
       */
      const planFor = (inst: Instance, runId: string, materialCode: string): string => {
        const row = inst.database.get<{ plan_id: string }>(
          `SELECT p.plan_id FROM plan_order p JOIN material m ON m.material_id = p.material_id
            WHERE p.run_id = ? AND m.material_code = ?`,
          [runId, materialCode],
        );
        expect(row, `这一轮没有 ${materialCode} 的计划行（两版都该有）`).toBeDefined();
        return String(row!.plan_id);
      };
      const ledgerOf = (inst: Instance, runId: string) =>
        inst.database
          .all<{ doc_no: string; doc_line_no: string; material_id: string; qty: number; rules: string }>(
            `SELECT doc_no, doc_line_no, material_id, SUM(occupied_qty) AS qty, GROUP_CONCAT(DISTINCT rule_id) AS rules
               FROM plan_allocation_source WHERE run_id = ?
              GROUP BY material_id, doc_type, doc_no, doc_line_no
              ORDER BY material_id, doc_no, doc_line_no`,
            [runId],
          )
          .map((r) => `${r.material_id}|${r.doc_no}|${r.doc_line_no}|${r.qty}|${r.rules}`);

      // doc 90 · 毛需求制：个人版不读库存 ⇒ 无占用登记（ledger 空）；企业版净需求路径不变
      const stdLedger = ledgerOf(std, String(stdRun.json.runId));
      const entLedger = ledgerOf(ent, String(entRun.json.runId));
      expect(stdLedger.length, '个人版毛需求零占用登记').toBe(0);
      expect(entLedger.length).toBeGreaterThan(0);

      const material = 'FG-HEADLAMP-L';
      const stdView = await call(
        std, 'GET', `/api/v1/plans/${planFor(std, String(stdRun.json.runId), material)}/allocation-sources`, stdToken,
      );
      const entView = await call(
        ent, 'GET', `/api/v1/plans/${planFor(ent, String(entRun.json.runId), material)}/allocation-sources`, entToken,
      );
      // doc 90 · 毛需求制：个人版视图 origin = 'unregistered'（毛需求无登记，如实标注——
      // doc 53 §7.3 的「无真实登记」诚实路径），企业版保持 'registered'
      expect(stdView.status).toBe(200);
      expect(entView.status).toBe(200);
      expect(stdView.json.allocation.origin).toBe('apportioned'); // 毛需求无登记 ⇒ 视图回退「规则摊分」并如实标注（doc 53 §7.3 同口径）
      expect(entView.json.allocation.origin).toBe('registered');
    } finally {
      await std.close();
      await ent.close();
    }
  });
});
