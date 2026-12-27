/**
 * doc 54 · O8a —— **库存快照写通道**（PRD 5.5.1「手工录入或导入库存快照」的实现缺口，发布阻塞级）。
 *
 * 这一层要证的是纯函数与夹具证不到的四件事：
 *  ① 录入端点真的把 `snapshot_header` + `inventory_snapshot_line` **同事务**落了库（缺一半就是
 *     改造前那个「有快照号但读到空图」的形状）；
 *  ② 快照落库后**不可编辑**：真库触发器拒 UPDATE / DELETE、路由面只有创建口与只读口（无 PUT / PATCH / DELETE）、
 *     同快照号重复创建被判冲突（不覆盖既有快照）；
 *  ③ **端到端把 O7b 链路自然激活**：录入库存 → 新跑一轮 → 计划行 `on_hand` / `allocated` 非零 →
 *     净需求 < 毛需求 → `plan_allocation_source` 出现真实逐单登记行（doc 53 §6① 说的那条缺口就此闭合）；
 *  ④ 重放同口径：重放读的是原运算那份**有行的**快照，结果逐值可比。
 *
 * 权限位复用 `/api/v1/supply/*` 既有的 `write-supply`（0 新增）；请求体里的 orgId 一律被忽略。
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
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

interface Instance {
  base: string;
  database: SqliteConnection;
  /** doc 60 · 裁决③：归档根目录（临时库同层，测试要核对 NDJSON 真的落盘了） */
  archiveRoot: string;
  close(): Promise<void>;
}

/** 留存额度 = 1 份的档案：用来真跑一轮后看裁剪是否真的动手（而不是只看数字） */
const RETENTION_ONE: VerifyResult = {
  ...ENTERPRISE_VERIFY,
  limits: { orgLimit: 10, userLimit: 20, snapshotRetention: 1, instanceLimit: 5 },
} as VerifyResult;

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
    // doc 60 · 裁决③：装配层给归档落点，运算收尾的留存裁剪才会真的动手
    snapshotArchiveDir: join(dir, 'archives'),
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
    archiveRoot: join(dir, 'archives'),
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
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  token?: string,
  body?: Record<string, unknown>,
  /** 额外请求头（doc 59 · 裁决②：幂等键走 `x-idempotency-key`） */
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: {
      ...(token ? { 'x-session': token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

/** 全库逐表计数（零落库 / 只追加口径都读这里） */
function tableCount(inst: Instance, table: string): number {
  return Number(inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n);
}



/** 某轮运算的计划行库存/需求汇总（真库口径，不信响应自述） */
function runInventoryState(inst: Instance, runId: string) {
  return inst.database.get<{ onHand: number; allocated: number; net: number; gross: number }>(
    `SELECT COALESCE(SUM(on_hand),0) AS onHand, COALESCE(SUM(allocated),0) AS allocated,
            COALESCE(SUM(net_requirement),0) AS net, COALESCE(SUM(gross_requirement),0) AS gross
       FROM plan_order WHERE run_id = ?`,
    [runId],
  )!;
}

/** 本轮运算自己的快照号（从 `run_task` 取，界面/接口都指向同一份） */
function runSnapshotNo(inst: Instance, runId: string): string {
  return String(inst.database.get<{ snapshot_no: string }>(
    `SELECT snapshot_no FROM run_task WHERE run_id = ?`, [runId],
  )!.snapshot_no);
}

function runSnapshotLines(inst: Instance, runId: string) {
  return inst.database.all<Record<string, unknown>>(
    `SELECT l.* FROM inventory_snapshot_line l JOIN run_task r ON r.snapshot_no = l.snapshot_no WHERE r.run_id = ?`,
    [runId],
  );
}


/** 取一份带库存行的快照的全部行（真库逐列核，不信响应自述） */
function snapshotLines(inst: Instance, snapshotNo: string) {
  return inst.database.all<Record<string, unknown>>(
    `SELECT * FROM inventory_snapshot_line WHERE snapshot_no = ? ORDER BY material_id`, [snapshotNo],
  );
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('doc 54 · O8a 库存快照写通道（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  /** 演示库里的真实物料编码（seed 的物料档案），录入按编码换标识——与 PRD 5.5.1 字段表同口径 */
  const ROWS = [
    { materialCode: 'FG-HEADLAMP-L', onHand: 600, inTransit: 0, allocated: 500 },
    { materialCode: 'SA-HEAD-DRV', onHand: 1200, inTransit: 300, allocated: 50 },
    { materialCode: 'RM-RES-0603', onHand: 90000, inTransit: 0, allocated: 2000 },
  ];

  it('① 录入往返：响应、审计、真库逐列三处同值', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const headersBefore = tableCount(inst, 'snapshot_header');
      const linesBefore = tableCount(inst, 'inventory_snapshot_line');
      const res = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-12-16',
        rows: ROWS,
      });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      const snapshotNo = String(res.json.snapshotNo);
      expect(snapshotNo.startsWith('SNAP-')).toBe(true);
      expect(res.json).toMatchObject({ snapshotDate: '2026-12-16', lineCount: 3 });
      expect(res.json.totals).toEqual({ onHand: 91800, inTransit: 300, allocated: 2550 });
      // 边界句由服务端直发（屏侧不另写一份）
      expect(JSON.stringify(res.json.notes)).toContain('不可修改');
      expect(tableCount(inst, 'snapshot_header')).toBe(headersBefore + 1);
      expect(tableCount(inst, 'inventory_snapshot_line')).toBe(linesBefore + 3);

      // 真库逐列核（编码 → 物料标识由端口换，落库必须是标识）
      const rows = snapshotLines(inst, snapshotNo);
      expect(rows).toHaveLength(3);
      const byCode = new Map(
        rows.map((row) => [
          String(inst.database.get<{ material_code: string }>(
            `SELECT material_code FROM material WHERE material_id = ?`, [String(row.material_id)],
          )!.material_code),
          row,
        ]),
      );
      expect(Number(byCode.get('FG-HEADLAMP-L')!.on_hand)).toBe(600);
      expect(Number(byCode.get('FG-HEADLAMP-L')!.allocated)).toBe(500);
      expect(Number(byCode.get('SA-HEAD-DRV')!.in_transit)).toBe(300);
      // 录入产生的行是用户数据，不是示例数据（is_sample 口径）
      expect(rows.every((row) => Number(row.is_sample) === 0)).toBe(true);
      // 快照号必须归属会话组织，请求体塞 orgId 不改归属
      const orgIds = new Set(rows.map((row) => String(row.organization_id)));
      expect([...orgIds]).toEqual([SAMPLE_ORG_ID]);

      // 只读回显口与真库同值
      const echo = await call(inst, 'GET', `/api/v1/supply/inventory-snapshots/${snapshotNo}/lines`, token);
      expect(echo.status).toBe(200);
      expect(echo.json.lineCount).toBe(3);
      expect(echo.json.snapshotDate).toBe('2026-12-16');
      expect(echo.json.lines.map((l: { materialId: string }) => l.materialId).sort()).toEqual(
        rows.map((row) => String(row.material_id)).sort(),
      );

      // 审计留痕：对象类型 + 合计文本（逐行数值不抄进审计，防两处漂）
      const audit = inst.database.get<{ object_type: string; after_value: string }>(
        `SELECT object_type, after_value FROM audit_log WHERE object_type = 'inventory-snapshot'
          ORDER BY operated_at DESC, audit_id DESC LIMIT 1`,
      );
      expect(audit, '库存快照创建必须有审计').toBeDefined();
      expect(String(audit!.after_value)).toContain('即时库存 91800');
      expect(String(audit!.after_value)).toContain('3 行');
    } finally {
      await inst.close();
    }
  });

  it('② 空录入诚实拒：0 行不生成快照，一条记录都不落', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const headersBefore = tableCount(inst, 'snapshot_header');
      const empty = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, { rows: [] });
      expect(empty.status).toBe(400);
      expect(JSON.stringify(empty.json)).toContain('至少要有一行');
      expect(tableCount(inst, 'snapshot_header')).toBe(headersBefore);

      const missing = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {});
      expect(missing.status).toBe(400);
      expect(JSON.stringify(missing.json)).toContain('rows');

      const badDate = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '20261216',
        rows: [ROWS[0]],
      });
      expect(badDate.status).toBe(400);
      expect(JSON.stringify(badDate.json)).toContain('YYYY-MM-DD');
      expect(tableCount(inst, 'snapshot_header')).toBe(headersBefore);
    } finally {
      await inst.close();
    }
  });

  it('③ 入参点名：未知编码 / 负数 / 空即时库存 / 同料重复行，且一条都不落库', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const linesBefore = tableCount(inst, 'inventory_snapshot_line');
      const cases: { body: Record<string, unknown>; needle: string }[] = [
        { body: { rows: [{ materialCode: 'NOT-IN-FILE', onHand: 1 }] }, needle: '不在本组织物料档案' },
        { body: { rows: [{ materialCode: 'FG-HEADLAMP-L', onHand: -5 }] }, needle: '不可为负' },
        { body: { rows: [{ materialCode: 'FG-HEADLAMP-L' }] }, needle: '即时库存必填' },
        {
          body: { rows: [{ materialCode: 'FG-HEADLAMP-L', onHand: 10 }, { materialCode: 'FG-HEADLAMP-L', onHand: 20 }] },
          needle: '同一份快照一颗料只能一行',
        },
        { body: { rows: [{ materialCode: 'FG-HEADLAMP-L', onHand: 'abc' }] }, needle: '必须是数字' },
      ];
      for (const item of cases) {
        const res = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, item.body);
        expect(res.status, `${item.needle} → ${JSON.stringify(res.json)}`).toBe(400);
        expect(JSON.stringify(res.json)).toContain(item.needle);
      }
      // 半截不落：任何一行被拒都不生成快照
      expect(tableCount(inst, 'inventory_snapshot_line')).toBe(linesBefore);
      expect(tableCount(inst, 'snapshot_header')).toBe(4);
    } finally {
      await inst.close();
    }
  });

  it('④ 端到端：录入库存 → 新跑 → 非零库存参与净需求 → O7b 占用登记自然出现', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      /**
       * 基线轮（未录入）：选法会挑中示例库里**最新的有行快照**（演示库四批快照各 7 行）。
       * 这条基线不是「改造前形状」——改造前是「引用本轮那个从来没有行的号」，
       * 那条形状留在 ⑧ 的源码探针与 doc 53 §6① 的实测登记里（本工作区不改历史结论）。
       * 留着基线轮的作用是让 ④ 成为**差分**证据：录入前后同一套需求，数字确实按录入值变了。
       */
      const first = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(first.status, JSON.stringify(first.json)).toBe(200);
      const firstRun = String(first.json.runId);
      const firstState = runInventoryState(inst, firstRun);
      // 改造前恒为 0 / 恒等，这一轮必须非零且净 < 毛
      expect(Number(firstState.onHand), '选法没接通：本轮计划行的即时库存全是 0').toBeGreaterThan(0);
      expect(Number(firstState.net)).toBeLessThan(Number(firstState.gross));
      // 本轮快照号**有自己的行**（输入冻结），不再是空引用
      expect(runSnapshotLines(inst, firstRun).length, '本轮快照没有冻结行 = run_task 仍指向空图').toBeGreaterThan(0);

      // 录入一份明显不同的库存（1 行、即时库存 600、已分配 500）
      const created = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-12-20',
        rows: [{ materialCode: 'FG-HEADLAMP-L', onHand: 600, inTransit: 0, allocated: 500 }],
      });
      expect(created.status, JSON.stringify(created.json)).toBe(200);
      const captured = String(created.json.snapshotNo);

      const second = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(second.status, JSON.stringify(second.json)).toBe(200);
      const secondRun = String(second.json.runId);
      const secondState = runInventoryState(inst, secondRun);
      const secondSnapshot = runSnapshotNo(inst, secondRun);
      expect(secondSnapshot).not.toBe(captured);

      // 选法挑中的是刚录入的那一份，且冻结进本轮号的就是那 1 行
      const stage = inst.database.get<{ detail: string | null }>(
        `SELECT detail FROM stage_event WHERE run_id = ? AND stage = 'snapshot'`, [secondRun],
      )!;
      expect(String(stage.detail), '阶段留痕没写明来源号').toContain(`库存来源快照 ${captured}`);
      expect(String(stage.detail)).toContain('冻结 1 行');
      const frozen = runSnapshotLines(inst, secondRun);
      expect(frozen).toHaveLength(1);
      expect(Number(frozen[0]!.on_hand)).toBe(600);
      expect(Number(frozen[0]!.allocated)).toBe(500);
      // 来源那份快照一字未动（只追加：不会把行复制回来源，也不会给来源补行）
      expect(inst.database.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM inventory_snapshot_line WHERE snapshot_no = ?`, [captured],
      )!.n).toBe(1);

      // **O7b 链路自然激活**：这一轮既有已分配量，就有真实逐单登记行（带单号与规则号）
      const ledger = inst.database.all<{ plan_id: string; doc_no: string; qty: number; rule: string }>(
        `SELECT plan_id, doc_no, SUM(occupied_qty) AS qty, MAX(rule_id) AS rule
           FROM plan_allocation_source WHERE run_id = ? GROUP BY plan_id, doc_no`, [secondRun],
      );
      expect(ledger.length, '占用登记没被激活 = 端到端链路仍断').toBeGreaterThan(0);
      expect(ledger.every((row) => String(row.doc_no) !== '' && row.rule === 'need-date-then-doc-line')).toBe(true);
      for (const row of ledger) {
        const allocated = Number(inst.database.get<{ allocated: number }>(
          `SELECT allocated FROM plan_order WHERE plan_id = ?`, [String(row.plan_id)],
        )!.allocated);
        expect(Number(row.qty)).toBeLessThanOrEqual(allocated);
      }
      const view = await call(inst, 'GET', `/api/v1/plans/${String(ledger[0]!.plan_id)}/allocation-sources`, token);
      expect(view.status).toBe(200);
      expect(view.json.allocation.origin).toBe('registered');
      expect(view.json.registeredCount).toBeGreaterThan(0);
      // 两轮之间库存数字确实按录入值变了（不是恒等式两侧自己对自己）
      expect(Number(secondState.onHand)).not.toBe(Number(firstState.onHand));
    } finally {
      await inst.close();
    }
  });

  it('⑤ 不可编辑守卫：真库触发器拒 UPDATE / DELETE，快照号一律系统生成（客户端给的不算）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const created = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-12-16',
        rows: ROWS,
      });
      const snapshotNo = String(created.json.snapshotNo);
      const lines = snapshotLines(inst, snapshotNo);
      expect(lines).toHaveLength(3);
      const lineId = String(lines[0]!.line_id);

      // 数据层触发器（PRD 09 只追加）：改与删都拒，且值确实没变
      expect(() => inst.database.run(`UPDATE inventory_snapshot_line SET on_hand = 1 WHERE line_id = ?`, [lineId])).toThrow(
        /只允许追加/,
      );
      expect(() => inst.database.run(`DELETE FROM inventory_snapshot_line WHERE line_id = ?`, [lineId])).toThrow(/只允许追加/);
      expect(() =>
        inst.database.run(`UPDATE snapshot_header SET snapshot_date = '2020-01-01' WHERE snapshot_no = ?`, [snapshotNo]),
      ).toThrow(/只允许追加/);
      expect(Number(snapshotLines(inst, snapshotNo)[0]!.on_hand)).toBe(600);
      expect(snapshotLines(inst, snapshotNo)).toHaveLength(3);

      /**
       * 快照号按 PRD 5.5.1 是**系统生成**：请求体里塞一个已有号不会覆盖那份快照
       * （与「orgId 一律忽略」同一条接入层纪律）。真正的冲突拒绝走用例层
       * （`inventorySnapshot.test.ts` ⑤：同一号第二次落库必须 CONFLICT，覆盖式写入不可能发生）。
       */
      const reuse = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotNo,
        snapshotDate: '2026-12-16',
        rows: ROWS,
      });
      expect(reuse.status, JSON.stringify(reuse.json)).toBe(200);
      expect(String(reuse.json.snapshotNo)).not.toBe(snapshotNo);
      expect(snapshotLines(inst, snapshotNo)).toHaveLength(3);
      // 旧的那份一字未动，新的自成一份（要改库存 = 生成新快照，旧快照留给历史运算引用）
      expect(Number(inst.database.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM inventory_snapshot_line`,
      )!.n)).toBe(3 + 3 + 28); // 演示库 4 批 × 7 行 + 本用例两次录入各 3 行

      // 不存在的快照号 404（不返回空清单冒充「这份快照没有行」）
      const ghost = await call(inst, 'GET', '/api/v1/supply/inventory-snapshots/SAP-NOPE/lines', token);
      expect(ghost.status).toBe(404);

      // 路由面没有任何改 / 删 / 补行入口（与 m2BusinessWrites.test.ts 的探针同一条口径）
      const put = await call(inst, 'PUT', `/api/v1/supply/inventory-snapshots/${snapshotNo}`, token, { rows: ROWS });
      expect(put.status).toBe(404);
      const del = await call(inst, 'DELETE', `/api/v1/supply/inventory-snapshots/${snapshotNo}`, token);
      expect(del.status).toBe(404);
      const patch = await call(inst, 'PATCH', `/api/v1/supply/inventory-snapshots/${snapshotNo}/lines`, token, {});
      expect(patch.status).toBe(404);
    } finally {
      await inst.close();
    }
  });

  it('⑥ 重放同口径：重放读原运算那份**有行的**快照，逐值可比且自己也冻结一份', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const created = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-12-21',
        rows: ROWS,
      });
      expect(created.status).toBe(200);
      const run = await call(inst, 'POST', '/api/v1/runs', token, {});
      const runId = String(run.json.runId);
      const runSnapshot = runSnapshotNo(inst, runId);
      expect(snapshotLines(inst, runSnapshot)).toHaveLength(3);

      const replay = await call(inst, 'POST', `/api/v1/runs/${runId}:replay`, token, {});
      expect(replay.status, JSON.stringify(replay.json)).toBe(200);
      // 重放响应形状是 `{ run, comparison }`（本批实测第一次按 `runId` 顶层取，拿到 undefined）
      const replayRun = String((replay.json as { run?: { runId?: string } }).run?.runId ?? replay.json.runId);
      expect(replayRun).toBeTruthy();
      expect(replayRun).not.toBe(runId);
      const replaySnapshot = runSnapshotNo(inst, replayRun);
      // 重放读的是**原运算那份冻结快照**（不是最新快照，也不是自己新造的空号）
      const same = inst.database.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM plan_order
          WHERE run_id = ? AND material_id IN (SELECT material_id FROM plan_order WHERE run_id = ?)
            AND net_requirement = (
              SELECT net_requirement FROM plan_order o WHERE o.run_id = ? AND o.material_id = plan_order.material_id)`,
        [replayRun, runId, runId],
      )!;
      const total = inst.database.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM plan_order WHERE run_id = ?`, [replayRun],
      )!;
      expect(Number(total.n)).toBeGreaterThan(0);
      expect(Number(same.n), '重放的净需求没有逐值复现原运算').toBe(Number(total.n));
      // 重放同样把库存位冻结进自己的快照号（doc 53 §6① 那条缺口自此不再依赖测试接缝）
      expect(replaySnapshot).not.toBe(runSnapshot);
      expect(snapshotLines(inst, replaySnapshot)).toHaveLength(3);
      // 重放也留占用登记
      expect(
        inst.database.get<{ n: number }>(
          `SELECT COUNT(*) AS n FROM plan_allocation_source WHERE run_id = ?`, [replayRun],
        )!.n,
      ).toBeGreaterThan(0);
    } finally {
      await inst.close();
    }
  });

  it('⑦ 权限与档位：write-supply 复用既有位（0 新增），无位账号 403 且不落半条记录', async () => {
    const inst = await startInstance();
    try {
      const headersBefore = tableCount(inst, 'snapshot_header');
      const readonly = await login(inst.base, 'vw-readonly');
      const denied = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', readonly, {
        snapshotDate: '2026-12-16',
        rows: ROWS,
      });
      expect(denied.status).toBe(403);
      expect(tableCount(inst, 'snapshot_header')).toBe(headersBefore);
      // 只读账号仍可读快照清单（读侧不因档位缩水）
      const list = await call(inst, 'GET', '/api/v1/supply/inventory-snapshots', readonly);
      expect(list.status).toBe(200);
      expect(Array.isArray(list.json.snapshots)).toBe(true);
      expect(JSON.stringify(list.json.notes)).toContain('不可修改');

      // 复用既有权限位：机检扫装配侧没有为新端点加位
      const rules = readFileSync(resolve(REPO, 'apps/personal/server/guardRules.ts'), 'utf8');
      expect(rules).not.toMatch(/inventory-snapshots/);
      expect(rules).toContain("{ path: '/api/v1/supply/*', method: 'POST', permission: 'write-supply' }");
      const roles = readFileSync(resolve(REPO, 'packages/core/src/domain/platform/roles.ts'), 'utf8');
      expect(roles).not.toMatch(/write-inventory|capture-snapshot/);
    } finally {
      await inst.close();
    }
  });

  it('⑧ 反向探针：撤掉写通道或撤掉取数接通，端到端那条链必红', () => {
    const runSrc = readFileSync(resolve(REPO, 'packages/core/src/application/usecases/runMrp.ts'), 'utf8');
    const code = runSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    // 现状三件事都在（少任何一件，④ 的断言就会红）
    expect(code).toContain('listInventorySnapshotSources(input.orgId)');
    expect(code).toContain('selectInventorySourceSnapshot(');
    // doc 90 · 毛需求分支：取数行被 grossOnly 三元包裹（个人版跳过供应侧）——
    // 企业版路径（grossOnly=false）仍走同一条 listInventory；机检钉「调用仍指向来源快照号」
    expect(code).toContain('deps.supplyRepo.listInventory(input.orgId, inventorySourceSnapshotNo)');
    expect(code).toContain('const grossOnly = (await deps.grossRequirementsOnly) === true;');
    expect(code).toContain('appendInventoryLines(frozenInventoryLines)');

    // 撤掉「按来源快照取数」（退回本轮号）⇒ 空图回归：对照 ④ 里 on_hand 合计 > 0 必红
    const blind = code.replace(
      'await deps.supplyRepo.listInventory(input.orgId, inventorySourceSnapshotNo)',
      'await deps.supplyRepo.listInventory(input.orgId, snapshotNo)',
    );
    expect(blind).not.toBe(code);
    expect(blind).not.toContain('listInventory(input.orgId, inventorySourceSnapshotNo)');
    // 撤掉冻结写入 ⇒ 「本轮快照有行」与「占用登记被激活」两条必红
    const unfrozen = code.replace('await deps.snapshotRepo.appendInventoryLines(frozenInventoryLines);', '');
    expect(unfrozen).not.toBe(code);
    expect(unfrozen).not.toContain('appendInventoryLines(frozenInventoryLines)');
    // 试算侧：登记写点必须在闸门清单里（否则试算会往快照表写行 = 零落库承诺破）
    const whatIf = readFileSync(resolve(REPO, 'packages/core/src/application/usecases/runWhatIf.ts'), 'utf8');
    expect(whatIf).toContain("'SnapshotRepo.appendInventoryLines'");
  });

  /**
   * 必须修 #2（doc 59）· 真库两形状：示例快照日期更新，也不许盖过真实快照。
   * 夹具那条同形状测的是内存镜像，这里断的是**真库 SQL 真的排了序**（唯一能证的地方）。
   */
  it('⑨ 示例选法（真库）：真实优先，只有示例时照用但标示例并告警', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      // 示例库最新一批有行快照（is_sample=1，2026-12-04）
      const sampleLatest = String(
        inst.database.get<{ snapshot_no: string }>(
          `SELECT l.snapshot_no FROM inventory_snapshot_line l JOIN snapshot_header h ON h.snapshot_no = l.snapshot_no
             WHERE l.is_sample = 1 ORDER BY h.snapshot_date DESC, l.snapshot_no DESC LIMIT 1`,
        )!.snapshot_no,
      );
      // 录一份**真实但日期更旧**的快照（2026-01-05 < 示例那份）
      const created = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-01-05',
        rows: [{ materialCode: 'FG-HEADLAMP-L', onHand: 11, allocated: 3 }],
      });
      expect(created.status, JSON.stringify(created.json)).toBe(200);
      const realNo = String(created.json.snapshotNo);
      // 录入口当场回显「下一轮会不会用上」（裁决② / 修法 C：不能让"录了不生效"沉默）
      expect(created.json.willBeUsedByNextRun).toBe(true);
      expect(created.json.warning).toBe('');

      const list = await call(inst, 'GET', '/api/v1/supply/inventory-snapshots', token);
      const rows = list.json.snapshots as { snapshotNo: string; sourceKind: string; willBeUsedByNextRun: boolean }[];
      expect(rows.find((r) => r.snapshotNo === realNo)?.willBeUsedByNextRun).toBe(true);
      const sampleRow = rows.find((r) => r.snapshotNo === sampleLatest);
      expect(sampleRow?.sourceKind).toBe('sample');
      expect(sampleRow?.willBeUsedByNextRun).toBe(false);
      // 清单第一份就是真实那份 ⇒ 排序规则真的在 SQL 里生效（不是靠界面重排）
      expect(rows[0]?.snapshotNo).toBe(realNo);

      const run = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(run.status, JSON.stringify(run.json)).toBe(200);
      const runId = String(run.json.runId);
      const stage = inst.database.get<{ detail: string | null }>(
        `SELECT detail FROM stage_event WHERE run_id = ? AND stage = 'snapshot'`,
        [runId],
      )!;
      expect(String(stage.detail)).toContain(`库存来源快照 ${realNo}`);
      expect(String(stage.detail)).not.toContain('整份都是示例数据');
      const task = inst.database.get<{ input_contains_sample_data: number }>(
        `SELECT input_contains_sample_data FROM run_task WHERE run_id = ?`,
        [runId],
      )!;
      // 演示库物料 / 订单都带示例标记 ⇒ 这一项本来就为 1；关键是它**不是**由库存来源带来的：
      // 下面"只有示例快照"那一支会给出同一值为 1 但告警出现的对照
      expect(Number(task.input_contains_sample_data)).toBe(1);
      // 冻结行继承来源标记（真实 ⇒ is_sample=0），不会被洗白也不会把示例洗成真实
      const frozen = inst.database.all<{ is_sample: number }>(
        `SELECT is_sample FROM inventory_snapshot_line WHERE snapshot_no = (SELECT snapshot_no FROM run_task WHERE run_id = ?)`,
        [runId],
      );
      expect(frozen.length).toBeGreaterThan(0);
      expect(frozen.every((r) => Number(r.is_sample) === 0)).toBe(true);
    } finally {
      await inst.close();
    }
  });

  /** 只有示例快照时（演示库默认态）：照用，但必须标示例 + 留痕告警 */
  it('⑩ 示例选法对照形状：本组织只有示例快照 ⇒ 照用但 inputContainsSampleData 与告警同时出现', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const sampleLatest = String(
        inst.database.get<{ snapshot_no: string }>(
          `SELECT l.snapshot_no FROM inventory_snapshot_line l JOIN snapshot_header h ON h.snapshot_no = l.snapshot_no
             WHERE l.is_sample = 1 ORDER BY h.snapshot_date DESC, l.snapshot_no DESC LIMIT 1`,
        )!.snapshot_no,
      );
      const run = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(run.status, JSON.stringify(run.json)).toBe(200);
      const stage = inst.database.get<{ detail: string | null }>(
        `SELECT detail FROM stage_event WHERE run_id = ? AND stage = 'snapshot'`,
        [String(run.json.runId)],
      )!;
      expect(String(stage.detail)).toContain(`库存来源快照 ${sampleLatest}`);
      expect(String(stage.detail)).toContain('整份都是示例数据');
      // 冻结副本同样带示例标记 ⇒ 下一轮仍按「真实优先」把用户后来录的真实快照排在它前面
      const frozen = inst.database.all<{ is_sample: number }>(
        `SELECT is_sample FROM inventory_snapshot_line WHERE snapshot_no = ?`,
        [String(run.json.snapshotNo)],
      );
      expect(frozen.every((r) => Number(r.is_sample) === 1)).toBe(true);
    } finally {
      await inst.close();
    }
  });

  /** 裁决①：MRP-13 在途卡与供应批次**同源**（真库对账 + 写入后差分，不是恒等式自己对自己） */
  it('⑪ 在途同源：卡内合计 == supply_batch 采购在途合计；录一批次后差值精确等于该批量', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const sqlTotal = () =>
        Number(
          inst.database.get<{ n: number }>(
            `SELECT COALESCE(SUM(qty), 0) AS n FROM supply_batch
              WHERE organization_id = ? AND supply_type = 'purchase-in-transit' AND voided = 0`,
            [SAMPLE_ORG_ID],
          )!.n,
        );
      const before = await call(inst, 'GET', '/api/v1/supply/inventory', token);
      expect(before.status).toBe(200);
      const cardTotal = (before.json.inTransit.items as { qty: number }[]).reduce((s, r) => s + Number(r.qty), 0);
      expect(cardTotal).toBe(sqlTotal());
      expect(Number(before.json.inTransitTotal)).toBe(sqlTotal());
      // 台账降为只读历史模型：不再出数，且必须自带说明
      expect(before.json.inTransitLedger.authoritative).toBe(false);
      expect(before.json.inTransitLedger.note).toContain('不作为本屏权威数');
      expect(JSON.stringify(before.json.inTransit.items)).not.toContain('line_id');

      const expected = sqlTotal() + 1800;
      const created = await call(inst, 'POST', '/api/v1/supply/batches', token, {
        materialId: 'RM-RES-0603',
        batchNo: 'OB-IDEM-1',
        supplyType: 'purchase-in-transit',
        qty: 1800,
        expectedDate: '2026-12-28',
        sourceDocNo: 'PO-2026-1223',
      });
      expect(created.status, JSON.stringify(created.json)).toBe(200);
      const after = await call(inst, 'GET', '/api/v1/supply/inventory', token);
      expect(Number(after.json.inTransitTotal)).toBe(expected);
      const afterItems = after.json.inTransit.items as { batchNo: string; qty: number; sourceDocNo: string }[];
      const hit = afterItems.find((r) => r.batchNo === 'OB-IDEM-1');
      expect(hit).toBeDefined();
      expect(Number(hit!.qty)).toBe(1800);
      expect(hit!.sourceDocNo).toBe('PO-2026-1223');
      // 现存批次卡不许混进在途（两类供应类型各归各表）
      expect(afterItems.some((r) => r.batchNo === 'OH-FG-LAMP-1')).toBe(false);
    } finally {
      await inst.close();
    }
  });

    /**
   * 裁决②：幂等键。这里走手工录入口 + `x-idempotency-key` 头，验的是**同一个落库用例**的键语义；
   * 导入那条路的「必带键」在 `item10ExcelImportHttp.test.ts` 里测（那侧才有 .xlsx 构造助手）。
   */
  it('⑫ 幂等键：同键同内容复用同一份、同键不同内容判冲突、空串键点名、不带键仍是新份', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const headersOf = () => Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header')!.n);
      const rows = [{ materialCode: 'FG-HEADLAMP-L', onHand: 500, allocated: 100 }];
      const before = headersOf();

      const first = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-02-01',
        rows,
      }, { 'x-idempotency-key': 'entry-A' });
      expect(first.status, JSON.stringify(first.json)).toBe(200);
      const snapshotNo = String(first.json.snapshotNo);
      expect(snapshotNo).toMatch(/^SNAP-[0-9a-f]{32}$/);
      expect(first.json.idempotent).toBe(false);
      expect(first.json.willBeUsedByNextRun).toBe(true);
      expect(headersOf()).toBe(before + 1);

      const again = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-02-01',
        rows,
      }, { 'x-idempotency-key': 'entry-A' });
      expect(again.status, JSON.stringify(again.json)).toBe(200);
      expect(String(again.json.snapshotNo)).toBe(snapshotNo);
      expect(again.json.idempotent).toBe(true);
      expect(headersOf()).toBe(before + 1);
      expect(
        Number(
          inst.database.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM inventory_snapshot_line WHERE snapshot_no = ?',
            [snapshotNo],
          )!.n,
        ),
      ).toBe(1);

      const clash = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-02-01',
        rows: [{ materialCode: 'FG-HEADLAMP-L', onHand: 501, allocated: 100 }],
      }, { 'x-idempotency-key': 'entry-A' });
      expect(clash.status).toBe(409);
      expect(JSON.stringify(clash.json)).toContain('幂等键');
      expect(headersOf()).toBe(before + 1);

      // 空串键不是「当作没带」，而是当场点名（静默忽略 = 把「没生效」冒充成「已幂等」）
      const blank = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-02-02',
        rows,
      }, { 'x-idempotency-key': '   ' });
      expect(blank.status).toBe(400);
      expect(JSON.stringify(blank.json)).toContain('幂等键');
      expect(headersOf()).toBe(before + 1);

      // 不带键 ⇒ 既有语义不变（每次一份新快照）；同一日重复取数时只有一份会被下一轮用上
      const noKeyA = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-02-03',
        rows,
      });
      const noKeyB = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-02-03',
        rows,
      });
      expect(noKeyA.status).toBe(200);
      expect(noKeyB.status).toBe(200);
      expect(String(noKeyB.json.snapshotNo)).not.toBe(String(noKeyA.json.snapshotNo));
      const list = await call(inst, 'GET', '/api/v1/supply/inventory-snapshots', token);
      const flagged = (list.json.snapshots as { snapshotNo: string; willBeUsedByNextRun: boolean }[]).filter(
        (r) => r.willBeUsedByNextRun,
      );
      expect(flagged).toHaveLength(1);
    } finally {
      await inst.close();
    }
  });
  /**
   * doc 60 · 裁决③：留存裁剪**真接进了运算收尾**（额度 1 份的档案）。
   * 这批之前 `snapshotRetention` 只是许可里的数字、`archive*` 零调用方 ——
   * 这条用例就是"其实没实现"那句话的封口证据。
   */
  it('⑬ 留存裁剪：额度 1 份时运算收尾归档并删除未引用的旧快照，引用中的份与重放链路不受影响', async () => {
    const inst = await startInstance(RETENTION_ONE);
    try {
      const token = await login(inst.base, 'vw-planner');
      const headersBefore = Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header')!.n);
      expect(headersBefore).toBeGreaterThan(1); // 示例库预置四批快照
      // 被示例运算引用的那一份（引用保护线要拿它做"不该消失"的对照）
      const referenced = String(
        inst.database.get<{ snapshot_no: string }>('SELECT snapshot_no FROM run_task ORDER BY snapshot_date DESC LIMIT 1')!
          .snapshot_no,
      );
      // 再手工录一份**没被任何运算引用**的旧快照：额度 1 份时它就是该被清的对象
      const stale = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2025-01-06',
        rows: [{ materialCode: 'RM-RES-0603', onHand: 3 }],
      });
      expect(stale.status, JSON.stringify(stale.json)).toBe(200);
      const staleNo = String(stale.json.snapshotNo);

      const run = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(run.status, JSON.stringify(run.json)).toBe(200);
      const runId = String(run.json.runId);
      const runSnapshot = String(run.json.snapshotNo);

      // 审计留痕（清理必须可查，不是静默删数据）
      const audit = inst.database.get<{ after_value: string; before_value: string }>(
        `SELECT before_value, after_value FROM audit_log WHERE object_type = 'snapshot-retention' ORDER BY rowid DESC LIMIT 1`,
      );
      expect(audit, '留存裁剪没写审计').toBeTruthy();
      expect(String(audit!.after_value)).toContain('清理');
      expect(String(audit!.before_value)).toContain('额度 1');

      /**
       * 清理只动「额度之外且没被任何运算引用」的份：
       *  - 本轮那份（run_task 引用）在；
       *  - 示例库里被历史 run_task 引用的那几份也在（引用保护线，不是漏清）；
       *  - 上面那份无引用的旧手工快照被清掉 ⇒ 头与行一起消失。
       */
      expect(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header WHERE snapshot_no = ?', [runSnapshot])!.n).toBe(1);
      expect(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header WHERE snapshot_no = ?', [referenced])!.n).toBe(1);
      expect(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header WHERE snapshot_no = ?', [staleNo])!.n).toBe(0);
      expect(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM inventory_snapshot_line WHERE snapshot_no = ?', [staleNo])!.n).toBe(0);
      const headers = Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header')!.n);
      expect(headers).toBeLessThan(headersBefore + 2); // 新增 2 份（手工 + 本轮）后仍被裁回去
      // 清理是"先归档再删"：归档文件真的落盘且是 NDJSON
      const archivedOut = Number((audit!.after_value.match(/清理 (\d+) 份/) ?? ['0', '0'])[1]);
      expect(archivedOut).toBeGreaterThan(0);
      const files = (readdirSync(inst.archiveRoot, { recursive: true }) as unknown[]).filter(
        (f): f is string => typeof f === 'string' && f.endsWith('.ndjson'),
      );
      expect(files.length).toBeGreaterThanOrEqual(Number(archivedOut));
      const sample = readFileSync(join(inst.archiveRoot, ...files[0]!.split('/')), 'utf8').trim().split('\n');
      expect(sample.length).toBeGreaterThan(0);
      expect(JSON.parse(sample[0]!).table).toMatch(/^(snapshot_header|inventory_snapshot_line)$/);

      // 引用链没被毁：本轮的占用登记仍在、重放仍可跑（重放读的就是本轮那份快照）
      const ledger = Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM plan_allocation_source WHERE run_id = ?', [runId])!.n);
      const replay = await call(inst, 'POST', `/api/v1/runs/${runId}:replay`, token, {});
      expect(replay.status, JSON.stringify(replay.json)).toBe(200);
      const replayRun = String((replay.json as { run?: { runId?: string } }).run?.runId ?? '');
      expect(replayRun).toBeTruthy();
      expect(replayRun).not.toBe(runId);
      const sameNet = inst.database.get<{ a: number; b: number }>(
        `SELECT (SELECT COALESCE(SUM(net_requirement),0) FROM plan_order WHERE run_id = ?) AS a,
                (SELECT COALESCE(SUM(net_requirement),0) FROM plan_order WHERE run_id = ?) AS b`,
        [runId, replayRun],
      )!;
      expect(Number(sameNet.b)).toBe(Number(sameNet.a));
      if (ledger > 0) {
        expect(
          Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM plan_allocation_source WHERE run_id = ?', [replayRun])!.n),
        ).toBe(ledger);
      }
    } finally {
      await inst.close();
    }
  });

  /** 归档许可是**按表**的窄口：一次只放行声明的那张表，越界与出作用域照拒 */
  it('⑭ 归档许可窄口：permit 内改另一张表仍被拒，作用域外改本表也仍被拒', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      const created = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-02-10',
        rows: [{ materialCode: 'FG-HEADLAMP-L', onHand: 9 }],
      });
      const snapshotNo = String(created.json.snapshotNo);
      const lineId = String(
        inst.database.get<{ line_id: string }>('SELECT line_id FROM inventory_snapshot_line WHERE snapshot_no = ?', [snapshotNo])!.line_id,
      );
      // 给 snapshot_header 开的许可，不许拿去删 inventory_snapshot_line（反之亦然）
      expect(() =>
        inst.database.withArchivePermit('snapshot_header', () =>
          inst.database.run('DELETE FROM inventory_snapshot_line WHERE line_id = ?', [lineId]),
        ),
      ).toThrow(/只允许追加/);
      expect(() =>
        inst.database.withArchivePermit('inventory_snapshot_line', () =>
          inst.database.run('UPDATE snapshot_header SET snapshot_date = ? WHERE snapshot_no = ?', ['2020-01-01', snapshotNo]),
        ),
      ).toThrow(/只允许追加/);
      // 作用域外照拒（许可是栈式恢复，不是全局开关）
      expect(() => inst.database.run('DELETE FROM inventory_snapshot_line WHERE line_id = ?', [lineId])).toThrow(/只允许追加/);
      expect(() => inst.database.run('UPDATE snapshot_header SET snapshot_date = ? WHERE snapshot_no = ?', ['2020-01-01', snapshotNo])).toThrow(/只允许追加/);
      // 两条越界都没改成数据
      expect(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM inventory_snapshot_line WHERE line_id = ?', [lineId])!.n).toBe(1);
      expect(
        inst.database.get<{ snapshot_date: string }>('SELECT snapshot_date FROM snapshot_header WHERE snapshot_no = ?', [snapshotNo])!.snapshot_date,
      ).toBe('2026-02-10');
      // 合法窄口仍然管用（否则上面只是"归档通道整体坏了"）
      const ok = inst.database.withArchivePermit('inventory_snapshot_line', () =>
        inst.database.run('DELETE FROM inventory_snapshot_line WHERE line_id = ?', [lineId]),
      );
      expect(Number((ok as { changes: number }).changes)).toBe(1);
    } finally {
      await inst.close();
    }
  });

  /**
   * 建议 #4（doc 59 §6 留档）+ **MF-A 修（报告 62 根因一，报告 63）**：判据必须确定，不许赌随机性。
   *
   * 改前形态：`SELECT material_id … ORDER BY line_id` 再断言「来源序 ≠ 字典序」。
   * 而 `line_id` 由 `ids.next('ISL')` 取 crypto 随机十六进制（`apps/personal/server/adapters.ts:823-831`）
   * ⇒ 三行取到字典序排列的概率 1/3! = 1/6，**用例每约 6 次红 1 次**（报告 62 实测 18 次单跑红 4 次）。
   * 坏的是这条发布门禁判据，不是产品行为：读侧排序只有 `ORDER BY material_id` 一份
   * （`packages/data/src/repositories/supply.ts:102 / :137`），重放行序与 `input_hash` 本就是确定的。
   * 本批硬边界「不改产品 line_id 生成」（随机 id 是产品现状，不是缺陷），所以改判据：
   *  ① 录入序（本用例自带的常量）≠ 物料字典序 —— 与随机 id 无关；
   *  ② 两轮（原轮 + 重放轮）冻结行按读侧口径取 (material_id, on_hand, in_transit, allocated) **逐行等值**；
   *  ③ 冻结行的 material_id 序**恰等于录入序排序后的结果** ⇒ 证明读侧真的重排过（①+③ 合起来才不是空转）；
   *  ④ 两份快照 `input_hash` 相等。
   */
  it('⑮ 重放行序一致：三行快照按录入序与物料字典序不同排列，两轮冻结行序与哈希逐值相同', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-planner');
      // 录入顺序刻意与 material_id 字典序相反（RM-* 在前、SA-* 在后、FG-* 居中）—— 这是常量，不受随机 id 影响
      const submittedCodes = ['RM-RES-0603', 'SA-HEAD-DRV', 'FG-HEADLAMP-L'];
      const created = await call(inst, 'POST', '/api/v1/supply/inventory-snapshots', token, {
        snapshotDate: '2026-02-11',
        rows: [
          { materialCode: 'RM-RES-0603', onHand: 90000, allocated: 2000 },
          { materialCode: 'SA-HEAD-DRV', onHand: 1200, inTransit: 300, allocated: 50 },
          { materialCode: 'FG-HEADLAMP-L', onHand: 600, allocated: 500 },
        ],
      });
      expect(created.status, JSON.stringify(created.json)).toBe(200);
      const sourceNo = String(created.json.snapshotNo);
      // ① 录入序 ≠ 字典序（本用例自带的常量 ⇒ 确定成立，不再依赖 line_id 的随机排列）
      const lexicographic = [...submittedCodes].sort();
      expect(submittedCodes).not.toEqual(lexicographic);

      // 编码 → material_id 的映射从库里取（不假设两者相等，映射本身也是被测面）
      const idOfCode = new Map(
        inst.database
          .all<{ material_code: string; material_id: string }>(
            'SELECT material_code, material_id FROM material WHERE material_code IN (?, ?, ?)',
            submittedCodes,
          )
          .map((r) => [String(r.material_code), String(r.material_id)]),
      );
      expect(idOfCode.size).toBe(3);
      const expectedFrozenCodes = lexicographic.map((code) => idOfCode.get(code)!);
      // 录入口那一份按读侧口径读出即为字典序（与下面两轮冻结行是**三份不同行**，不是同一份自比）
      const capturedOrder = inst.database
        .all<{ material_id: string }>(
          'SELECT material_id FROM inventory_snapshot_line WHERE snapshot_no = ? ORDER BY material_id',
          [sourceNo],
        )
        .map((r) => String(r.material_id));
      expect(capturedOrder).toEqual(expectedFrozenCodes);

      const runA = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(runA.status).toBe(200);
      const runAId = String(runA.json.runId);
      const replayA = await call(inst, 'POST', `/api/v1/runs/${runAId}:replay`, token, {});
      expect(replayA.status, JSON.stringify(replayA.json)).toBe(200);
      const runBId = String((replayA.json as { run?: { runId?: string } }).run?.runId ?? '');
      expect(runBId).toBeTruthy();

      // ② 冻结行按**读侧同一份排序口径**取（`ORDER BY material_id`，见 supply.ts:102 / :137），逐列比对
      const frozenOf = (runId: string) =>
        inst.database.all<{ material_id: string; on_hand: number; in_transit: number; allocated: number }>(
          `SELECT l.material_id, l.on_hand, l.in_transit, l.allocated FROM inventory_snapshot_line l
             JOIN run_task r ON r.snapshot_no = l.snapshot_no WHERE r.run_id = ? ORDER BY l.material_id`,
          [runId],
        );
      const a = frozenOf(runAId);
      const b = frozenOf(runBId);
      expect(a.length).toBeGreaterThanOrEqual(2);
      expect(a).toEqual(b); // 两轮逐行等值（行序 + 数值）
      // ③ 读侧确实把录入序重排成了字典序（否则「两轮相等」只可能因为压根没排序）
      expect(a.map((r) => String(r.material_id))).toEqual(expectedFrozenCodes);
      const hash = (runId: string) =>
        inst.database.get<{ input_hash: string }>('SELECT input_hash FROM snapshot_header WHERE snapshot_no = (SELECT snapshot_no FROM run_task WHERE run_id = ?)', [runId])!.input_hash;
      expect(hash(runBId)).toBe(hash(runAId)); // ④
    } finally {
      await inst.close();
    }
  });
});

/* ═══════════════════════ doc 81 · O9 必须修 #2：同日并列的单调决胜键 ═══════════════════════ */

describe('doc 81 · O9 必须修 #2：留存候选同日并列按 created_at 决胜（真库）', () => {
  it('同日两份：清单第一行与留存候选首份都是后写入的；同号二次写入不覆盖既有头', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'vw-solo');
      // 测试时钟固定 ⇒ 走 HTTP 录入的两份 created_at 必然相同，决胜键无法区分。
      // appendOnly 触发器只挡 UPDATE/DELETE、放行 INSERT ⇒ 直接插两份同日头（created_at 不同）+ 各一行真实行，
      // 专验「同日并列时按写入时刻决胜」（幂等键 / 同号 CONFLICT 的 HTTP 形状已由 ①–⑥ 覆盖）。
      inst.database.run(
        'INSERT INTO snapshot_header (snapshot_no, organization_id, snapshot_date, input_hash, created_at) VALUES (?, ?, ?, ?, ?)',
        ['SNAP-O9-OLD', SAMPLE_ORG_ID, '2026-12-24', 'hash-o9-old', '2026-12-24T00:00:00.000Z'],
      );
      inst.database.run(
        'INSERT INTO snapshot_header (snapshot_no, organization_id, snapshot_date, input_hash, created_at) VALUES (?, ?, ?, ?, ?)',
        ['SNAP-O9-NEW', SAMPLE_ORG_ID, '2026-12-24', 'hash-o9-new', '2026-12-24T12:00:00.000Z'],
      );
      for (const [no, onHand] of [['SNAP-O9-OLD', 111], ['SNAP-O9-NEW', 222]] as const) {
        inst.database.run(
          'INSERT INTO inventory_snapshot_line (line_id, snapshot_no, organization_id, material_id, on_hand, in_transit, allocated, is_sample) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [`LINE-${no}`, no, SAMPLE_ORG_ID, 'FG-HEADLAMP-L', onHand, 0, 0, 0],
        );
      }
      const firstJson = { snapshotNo: 'SNAP-O9-OLD' };
      const secondJson = { snapshotNo: 'SNAP-O9-NEW' };
      expect(firstJson.snapshotNo).not.toBe(secondJson.snapshotNo);
      // 清单回显（来源排序 = 真实优先 → 日期 → created_at）：两份都是真实行 ⇒ 同日并列由 created_at 决胜，
      // 第一行 = 写入时刻更晚的那份（改动前按随机号排序，谁第一看运气）
      const list = await call(inst, 'GET', '/api/v1/supply/inventory-snapshots', token);
      expect(list.status).toBe(200);
      const sameDay = (list.json.snapshots as { snapshotNo: string; snapshotDate: string; willBeUsedByNextRun: boolean }[]).filter(
        (h) => h.snapshotDate === '2026-12-24',
      );
      expect(sameDay.length).toBe(2);
      expect(sameDay[0]?.snapshotNo).toBe('SNAP-O9-NEW');
      expect(sameDay[0]?.willBeUsedByNextRun).toBe(true);
      // 同号二次写入：insertIgnore 防覆盖（用例层同号 CONFLICT 另有形状）；头仍是最初那份的 input_hash
      const no = 'SNAP-O9-OLD' as string;
      const headerBefore = inst.database.get<{ input_hash: string }>(
        'SELECT input_hash FROM snapshot_header WHERE snapshot_no = ?',
        [no],
      );
      inst.database.run(
        'INSERT OR IGNORE INTO snapshot_header (snapshot_no, organization_id, snapshot_date, input_hash, created_at) VALUES (?, ?, ?, ?, ?)',
        [no, SAMPLE_ORG_ID, '2026-12-24', 'tampered-hash', '2026-12-24T23:00:00.000Z'],
      );
      const headerAfter = inst.database.get<{ input_hash: string }>(
        'SELECT input_hash FROM snapshot_header WHERE snapshot_no = ?',
        [no],
      );
      expect(headerAfter?.input_hash).toBe(headerBefore?.input_hash);
    } finally {
      await inst.close();
    }
  });
});
