/**
 * doc 93 · MF-1/② 真实 HTTP 四态流转用例（堵住 vitest 全绿但端点死掉的洞——MF-4 根因）。
 *
 * 与 m2BusinessWritesHttp 同法：真实 HTTP + 真实 SQLite（临时库 + listen(0)，不碰在跑端口）。
 * 链路：投放（:release 生成采购申请+生产订单，doc 90 生成链）→ :confirm → :close；
 * 409：open 上 :close（前置状态不符，四态无回退边）；400：cancel 缺原因。
 * 取消原因断言：审计 afterValue 携带 reason；note 列落库（doc 91-①）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, createBusinessRepositories, runMigrations, seedSampleData } from '@mrp/data';
import type { VerifyResult } from '@mrp/core';
import { buildRouter, createAuditTrail, createLicenseGuard, createRoleGuard, createServer, createSessionResolver, type ServerDeps } from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

const FIXED_NOW = '2026-12-27T02:00:00.000Z';

const VERIFY: VerifyResult = {
  status: 'active',
  edition: 'enterprise',
  entitlements: [{ line: 'mrp', enabled: true, features: ['mcp', 'plan-execution'] }],
  limits: { orgLimit: 10, userLimit: 20, snapshotRetention: 12, instanceLimit: 5 },
  readOnly: false,
  reasonCode: 'ACTIVE',
  reasonMessage: '许可有效',
} as VerifyResult;

interface Instance {
  base: string;
  database: SqliteConnection;
  repos: ReturnType<typeof createBusinessRepositories>;
  close(): Promise<void>;
}

async function startInstance(): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'doc93-docs-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);

  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW) };
  const stamp = FIXED_NOW;
  for (const [id, account, role] of [
    ['USR-D93-ADMIN', 'd93-admin', 'solo'],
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
        createdAt: stamp,
        updatedAt: stamp,
      },
      hashPassword('pw-0000', randomBytes(16).toString('hex')),
    );
  }

  const adapted = createAdapters(repos, connection);
  const audit = createAuditTrail(adapted, ids, clock);
  void audit;
  const router = buildRouter({
    ...adapted,
    resolveVerify: () => VERIFY,
    ids,
    clock,
    orgTimeZone: (orgId: string) => repos.organization.findById(orgId)?.timezone ?? 'UTC',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => VERIFY,
  } as unknown as ServerDeps);

  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => VERIFY,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    database: connection,
    repos,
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
  token: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      'x-session': token,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

describe('doc 93 · MF-1/② 投放生成链四态流转（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  it('① 投放生成两单据（编号/来源/一对一）→ :confirm → :close 全链；409 非法流转；cancel 缺原因 400、带原因落 note+审计', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'd93-admin');
      // 示例数据有 approved 计划订单（XSDD 域）——挑一条 confirmed 的投放
      const plans = inst.database.all<{ plan_id: string; status: string; plan_type: string; suggested_qty: number }>(
        'SELECT plan_id, status, plan_type, suggested_qty FROM plan_order WHERE voided = 0 ORDER BY plan_id',
        [],
      );
      // 示例库计划订单全是 suggested ⇒ 走状态机到 confirmed（:submit → :approve），再 :release
      const target = plans.find((p) => (p.plan_type === 'purchase' || p.plan_type === 'self-made') && Number(p.suggested_qty) > 0);
      expect(target, '示例库需有可投放的采购/自制计划行').toBeDefined();
      for (const action of ['submit', 'confirm']) {
        const step = await call(inst, 'POST', `/api/v1/plans/${target!.plan_id}:${action}`, token, {});
        expect(step.status, `${action}: ${JSON.stringify(step.json)}`).toBe(200);
      }
      const rel = await call(inst, 'POST', `/api/v1/plans/${target!.plan_id}:release`, token, {});
      expect(rel.status, JSON.stringify(rel.json)).toBe(200);

      const kind = target!.plan_type === 'purchase' ? 'requisition' : 'production';
      const listPath = kind === 'requisition' ? '/api/v1/demand/requisitions' : '/api/v1/production-orders';
      const idField = kind === 'requisition' ? 'reqId' : 'moId';
      const noField = kind === 'requisition' ? 'reqNo' : 'moNo';

      const list = await call(inst, 'GET', listPath, token);
      expect(list.status).toBe(200);
      expect(list.json.items.length, '投放生成一张单据').toBe(1);
      const doc = list.json.items[0];
      expect(doc[idField]).toBeTruthy();
      expect(doc[noField]).toMatch(kind === 'requisition' ? /^CGSQ\d{8}-\d{4}$/ : /^MO\d{8}-\d{4}$/);
      expect(doc.sourcePlanId).toBe(target!.plan_id);
      expect(doc.status).toBe('open');

      // 409：open 上直接 :close（前置状态不符，四态无回退边）
      const earlyClose = await call(inst, 'POST', `${listPath}/${doc[idField]}:close`, token, {});
      expect(earlyClose.status, JSON.stringify(earlyClose.json)).toBe(409);
      expect(earlyClose.json.error.message).toContain(kind === 'requisition' ? '采购申请' : '生产订单');

      // :confirm → confirmed（audit 留痕）
      const confirmedResp = await call(inst, 'POST', `${listPath}/${doc[idField]}:confirm`, token, { confirmedQty: doc.qty });
      expect(confirmedResp.status).toBe(200);
      expect(confirmedResp.json.status).toBe('confirmed');

      // 409：confirmed 上重复 :confirm（无回退边）
      const again = await call(inst, 'POST', `${listPath}/${doc[idField]}:confirm`, token, {});
      expect(again.status).toBe(409);

      // :close → closed
      const closed = await call(inst, 'POST', `${listPath}/${doc[idField]}:close`, token, {});
      expect(closed.status, JSON.stringify(closed.json)).toBe(200);
      expect(closed.json.status).toBe('closed');

      // 409：closed 上 :cancel（终态不可再动）
      const dead = await call(inst, 'POST', `${listPath}/${doc[idField]}:cancel`, token, {});
      expect(dead.status, JSON.stringify(dead.json)).toBe(409);

      // ---- 生产订单半链：示例库 self-made 建议行走状态机后投放 ----
      const prod = plans.find((p) => p.plan_type === 'self-made' && Number(p.suggested_qty) > 0);
      if (prod !== undefined) {
        for (const action of ['submit', 'confirm']) {
          const step = await call(inst, 'POST', `/api/v1/plans/${prod.plan_id}:${action}`, token, {});
          expect(step.status, `${action}`).toBe(200);
        }
        const rel2 = await call(inst, 'POST', `/api/v1/plans/${prod.plan_id}:release`, token, {});
        expect(rel2.status).toBe(200);
        const moList = await call(inst, 'GET', '/api/v1/production-orders', token);
        expect(moList.json.items.length).toBeGreaterThanOrEqual(1);
        const mo = moList.json.items[0];
        expect(mo.moNo).toMatch(/^MO\d{8}-\d{4}$/);
        const moConfirm = await call(inst, 'POST', `/api/v1/production-orders/${mo.moId}:confirm`, token, {});
        expect(moConfirm.status, JSON.stringify(moConfirm.json)).toBe(200);
        expect(moConfirm.json.status).toBe('confirmed');
      }

      // ---- cancel：缺原因 400；带原因 200 且 note 落库 + 审计含 reason ----
      const inst2 = await startInstance();
      try {
        const t2 = await login(inst2.base, 'd93-admin');
        const plans2 = inst2.database.all<{ plan_id: string; status: string; plan_type: string; suggested_qty: number }>(
          'SELECT plan_id, status, plan_type, suggested_qty FROM plan_order WHERE voided = 0 ORDER BY plan_id', [],
        );
        const c2 = plans2.find((p) => (p.plan_type === 'purchase' || p.plan_type === 'self-made') && Number(p.suggested_qty) > 0 && p.status === 'suggested');
        expect(c2, 'DOC93-C2 在场').toBeDefined();
        for (const action of ['submit', 'confirm']) {
          const step = await call(inst2, 'POST', `/api/v1/plans/${c2!.plan_id}:${action}`, t2, {});
          expect(step.status).toBe(200);
        }
        const rel2 = await call(inst2, 'POST', `/api/v1/plans/${c2!.plan_id}:release`, t2, {});
        expect(rel2.status).toBe(200);
        const kind2 = c2!.plan_type === 'purchase' ? 'requisition' : 'production';
        const listPath2 = kind2 === 'requisition' ? '/api/v1/demand/requisitions' : '/api/v1/production-orders';
        const idField2 = kind2 === 'requisition' ? 'reqId' : 'moId';
        const l2 = await call(inst2, 'GET', listPath2, t2);
        const doc2 = l2.json.items[0];
        const noReason = await call(inst2, 'POST', `${listPath2}/${doc2[idField2]}:cancel`, t2, {});
        expect(noReason.status).toBe(400);
        expect(noReason.json.error.details.field).toBe('reason');
        const withReason = await call(inst2, 'POST', `${listPath2}/${doc2[idField2]}:cancel`, t2, { reason: '投放错误，作废重开' });
        expect(withReason.status, JSON.stringify(withReason.json)).toBe(200);
        expect(withReason.json.status).toBe('cancelled');
        // note 列落库（doc 91-①：取消原因不丢）
        const noteRow = inst2.database.get<{ note: string }>(
          `SELECT note FROM ${kind2 === 'requisition' ? 'purchase_requisition' : 'production_order'} WHERE req_id = ? AND organization_id = ?`,
          [doc2[idField2], SAMPLE_ORG_ID],
        );
        expect(String(noteRow?.note ?? '')).toContain('投放错误');
        const auditRow = inst2.database.get<{ after_value: string }>(
          'SELECT after_value FROM audit_log WHERE object_type = ? ORDER BY rowid DESC LIMIT 1',
          [kind2 === 'requisition' ? 'purchase-requisition' : 'production-order'],
        );
        expect(String(auditRow?.after_value ?? '')).toContain('投放错误');
      } finally {
        await inst2.close();
      }
    } finally {
      await inst.close();
    }
  });
});

/* ───────────── 批31 · P1-5：撤销与实绩（采购确认 vs 生产完工语义分离；先写失败基线） ───────────── */
describe('批31 · P1-5 撤销与实绩', () => {
  it('①②③④ 采购确认（数量确认）与生产完工（实绩）分离：超额拒绝、撤销保留实绩、审计留痕', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'd93-admin');
      // 与 ① 同一套准备：示例库计划行全是 suggested ⇒ 各走 :submit → :confirm → :release
      const plans = inst.database.all<{ plan_id: string; status: string; plan_type: string; suggested_qty: number }>(
        'SELECT plan_id, status, plan_type, suggested_qty FROM plan_order WHERE voided = 0 ORDER BY plan_id',
        [],
      );
      const purchasePlan = plans.find((p) => p.plan_type === 'purchase' && Number(p.suggested_qty) > 0);
      const selfMadePlan = plans.find((p) => p.plan_type === 'self-made' && Number(p.suggested_qty) > 0);
      expect(purchasePlan, '示例库需有可投放采购行').toBeDefined();
      expect(selfMadePlan, '示例库需有可投放自制行').toBeDefined();
      for (const target of [purchasePlan!, selfMadePlan!]) {
        for (const action of ['submit', 'confirm']) {
          const step = await call(inst, 'POST', `/api/v1/plans/${target.plan_id}:${action}`, token, {});
          expect(step.status, `${action}: ${JSON.stringify(step.json)}`).toBe(200);
        }
        const rel = await call(inst, 'POST', `/api/v1/plans/${target.plan_id}:release`, token, {});
        expect(rel.status, JSON.stringify(rel.json)).toBe(200);
      }

      const req = inst.database.get<{ req_id: string; qty: number }>(
        `SELECT req_id, qty FROM purchase_requisition ORDER BY created_at DESC LIMIT 1`,
      )!;
      const mo = inst.database.get<{ mo_id: string; qty: number }>(
        `SELECT mo_id, qty FROM production_order ORDER BY created_at DESC LIMIT 1`,
      )!;

      // ② 超额执行拒绝：采购确认 > 申请数量；生产完工 > 订单数量
      const reqOver = await call(inst, 'POST', `/api/v1/demand/requisitions/${req.req_id}:confirm`, token, {
        confirmedQty: req.qty + 1,
      });
      expect([400, 409]).toContain(reqOver.status);
      const moOver = await call(inst, 'POST', `/api/v1/production-orders/${mo.mo_id}:confirm`, token, {
        completedQty: mo.qty + 1,
      });
      expect([400, 409]).toContain(moOver.status);

      // ① 部分执行（采购确认 60% 数量）→ 撤销 → 实绩保留
      const partial = Math.max(1, Math.floor(req.qty / 2));
      const reqConfirm = await call(inst, 'POST', `/api/v1/demand/requisitions/${req.req_id}:confirm`, token, {
        confirmedQty: partial,
      });
      expect(reqConfirm.status, JSON.stringify(reqConfirm.json)).toBe(200);
      // 生产：全部完工（缺省 = 全量）
      const moConfirm = await call(inst, 'POST', `/api/v1/production-orders/${mo.mo_id}:confirm`, token, {});
      expect(moConfirm.status, JSON.stringify(moConfirm.json)).toBe(200);

      // 撤销两类单据（cancel：任意非终态可作废）
      const reqCancel = await call(inst, 'POST', `/api/v1/demand/requisitions/${req.req_id}:cancel`, token, {
        reason: '批31 部分执行后撤销',
      });
      expect(reqCancel.status, JSON.stringify(reqCancel.json)).toBe(200);
      const moCancel = await call(inst, 'POST', `/api/v1/production-orders/${mo.mo_id}:cancel`, token, {
        reason: '批31 全部完工后撤销',
      });
      expect(moCancel.status, JSON.stringify(moCancel.json)).toBe(200);

      // ③ 实际执行记录保留（撤销不抹实绩）
      const reqRow = inst.database.get<{ status: string; confirmed_qty: number }>(
        `SELECT status, confirmed_qty FROM purchase_requisition WHERE req_id = ?`, [req.req_id],
      )!;
      expect(reqRow.status).toBe('cancelled');
      expect(reqRow.confirmed_qty).toBe(partial);
      const moRow = inst.database.get<{ status: string; completed_qty: number }>(
        `SELECT status, completed_qty FROM production_order WHERE mo_id = ?`, [mo.mo_id],
      )!;
      expect(moRow.status).toBe('cancelled');
      expect(moRow.completed_qty).toBe(mo.qty);

      // ④ 审计留痕：实绩进 before/after
      const audits = inst.database.all<{ object_type: string; object_id: string; after_value: string }>(
        `SELECT object_type, object_id, after_value FROM audit_log WHERE object_id IN (?, ?) ORDER BY rowid`,
        [req.req_id, mo.mo_id],
      );
      expect(audits.some((a) => a.after_value.includes('"confirmedQty"'))).toBe(true);
      expect(audits.some((a) => a.after_value.includes('"completedQty"'))).toBe(true);
    } finally {
      await inst.close();
    }
  });
});
