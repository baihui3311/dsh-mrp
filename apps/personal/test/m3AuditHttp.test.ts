/**
 * docs/97 · M3 · A-11 / B-5 —— 审计全量覆盖的真实 HTTP 行为验收（临时端口 + 临时 SQLite）。
 *
 * 验证：
 *  ① 只读 GET 不写审计；`GET /api/v1/audit` 只读且可按组织/时间/对象检索；
 *  ② 33 条主数据 / 需求 / 供应写端点逐条落 `audit_log`（新增 / 修改 / 停用 before/after 口径）；
 *  ③ 应用侧写路由（组织 / 会话 / 用户 / ERP 配置 / 开放接口令牌 / 导出备份 / 鉴权）落审计，
 *     且凭据、口令、令牌明文与摘要**不入审计**；
 *  ④ 审计写失败 → 业务写回滚（PUT 物料 / force-close 均不留脏状态、无审计残留）。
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
  registerAuditBackupRoutes,
  registerErpAdapterRoutes,
  registerExportBackupRoutes,
  registerOpenApiTokenRoutes,
  registerOrgRoutes,
  registerUserRoutes,
  requireErpCredentialVaultFromEnv,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

const TEST_KEY = randomBytes(32).toString('hex');
const FIXED_NOW = '2026-12-16T02:00:00.000Z';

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
  const dir = mkdtempSync(join(tmpdir(), 'm3-audit-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'business.db');
  const backupDir = join(dir, 'backups');
  const connection = SqliteConnection.open(dbPath);
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  const repos = createBusinessRepositories(connection);

  // 审计失败注入：覆盖 repos.auditLog.append 实例方法（适配器与 unitOfWork.changePlanStatus 都走它）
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
  for (const [id, account, role] of [
    ['USR-ADMIN', 'admin', 'admin'],
    ['USR-APPROVER', 'approver', 'approver'],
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
    saveOrg: (record) =>
      repos.organization.save({ ...record, createdAt: stamp, updatedAt: stamp } as never),
    currentUser: () => accounts.currentUser(),
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
    switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
    grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId),
    newId: () => ids.next('ORG'),
    now: () => new Date(FIXED_NOW),
    verify: () => VERIFY,
    audit,
  });
  registerUserRoutes(router, {
    listUsers: () => accounts.listUsers(),
    findUser: (account) => accounts.findUser(account),
    saveUser: (user, passwordHash) => accounts.saveUser(user, passwordHash),
    currentUser: () => accounts.currentUser(),
    nextUserId: () => ids.next('USR'),
    verify: () => VERIFY,
    audit,
  });
  registerErpAdapterRoutes(router, {
    resolveVerify: () => VERIFY,
    vault: requireErpCredentialVaultFromEnv({ MRP_ERP_CREDENTIAL_KEY: TEST_KEY }),
    connection,
    newConfigId: () => ids.next('ERPCFG'),
    now: () => new Date(FIXED_NOW),
    audit,
  });
  registerOpenApiTokenRoutes(router, {
    resolveVerify: () => VERIFY,
    connection,
    newTokenId: () => ids.next('OATKN'),
    now: () => new Date(FIXED_NOW),
    audit,
  });
  registerExportBackupRoutes(router, {
    businessDbPath: dbPath,
    backupDir,
    listTables: () => connection.listTables(),
    queryAll: (sql) => connection.all<Record<string, unknown>>(sql),
    now: () => new Date(FIXED_NOW),
    audit,
  });
  registerAuditBackupRoutes(router, {
    queryAudit: (q) => repos.auditLog.query(q),
    backupDir,
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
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
  return Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log') as { n: number }).n);
}

function latestAudit(inst: Instance): Record<string, any> {
  return inst.database.get<Record<string, any>>('SELECT * FROM audit_log ORDER BY rowid DESC LIMIT 1') as Record<string, any>;
}

function parseAudit(row: Record<string, any>, key: 'before_value' | 'after_value'): any {
  const raw = row[key];
  return raw === null || raw === undefined ? null : JSON.parse(String(raw));
}

/** 精确断言一次写请求只新增一条审计，且对象类型对得上 */
async function callExpectAudit(
  inst: Instance,
  token: string,
  method: Method,
  path: string,
  body: unknown,
  objectType: string,
): Promise<{ res: { status: number; json: any }; audit: Record<string, any> }> {
  const before = auditCount(inst);
  const res = await call(inst, method, path, token, body);
  expect(res.status, `${method} ${path} 应 200，实得 ${JSON.stringify(res.json)}`).toBe(200);
  expect(auditCount(inst), `${method} ${path} 应恰好新增 1 条审计`).toBe(before + 1);
  const audit = latestAudit(inst);
  expect(audit.object_type, `${method} ${path} 的审计对象类型`).toBe(objectType);
  expect(audit.organization_id).toBeTruthy();
  expect(audit.operator).toBe('admin');
  expect(audit.operated_at).toBeTruthy();
  return { res, audit };
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('M3 · 只读端点不写审计 + GET /audit 可读', { timeout: 20_000 }, () => {
  it('GET 端点前后 audit_log 行数不变；GET /api/v1/audit 按组织/时间/对象可查且自身不写审计', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'admin');
      // 登录本身是写端点（写会话行）→ 有一条 auth-login 审计，且不记口令
      const loginAudit = inst.database.get<Record<string, any>>(
        "SELECT * FROM audit_log WHERE object_type = 'auth-login' ORDER BY rowid DESC LIMIT 1",
      ) as Record<string, any>;
      expect(loginAudit).toBeDefined();
      expect(loginAudit.operator).toBe('admin');
      expect(String(loginAudit.before_value) + String(loginAudit.after_value)).not.toContain('pw-0000');

      const before = auditCount(inst);
      for (const [method, path] of [
        ['GET', '/api/v1/session'],
        ['GET', '/api/v1/master/materials'],
        ['GET', '/api/v1/master/bom'],
        ['GET', '/api/v1/runs'],
        ['GET', '/api/v1/runs/parameters'],
        ['GET', '/api/v1/audit?page=1&pageSize=5'],
        ['GET', '/api/v1/audit?page=1&pageSize=5&objectType=auth-login'],
        ['GET', '/api/v1/backups'],
        ['GET', '/api/v1/mcp/tools'],
        ['GET', '/api/v1/ai/suggestions'],
      ] as const) {
        const res = await call(inst, method, path, token);
        expect(res.status, `GET ${path}`).toBe(200);
      }
      expect(auditCount(inst), '只读 GET 不得写审计').toBe(before);

      // GET /api/v1/audit 可按组织 / 时间 / 对象检索，返回 total 与 items
      const q = await call(inst, 'GET', `/api/v1/audit?page=1&pageSize=10&objectType=auth-login&from=${encodeURIComponent('2026-12-16T00:00:00.000Z')}&to=${encodeURIComponent('2026-12-16T23:59:59.999Z')}`, token);
      expect(q.status).toBe(200);
      expect(q.json.total).toBeGreaterThanOrEqual(1);
      expect(q.json.items.every((row: any) => row.objectType === 'auth-login')).toBe(true);
      expect(q.json.items[0].operator).toBe('admin');
      expect(auditCount(inst), 'GET /audit 自己也不写审计').toBe(before);
    } finally {
      await inst.close();
    }
  });
});

describe('M3 · 33 条业务写端点逐条落审计（新增 / 修改 / 停用）', { timeout: 20_000 }, () => {
  it('11 域 × POST/PUT/DELETE = 33 次写，每次新增一条 audit_log 且 before/after 口径正确', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'admin');
      const purchased = (code: string, name: string) => ({
        code,
        name,
        materialType: 'purchased',
        acquisition: 'purchase',
        purchaseLeadTimeDays: 5,
        baseUnit: 'PC',
      });

      const ids: Record<string, string> = {};
      const create = async (domain: string, path: string, body: any, idKey: string, objectType: string) => {
        const { res, audit } = await callExpectAudit(inst, token, 'POST', path, body, objectType);
        const id = String(res.json[idKey]);
        expect(id.length).toBeGreaterThan(0);
        expect(parseAudit(audit, 'before_value'), `POST ${path} beforeValue 应为 null`).toBeNull();
        const after = parseAudit(audit, 'after_value');
        expect(after[idKey], `POST ${path} afterValue 应含新对象 ${idKey}`).toBe(id);
        ids[domain] = id;
      };
      const update = async (domain: string, path: string, body: any, objectType: string, field: string, oldValue: unknown, newValue: unknown) => {
        const { audit } = await callExpectAudit(inst, token, 'PUT', path.replace('{id}', ids[domain]!), body, objectType);
        const before = parseAudit(audit, 'before_value');
        const after = parseAudit(audit, 'after_value');
        expect(before, `PUT ${path} 应有写前后值`).not.toBeNull();
        expect(after).not.toBeNull();
        expect(before[field], `PUT ${path} before.${field}`).toBe(oldValue);
        expect(after[field], `PUT ${path} after.${field}`).toBe(newValue);
      };
      const remove = async (domain: string, path: string, objectType: string, afterCheck: (after: any) => void) => {
        const { audit } = await callExpectAudit(inst, token, 'DELETE', path.replace('{id}', ids[domain]!), undefined, objectType);
        const before = parseAudit(audit, 'before_value');
        const after = parseAudit(audit, 'after_value');
        expect(before, `DELETE ${path} 应记录停用前行`).not.toBeNull();
        expect(after?.voided === true || after?.status === 'disabled' || after?.status === 'suspended').toBe(true);
        afterCheck(after);
      };

      // ── POST（11） ──
      await create('material', '/api/v1/master/materials', purchased('MAT-M3', '审计物料'), 'materialId', 'material');
      await create('bomVersion', '/api/v1/master/bom/versions', { parentMaterialId: ids.material, versionNo: 'V1', effectiveFrom: '2026-01-01' }, 'versionId', 'bom-version');
      await create('bomLine', '/api/v1/master/bom/lines', { versionId: ids.bomVersion, childMaterialId: ids.material, usage: 2 }, 'lineId', 'bom-line');
      await create('supplier', '/api/v1/master/partners/suppliers', { code: 'SUP-M3', name: '审计供应商' }, 'supplierId', 'supplier');
      await create('customer', '/api/v1/master/partners/customers', { code: 'CUS-M3', name: '审计客户' }, 'customerId', 'customer');
      await create('calendar', '/api/v1/master/calendar', { code: 'CAL-M3', name: '审计日历' }, 'calendarId', 'work-calendar');
      await create('exception', '/api/v1/master/calendar/exceptions', { calendarId: ids.calendar, date: '2026-12-25', isWorkingDay: false, name: '审计例外日' }, 'exceptionId', 'calendar-exception');
      await create('forecastBatch', '/api/v1/demand/forecasts/batches', { batchNo: 'FB-M3', source: 'excel' }, 'batchId', 'forecast-batch');
      await create('forecastLine', '/api/v1/demand/forecasts/lines', { batchId: ids.forecastBatch, materialId: ids.material, weekBucketStart: '2026-12-14', qty: 100 }, 'lineId', 'forecast-line');
      await create('orderLine', '/api/v1/demand/orders/lines', { materialId: ids.material, customerId: ids.customer, qty: 10, orderNo: 'SO-M3', lineNo: 1, deliveryDate: '2026-12-31', orderDate: '2026-12-20' }, 'lineId', 'sales-order-line');
      await create('supplyBatch', '/api/v1/supply/batches', { materialId: ids.material, batchNo: 'SB-M3', supplyType: 'on-hand', qty: 7 }, 'batchId', 'supply-batch');

      // ── PUT（11） ──
      await update('material', '/api/v1/master/materials/{id}', { ...purchased('MAT-M3', '审计物料改'), purchaseLeadTimeDays: 6 }, 'material', 'name', '审计物料', '审计物料改');
      await update('bomVersion', '/api/v1/master/bom/versions/{id}', { versionNo: 'V2' }, 'bom-version', 'versionNo', 'V1', 'V2');
      await update('bomLine', '/api/v1/master/bom/lines/{id}', { usage: 3 }, 'bom-line', 'usage', 2, 3);
      await update('supplier', '/api/v1/master/partners/suppliers/{id}', { code: 'SUP-M3', name: '审计供应商改' }, 'supplier', 'name', '审计供应商', '审计供应商改');
      await update('customer', '/api/v1/master/partners/customers/{id}', { code: 'CUS-M3', name: '审计客户改' }, 'customer', 'name', '审计客户', '审计客户改');
      await update('calendar', '/api/v1/master/calendar/{id}', { code: 'CAL-M3', name: '审计日历改' }, 'work-calendar', 'name', '审计日历', '审计日历改');
      await update('exception', '/api/v1/master/calendar/exceptions/{id}', { calendarId: ids.calendar, name: '审计例外日改', isWorkingDay: true }, 'calendar-exception', 'name', '审计例外日', '审计例外日改');
      await update('forecastBatch', '/api/v1/demand/forecasts/batches/{id}', { batchNo: 'FB-M3' }, 'forecast-batch', 'batchNo', 'FB-M3', 'FB-M3');
      await update('forecastLine', '/api/v1/demand/forecasts/lines/{id}', { qty: 120 }, 'forecast-line', 'qty', 100, 120);
      /*
        item 6 · Q2 夹具（2026-12-16 覆盖 docs/92 旧「不连带停行」口径）：
        给该预测行挂一条 `offset_detail`（模拟运算已写过冲销明细，只追加）。
        批次停用按新口径**保留**有冲销记录的行，因此后续「停预测行」端点仍能覆盖到 200 + 审计；
        同时让 forecastBatch 停用审计的计数断言取到非零值（voidedLineCount=0 / retainedLineCount=1）。
      */
      inst.database.run(
        `INSERT INTO offset_detail (detail_id, run_id, order_line_id, forecast_line_id, qty, sequence, offset_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ['OD-M3', 'RUN-M3', 'SOL-M3', ids.forecastLine, 10, 1, FIXED_NOW],
      );
      await update('orderLine', '/api/v1/demand/orders/lines/{id}', { qty: 20 }, 'sales-order-line', 'qty', 10, 20);
      await update('supplyBatch', '/api/v1/supply/batches/{id}', { batchNo: 'SB-M3', qty: 8 }, 'supply-batch', 'qty', 7, 8);

      // ── DELETE（11：停用 / 软删，全部落审计） ──
      await remove('exception', '/api/v1/master/calendar/exceptions/{id}', 'calendar-exception', () => undefined);
      await remove('calendar', '/api/v1/master/calendar/{id}', 'work-calendar', (after) => {
        expect(after.cascadeExceptionsVoided).toBe(true);
      });
      await remove('material', '/api/v1/master/materials/{id}', 'material', (after) => {
        expect(after.status).toBe('disabled');
      });
      await remove('bomLine', '/api/v1/master/bom/lines/{id}', 'bom-line', () => undefined);
      await remove('bomVersion', '/api/v1/master/bom/versions/{id}', 'bom-version', (after) => {
        expect(after.cascadeLinesVoided).toBe(true);
      });
      await remove('supplier', '/api/v1/master/partners/suppliers/{id}', 'supplier', (after) => {
        expect(after.status).toBe('suspended');
      });
      await remove('customer', '/api/v1/master/partners/customers/{id}', 'customer', () => undefined);
      /*
        item 6 · Q2（2026-12-16 覆盖 docs/92 旧「不连带停行」口径）合法迁移：
        批次停用 afterValue 原断言 `cascadeLinesVoided: false` 改为 `true` + 计数断言。
        该预测行挂了 offset_detail（见 PUT 后的夹具），按新口径被保留：voidedLineCount=0、
        retainedLineCount=1；随后显式停预测行端点照常覆盖 200 + 审计（33 条写端点不少一条）。
      */
      await remove('forecastBatch', '/api/v1/demand/forecasts/batches/{id}', 'forecast-batch', (after) => {
        expect(after.cascadeLinesVoided).toBe(true);
        expect(after.voidedLineCount).toBe(0);
        expect(after.retainedLineCount).toBe(1);
      });
      await remove('forecastLine', '/api/v1/demand/forecasts/lines/{id}', 'forecast-line', () => undefined);
      await remove('orderLine', '/api/v1/demand/orders/lines/{id}', 'sales-order-line', () => undefined);
      await remove('supplyBatch', '/api/v1/supply/batches/{id}', 'supply-batch', () => undefined);

      // 全量核对：33 条写各留 1 条对应 object_type 审计（且没有重复 / 漏项）
      const rows = inst.database.all<{ object_type: string; n: number }>(
        'SELECT object_type, COUNT(*) AS n FROM audit_log GROUP BY object_type ORDER BY object_type',
      );
      const counts = Object.fromEntries(rows.map((r) => [r.object_type, Number(r.n)]));
      for (const [type, expected] of Object.entries({
        material: 3,
        'bom-version': 3,
        'bom-line': 3,
        supplier: 3,
        customer: 3,
        'work-calendar': 3,
        'calendar-exception': 3,
        'forecast-batch': 3,
        'forecast-line': 3,
        'sales-order-line': 3,
        'supply-batch': 3,
      })) {
        expect(counts[type], `${type} 应覆盖 POST/PUT/DELETE 三条审计`).toBe(expected);
      }
    } finally {
      await inst.close();
    }
  });
});

describe('M3 · 应用侧写端点审计与敏感值脱敏', { timeout: 20_000 }, () => {
  it('组织 / 会话 / 用户 / ERP 配置 / 开放接口令牌 / 导出备份 / 鉴权均留痕；凭据与口令不入审计', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'admin');

      // 组织新建 / 更新
      const orgCreated = await callExpectAudit(
        inst,
        token,
        'POST',
        '/api/v1/orgs',
        { orgCode: 'AUD1', orgName: '审计组织', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-M3' },
        'organization',
      );
      const orgId = String(orgCreated.res.json.organizationId);
      const orgUpdated = await callExpectAudit(
        inst,
        token,
        'PUT',
        `/api/v1/orgs/${orgId}`,
        { orgName: '审计组织改' },
        'organization',
      );
      expect(parseAudit(orgUpdated.audit, 'before_value').orgName).toBe('审计组织');
      expect(parseAudit(orgUpdated.audit, 'after_value').orgName).toBe('审计组织改');

      // 切换组织 → 切回（写会话，审计前后值记录组织标识）
      const switched = await callExpectAudit(inst, token, 'POST', '/api/v1/session/org', { orgId }, 'session-org');
      expect(parseAudit(switched.audit, 'after_value').currentOrgId).toBe(orgId);
      await callExpectAudit(inst, token, 'POST', '/api/v1/session/org', { orgId: SAMPLE_ORG_ID }, 'session-org');

      // 用户新建 / 修改（口令与哈希永不入审计）
      const userCreated = await callExpectAudit(
        inst,
        token,
        'POST',
        '/api/v1/users',
        { account: 'aud-user', displayName: '审计用户', password: 'Secret-Pass-9!', role: 'planner', orgIds: [SAMPLE_ORG_ID] },
        'user',
      );
      const userAuditText = `${String(userCreated.audit.before_value)} ${String(userCreated.audit.after_value)}`;
      expect(userAuditText).not.toContain('Secret-Pass-9!');
      expect(userAuditText).not.toContain('scrypt');
      expect(userAuditText).not.toContain('salt');
      const userUpdated = await callExpectAudit(
        inst,
        token,
        'PUT',
        '/api/v1/users/aud-user',
        { displayName: '审计用户改', role: 'readonly', orgIds: [SAMPLE_ORG_ID] },
        'user',
      );
      expect(parseAudit(userUpdated.audit, 'after_value').role).toBe('readonly');

      // ERP 凭据配置（明文 / 密文都不入审计）
      const erpSecret = 'erp-secret-credential-123';
      const erpSaved = await callExpectAudit(
        inst,
        token,
        'PUT',
        '/api/v1/integration/erp/config',
        { connector: '云星空', authType: '用户名密码', direction: '入向', objects: ['物料'], credential: erpSecret },
        'erp-adapter-config',
      );
      expect(erpSaved.res.json.hasCredential).toBe(true);
      const cipherRow = inst.database.get<{ credential_ciphertext: string }>(
        'SELECT credential_ciphertext FROM erp_adapter_config WHERE organization_id = ?',
        [SAMPLE_ORG_ID],
      ) as { credential_ciphertext: string };
      const erpAuditText = `${String(erpSaved.audit.before_value)} ${String(erpSaved.audit.after_value)}`;
      expect(erpAuditText).not.toContain(erpSecret);
      expect(erpAuditText).not.toContain(cipherRow.credential_ciphertext);
      expect(parseAudit(erpSaved.audit, 'after_value').credentialUpdated).toBe(true);
      await callExpectAudit(inst, token, 'DELETE', '/api/v1/integration/erp/config', undefined, 'erp-adapter-config');

      // 开放接口令牌（明文令牌与摘要都不入审计）
      const issued = await callExpectAudit(
        inst,
        token,
        'POST',
        '/api/v1/integration/api/tokens',
        { callerId: 'aud-caller', orgScope: [SAMPLE_ORG_ID], rateLimitPerMin: 60 },
        'open-api-token',
      );
      const tokenId = String(issued.res.json.tokenId);
      const tokenPlain = String(issued.res.json.token);
      const digestRow = inst.database.get<{ token_digest: string }>(
        'SELECT token_digest FROM open_api_token WHERE token_id = ?',
        [tokenId],
      ) as { token_digest: string };
      const tokenAuditText = `${String(issued.audit.before_value)} ${String(issued.audit.after_value)}`;
      expect(tokenAuditText).not.toContain(tokenPlain);
      expect(tokenAuditText).not.toContain(digestRow.token_digest);
      expect(parseAudit(issued.audit, 'after_value').tokenIssuedOnce).toBe(true);
      const revoked = await callExpectAudit(inst, token, 'DELETE', `/api/v1/integration/api/tokens/${tokenId}`, undefined, 'open-api-token');
      expect(parseAudit(revoked.audit, 'after_value').status).toBe('revoked');
      expect(`${String(revoked.audit.before_value)} ${String(revoked.audit.after_value)}`).not.toContain(digestRow.token_digest);

      // 导出 / 备份取数审计（决策 13 ② 加分项）
      const exported = await callExpectAudit(inst, token, 'GET', '/api/v1/export?table=material&format=json', undefined, 'export');
      expect(parseAudit(exported.audit, 'after_value').table).toBe('material');
      const backup = await callExpectAudit(inst, token, 'POST', '/api/v1/backup', undefined, 'backup');
      const fileName = String(backup.res.json.fileName);
      expect(parseAudit(backup.audit, 'after_value').excludesLicenseDb).toBe(true);
      const download = await callExpectAudit(inst, token, 'GET', `/api/v1/backups/${fileName}`, undefined, 'backup-read');
      expect(String(download.audit.after_value).length).toBeLessThan(1000);
      expect(String(download.audit.after_value)).not.toContain('contentBase64');

      // 登出也留痕（不记会话令牌）
      const logoutBefore = auditCount(inst);
      const logout = await call(inst, 'POST', '/api/v1/auth/logout', token, {});
      expect(logout.status).toBe(200);
      expect(auditCount(inst)).toBe(logoutBefore + 1);
      const logoutAudit = latestAudit(inst);
      expect(logoutAudit.object_type).toBe('auth-logout');
      expect(`${String(logoutAudit.before_value)} ${String(logoutAudit.after_value)}`).not.toContain(token);
    } finally {
      await inst.close();
    }
  });
});

describe('M3 · 审计写失败 → 业务写回滚（含 force-close T-2）', { timeout: 20_000 }, () => {
  it('PUT 物料审计失败 → 物料未被修改、无新审计；force-close 审计失败 → 计划保持 released/版本不变', async () => {
    const inst = await startInstance();
    try {
      const admin = await login(inst.base, 'admin');
      const approver = await login(inst.base, 'approver');

      // 先正常创建一条物料
      const created = await call(inst, 'POST', '/api/v1/master/materials', admin, {
        code: 'MAT-RB', name: '回滚前', materialType: 'purchased', acquisition: 'purchase',
        purchaseLeadTimeDays: 5, baseUnit: 'PC',
      });
      expect(created.status).toBe(200);
      const materialId = String(created.json.materialId);
      const auditBefore = auditCount(inst);

      inst.setFailAudit(true);
      const failedPut = await call(inst, 'PUT', `/api/v1/master/materials/${materialId}`, admin, {
        code: 'MAT-RB', name: '回滚后（不应落库）', purchaseLeadTimeDays: 6,
      });
      expect(failedPut.status).toBeGreaterThanOrEqual(400);
      expect(failedPut.json?.error?.code).toBe('INTERNAL');
      expect(auditCount(inst)).toBe(auditBefore);
      const materialRow = inst.database.get<{ material_name: string }>(
        'SELECT material_name FROM material WHERE material_id = ?',
        [materialId],
      ) as { material_name: string };
      expect(materialRow.material_name, '审计失败后物料写必须回滚').toBe('回滚前');
      inst.setFailAudit(false);

      // 准备一条已投放计划：真实触发运算 → 取一行计划 → 改状态为 released
      const run = await call(inst, 'POST', '/api/v1/runs', admin, {});
      expect(run.status).toBe(200);
      const plan = inst.database.get<{ plan_id: string; version: number }>(
        'SELECT plan_id, version FROM plan_order WHERE run_id = ? ORDER BY plan_id LIMIT 1',
        [String(run.json.runId)],
      ) as { plan_id: string; version: number };
      inst.database.run("UPDATE plan_order SET status = 'released' WHERE plan_id = ?", [plan.plan_id]);

      const planAuditBefore = auditCount(inst);
      inst.setFailAudit(true);
      const failedClose = await call(inst, 'POST', `/api/v1/plans/${plan.plan_id}:force-close`, approver, {
        reason: '审计失败注入',
      });
      expect(failedClose.status).toBeGreaterThanOrEqual(400);
      expect(failedClose.json?.error?.code).toBe('INTERNAL');
      expect(auditCount(inst)).toBe(planAuditBefore);
      const afterFail = inst.database.get<{ status: string; version: number }>(
        'SELECT status, version FROM plan_order WHERE plan_id = ?',
        [plan.plan_id],
      ) as { status: string; version: number };
      expect(afterFail, 'force-close 审计失败后计划必须回滚到 released 且版本不变').toEqual({
        status: 'released',
        version: plan.version,
      });
      inst.setFailAudit(false);

      // 恢复后重试成功：状态 closed、版本 +1、审计 plan-force-close 含原因
      const closed = await call(inst, 'POST', `/api/v1/plans/${plan.plan_id}:force-close`, approver, {
        reason: '客户取消订单',
      });
      expect(closed.status).toBe(200);
      expect(closed.json.status).toBe('closed');
      expect(closed.json.version).toBe(plan.version + 1);
      const closeAudit = inst.database.get<Record<string, any>>(
        "SELECT * FROM audit_log WHERE object_type = 'plan-force-close' AND object_id = ? ORDER BY rowid DESC LIMIT 1",
        [plan.plan_id],
      ) as Record<string, any>;
      expect(closeAudit).toBeDefined();
      expect(closeAudit.operator).toBe('approver');
      expect(String(closeAudit.before_value)).toContain('released');
      expect(String(closeAudit.after_value)).toContain('客户取消订单');
    } finally {
      await inst.close();
    }
  });
});

/* ───────────── doc 38 §5 · O2b：运算参数保存的真 HTTP 用例（上一批登记为未尽④） ───────────── */

describe('O2b · PUT /api/v1/runs/parameters 真 HTTP：PV- 升版 + 审计留痕 + 校验前置', { timeout: 20_000 }, () => {
  it('改期间批量基准与冲销窗口 → 新参数版本落库并留一条「运算参数」审计；同值重复保存不升版不写审计；非法值 400 且不落库不留痕', async () => {
    const inst = await startInstance();
    try {
      // 分权口径（roles.ts / PRD 6.3）：日历属主数据（`write-masterdata`，管理员有），
      // 运算参数保存要 `save-parameters`（归审批人 / solo，**管理员没有**）——
      // 所以这里必须用两个角色，任何一处用错都会被 403（这本身就是要保住的分权事实）
      const adminToken = await login(inst.base, 'admin');
      const token = await login(inst.base, 'approver');
      // 5.6.1：工作日历必须已配置，先建一条真实日历（顺带把日历的审计计到前面，不影响后面的差值断言）
      const cal = await call(inst, 'POST', '/api/v1/master/calendar', adminToken, { code: 'CAL-O2B', name: 'O2b 日历' });
      expect(cal.status, JSON.stringify(cal.json)).toBe(200);
      const calendarId = String(cal.json.calendarId);
      expect(calendarId.length).toBeGreaterThan(0);

      const before = await call(inst, 'GET', '/api/v1/runs/parameters', token);
      expect(before.status).toBe(200);
      // 默认关闭：未配置期间批量时新读到的值必须是 off（不是 undefined 让界面自己猜）
      expect(before.json.periodLotBasis ?? 'off').toBe('off');
      const versionBefore = String(before.json.parameterVersion);

      const auditsBefore = auditCount(inst);
      const put = await call(inst, 'PUT', '/api/v1/runs/parameters', token, {
        calendarId,
        periodLotBasis: 'week',
        offsetBackwardDays: 14,
        offsetForwardDays: 7,
      });
      expect(put.status, JSON.stringify(put.json)).toBe(200);
      expect(put.json.parameterVersion).not.toBe(versionBefore);
      expect(put.json.periodLotBasis).toBe('week');
      expect(put.json.offsetBackwardDays).toBe(14);
      expect(put.json.offsetForwardDays).toBe(7);

      // 库里可核对（响应说有不算，重放按 parameterVersion 取的就是这张表）
      const row = inst.database.get<Record<string, any>>(
        'SELECT * FROM run_parameter WHERE parameter_version = ?',
        [String(put.json.parameterVersion)],
      ) as Record<string, any>;
      expect(row, '新参数版本应落 run_parameter').toBeTruthy();
      expect(row.period_lot_basis).toBe('week');
      expect(row.offset_backward_days).toBe(14);
      expect(row.offset_forward_days).toBe(7);
      // 旧版本行仍在（6.4：参数版本随快照落库、可回溯）
      expect(
        inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM run_parameter WHERE parameter_version = ?', [
          versionBefore,
        ])?.n,
      ).toBe(1);

      expect(auditCount(inst), '参数变更应恰好新增一条审计').toBe(auditsBefore + 1);
      const audit = latestAudit(inst);
      expect(audit.object_type).toBe('运算参数');
      expect(audit.operator).toBe('approver');
      expect(String(audit.before_value)).toContain(versionBefore);
      expect(String(audit.before_value)).toContain('期间批量基准');
      expect(String(audit.before_value)).toContain('冲销窗口');
      expect(String(audit.after_value)).toBe(String(put.json.parameterVersion));

      // 同值重复保存：不升版、不写虚假「变更」审计（6.4 反噪声口径）
      const auditsAfter = auditCount(inst);
      const again = await call(inst, 'PUT', '/api/v1/runs/parameters', token, {
        calendarId,
        periodLotBasis: 'week',
        offsetBackwardDays: 14,
        offsetForwardDays: 7,
      });
      expect(again.status).toBe(200);
      expect(again.json.parameterVersion).toBe(put.json.parameterVersion);
      expect(auditCount(inst), '无实际变更不得写审计').toBe(auditsAfter);

      // 反向探针：非法枚举 → 400，且不落库、不升版、不写审计（校验前置于落库）
      const bad = await call(inst, 'PUT', '/api/v1/runs/parameters', token, { calendarId, periodLotBasis: 'quarter' });
      expect(bad.status).toBe(400);
      expect(bad.json.error.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(bad.json.error.details)).toContain('periodLotBasis');
      expect(auditCount(inst), '被拒的保存不得留审计').toBe(auditsAfter);
      expect(
        inst.database.get<{ n: number }>("SELECT COUNT(*) AS n FROM run_parameter WHERE period_lot_basis = 'quarter'")?.n,
      ).toBe(0);
      const still = await call(inst, 'GET', '/api/v1/runs/parameters', token);
      expect(still.json.parameterVersion).toBe(put.json.parameterVersion);
      expect(still.json.periodLotBasis).toBe('week');
    } finally {
      await inst.close();
    }
  });
});
