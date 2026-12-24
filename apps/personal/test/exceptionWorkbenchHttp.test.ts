/**
 * doc 40 · A-3 —— 计划员例外工作台的**真实 HTTP 验收**（临时库 + `listen(0)`，不启停服务）。
 *
 * 这一层证明的是单元测证明不了的三件事：
 *  ① 端点真的挂上了（`GET /api/v1/runs/{runId}/exceptions`）并返回九码齐全的响应；
 *  ② 例外行与既有数据**同源同值**——EX-01 追到 `kitting_result`、EX-02/07/08 追到 `issue`，
 *     不是工作台自己另算一套（G-11 要的就是「同一批数据的另一种用法」而不是第二份口径）；
 *  ③ 处置动作**没有新开一条通道**：批量走的还是计划行详情那七条端点与同一套闸
 *     （`roleGuard` 权限位 + `licenseGuard` 档位 + 服务端状态机，没有第二条批量端点）。
 *
 * ⚠️ **doc 42 · O4b（用户裁决「处置 ≠ 执行」）改了 ⑤ 的预期方向**：
 * 上一批钉的是「标准版连 `:void` 都 403」，本批按裁决把 `:reject` / `:void` 两条**处置**
 * 移出 `plan-execution` 档位表 → 标准版（持 `confirm-plan` 的角色）**200 + 审计留痕**；
 * 「不新开通道」的证据改由**执行三条仍 403 且库内零写** + **表级对账**承担（见 ⑤ 末与 ⑦）。
 * 另加两条角色边界（doc 42 §1 实读 `roles.ts` + PRD 6.3）：标准版**计划员**与**只读**
 * 账号点处置仍是 403，但错误码是 `FORBIDDEN`（权限位不足）而**不是** `FEATURE_NOT_ENTITLED`——
 * 档位拆了，鉴权没拆。
 *
 * 覆盖：未登录 401；只读账号可读（读永不拦的既有不变量）；`counts` 九条齐全；
 * 行的 `dispositions` 全部落在 6.1 既有动作内且带权限位；作废后该行不再可作废（状态求交生效）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { PLAN_ORDER_ACTIONS, type VerifyResult } from '@mrp/core';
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

/** 企业版：签入 `plan-execution` → 处置动作放行 */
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

/** 标准版：**不签** `plan-execution`（读例外队列放行、任何计划处置 403） */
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
  const dir = mkdtempSync(join(tmpdir(), 'a3-exceptions-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);

  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW) };
  for (const [id, account, role] of [
    ['USR-A3-SOLO', 'a3-solo', 'solo'],
    ['USR-A3-RO', 'a3-readonly', 'readonly'],
    // doc 42/45：计划员（持 trigger-run，不持 confirm-plan）与审批人（反之）——
    // 两者正是案 A「任一即可」必须同时保住的两侧
    ['USR-A3-PLANNER', 'a3-planner', 'planner'],
    ['USR-A3-APPROVER', 'a3-approver', 'approver'],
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
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: { ...(token ? { 'x-session': token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

/** 演示库里最新一次已完成运算（例外工作台按运算取数，不写死 runId 以免库换夹具就假红） */
function latestRunId(inst: Instance): { runId: string; snapshotDate: string } {
  const row = inst.database.get<{ run_id: string; snapshot_date: string }>(
    `SELECT run_id, snapshot_date FROM run_task WHERE organization_id = ? AND stage = 'completed'
     ORDER BY started_at DESC LIMIT 1`,
    [SAMPLE_ORG_ID],
  )!;
  return { runId: String(row.run_id), snapshotDate: String(row.snapshot_date) };
}

interface ExceptionsResponse {
  runId: string;
  snapshotDate: string;
  counts: Record<string, number>;
  codes: string[];
  codeTable: { code: string; label: string; trigger: string; action: string; screen: string; active: boolean }[];
  reservedCodes: string[];
  previousRun: { runId: string; snapshotDate: string } | null;
  notes: string[];
  rows: {
    code: string;
    label: string;
    severity: string;
    materialId: string;
    planId: string | null;
    statusLabel: string;
    qty: number | null;
    basis: string;
    screen: string;
    dispositions: { action: string; label: string; permission: string | null; requiresReason: boolean }[];
  }[];
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('doc 40 · 例外工作台端点（真实 HTTP）', { timeout: 20_000 }, () => {
  it('① 端点在场：未登录 401、九码齐全、EX-09 已激活但无冲突时不产出行', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a3-solo');
      const { runId } = latestRunId(inst);
      const anonymous = await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`);
      expect(anonymous.status).toBe(401);

      const res = await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, token);
      expect(res.status).toBe(200);
      const data = res.json as ExceptionsResponse;
      expect(data.runId).toBe(runId);
      expect(data.codes).toEqual(['EX-01', 'EX-02', 'EX-03', 'EX-04', 'EX-05', 'EX-06', 'EX-07', 'EX-08', 'EX-09']);
      expect(Object.keys(data.counts)).toHaveLength(9);
      expect(data.codeTable).toHaveLength(9);
      expect(data.codeTable.every((d) => d.trigger !== '' && d.action !== '' && d.screen !== '')).toBe(true);
      /*
       * doc 41 · A-5：EX-09 由「保留位」转为**已激活**码（建议锁定切片落地）——
       * 因此保留位集合应为空，但该码仍只在实际冲突（上一轮锁定 + 本轮值不同）时产出；
       * 演示库只有一轮运算，没有可对比的前一轮锁定行，所以队列里一条 EX-09 都不该有。
       */
      expect(data.reservedCodes).toEqual([]);
      expect(data.codeTable.find((item) => item.code === 'EX-09')?.active).toBe(true);
      expect(data.rows.every((row) => row.code !== 'EX-09')).toBe(true);
      // 基线与说明同源：有上一轮就不该出现「无对比基准」的说明
      expect(data.notes.length === 0).toBe(data.previousRun !== null);
    } finally {
      await inst.close();
    }
  });

  it('② 同源同值：EX-01 追到齐套缺口、EX-02/07/08 追到问题行（没有第二套判定）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a3-solo');
      const { runId } = latestRunId(inst);
      const res = await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, token);
      const data = res.json as ExceptionsResponse;

      const shortages = inst.database
        .all<Record<string, unknown>>(`SELECT material_id, shortage_qty FROM kitting_result WHERE run_id = ?`, [runId])
        .filter((row) => Number(row.shortage_qty) > 0)
        .map((row) => String(row.material_id));
      expect(data.rows.filter((row) => row.code === 'EX-01').map((row) => row.materialId).sort()).toEqual(
        [...new Set(shortages)].sort(),
      );

      const issueRows = inst.database.all<Record<string, unknown>>(
        `SELECT issue_code, material_id FROM issue WHERE run_id = ?`,
        [runId],
      );
      const overdueMaterials = [...new Set(issueRows.filter((r) => r.issue_code === '已逾期').map((r) => String(r.material_id)))];
      expect(data.rows.filter((row) => row.code === 'EX-02').map((row) => row.materialId).sort()).toEqual(
        overdueMaterials.sort(),
      );
      const noSupplier = [...new Set(issueRows.filter((r) => r.issue_code === '缺少供应商').map((r) => String(r.material_id)))];
      const ex08 = data.rows.filter((row) => row.code === 'EX-08').map((row) => row.materialId);
      for (const materialId of noSupplier) expect(ex08, materialId).toContain(materialId);
    } finally {
      await inst.close();
    }
  });

  it('③ 处置动作全部落在 6.1 既有动作内，且带 6.3 权限位与原因口径', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a3-solo');
      const { runId } = latestRunId(inst);
      const data = (
        (await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, token)).json as ExceptionsResponse
      );
      expect(data.rows.length).toBeGreaterThan(0);
      for (const row of data.rows) {
        for (const disposition of row.dispositions) {
          expect(PLAN_ORDER_ACTIONS as readonly string[]).toContain(disposition.action);
          expect(typeof disposition.permission === 'string' || disposition.permission === null).toBe(true);
        }
        // 已作废 / 终态行不得再给出可点动作（状态求交在服务端做）
        if (row.statusLabel === '已作废' || row.statusLabel === '已关闭') {
          expect(row.dispositions).toEqual([]);
        }
      }
    } finally {
      await inst.close();
    }
  });

  it('④ 只读账号可读例外队列（读永不拦的既有不变量），但一行都处置不了', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a3-readonly');
      const { runId } = latestRunId(inst);
      const res = await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, token);
      expect(res.status).toBe(200);
      const data = res.json as ExceptionsResponse;
      const target = data.rows.find((row) => row.planId !== null);
      expect(target, '演示库应当至少有一条带计划行的例外').toBeDefined();
      const denied = await call(inst, 'POST', `/api/v1/plans/${target!.planId}:void`, token, { reason: '只读尝试' });
      expect(denied.status).toBe(403);
    } finally {
      await inst.close();
    }
  });

  it('⑤ 标准版：处置两条（驳回 / 作废）200 + 审计留痕；执行三条仍 403 且库内零写', async () => {
    const inst = await startInstance(STANDARD_VERIFY);
    try {
      const token = await login(inst.base, 'a3-solo');
      const { runId } = latestRunId(inst);
      const res = await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, token);
      expect(res.status).toBe(200);
      const data = res.json as ExceptionsResponse;
      const voidable = data.rows.find((row) => row.dispositions.some((item) => item.action === 'void'));
      expect(voidable, '演示库建议态行应可作废').toBeDefined();

      // ── 处置①作废：200 + 真落库 + 审计一条 ──
      const voided = await call(inst, 'POST', `/api/v1/plans/${voidable!.planId}:void`, token, {
        reason: '标准版处置（doc 42）',
      });
      expect(voided.status, '作废属处置，不该再被档位拦').toBe(200);
      const voidRow = inst.database.get<Record<string, unknown>>(
        `SELECT voided, void_reason FROM plan_order WHERE plan_id = ?`,
        [voidable!.planId!],
      )!;
      expect(Number(voidRow.voided)).toBe(1);
      expect(String(voidRow.void_reason)).toContain('标准版处置');
      expect(
        inst.database.all<Record<string, unknown>>(
          `SELECT object_id FROM audit_log WHERE object_type = 'plan-void' AND object_id = ?`,
          [voidable!.planId!],
        ),
        '6.4 留痕必须落一条',
      ).toHaveLength(1);

      /**
       * ── 处置②驳回：需要一条「待审核」行。演示库种子全是建议态（seed.ts 逐字写死），
       * 而标准版走不了 `:submit`（提交确认属执行、仍被档位拦）→
       * 这里直接把库状态置为 `:submit` 成功后的等价形态（`pending-review`），
       * 验证的是**驳回这条路由**，不是提交链路。
       */
      const pending = data.rows.find(
        (row) => row.planId !== null && row.planId !== voidable!.planId && row.statusLabel === '建议',
      )!;
      inst.database.run(`UPDATE plan_order SET status = 'pending-review' WHERE plan_id = ?`, [pending.planId!]);
      const rejected = await call(inst, 'POST', `/api/v1/plans/${pending.planId}:reject`, token, {
        reason: '数量明显不对，退回改',
      });
      expect(rejected.status, '驳回属处置，不该被档位拦').toBe(200);
      // 6.1：驳回一律回到建议态（原因不落计划表列，走审计 after_value，见 6.4 留痕口径）
      expect(
        String(inst.database.get<Record<string, unknown>>(`SELECT status FROM plan_order WHERE plan_id = ?`, [pending.planId!])!.status),
      ).toBe('suggested');
      const rejectAudit = inst.database.all<Record<string, unknown>>(
        `SELECT after_value FROM audit_log WHERE object_type = 'plan-reject' AND object_id = ?`,
        [pending.planId!],
      );
      expect(rejectAudit).toHaveLength(1);
      expect(String(rejectAudit[0]!.after_value)).toContain('数量明显不对，退回改');

      /*
       * ── 执行三条：档位没松（提交确认 / 审批通过 / 投放）──
       * 全部 `403 FEATURE_NOT_ENTITLED`，且**库内零写**：状态与上一段之前一致。
       * 这条同时是「本批没有顺手放宽执行」的反向证据。
       */
      const gatedTargets = [
        [`/api/v1/plans/${voidable!.planId}:submit`, {}],
        [`/api/v1/plans/${pending.planId}:confirm`, {}],
        [`/api/v1/plans/${pending.planId}:release`, {}],
      ] as const;
      for (const [path] of gatedTargets) {
        const denied = await call(inst, 'POST', path, token, {});
        console.log(`⑤ 标准版（执行）POST ${path} ->`, JSON.stringify({ status: denied.status, code: denied.json?.error?.code }));
        expect(denied.status, `${path} 执行动作必须仍被档位拦`).toBe(403);
        expect(denied.json.error.code).toBe('FEATURE_NOT_ENTITLED');
        expect(denied.json.error.details).toMatchObject({ feature: 'plan-execution' });
      }
      // 零写复核：提交与确认都没改变状态
      expect(
        String(inst.database.get<Record<string, unknown>>(`SELECT status FROM plan_order WHERE plan_id = ?`, [voidable!.planId!])!.status),
      ).toBe('suggested');
      expect(
        String(inst.database.get<Record<string, unknown>>(`SELECT status FROM plan_order WHERE plan_id = ?`, [pending.planId!])!.status),
      ).toBe('suggested');
    } finally {
      await inst.close();
    }
  });

  /**
   * doc 45 · O4c（案 A）把这一条从「拆档位没拆鉴权」升级为**角色层的验收**：
   * 计划员与审批人都能处置（任一即可），只读与接口调用方仍被拒。
   * 守卫顺序 resolveSession → **roleGuard** → rateLimit → licenseGuard，
   * 所以被拒的一侧拿到的是 `FORBIDDEN`（角色没有这两个位中的任何一个），与「版本不含该能力」可分辨。
   */
  it('⑦ 标准版：计划员与审批人都可处置（任一即可），只读仍 403 FORBIDDEN', async () => {
    const inst = await startInstance(STANDARD_VERIFY);
    try {
      const solo = await login(inst.base, 'a3-solo');
      const { runId } = latestRunId(inst);
      const data = ((await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, solo)).json) as ExceptionsResponse;
      const targets = data.rows.filter((row) => row.planId !== null && row.statusLabel === '建议');
      expect(targets.length, '演示库应有足够建议态行供两侧各验一次').toBeGreaterThanOrEqual(2);

      // 计划员：主位 trigger-run
      const planner = await login(inst.base, 'a3-planner');
      const byPlanner = await call(inst, 'POST', `/api/v1/plans/${targets[0]!.planId}:void`, planner, {
        reason: '计划员作废（案 A）',
      });
      console.log('⑦ 标准版 planner :void ->', JSON.stringify({ status: byPlanner.status, code: byPlanner.json?.error?.code }));
      expect(byPlanner.status, '计划员必须能作废，否则裁决没落地').toBe(200);
      expect(
        inst.database.all(`SELECT 1 FROM audit_log WHERE object_type = 'plan-void' AND object_id = ?`, [targets[0]!.planId!]),
        '处置必须留痕',
      ).toHaveLength(1);

      /**
       * 审批人：PRD 6.3 把「驳回」逐字写给审批人，**案 A 不许静默丢掉它**。
       * 待审核态由 SQL 置成 `:submit` 成功后的等价形态（标准版走不了提交确认，那是执行动作仍受档位门禁）。
       */
      const approver = await login(inst.base, 'a3-approver');
      const toReject = targets[1]!;
      inst.database.run(`UPDATE plan_order SET status = 'pending-review' WHERE plan_id = ?`, [toReject.planId!]);
      const byApprover = await call(inst, 'POST', `/api/v1/plans/${toReject.planId}:reject`, approver, {
        reason: '审批人驳回（原能力保持）',
      });
      console.log('⑦ 标准版 approver :reject ->', JSON.stringify({ status: byApprover.status, code: byApprover.json?.error?.code }));
      expect(byApprover.status, '审批人的处置能力不得被案 A 换位换掉').toBe(200);
      expect(
        String(inst.database.get<Record<string, unknown>>(`SELECT status FROM plan_order WHERE plan_id = ?`, [toReject.planId!])!.status),
      ).toBe('suggested');

      // 只读账号：两个位都没有 ⇒ 仍然拒（且拒在角色层，不是档位层）
      const readonly = await login(inst.base, 'a3-readonly');
      const denied = await call(inst, 'POST', `/api/v1/plans/${targets[0]!.planId}:void`, readonly, { reason: '越权尝试' });
      expect(denied.status).toBe(403);
      expect(denied.json.error.code).not.toBe('FEATURE_NOT_ENTITLED');
      expect(denied.json.error.code).toBe('FORBIDDEN');
      // 错误信息把两个可接受位都念出来（界面据此告诉用户该找谁开通）
      expect(JSON.stringify(denied.json.error.details)).toContain('trigger-run');
      expect(JSON.stringify(denied.json.error.details)).toContain('confirm-plan');
    } finally {
      await inst.close();
    }
  });

  it('⑦b 企业版：计划员 / 审批人 / 单人账号处置全 200（档位放行后角色层与标准版一致）', async () => {
    const inst = await startInstance();
    try {
      const solo = await login(inst.base, 'a3-solo');
      const { runId } = latestRunId(inst);
      const data = ((await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, solo)).json) as ExceptionsResponse;
      const rows = data.rows.filter((row) => row.planId !== null && row.statusLabel === '建议');
      const cases = [
        ['a3-planner', 'void', 0],
        ['a3-approver', 'void', 1],
        ['a3-solo', 'void', 2],
      ] as const;
      for (const [account, action, index] of cases) {
        const token = await login(inst.base, account);
        const res = await call(inst, 'POST', `/api/v1/plans/${rows[index]!.planId}:${action}`, token, { reason: '企业版处置' });
        console.log(`⑦b 企业版 ${account} :${action} ->`, JSON.stringify({ status: res.status, code: res.json?.error?.code }));
        expect(res.status, `${account} 应可处置`).toBe(200);
      }
    } finally {
      await inst.close();
    }
  });

  /**
   * doc 42 · O4b 表级对账 + 反向探针：
   * 功能位表里的计划路由**恰好**是状态机标注的执行五条；把 `:reject` / `:void` 加回去
   * （上一批的写法）必须能被 `matchLicenseRoute` 命中——即「加回 gate 必判红」这条判据本身有效。
   */
  it('⑧ 机检：档位表与状态机 executionGated 同源；加回两条处置即命中（探针有效）', async () => {
    const { PLAN_EXECUTION_GATED_ACTIONS } = await import('@mrp/core');
    const { matchLicenseRoute } = await import('@mrp/server');
    const planRules = MRP_LICENSE_RULES.filter((rule) => rule.path.startsWith('/api/v1/plans/')).map((rule) => rule.path);
    const SUFFIX: Readonly<Record<string, string>> = { approve: 'confirm' };
    expect(planRules).toEqual(
      PLAN_EXECUTION_GATED_ACTIONS.map((action) => `/api/v1/plans/{planId}:${SUFFIX[action] ?? action}`),
    );
    for (const suffix of ['reject', 'void'] as const) {
      const path = `/api/v1/plans/PLN-1:${suffix}`;
      expect(matchLicenseRoute(MRP_LICENSE_RULES, 'POST', path), `${suffix} 不该被门禁`).toBeUndefined();
      // 探针有效性：同一套匹配语义下，把**对应那条**规则加回去就命中
      // （证明「现在不命中」是口径造成的，不是匹配器写错导致全体不命中）
      const restored = [
        ...MRP_LICENSE_RULES,
        // `as const` 让 feature 保持字面量类型（否则被推成 string，不满足 Feature 联合）
        { path: `/api/v1/plans/{planId}:${suffix}`, method: 'POST', feature: 'plan-execution' } as const,
      ];
      expect(
        matchLicenseRoute(restored, 'POST', path),
        `加回 plans/{planId}:${suffix} 后应能命中（探针无效则本批断言毫无意义）`,
      ).toMatchObject({ feature: 'plan-execution' });
    }
    /**
     * 权限位仍登记在案（拆的是档位，不是鉴权），并按 doc 45 · O4c 对账「任一即可」：
     * 主位 = 计划员的 `trigger-run`，替代位 = 审批人的 `confirm-plan`；
     * 一致性以 core 的 `allowedPermissions()` 为准（表改了而这里不改 → 判红）。
     */
    const { allowedPermissions } = await import('@mrp/core');
    for (const action of ['reject', 'void'] as const) {
      const rule = MRP_ROLE_RULES.find(
        (r) => typeof r !== 'string' && r.path === `/api/v1/plans/*:${action}`,
      ) as { permission: string; alsoAccepted?: string[] };
      expect(rule, `${action} 必须显式登记 POST 规则（fail-closed）`).toBeTruthy();
      expect([rule.permission, ...(rule.alsoAccepted ?? [])], action).toEqual([...allowedPermissions(action)]);
    }
    // 反向探针：假把替代位摘掉（回到只认一个位），审批人那侧就没了——断言必须能区分这两种表
    const stripped = MRP_ROLE_RULES.map((r) =>
      typeof r === 'string' ? r : { path: r.path, ...(r.method ? { method: r.method } : {}), permission: r.permission },
    );
    const { createRoleGuard } = await import('@mrp/server');
    const strict = createRoleGuard({ routes: stripped });
    const mkUser = (role: string) =>
      ({ userId: 'U', account: role, displayName: role, role, orgIds: [], grantedPermissions: [], status: 'enabled', createdAt: '2026-12-21T00:00:00.000Z', updatedAt: '2026-12-21T00:00:00.000Z' }) as never;
    expect(strict({ method: 'POST', path: '/api/v1/plans/PL-1:void', user: mkUser('approver') })?.status).toBe(403);
    // 放行时守卫返回 null（不是 undefined），与 m2PlanLifecycle 的断言口径一致
    expect(strict({ method: 'POST', path: '/api/v1/plans/PL-1:void', user: mkUser('planner') })).toBeNull();
  });

  it('⑥ 真处置一行后队列如实退场（状态求交生效，不是界面自欺）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'a3-solo');
      const { runId } = latestRunId(inst);
      const before = (await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, token)).json as ExceptionsResponse;
      const target = before.rows.find((row) => row.dispositions.some((item) => item.action === 'void'))!;
      const voided = await call(inst, 'POST', `/api/v1/plans/${target.planId}:void`, token, { reason: '批量同款' });
      expect(voided.status).toBe(200);

      const after = (await call(inst, 'GET', `/api/v1/runs/${runId}/exceptions`, token)).json as ExceptionsResponse;
      const same = after.rows.filter((row) => row.planId === target.planId);
      expect(same.length).toBeGreaterThan(0);
      expect(same.every((row) => row.dispositions.findIndex((item) => item.action === 'void') === -1)).toBe(true);
      expect(same.every((row) => row.statusLabel === '已作废')).toBe(true);
      // 审计留痕一条（6.4），批量与单行同一落点（objectType 沿用 `plan-<动作>` 命名）
      const audits = inst.database.all<Record<string, unknown>>(
        `SELECT object_type FROM audit_log WHERE object_type = 'plan-void' AND object_id = ?`,
        [target.planId],
      );
      expect(audits.length).toBeGreaterThan(0);
    } finally {
      await inst.close();
    }
  });
});
