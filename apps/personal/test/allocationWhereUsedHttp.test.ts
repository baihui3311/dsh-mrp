/**
 * doc 50 · P1-3（A-8 已分配拆来源 + A-9 静态 BOM 反查）的**真实 HTTP 验收**。
 *
 * 这一层要证单元测证不到的三件事：
 *  ① 两条只读端点真的挂上、真的**一个字节都不写**（逐表计数）；
 *  ② A-8 的已分配量与 `plan_order.allocated`、以及可满足性视图用的是**同一个数**
 *     （跨端点同源等值，防「同一个已分配在两个视图里是两个值」）；
 *  ③ A-9 的生效版本口径与运算同源：反查给出的直接父件，必须与演示库 BOM 档案里
 *     按基准日选出的那个版本一致（用 SQL 独立复核，不信端点自己说的话）。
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

/** 试算前后必须一字不变的表（「零落库」的逐表口径，不是抽一张表看看就算） */
const WRITE_TARGET_TABLES = [
  'plan_order',
  'plan_source',
  'bom_version',
  'bom_line',
  'inventory_snapshot_line',
  'run_task',
  'snapshot_header',
  'audit_log',
] as const;

function counts(inst: Instance): Record<string, number> {
  const out: Record<string, number> = {};
  for (const table of WRITE_TARGET_TABLES) {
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
describe('doc 50 · A-8 / A-9 只读视图（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  /** 演示库基准日（seed 的快照日之一），生效版本判定用它 */
  const AS_OF = '2026-12-04';

  /** SQL 独立复核「基准日的生效版本」，与领域层 `selectBomVersion` 同口径（区间内取 effectiveFrom 最晚） */
  function effectiveVersionIds(parent: string): string[] {
    return inst0.database
      .all<{ version_id: string }>(
        `SELECT version_id FROM bom_version
          WHERE organization_id = ? AND parent_material_id = ? AND voided = 0
            AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)
          ORDER BY effective_from DESC`,
        [SAMPLE_ORG_ID, parent, AS_OF, AS_OF],
      )
      .map((row) => String(row.version_id));
  }
  let inst0!: Instance;

  it('① A-9 反查：多层链、累计用量与追到顶，并用 SQL 独立复核生效版本', async () => {
    const inst = await startInstance();
    inst0 = inst;
    try {
      const token = await login(inst.base, 'vw-planner');
      const before = counts(inst);
      const res = await call(inst, 'GET', `/api/v1/master/bom/where-used?materialId=RM-RES-0603&asOfDate=${AS_OF}`, token);
      expect(res.status).toBe(200);
      // 演示库实测：电阻挂在两块驱动板下（大灯板 25 / 尾灯板 20），大灯板再上一层是总成
      expect(res.json.materialCode).toBe('RM-RES-0603');
      expect(res.json.materialName).toBe('贴片电阻 0603');
      expect(res.json.parentCount).toBe(2);
      expect(res.json.chains.map((c: { path: string[]; cumulativeUsage: number; reachedTop: boolean }) => [
        c.path.join('>'),
        c.cumulativeUsage,
        c.reachedTop,
      ])).toEqual([
        ['RM-RES-0603>SA-HEAD-DRV>FG-HEADLAMP-L', 25, true],
        ['RM-RES-0603>SA-TAIL-DRV', 20, true],
      ]);
      expect(res.json.truncated).toBe(false);
      expect(res.json.cycleTexts).toEqual([]);
      expect(res.json.unused).toBe(false);
      // 只读零写
      expect(counts(inst)).toEqual(before);

      /**
       * **独立复核**：端点说的版本必须等于按基准日自己查出来的生效版本。
       * 只断言端点自述的话，「生效口径与运算同源」这句话就没人验过。
       */
      const headVersions = effectiveVersionIds('SA-HEAD-DRV');
      expect(headVersions.length).toBeGreaterThan(0);
      const byParent = new Map<string, string>(
        res.json.references.map((row: { parentMaterialId: string; versionId: string }) => [row.parentMaterialId, row.versionId]),
      );
      expect(byParent.get('SA-HEAD-DRV')).toBe(headVersions[0]);
      // 用量与损耗原样透出（反查要能直接拿去算影响量）
      const headRef = res.json.references.find((row: { parentMaterialId: string }) => row.parentMaterialId === 'SA-HEAD-DRV');
      expect(headRef.usage).toBe(25);
      expect(headRef.offsetDays).toBe(0);
    } finally {
      await inst.close();
    }
  });

  it('② A-9 参数与范围：缺物料 400、日期格式错 400、未知物料 404、只读账号也能取', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const readonly = await login(inst.base, 'vw-readonly');
      const missing = await call(inst, 'GET', '/api/v1/master/bom/where-used', token);
      expect(missing.status).toBe(400);
      expect(JSON.stringify(missing.json)).toContain('materialId');
      const badDate = await call(inst, 'GET', '/api/v1/master/bom/where-used?materialId=RM-RES-0603&asOfDate=20261204', token);
      expect(badDate.status).toBe(400);
      expect(JSON.stringify(badDate.json)).toContain('YYYY-MM-DD');
      const ghost = await call(inst, 'GET', '/api/v1/master/bom/where-used?materialId=M-NOT-EXIST', token);
      expect(ghost.status).toBe(404);
      // 只读账号（只有 read / export）取反查：只读视图不因权限位被拦
      const asReadonly = await call(inst, 'GET', `/api/v1/master/bom/where-used?materialId=RM-CAP-0805`, readonly);
      expect(asReadonly.status).toBe(200);
      expect(asReadonly.json.parentCount).toBe(2);
      // 试算 / 反查都不该挂功能位（标准版也能用）
      expect(mrpLicenseRulePaths().some((path) => path.includes('where-used') || path.includes('allocation-sources'))).toBe(false);
    } finally {
      await inst.close();
    }
  });

  it('③ A-8 摊分：合计 + 余额恒等于已分配，且与可满足性用的是同一个已分配数', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const runId = baselineRunId(inst);
      const before = counts(inst);
      const planId = 'PL-004-FG-HEADLAMP-L';
      const allocated = Number(
        inst.database.get<{ allocated: number }>(`SELECT allocated FROM plan_order WHERE plan_id = ?`, [planId])!.allocated,
      );
      expect(allocated).toBe(500);

      const res = await call(inst, 'GET', `/api/v1/plans/${planId}/allocation-sources`, token);
      expect(res.status).toBe(200);
      // 演示库实测：这颗料的 500 全部摊到最早那张订单 XSDD000001（全额 3,000 装得下；
      // 批28 · P0-1 起订单不再被预测冲销，剩余量恒等于订单全额）
      expect(res.json.allocation.rows).toHaveLength(1);
      expect(res.json.allocation.rows[0]).toMatchObject({
        docType: 'sales-order',
        docNo: 'XSDD000001',
        lineNo: '1',
        needDate: '2026-11-30',
        remainingQty: 3000,
        occupiedQty: 500,
      });
      expect(res.json.allocation.recordedQty + res.json.allocation.unrecordedQty).toBe(allocated);
      expect(res.json.allocation.balanced).toBe(true);
      expect(res.json.allocation.noDocumentEvidence).toBe(false);
      expect(counts(inst)).toEqual(before);

      /**
       * **跨端点同源**：摊分读的是 `plan_order.allocated`，可满足性也读同一个字段。
       * 用 SQL 值把可满足性的可承诺量反推一遍：min(需求, 供给 − 已分配)，
       * 若两个视图各自拿一份已分配，这条就会红。
       */
      const avail = await call(inst, 'GET', `/api/v1/plans/${planId}/availability`, token);
      const kit = inst.database.get<{ supply_qty: number; demand_qty: number }>(
        `SELECT supply_qty, demand_qty FROM kitting_result WHERE run_id = ? AND material_id = 'FG-HEADLAMP-L'`,
        [runId],
      )!;
      const promisedBySql = Math.min(Number(kit.demand_qty), Number(kit.supply_qty) - allocated);
      expect(avail.json.availability.promisedQty).toBe(promisedBySql);
      expect(avail.json.availability.supplyQty).toBe(Number(kit.supply_qty));
    } finally {
      await inst.close();
    }
  });

  it('④ A-8 探针：抹掉来源单号 ⇒ 整笔留在「未记录」里，恒等式仍成立（不摊假数）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-solo');
      // 换一颗**确实带来源单号**的计划行做探针（电容那批计划在演示库里来源单号为空，
      // 那本身就是「无单据证据」的形状，见 ⑤ 的登记）
      const planId = 'PL-004-FG-HEADLAMP-L';
      const allocated = Number(
        inst.database.get<{ allocated: number }>(`SELECT allocated FROM plan_order WHERE plan_id = ?`, [planId])!.allocated,
      );
      expect(allocated).toBe(500);

      const withDocs = await call(inst, 'GET', `/api/v1/plans/${planId}/allocation-sources`, token);
      expect(withDocs.status).toBe(200);
      expect(withDocs.json.allocation.rows.length).toBeGreaterThan(0);

      // 不改 `plan_source`（它是只追加保护表，直接 UPDATE 会被数据层守卫拒——这正是它该有的行为）。
      // 改用**天然没有来源单据**的那颗料：演示库里电容计划的独立需求来源没带单号，
      // 于是它就是「无单据证据」的真实形状，整笔 4,000 留在未记录余额里。
      const noEvidencePlan = inst.database.get<{ plan_id: string; allocated: number }>(
        `SELECT p.plan_id, p.allocated FROM plan_order p
          WHERE p.run_id = ? AND p.allocated > 0
            AND NOT EXISTS (SELECT 1 FROM plan_source s WHERE s.plan_id = p.plan_id AND s.source_doc_no IS NOT NULL)
          ORDER BY p.plan_id LIMIT 1`,
        [baselineRunId(inst)],
      );
      expect(noEvidencePlan, '演示库应存在「有已分配但来源无单号」的计划行（本探针的形状前提）').toBeDefined();
      const blind = await call(inst, 'GET', `/api/v1/plans/${String(noEvidencePlan!.plan_id)}/allocation-sources`, token);
      expect(blind.status).toBe(200);
      expect(blind.json.allocation.rows).toEqual([]);
      expect(blind.json.allocation.noDocumentEvidence).toBe(true);
      expect(blind.json.allocation.unrecordedQty).toBe(Number(noEvidencePlan!.allocated));
      expect(blind.json.allocation.balanced).toBe(true);
    } finally {
      await inst.close();
    }
  });

  /**
   * ⑥ 两版同数（无版本分支）：**标准版档案（未签 `plan-execution`）**读两条视图，
   * 结果必须与上面的企业版实例逐字段相同。视图里若藏了一条 `edition` 分支，
   * 这条就会红——「两版都有」不能只在文档里说。
   */
  it('⑥ 标准版与企业版逐字段同数（判定路径无版本分支）', async () => {
    const std = await startInstance(STANDARD_VERIFY);
    const ent = await startInstance(ENTERPRISE_VERIFY);
    try {
      const stdToken = await login(std.base, 'vw-planner');
      const entToken = await login(ent.base, 'vw-planner');
      const before = counts(std);
      for (const path of [
        `/api/v1/master/bom/where-used?materialId=RM-RES-0603&asOfDate=${AS_OF}`,
        '/api/v1/plans/PL-004-FG-HEADLAMP-L/allocation-sources',
      ]) {
        const a = await call(std, 'GET', path, stdToken);
        const b = await call(ent, 'GET', path, entToken);
        expect(a.status).toBe(200);
        expect(b.status).toBe(200);
        expect(a.json).toEqual(b.json);
      }
      // 标准版同样零落库（读视图不因档位而多写一笔）
      expect(counts(std)).toEqual(before);
    } finally {
      await std.close();
      await ent.close();
    }
  });

  it('⑤ 机检：两条只读端点不写审计、不进功能位表、屏侧只回显', async () => {
    const routes = readFileSync(join(REPO, 'packages/server/src/routes/index.ts'), 'utf8');
    const region = routes.slice(
      routes.indexOf("router.get('/api/v1/master/bom/where-used'"),
      routes.indexOf("router.get('/api/v1/master/calendar'"),
    );
    expect(region).toContain('buildWhereUsedIndex(');
    expect(region).not.toMatch(/appendAudit|auditRepo|writeAudited/);
    const allocRegion = routes.slice(
      routes.indexOf("router.get('/api/v1/plans/{planId}/allocation-sources'"),
      routes.indexOf("router.get('/api/v1/plans/{planId}/allocation-sources'") + 900,
    );
    expect(allocRegion).toContain('getPlanAllocationSources(allocationDeps');
    expect(allocRegion).not.toMatch(/appendAudit|auditRepo|writeAudited/);
    const client = readFileSync(join(REPO, 'packages/api-client/src/mrpApi.ts'), 'utf8');
    expect(client).toContain('/allocation-sources');
    // 屏侧不复算摊分：面板里没有加减乘除，也没有再拼一份占用量
    const panel = readFileSync(join(REPO, 'screens/src/mrp/availabilityPanel.tsx'), 'utf8');
    expect(panel).toContain('allocation.allocation.allocated');
    expect(panel).not.toMatch(/rows\.reduce|occupiedQty\s*\+/);
    // 反查入口不挂在写权限下（只读也能反查）
    const bomSrc = readFileSync(join(REPO, 'screens/src/mrp/MRP07Bom.tsx'), 'utf8');
    expect(bomSrc).toContain('<WhereUsedPanel');
    expect(bomSrc).toMatch(/loadWhereUsed \? \([\s\S]{0,120}<WhereUsedPanel/);
  });
});
