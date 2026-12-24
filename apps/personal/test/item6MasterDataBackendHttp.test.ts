/**
 * item 6 · 主数据维护面后端 —— Q2 / Q4 真实 HTTP + 真实 SQLite 验收（临时端口 + 临时库）。
 *
 * 覆盖：
 *  - Q2 预测批次停用连带停用未冲销行：`GET .../void-impact` 预查询计数（只读、不写审计）；
 *    `DELETE` 响应保持 `{ voided: true, id }`；审计 afterValue 记 `cascadeLinesVoided:true` +
 *    `voidedLineCount` / `retainedLineCount`；无冲销行随批次停用、有 offset_detail 行保留
 *    （含部分冲销、`offset_qty=0` 但有明细边界）；`GET /api/v1/demand/forecasts` 读后口径；
 *    重复 / 不存在 / 跨组织 404；审计失败整体回滚（事务性）。
 *  - Q4 预测行 weekBucketStart 必须是真实日期且为周一（POST / PUT 一致，400 field=weekBucketStart）；
 *    日历例外同一 `calendarId + date` 只允许一条活动例外（409 CONFLICT，field=date），
 *    PUT 排除自身 / 撞别条 409 / 不同日历同日允许 / 停用后同日可重建（迁移 0016 过滤唯一索引）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, createBusinessRepositories, runMigrations } from '@mrp/data';
import { DomainError, type VerifyResult } from '@mrp/core';
import {
  buildRouter,
  createAuditTrail,
  createLicenseGuard,
  createRoleGuard,
  createServer,
  createSessionResolver,
  registerOrgRoutes,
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
const OTHER_ORG = 'ORG-ITEM6-OTHER';

const VERIFY: VerifyResult = {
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
  setFailAudit(value: boolean): void;
  close(): Promise<void>;
}

async function startInstance(): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'item6-backend-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  const repos = createBusinessRepositories(connection);

  // 审计失败注入：覆盖 repos.auditLog.append 实例方法（适配器与 writeAudited 都走它）
  let failAudit = false;
  const originalAppend = repos.auditLog.append.bind(repos.auditLog);
  (repos.auditLog as unknown as { append: (record: Parameters<typeof repos.auditLog.append>[0]) => void }).append = (
    record,
  ) => {
    if (failAudit) throw new DomainError('INTERNAL', '审计写入失败（测试注入）');
    originalAppend(record);
  };

  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW) };
  const stamp = FIXED_NOW;
  repos.organization.save({
    organizationId: SAMPLE_ORG_ID,
    orgCode: 'HZ01',
    orgName: '杭州基地',
    parentOrganizationId: null,
    timezone: 'Asia/Shanghai',
    defaultCalendarId: 'CAL-STD',
    erpOrgCode: null,
    status: 'enabled',
    createdAt: stamp,
    updatedAt: stamp,
  } as never);
  repos.organization.save({
    organizationId: OTHER_ORG,
    orgCode: 'SZ99',
    orgName: '别组织',
    parentOrganizationId: null,
    timezone: 'Asia/Shanghai',
    defaultCalendarId: 'CAL-STD',
    erpOrgCode: null,
    status: 'enabled',
    createdAt: stamp,
    updatedAt: stamp,
  } as never);
  for (const [id, account, role] of [
    ['USR-ITEM6-ADMIN', 'admin', 'admin'],
    ['USR-ITEM6-RO', 'u-readonly', 'readonly'],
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
  const router = buildRouter({
    ...adapted,
    resolveVerify: () => VERIFY,
    ids,
    clock,
    orgTimeZone: (orgId: string) => repos.organization.findById(orgId)?.timezone ?? 'UTC',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => VERIFY,
  } as never);
  registerOrgRoutes(router, {
    listOrgs: () => repos.organization.list(),
    findOrg: (id) => repos.organization.findById(id),
    findOrgByCode: (code) => repos.organization.findByCode(code),
    saveOrg: (record) => repos.organization.save({ ...record, createdAt: stamp, updatedAt: stamp } as never),
    currentUser: () => accounts.currentUser(),
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
    switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
    grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId),
    newId: () => ids.next('ORG'),
    now: () => new Date(FIXED_NOW),
    verify: () => VERIFY,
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
    resolveVerify: () => VERIFY,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    database: connection,
    setFailAudit: (value) => {
      failAudit = value;
    },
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

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

async function call(
  inst: Instance,
  method: Method,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { 'x-session': token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

function auditCount(inst: Instance): number {
  return Number(
    (inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log') as { n: number }).n,
  );
}

function latestForecastBatchAudit(inst: Instance, batchId: string): Record<string, any> {
  return inst.database.get<Record<string, any>>(
    "SELECT * FROM audit_log WHERE object_type = 'forecast-batch' AND object_id = ? ORDER BY rowid DESC LIMIT 1",
    [batchId],
  ) as Record<string, any>;
}

function fieldOf(res: { json: any }): string | null {
  return res.json?.error?.details?.field ?? null;
}

function codeOf(res: { json: any }): string | null {
  return res.json?.error?.code ?? null;
}

async function createMaterial(inst: Instance, token: string, code: string): Promise<string> {
  const res = await call(inst, 'POST', '/api/v1/master/materials', token, {
    code,
    name: `物料 ${code}`,
    materialType: 'purchased',
    acquisition: 'purchase',
    purchaseLeadTimeDays: 5,
    baseUnit: 'PC',
  });
  expect(res.status, `建物料失败：${JSON.stringify(res.json)}`).toBe(200);
  return String(res.json.materialId);
}

async function createBatch(inst: Instance, token: string, batchNo: string): Promise<string> {
  const res = await call(inst, 'POST', '/api/v1/demand/forecasts/batches', token, {
    batchNo,
    source: 'excel',
  });
  expect(res.status, `建预测批次失败：${JSON.stringify(res.json)}`).toBe(200);
  return String(res.json.batchId);
}

async function createLine(
  inst: Instance,
  token: string,
  batchId: string,
  materialId: string,
  weekBucketStart = '2026-12-21',
  qty = 100,
): Promise<string> {
  const res = await call(inst, 'POST', '/api/v1/demand/forecasts/lines', token, {
    batchId,
    materialId,
    weekBucketStart,
    qty,
  });
  expect(res.status, `建预测行失败：${JSON.stringify(res.json)}`).toBe(200);
  return String(res.json.lineId);
}

/** 直接写库模拟「运算已写入冲销结果」：更新 offset_qty / remaining_qty 并追加 offset_detail（只追加） */
function markOffset(
  inst: Instance,
  lineId: string,
  offsetQty: number,
  qty: number,
  detailQty: number,
  sequence: number,
): void {
  inst.database.run('UPDATE forecast_line SET offset_qty = ?, remaining_qty = ? WHERE line_id = ?', [
    offsetQty,
    qty - offsetQty,
    lineId,
  ]);
  inst.database.run(
    `INSERT INTO offset_detail (detail_id, run_id, order_line_id, forecast_line_id, qty, sequence, offset_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [`OD-${lineId}`, 'RUN-ITEM6', 'SOL-ITEM6', lineId, detailQty, sequence, FIXED_NOW],
  );
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('item 6 · Q2 预测批次停用连带停用未冲销行（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  it('void-impact 计数=1/3；DELETE 连带停用无冲销行并保留有 offset_detail 行；审计 1/3；列表/404/跨组织符合口径', async () => {
    const inst = await startInstance();
    try {
      const admin = await login(inst.base, 'admin');
      const readonly = await login(inst.base, 'u-readonly');
      const materialId = await createMaterial(inst, admin, 'MAT-Q2');
      const batchId = await createBatch(inst, admin, 'FB-Q2');
      const lineNoOffset = await createLine(inst, admin, batchId, materialId, '2026-12-21', 100);
      const linePartial = await createLine(inst, admin, batchId, materialId, '2026-12-28', 100);
      const lineDetailZero = await createLine(inst, admin, batchId, materialId, '2027-01-04', 100);
      const lineFull = await createLine(inst, admin, batchId, materialId, '2027-01-11', 100);
      // 部分冲销：offset_qty=40 + offset_detail
      markOffset(inst, linePartial, 40, 100, 40, 1);
      // 边界：offset_qty=0 但有 offset_detail 记录 → 按口径保留
      markOffset(inst, lineDetailZero, 0, 100, 10, 2);
      // 全额冲销：offset_qty=100 + offset_detail
      markOffset(inst, lineFull, 100, 100, 100, 3);

      // 只读预查询：统计活动行，不写审计；只读账号（read 权限）也可访问
      const auditBeforeGet = auditCount(inst);
      const impact = await call(inst, 'GET', `/api/v1/demand/forecasts/batches/${batchId}/void-impact`, admin);
      expect(impact.status, JSON.stringify(impact.json)).toBe(200);
      expect(impact.json).toEqual({ batchId, willVoidCount: 1, retainCount: 3 });
      expect(auditCount(inst), 'GET void-impact 不得写审计').toBe(auditBeforeGet);
      const roImpact = await call(inst, 'GET', `/api/v1/demand/forecasts/batches/${batchId}/void-impact`, readonly);
      expect(roImpact.status, 'roleGuard 既有 GET /api/v1/demand/* → read 应覆盖只读账号').toBe(200);
      expect(roImpact.json).toEqual({ batchId, willVoidCount: 1, retainCount: 3 });
      expect(auditCount(inst), '只读账号 GET 仍不得写审计').toBe(auditBeforeGet);

      // DELETE：响应体保持既有形状 { voided: true, id }
      const deleted = await call(inst, 'DELETE', `/api/v1/demand/forecasts/batches/${batchId}`, admin);
      expect(deleted.status, JSON.stringify(deleted.json)).toBe(200);
      expect(deleted.json).toEqual({ voided: true, id: batchId });

      // 库内：批次与无冲销行 voided=1；有冲销记录的行保留（voided=0）；offset_detail 不改写
      const batchRow = inst.database.get<{ voided: number }>(
        'SELECT voided FROM forecast_batch WHERE batch_id = ?',
        [batchId],
      ) as { voided: number };
      expect(Number(batchRow.voided)).toBe(1);
      const lineRows = inst.database.all<{ line_id: string; voided: number; offset_qty: number }>(
        'SELECT line_id, voided, offset_qty FROM forecast_line WHERE batch_id = ? ORDER BY line_id',
        [batchId],
      );
      const voidedByLine = Object.fromEntries(
        lineRows.map((r) => [r.line_id, { voided: Number(r.voided), offsetQty: Number(r.offset_qty) }]),
      );
      expect(voidedByLine[lineNoOffset]).toEqual({ voided: 1, offsetQty: 0 });
      expect(voidedByLine[linePartial]).toEqual({ voided: 0, offsetQty: 40 });
      expect(voidedByLine[lineDetailZero]).toEqual({ voided: 0, offsetQty: 0 });
      expect(voidedByLine[lineFull]).toEqual({ voided: 0, offsetQty: 100 });
      const detailCount = Number(
        (
          inst.database.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM offset_detail WHERE forecast_line_id IN (?, ?, ?, ?)',
            [lineNoOffset, linePartial, lineDetailZero, lineFull],
          ) as { n: number }
        ).n,
      );
      expect(detailCount, 'offset_detail 只追加、连带停用不改写冲销明细').toBe(3);

      // 审计 afterValue：如实记录 cascadeLinesVoided:true + voidedLineCount/retainedLineCount
      const auditRow = latestForecastBatchAudit(inst, batchId);
      const after = JSON.parse(String(auditRow.after_value));
      expect(after).toMatchObject({
        voided: true,
        id: batchId,
        cascadeLinesVoided: true,
        voidedLineCount: 1,
        retainedLineCount: 3,
      });
      const before = JSON.parse(String(auditRow.before_value));
      expect(before.batchId).toBe(batchId);

      // GET /api/v1/demand/forecasts：不再返回批次与被连带停用行；保留行仍返回（批次已停用也照旧）
      const list = await call(inst, 'GET', '/api/v1/demand/forecasts?page=1&pageSize=100', admin);
      expect(list.status).toBe(200);
      const batchIds = (list.json.batches.items as { batchId: string }[]).map((b) => b.batchId);
      expect(batchIds).not.toContain(batchId);
      const lineIds = (list.json.lines.items as { lineId: string }[]).map((l) => l.lineId);
      expect(lineIds).not.toContain(lineNoOffset);
      expect(lineIds).toEqual(expect.arrayContaining([linePartial, lineDetailZero, lineFull]));

      // 停用后预查询 / 重复停用 → 404 NOT_FOUND
      const impactAfter = await call(inst, 'GET', `/api/v1/demand/forecasts/batches/${batchId}/void-impact`, admin);
      expect(impactAfter.status).toBe(404);
      expect(codeOf(impactAfter)).toBe('NOT_FOUND');
      const deleteAgain = await call(inst, 'DELETE', `/api/v1/demand/forecasts/batches/${batchId}`, admin);
      expect(deleteAgain.status).toBe(404);
      expect(codeOf(deleteAgain)).toBe('NOT_FOUND');

      // 不存在 → 404
      const missingImpact = await call(inst, 'GET', '/api/v1/demand/forecasts/batches/FCB-NOT-EXIST/void-impact', admin);
      expect(missingImpact.status).toBe(404);
      expect(codeOf(missingImpact)).toBe('NOT_FOUND');
      const missingDelete = await call(inst, 'DELETE', '/api/v1/demand/forecasts/batches/FCB-NOT-EXIST', admin);
      expect(missingDelete.status).toBe(404);
      expect(codeOf(missingDelete)).toBe('NOT_FOUND');

      // 跨组织：别组织批次不可见；GET/DELETE 都 404 且别组织的行原样不动
      inst.database.run(
        `INSERT INTO forecast_batch (batch_id, organization_id, batch_no, source, source_batch, imported_at, operator, is_sample)
         VALUES ('FB-FOREIGN', ?, 'FB-FOREIGN', 'excel', NULL, ?, 'other', 0)`,
        [OTHER_ORG, FIXED_NOW],
      );
      inst.database.run(
        `INSERT INTO forecast_line (line_id, batch_id, organization_id, material_id, week_bucket_start, qty, offset_qty, remaining_qty, is_sample)
         VALUES ('FL-FOREIGN', 'FB-FOREIGN', ?, ?, '2026-12-21', 88, 0, 88, 0)`,
        [OTHER_ORG, materialId],
      );
      const foreignImpact = await call(inst, 'GET', '/api/v1/demand/forecasts/batches/FB-FOREIGN/void-impact', admin);
      expect(foreignImpact.status).toBe(404);
      expect(codeOf(foreignImpact)).toBe('NOT_FOUND');
      const foreignDelete = await call(inst, 'DELETE', '/api/v1/demand/forecasts/batches/FB-FOREIGN', admin);
      expect(foreignDelete.status).toBe(404);
      expect(codeOf(foreignDelete)).toBe('NOT_FOUND');
      const foreignBatchRow = inst.database.get<{ voided: number }>(
        'SELECT voided FROM forecast_batch WHERE batch_id = ?',
        ['FB-FOREIGN'],
      ) as { voided: number };
      const foreignLineRow = inst.database.get<{ voided: number }>(
        'SELECT voided FROM forecast_line WHERE line_id = ?',
        ['FL-FOREIGN'],
      ) as { voided: number };
      expect(Number(foreignBatchRow.voided), '越权停用不得动别组织批次').toBe(0);
      expect(Number(foreignLineRow.voided), '越权停用不得动别组织行').toBe(0);
    } finally {
      await inst.close();
    }
  });

  it('审计失败 → 批次与连带停用行整体回滚（同一事务），恢复后重试成功', async () => {
    const inst = await startInstance();
    try {
      const admin = await login(inst.base, 'admin');
      const materialId = await createMaterial(inst, admin, 'MAT-Q2-RB');
      const batchId = await createBatch(inst, admin, 'FB-Q2-RB');
      const lineId = await createLine(inst, admin, batchId, materialId, '2026-12-21', 50);

      const auditBefore = auditCount(inst);
      inst.setFailAudit(true);
      const failed = await call(inst, 'DELETE', `/api/v1/demand/forecasts/batches/${batchId}`, admin);
      expect(failed.status, JSON.stringify(failed.json)).toBeGreaterThanOrEqual(400);
      expect(codeOf(failed)).toBe('INTERNAL');
      expect(auditCount(inst), '审计失败不得留新审计').toBe(auditBefore);

      // 业务写与连带停用必须整体回滚（批次 / 行都仍是活动态）
      const batchAfterFail = inst.database.get<{ voided: number }>(
        'SELECT voided FROM forecast_batch WHERE batch_id = ?',
        [batchId],
      ) as { voided: number };
      const lineAfterFail = inst.database.get<{ voided: number }>(
        'SELECT voided FROM forecast_line WHERE line_id = ?',
        [lineId],
      ) as { voided: number };
      expect(Number(batchAfterFail.voided), '审计失败后批次停用必须回滚').toBe(0);
      expect(Number(lineAfterFail.voided), '审计失败后连带停用行必须回滚').toBe(0);
      inst.setFailAudit(false);

      // 恢复后重试成功：审计 afterValue 记 1 条连带停用、0 保留
      const retried = await call(inst, 'DELETE', `/api/v1/demand/forecasts/batches/${batchId}`, admin);
      expect(retried.status, JSON.stringify(retried.json)).toBe(200);
      expect(retried.json).toEqual({ voided: true, id: batchId });
      const lineAfterRetry = inst.database.get<{ voided: number }>(
        'SELECT voided FROM forecast_line WHERE line_id = ?',
        [lineId],
      ) as { voided: number };
      expect(Number(lineAfterRetry.voided)).toBe(1);
      const after = JSON.parse(String(latestForecastBatchAudit(inst, batchId).after_value));
      expect(after).toMatchObject({
        cascadeLinesVoided: true,
        voidedLineCount: 1,
        retainedLineCount: 0,
      });
    } finally {
      await inst.close();
    }
  });
});

describe('item 6 · Q4 服务端校验（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  it('预测行 weekBucketStart：周日/周二/假日期 400 field=weekBucketStart；周一通过；PUT 改非周一拒绝', async () => {
    const inst = await startInstance();
    try {
      const admin = await login(inst.base, 'admin');
      const materialId = await createMaterial(inst, admin, 'MAT-Q4');
      const batchId = await createBatch(inst, admin, 'FB-Q4');
      const url = '/api/v1/demand/forecasts/lines';

      // 周日 2026-12-20
      const sunday = await call(inst, 'POST', url, admin, {
        batchId, materialId, weekBucketStart: '2026-12-20', qty: 100,
      });
      expect(sunday.status).toBe(400);
      expect(codeOf(sunday)).toBe('VALIDATION_FAILED');
      expect(fieldOf(sunday)).toBe('weekBucketStart');
      // 周二 2026-12-15
      const tuesday = await call(inst, 'POST', url, admin, {
        batchId, materialId, weekBucketStart: '2026-12-15', qty: 100,
      });
      expect(tuesday.status).toBe(400);
      expect(codeOf(tuesday)).toBe('VALIDATION_FAILED');
      expect(fieldOf(tuesday)).toBe('weekBucketStart');
      // 假日期 2026-02-30（真实日历日期校验）
      const fakeDate = await call(inst, 'POST', url, admin, {
        batchId, materialId, weekBucketStart: '2026-02-30', qty: 100,
      });
      expect(fakeDate.status).toBe(400);
      expect(codeOf(fakeDate)).toBe('VALIDATION_FAILED');
      expect(fieldOf(fakeDate)).toBe('weekBucketStart');
      // 周一 2026-12-14 通过
      const monday = await call(inst, 'POST', url, admin, {
        batchId, materialId, weekBucketStart: '2026-12-14', qty: 100,
      });
      expect(monday.status, JSON.stringify(monday.json)).toBe(200);
      const lineId = String(monday.json.lineId);
      expect(monday.json.weekBucketStart).toBe('2026-12-14');

      // PUT 改非周一（周二）拒绝，且原行不被改写
      const putBad = await call(inst, 'PUT', `${url}/${lineId}`, admin, { weekBucketStart: '2026-12-15' });
      expect(putBad.status).toBe(400);
      expect(codeOf(putBad)).toBe('VALIDATION_FAILED');
      expect(fieldOf(putBad)).toBe('weekBucketStart');
      const row = inst.database.get<{ week_bucket_start: string; qty: number }>(
        'SELECT week_bucket_start, qty FROM forecast_line WHERE line_id = ?',
        [lineId],
      ) as { week_bucket_start: string; qty: number };
      expect(row.week_bucket_start, '校验失败不得改坏既有行的周桶').toBe('2026-12-14');
      // PUT 改到另一个周一（2026-12-21）通过
      const putOk = await call(inst, 'PUT', `${url}/${lineId}`, admin, { weekBucketStart: '2026-12-21' });
      expect(putOk.status, JSON.stringify(putOk.json)).toBe(200);
      expect(putOk.json.weekBucketStart).toBe('2026-12-21');
    } finally {
      await inst.close();
    }
  });

  it('日历例外：同日历同日重复 409 field=date；不同日历同日允许；PUT 自身同日通过；撞别条 409；停用后同日可重建', async () => {
    const inst = await startInstance();
    try {
      const admin = await login(inst.base, 'admin');
      const c1 = await call(inst, 'POST', '/api/v1/master/calendar', admin, { code: 'CAL-Q4A', name: '日历 A' });
      const c2 = await call(inst, 'POST', '/api/v1/master/calendar', admin, { code: 'CAL-Q4B', name: '日历 B' });
      expect(c1.status).toBe(200);
      expect(c2.status).toBe(200);
      const calA = String(c1.json.calendarId);
      const calB = String(c2.json.calendarId);
      const url = '/api/v1/master/calendar/exceptions';
      const bodyA = { calendarId: calA, date: '2026-12-25', isWorkingDay: false, name: '圣诞节' };

      // 第一条成功
      const first = await call(inst, 'POST', url, admin, bodyA);
      expect(first.status, JSON.stringify(first.json)).toBe(200);
      const firstId = String(first.json.exceptionId);

      // 同日历同日期重复 → 409 CONFLICT，details.field=date（带 calendarId、date）
      const dup = await call(inst, 'POST', url, admin, { ...bodyA, name: '重复录入' });
      expect(dup.status).toBe(409);
      expect(codeOf(dup)).toBe('CONFLICT');
      expect(fieldOf(dup)).toBe('date');
      expect(dup.json.error.details).toMatchObject({ calendarId: calA, date: '2026-12-25' });

      // 不同日历同日期允许
      const otherCal = await call(inst, 'POST', url, admin, { ...bodyA, calendarId: calB, name: '日历 B 的圣诞节' });
      expect(otherCal.status, JSON.stringify(otherCal.json)).toBe(200);
      const otherCalId = String(otherCal.json.exceptionId);

      // 同日历另一个日期建立（用于后续 PUT 撞别条）
      const anotherDate = await call(inst, 'POST', url, admin, {
        calendarId: calA,
        date: '2026-12-26',
        isWorkingDay: true,
        name: '调休',
      });
      expect(anotherDate.status, JSON.stringify(anotherDate.json)).toBe(200);

      // PUT 自身同日可重复保存（排除自身）
      const putSelf = await call(inst, 'PUT', `${url}/${firstId}`, admin, {
        calendarId: calA,
        date: '2026-12-25',
        isWorkingDay: false,
        name: '改名后仍是圣诞节',
      });
      expect(putSelf.status, JSON.stringify(putSelf.json)).toBe(200);
      expect(putSelf.json.name).toBe('改名后仍是圣诞节');
      expect(putSelf.json.date).toBe('2026-12-25');

      // PUT 改到同日历另一已占用日期 → 409（撞别条）
      const putCollideSameCal = await call(inst, 'PUT', `${url}/${firstId}`, admin, {
        calendarId: calA,
        date: '2026-12-26',
      });
      expect(putCollideSameCal.status).toBe(409);
      expect(codeOf(putCollideSameCal)).toBe('CONFLICT');
      expect(fieldOf(putCollideSameCal)).toBe('date');
      expect(putCollideSameCal.json.error.details).toMatchObject({ calendarId: calA, date: '2026-12-26' });

      // PUT 改到别的日历且目标 (calendarId,date) 已被占用 → 409
      const putCollideOtherCal = await call(inst, 'PUT', `${url}/${firstId}`, admin, {
        calendarId: calB,
        date: '2026-12-25',
      });
      expect(putCollideOtherCal.status).toBe(409);
      expect(codeOf(putCollideOtherCal)).toBe('CONFLICT');
      expect(fieldOf(putCollideOtherCal)).toBe('date');
      expect(putCollideOtherCal.json.error.details).toMatchObject({ calendarId: calB, date: '2026-12-25' });

      // 停用原例外后，同日同历重建允许（已停用例外不占位；迁移 0016 过滤唯一索引放行）
      const removed = await call(inst, 'DELETE', `${url}/${firstId}`, admin);
      expect(removed.status).toBe(200);
      const recreated = await call(inst, 'POST', url, admin, { ...bodyA, name: '重建的圣诞节' });
      expect(recreated.status, JSON.stringify(recreated.json)).toBe(200);
      const recreatedId = String(recreated.json.exceptionId);
      expect(recreatedId).not.toBe(firstId);
      expect(otherCalId).not.toBe(recreatedId);

      // 库内：同 (calA, 2026-12-25) 两条行（1 停用 + 1 活动），活动唯一
      const rows = inst.database.all<{ exception_id: string; voided: number }>(
        'SELECT exception_id, voided FROM calendar_exception WHERE calendar_id = ? AND exception_date = ?',
        [calA, '2026-12-25'],
      );
      expect(rows).toHaveLength(2);
      expect(rows.filter((r) => Number(r.voided) === 0)).toHaveLength(1);
      expect(rows.find((r) => Number(r.voided) === 0)?.exception_id).toBe(recreatedId);
      // 再重复 POST 仍 409（活动唯一由服务端 + 数据库过滤唯一索引双保险）
      const dupAgain = await call(inst, 'POST', url, admin, { ...bodyA, name: '再次重复' });
      expect(dupAgain.status).toBe(409);
      expect(fieldOf(dupAgain)).toBe('date');
    } finally {
      await inst.close();
    }
  });
});

/* ───────────── item 9 · 组织级周工作模式 defaultWorkingDays（真实 HTTP + 真实 SQLite） ───────────── */

function parseAuditValue(raw: unknown): Record<string, any> | null {
  if (typeof raw !== 'string' || raw === '') return null;
  try {
    return JSON.parse(raw) as Record<string, any>;
  } catch {
    return null;
  }
}

function latestWorkCalendarAudit(inst: Instance, calendarId: string): Record<string, any> {
  return inst.database.get<Record<string, any>>(
    "SELECT * FROM audit_log WHERE object_type = 'work-calendar' AND object_id = ? ORDER BY rowid DESC LIMIT 1",
    [calendarId],
  ) as Record<string, any>;
}

describe('item 9 · defaultWorkingDays（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  it('GET 返回 7 日模式；POST 未传回落周一至周五；自定义值持久化并在 PUT 未传时保留；审计随写同事务覆盖', async () => {
    const inst = await startInstance();
    try {
      const admin = await login(inst.base, 'admin');
      const readonly = await login(inst.base, 'u-readonly');

      // GET：既有 CAL-STD 行自动回填默认周一至周五；返回结构带 defaultWorkingDays（7 布尔）
      const list = await call(inst, 'GET', '/api/v1/master/calendar?page=1&pageSize=200', admin);
      expect(list.status, JSON.stringify(list.json)).toBe(200);
      const std = list.json.calendars.items.find((c: { calendarId: string }) => c.calendarId === 'CAL-STD');
      expect(std?.defaultWorkingDays).toEqual([true, true, true, true, true, false, false]);
      const roList = await call(inst, 'GET', '/api/v1/master/calendar?page=1&pageSize=200', readonly);
      expect(roList.status, '只读账号 GET 按统一 read 口径可读').toBe(200);
      expect(roList.json.calendars.items.find((c: { calendarId: string }) => c.calendarId === 'CAL-STD')?.defaultWorkingDays).toEqual([
        true, true, true, true, true, false, false,
      ]);

      // POST 未传 defaultWorkingDays → 新建落默认 Monday-Friday；审计 afterValue 含 7 布尔
      const created = await call(inst, 'POST', '/api/v1/master/calendar', admin, { code: 'CAL-W9', name: '周模式默认' });
      expect(created.status, JSON.stringify(created.json)).toBe(200);
      expect(created.json.defaultWorkingDays).toEqual([true, true, true, true, true, false, false]);
      const calId = String(created.json.calendarId);
      const row = inst.database.get<{ default_working_days: string }>(
        'SELECT default_working_days FROM work_calendar WHERE calendar_id = ?',
        [calId],
      )!;
      expect(row.default_working_days).toBe('1111100');
      const createdAudit = latestWorkCalendarAudit(inst, calId);
      expect(createdAudit.object_type).toBe('work-calendar');
      expect(parseAuditValue(createdAudit.before_value)).toBeNull();
      expect(parseAuditValue(createdAudit.after_value)?.defaultWorkingDays).toEqual([
        true, true, true, true, true, false, false,
      ]);

      // POST 带自定义周六工作日 → 落库 1111110；响应与审计 afterValue 同值
      const sixDay = await call(inst, 'POST', '/api/v1/master/calendar', admin, {
        code: 'CAL-W6',
        name: '六天工作制',
        defaultWorkingDays: [true, true, true, true, true, true, false],
      });
      expect(sixDay.status, JSON.stringify(sixDay.json)).toBe(200);
      expect(sixDay.json.defaultWorkingDays).toEqual([true, true, true, true, true, true, false]);
      const sixId = String(sixDay.json.calendarId);
      expect(
        inst.database.get<{ default_working_days: string }>(
          'SELECT default_working_days FROM work_calendar WHERE calendar_id = ?',
          [sixId],
        )!.default_working_days,
      ).toBe('1111110');

      // PUT 未传 defaultWorkingDays → 保留既有值（向后兼容，不重置）
      const auditBeforePut = auditCount(inst);
      const putKeep = await call(inst, 'PUT', `/api/v1/master/calendar/${sixId}`, admin, {
        code: 'CAL-W6',
        name: '六天工作制改',
      });
      expect(putKeep.status, JSON.stringify(putKeep.json)).toBe(200);
      expect(putKeep.json.name).toBe('六天工作制改');
      expect(putKeep.json.defaultWorkingDays).toEqual([true, true, true, true, true, true, false]);
      expect(
        inst.database.get<{ default_working_days: string }>(
          'SELECT default_working_days FROM work_calendar WHERE calendar_id = ?',
          [sixId],
        )!.default_working_days,
      ).toBe('1111110');
      expect(auditCount(inst)).toBe(auditBeforePut + 1);
      const putAudit = latestWorkCalendarAudit(inst, sixId);
      expect(parseAuditValue(putAudit.before_value)?.defaultWorkingDays).toEqual([
        true, true, true, true, true, true, false,
      ]);
      expect(parseAuditValue(putAudit.after_value)?.defaultWorkingDays).toEqual([
        true, true, true, true, true, true, false,
      ]);

      // PUT 显式改成默认周一至周五 → 落库 1111100
      const putReset = await call(inst, 'PUT', `/api/v1/master/calendar/${sixId}`, admin, {
        code: 'CAL-W6',
        name: '改回五天',
        defaultWorkingDays: [true, true, true, true, true, false, false],
      });
      expect(putReset.status, JSON.stringify(putReset.json)).toBe(200);
      expect(putReset.json.defaultWorkingDays).toEqual([true, true, true, true, true, false, false]);
      expect(
        inst.database.get<{ default_working_days: string }>(
          'SELECT default_working_days FROM work_calendar WHERE calendar_id = ?',
          [sixId],
        )!.default_working_days,
      ).toBe('1111100');

      // 只读账号写 → 403（统一权限口径），库内值不变
      const roWrite = await call(inst, 'PUT', `/api/v1/master/calendar/${sixId}`, readonly, {
        code: 'CAL-W6',
        name: '只读改不动',
        defaultWorkingDays: [true, true, true, true, true, true, true],
      });
      expect(roWrite.status).toBe(403);
      expect(
        inst.database.get<{ default_working_days: string }>(
          'SELECT default_working_days FROM work_calendar WHERE calendar_id = ?',
          [sixId],
        )!.default_working_days,
      ).toBe('1111100');
    } finally {
      await inst.close();
    }
  });

  it('400 VALIDATION_FAILED：7 天长度 / 至少一天工作日 / 非布尔；details.field=defaultWorkingDays 且不写坏既有行', async () => {
    const inst = await startInstance();
    try {
      const admin = await login(inst.base, 'admin');
      const created = await call(inst, 'POST', '/api/v1/master/calendar', admin, {
        code: 'CAL-BAD',
        name: '校验日历',
        defaultWorkingDays: [true, true, true, true, true, true, false],
      });
      expect(created.status).toBe(200);
      const id = String(created.json.calendarId);
      const url = `/api/v1/master/calendar/${id}`;
      const auditBefore = auditCount(inst);

      const cases: readonly { body: Record<string, unknown>; messagePart: string }[] = [
        { body: { defaultWorkingDays: [true, true, true, true, true, false] }, messagePart: '7 天' },
        { body: { defaultWorkingDays: ['true', true, true, true, true, false, false] }, messagePart: '布尔值' },
        { body: { defaultWorkingDays: '1111100' }, messagePart: '布尔数组' },
        { body: { defaultWorkingDays: [false, false, false, false, false, false, false] }, messagePart: '至少需要一天为工作日' },
      ];
      for (const item of cases) {
        const res = await call(inst, 'PUT', url, admin, { code: 'CAL-BAD', name: '校验日历', ...item.body });
        expect(res.status, JSON.stringify(res.json)).toBe(400);
        expect(codeOf(res)).toBe('VALIDATION_FAILED');
        expect(fieldOf(res)).toBe('defaultWorkingDays');
        expect(String(res.json.error.message)).toContain(item.messagePart);
      }
      // 校验失败不写坏既有行、不写审计
      expect(
        inst.database.get<{ default_working_days: string }>(
          'SELECT default_working_days FROM work_calendar WHERE calendar_id = ?',
          [id],
        )!.default_working_days,
      ).toBe('1111110');
      expect(auditCount(inst)).toBe(auditBefore);

      // POST 同样校验（不只 PUT）
      const postBad = await call(inst, 'POST', '/api/v1/master/calendar', admin, {
        code: 'CAL-BAD2',
        name: '新建校验',
        defaultWorkingDays: [false, false, false, false, false, false, false],
      });
      expect(postBad.status).toBe(400);
      expect(codeOf(postBad)).toBe('VALIDATION_FAILED');
      expect(fieldOf(postBad)).toBe('defaultWorkingDays');
    } finally {
      await inst.close();
    }
  });
});
