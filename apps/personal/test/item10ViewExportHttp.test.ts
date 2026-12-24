/**
 * item 10 · M4 · A-8 按视图 / 期间导出 xlsx —— 真实 HTTP + 真实 SQLite 验收（临时库 + listen(0)）。
 *
 * 覆盖：五视图真实数据/空态；runId 缺失/不存在/跨组织 400；from/to 闭区间 + from>to 400 + 单边；
 * grid granularity 三档；kitting/batches 无日期行带期间过滤排除、无过滤全量；issues 忽略 from/to；
 * locale 三语表头与日期/数字格式；权限 export（api-caller 403 / readonly 200 / 未登录 401）；
 * 只读许可下 GET 仍可导出；审计元数据；既有 `/api/v1/export?table=` 回归。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import * as XLSX from 'xlsx';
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
  registerExportBackupRoutes,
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
const LATEST_RUN_ID = 'b3d2bf4387f47bc6e4ab7895cd7ce4e';
const EMPTY_RUN_ID = 'RUN-EMPTY-EXPORT';
const KITTING_RUN_ID = 'RUN-KITTING-EXPORT';
const OTHER_ORG = 'ORG-EXPORT-OTHER';
const OTHER_RUN_ID = 'RUN-OTHER-ORG-EXPORT';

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

const READ_ONLY_VERIFY: VerifyResult = {
  ...VERIFY,
  status: 'expired',
  readOnly: true,
  reasonCode: 'LICENSE_EXPIRED',
  reasonMessage: '许可已过期，只读模式。',
} as VerifyResult;

interface Instance {
  base: string;
  database: SqliteConnection;
  close(): Promise<void>;
}

async function startInstance(verify: VerifyResult = VERIFY): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'item10-export-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'business.db');
  const backupDir = join(dir, 'backups');
  const connection = SqliteConnection.open(dbPath);
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);

  // 额外夹具：空运算（仅表头）、跨组织运算、无日期齐套行、固定问题行
  repos.organization.save({
    organizationId: OTHER_ORG,
    orgCode: 'EXPORT99',
    orgName: '导出别组织',
    parentOrganizationId: null,
    timezone: 'Asia/Shanghai',
    defaultCalendarId: 'CAL-STD',
    erpOrgCode: null,
    status: 'enabled',
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  } as never);
  const insertRun = (runId: string, orgId: string): void => {
    connection.run(
      `INSERT INTO run_task (run_id, organization_id, snapshot_no, snapshot_date, input_hash, algorithm_version, parameter_version, stage, progress, input_contains_sample_data, started_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [runId, orgId, `SNAP-${runId}`, '2026-12-16', 'hash', 'mrp-core-0.1.0', 'PV-1', 'completed', 100, 0, FIXED_NOW],
    );
  };
  insertRun(EMPTY_RUN_ID, SAMPLE_ORG_ID);
  insertRun(KITTING_RUN_ID, SAMPLE_ORG_ID);
  insertRun(OTHER_RUN_ID, OTHER_ORG);
  // 专用齐套运算：一条有日期 + 一条无日期（验证「无日期行带期间过滤时排除、无过滤时全量」）
  connection.run(
    `INSERT INTO kitting_result (kitting_id, run_id, material_id, demand_qty, supply_qty, shortage_qty, shortage_demand_date, affected_parent_material_id)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['KIT-T1', KITTING_RUN_ID, 'FG-HEADLAMP-L', 10, 5, 5, '2027-01-10', null],
  );
  connection.run(
    `INSERT INTO kitting_result (kitting_id, run_id, material_id, demand_qty, supply_qty, shortage_qty, shortage_demand_date, affected_parent_material_id)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['KIT-T2', KITTING_RUN_ID, 'RM-CAP-0805', 20, 5, 15, null, null],
  );
  connection.run(
    `INSERT INTO issue (issue_id, run_id, issue_code, severity, material_id, demand_qty, path, message)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['ISS-EXPORT-1', LATEST_RUN_ID, '缺件', 'high', 'RM-CAP-0805', 12.5, 'P-1', '导出测试问题'],
  );

  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW) };
  for (const [id, account, role] of [
    ['USR-E10-ADMIN', 'e10-admin', 'admin'],
    ['USR-E10-RO', 'e10-readonly', 'readonly'],
    ['USR-E10-API', 'e10-api', 'api-caller'],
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
  registerExportBackupRoutes(router, {
    businessDbPath: dbPath,
    backupDir,
    listTables: () => connection.listTables(),
    queryAll: (sql) => connection.all<Record<string, unknown>>(sql),
    now: () => new Date(FIXED_NOW),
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
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: token ? { 'x-session': token } : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

function exportPath(query: Record<string, string | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined) search.set(key, value);
  }
  return `/api/v1/export/view?${search.toString()}`;
}

function decodeXlsx(base64: string): { header: string[]; rows: string[][]; sheets: string[] } {
  const book = XLSX.read(Buffer.from(base64, 'base64'), { type: 'buffer' });
  const sheet = book.Sheets[book.SheetNames[0]!]!;
  const aoa = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: false, defval: '' });
  const header = (aoa[0] ?? []).map((value) => String(value));
  const rows = aoa.slice(1).map((row) => (row ?? []).map((value) => String(value)));
  return { header, rows, sheets: book.SheetNames };
}

const HEADERS = {
  plans: ['计划标识', '物料编码', '物料名称', '计划层级', '层级', '毛需求', '即时库存', '预计入库', '已分配', '净需求', '安全库存', '建议数量', '取整依据', '需求日', '最晚下单日', '建议供应商', '风险', '状态', '版本'],
  grid: ['计划标识', '物料编码', '物料名称', '需求日期', '毛需求', '减库存', '减在途', '加预计入库', '加已分配', '净需求'],
  kitting: ['齐套标识', '物料编码', '需求数量', '供应数量', '齐套缺口', '缺口需求日', '影响父件'],
  batches: ['批次标识', '运算编号', '物料编码', '供应批次号', '供应类型', '批次数量', '预计到货日', '来源单号'],
  issues: ['问题标识', '问题码', '级别', '物料编码', '需求', '路径', '消息'],
} as const;

function auditCount(inst: Instance): number {
  return Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log') as { n: number }).n);
}

async function exportJson(
  inst: Instance,
  token: string,
  query: Record<string, string | null | undefined>,
): Promise<{ status: number; json: any }> {
  return call(inst, 'GET', exportPath(query), token);
}

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('A-8 导出 · 参数校验（400 + details.field）', { timeout: 20_000 }, () => {
  it('view / runId 缺失或非法 / 不存在 / 跨组织 → 400', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'e10-admin');
      const noView = await exportJson(inst, token, { runId: LATEST_RUN_ID });
      expect(noView.status).toBe(400);
      expect(noView.json.error.details.field).toBe('view');
      const badView = await exportJson(inst, token, { view: 'nope', runId: LATEST_RUN_ID });
      expect(badView.status).toBe(400);
      expect(badView.json.error.details.field).toBe('view');

      const noRun = await exportJson(inst, token, { view: 'plans' });
      expect(noRun.status).toBe(400);
      expect(noRun.json.error.code).toBe('VALIDATION_FAILED');
      expect(noRun.json.error.details.field).toBe('runId');
      const missingRun = await exportJson(inst, token, { view: 'plans', runId: 'RUN-DOES-NOT-EXIST' });
      expect(missingRun.status).toBe(400);
      expect(missingRun.json.error.details.field).toBe('runId');
      const otherOrgRun = await exportJson(inst, token, { view: 'plans', runId: OTHER_RUN_ID });
      expect(otherOrgRun.status).toBe(400);
      expect(otherOrgRun.json.error.details.field).toBe('runId');
    } finally {
      await inst.close();
    }
  });

  it('from/to 真实日期、from>to → 400；granularity / locale / format 白名单', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'e10-admin');
      const badFrom = await exportJson(inst, token, { view: 'plans', runId: LATEST_RUN_ID, from: '2026-02-30' });
      expect(badFrom.status).toBe(400);
      expect(badFrom.json.error.details.field).toBe('from');
      const badTo = await exportJson(inst, token, { view: 'plans', runId: LATEST_RUN_ID, to: '2026-13-01' });
      expect(badTo.status).toBe(400);
      expect(badTo.json.error.details.field).toBe('to');
      const reversed = await exportJson(inst, token, {
        view: 'plans',
        runId: LATEST_RUN_ID,
        from: '2026-12-31',
        to: '2026-12-01',
      });
      expect(reversed.status).toBe(400);
      expect(reversed.json.error.details.field).toBe('from');
      expect(reversed.json.error.details.fields).toEqual(['from', 'to']);

      const badGran = await exportJson(inst, token, {
        view: 'grid',
        runId: LATEST_RUN_ID,
        granularity: 'quarter',
      });
      expect(badGran.status).toBe(400);
      expect(badGran.json.error.details.field).toBe('granularity');

      const badLocale = await exportJson(inst, token, { view: 'plans', runId: LATEST_RUN_ID, locale: 'fr-FR' });
      expect(badLocale.status).toBe(400);
      expect(badLocale.json.error.details.field).toBe('locale');

      const badFormat = await exportJson(inst, token, { view: 'plans', runId: LATEST_RUN_ID, format: 'csv' });
      expect(badFormat.status).toBe(400);
      expect(badFormat.json.error.details.field).toBe('format');

      // 非 grid 视图忽略 granularity（非法值也不报错）
      const ignored = await exportJson(inst, token, {
        view: 'issues',
        runId: LATEST_RUN_ID,
        granularity: 'bogus',
      });
      expect(ignored.status).toBe(200);
    } finally {
      await inst.close();
    }
  });
});

describe('A-8 导出 · 五视图数据 / 期间过滤 / locale 格式', { timeout: 20_000 }, () => {
  it('plans：真实数据来源复用既有读模型；期间闭区间 / 单边 / 空态；三语表头与日期数字格式', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'e10-admin');
      const expectedTotal = Number(
        (
          inst.database.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM plan_order WHERE run_id = ? AND superseded_by IS NULL',
            [LATEST_RUN_ID],
          ) as { n: number }
        ).n,
      );
      const zh = await exportJson(inst, token, { view: 'plans', runId: LATEST_RUN_ID });
      expect(zh.status).toBe(200);
      expect(zh.json.view).toBe('plans');
      expect(zh.json.locale).toBe('zh-CN');
      expect(zh.json.rowCount).toBe(expectedTotal);
      expect(zh.json.contentType).toContain('spreadsheetml');
      const decoded = decodeXlsx(zh.json.contentBase64);
      expect(decoded.header).toEqual([...HEADERS.plans]);
      expect(decoded.rows).toHaveLength(expectedTotal);
      // 日期 zh-CN YYYY-MM-DD；数字含千分位（如 10,800）
      const icRow = decoded.rows.find((row) => row[1] === 'RM-DRV-IC-7080');
      expect(icRow).toBeTruthy();
      expect(icRow![13]).toBe('2027-02-09');
      expect(decoded.rows.some((row) => row[5]?.includes(','))).toBe(true);
      expect(decoded.rows.every((row) => /^\d{4}-\d{2}-\d{2}$/.test(row[13] ?? ''))).toBe(true);

      // zh-TW / en-US 表头与日期格式差异
      const tw = await exportJson(inst, token, { view: 'plans', runId: LATEST_RUN_ID, locale: 'zh-TW' });
      const en = await exportJson(inst, token, { view: 'plans', runId: LATEST_RUN_ID, locale: 'en-US' });
      expect(tw.status).toBe(200);
      expect(en.status).toBe(200);
      const twDecoded = decodeXlsx(tw.json.contentBase64);
      const enDecoded = decodeXlsx(en.json.contentBase64);
      expect(twDecoded.header[0]).toBe('計畫標識');
      expect(enDecoded.header[0]).toBe('Plan ID');
      expect(enDecoded.header).toContain('Demand Date');
      const twRow = twDecoded.rows.find((row) => row[1] === 'RM-DRV-IC-7080');
      const enRow = enDecoded.rows.find((row) => row[1] === 'RM-DRV-IC-7080');
      expect(twRow![13]).toBe('2027/02/09');
      expect(enRow![13]).toBe('02/09/2027');
      expect(enRow![5]).toMatch(/^\d{1,3}(,\d{3})*(\.\d+)?$/);

      // 期间闭区间含端点：from=to=2027-02-09 只含该日需求行
      const expectedOnDate = Number(
        (
          inst.database.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM plan_order WHERE run_id = ? AND superseded_by IS NULL AND demand_date = ?',
            [LATEST_RUN_ID, '2027-02-09'],
          ) as { n: number }
        ).n,
      );
      expect(expectedOnDate).toBeGreaterThan(0);
      const day = await exportJson(inst, token, {
        view: 'plans',
        runId: LATEST_RUN_ID,
        from: '2027-02-09',
        to: '2027-02-09',
      });
      expect(day.json.rowCount).toBe(expectedOnDate);
      const dayDecoded = decodeXlsx(day.json.contentBase64);
      expect(dayDecoded.rows.every((row) => row[13] === '2027-02-09')).toBe(true);

      // 单边：只填 from / 只填 to
      const fromOnlyExpected = Number(
        (
          inst.database.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM plan_order WHERE run_id = ? AND superseded_by IS NULL AND demand_date >= ?',
            [LATEST_RUN_ID, '2027-02-09'],
          ) as { n: number }
        ).n,
      );
      const fromOnly = await exportJson(inst, token, {
        view: 'plans',
        runId: LATEST_RUN_ID,
        from: '2027-02-09',
      });
      expect(fromOnly.json.rowCount).toBe(fromOnlyExpected);
      const toOnlyExpected = Number(
        (
          inst.database.get<{ n: number }>(
            'SELECT COUNT(*) AS n FROM plan_order WHERE run_id = ? AND superseded_by IS NULL AND demand_date <= ?',
            [LATEST_RUN_ID, '2026-12-20'],
          ) as { n: number }
        ).n,
      );
      const toOnly = await exportJson(inst, token, {
        view: 'plans',
        runId: LATEST_RUN_ID,
        to: '2026-12-20',
      });
      expect(toOnly.json.rowCount).toBe(toOnlyExpected);

      // 空态：合法空表（仅表头）
      const empty = await exportJson(inst, token, {
        view: 'plans',
        runId: LATEST_RUN_ID,
        from: '2099-01-01',
        to: '2099-12-31',
      });
      expect(empty.status).toBe(200);
      expect(empty.json.rowCount).toBe(0);
      const emptyDecoded = decodeXlsx(empty.json.contentBase64);
      expect(emptyDecoded.header).toEqual([...HEADERS.plans]);
      expect(emptyDecoded.rows).toHaveLength(0);
    } finally {
      await inst.close();
    }
  });

  it('grid：复用需求计算表；granularity day/week/month 三档；期间按日期列过滤', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'e10-admin');
      const year = await exportJson(inst, token, { view: 'grid', runId: LATEST_RUN_ID });
      expect(year.status).toBe(200);
      expect(year.json.granularity).toBe('week');
      const weekDecoded = decodeXlsx(year.json.contentBase64);
      expect(weekDecoded.header).toEqual([...HEADERS.grid]);
      expect(weekDecoded.rows.length).toBeGreaterThan(0);

      // 与既有单计划 requirement-grid 接口逐值对账（同一算法 / 同一读模型）
      const planId = weekDecoded.rows[0]![0]!;
      const gridRes = await call(inst, 'GET', `/api/v1/plans/${planId}/requirement-grid?bucket=week`, token);
      expect(gridRes.status).toBe(200);
      const apiColumns = gridRes.json.columns as string[];
      const apiNet = gridRes.json.rows['net-requirement'] as number[];
      const exportedForPlan = weekDecoded.rows.filter((row) => row[0] === planId);
      expect(exportedForPlan.map((row) => row[3])).toEqual(apiColumns);
      expect(
        exportedForPlan.map((row) => Number(String(row[9]).replace(/,/g, ''))),
      ).toEqual(apiNet);

      const day = await exportJson(inst, token, {
        view: 'grid',
        runId: LATEST_RUN_ID,
        granularity: 'day',
      });
      const month = await exportJson(inst, token, {
        view: 'grid',
        runId: LATEST_RUN_ID,
        granularity: 'month',
        locale: 'en-US',
      });
      expect(day.json.granularity).toBe('day');
      expect(month.json.granularity).toBe('month');
      const dayDecoded = decodeXlsx(day.json.contentBase64);
      const monthDecoded = decodeXlsx(month.json.contentBase64);
      expect(dayDecoded.rows.length).toBeGreaterThan(weekDecoded.rows.length);
      expect(monthDecoded.rows.length).toBeGreaterThan(0);
      expect(monthDecoded.rows.every((row) => /^\d{2}\/01\/\d{4}$/.test(row[3] ?? ''))).toBe(true);
      expect(monthDecoded.header[3]).toBe('Requirement Date');
      // week 桶起始日均为周一
      for (const row of weekDecoded.rows) {
        const [y, m, d] = row[3]!.split('-').map(Number);
        expect(new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay()).toBe(1);
      }

      // 期间过滤按日期列：from=to=某个周桶起始日
      const bucketDate = weekDecoded.rows[0]![3]!;
      const filteredExpected = weekDecoded.rows.filter((row) => row[3] === bucketDate).length;
      const filtered = await exportJson(inst, token, {
        view: 'grid',
        runId: LATEST_RUN_ID,
        from: bucketDate,
        to: bucketDate,
      });
      expect(filtered.json.rowCount).toBe(filteredExpected);
      expect(decodeXlsx(filtered.json.contentBase64).rows.every((row) => row[3] === bucketDate)).toBe(true);
    } finally {
      await inst.close();
    }
  });

  it('kitting：无日期行带期间过滤时排除、不带过滤时全量；字段来自既有齐套读模型', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'e10-admin');
      const api = await call(inst, 'GET', `/api/v1/runs/${KITTING_RUN_ID}/kitting`, token);
      expect(api.status).toBe(200);
      const apiRows = api.json as { kittingId: string; shortageDemandDate: string | null }[];

      const full = await exportJson(inst, token, { view: 'kitting', runId: KITTING_RUN_ID });
      expect(full.status).toBe(200);
      expect(full.json.rowCount).toBe(apiRows.length);
      const fullDecoded = decodeXlsx(full.json.contentBase64);
      expect(fullDecoded.header).toEqual([...HEADERS.kitting]);
      expect(fullDecoded.rows).toHaveLength(apiRows.length);
      // 无日期行在无过滤时如实保留（空日期单元格）
      expect(fullDecoded.rows.some((row) => row[0] === 'KIT-T2' && row[5] === '')).toBe(true);

      const nonNullCount = apiRows.filter((row) => row.shortageDemandDate !== null).length;
      expect(nonNullCount).toBeLessThan(apiRows.length);
      const wide = await exportJson(inst, token, {
        view: 'kitting',
        runId: KITTING_RUN_ID,
        from: '2000-01-01',
        to: '2100-12-31',
      });
      expect(wide.json.rowCount).toBe(nonNullCount);
      const wideDecoded = decodeXlsx(wide.json.contentBase64);
      expect(wideDecoded.rows.some((row) => row[0] === 'KIT-T2')).toBe(false);
      expect(wideDecoded.rows.every((row) => /^\d{4}-\d{2}-\d{2}$/.test(row[5] ?? ''))).toBe(true);

      const sampleDate = apiRows.find((row) => row.shortageDemandDate !== null)!.shortageDemandDate!;
      const expectedOnDate = apiRows.filter((row) => row.shortageDemandDate === sampleDate).length;
      const narrow = await exportJson(inst, token, {
        view: 'kitting',
        runId: KITTING_RUN_ID,
        from: sampleDate,
        to: sampleDate,
      });
      expect(narrow.json.rowCount).toBe(expectedOnDate);
      expect(decodeXlsx(narrow.json.contentBase64).rows.every((row) => row[5] === sampleDate)).toBe(true);
    } finally {
      await inst.close();
    }
  });

  it('batches：来源为既有供应批次读模型；空日期行带期间过滤排除；sustain 范围含端点', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'e10-admin');
      const expectedAll = Number(
        (
          inst.database.get<{ n: number }>(
            `SELECT COUNT(DISTINCT b.batch_id) AS n FROM supply_batch b
             WHERE b.organization_id = ? AND b.voided = 0
               AND b.material_id IN (
                 SELECT DISTINCT material_id FROM plan_order WHERE run_id = ? AND superseded_by IS NULL
               )`,
            [SAMPLE_ORG_ID, LATEST_RUN_ID],
          ) as { n: number }
        ).n,
      );
      const full = await exportJson(inst, token, { view: 'batches', runId: LATEST_RUN_ID });
      expect(full.status).toBe(200);
      expect(full.json.rowCount).toBe(expectedAll);
      const decoded = decodeXlsx(full.json.contentBase64);
      expect(decoded.header).toEqual([...HEADERS.batches]);
      // 无过滤时如实包含空日期行（on-hand 批次）
      expect(decoded.rows.some((row) => row[6] === '')).toBe(true);

      const filtered = await exportJson(inst, token, {
        view: 'batches',
        runId: LATEST_RUN_ID,
        from: '2027-01-15',
        to: '2027-02-09',
      });
      expect(filtered.status).toBe(200);
      expect(filtered.json.rowCount).toBeGreaterThan(0);
      const filteredDecoded = decodeXlsx(filtered.json.contentBase64);
      expect(filteredDecoded.rows.every((row) => row[6] !== '')).toBe(true);
      expect(filteredDecoded.rows.every((row) => row[6] >= '2027-01-15' && row[6] <= '2027-02-09')).toBe(true);
      expect(filteredDecoded.rows.map((row) => row[6]).sort()).toEqual([
        '2027-01-15',
        '2027-01-20',
        '2027-02-09',
        '2027-02-09',
      ]);
      const expectedFiltered = Number(
        (
          inst.database.get<{ n: number }>(
            `SELECT COUNT(DISTINCT b.batch_id) AS n FROM supply_batch b
             WHERE b.organization_id = ? AND b.voided = 0
               AND b.material_id IN (
                 SELECT DISTINCT material_id FROM plan_order WHERE run_id = ? AND superseded_by IS NULL
               )
               AND b.expected_date BETWEEN ? AND ?`,
            [SAMPLE_ORG_ID, LATEST_RUN_ID, '2027-01-15', '2027-02-09'],
          ) as { n: number }
        ).n,
      );
      expect(filtered.json.rowCount).toBe(expectedFiltered);

      const tw = await exportJson(inst, token, {
        view: 'batches',
        runId: LATEST_RUN_ID,
        to: '2027-02-09',
        locale: 'zh-TW',
      });
      const twRows = decodeXlsx(tw.json.contentBase64).rows;
      expect(twRows.every((row) => row[6] === '' || /^\d{4}\/\d{2}\/\d{2}$/.test(row[6]))).toBe(true);
    } finally {
      await inst.close();
    }
  });

  it('issues：忽略 from/to 与 granularity，按 runId 全量导出；既有读模型一致', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'e10-admin');
      const api = await call(inst, 'GET', `/api/v1/runs/${LATEST_RUN_ID}/issues`, token);
      expect(api.status).toBe(200);
      const full = await exportJson(inst, token, { view: 'issues', runId: LATEST_RUN_ID });
      expect(full.status).toBe(200);
      expect(full.json.rowCount).toBe((api.json as unknown[]).length);
      const decoded = decodeXlsx(full.json.contentBase64);
      expect(decoded.header).toEqual([...HEADERS.issues]);
      expect(decoded.rows.some((row) => row[0] === 'ISS-EXPORT-1' && row[6] === '导出测试问题')).toBe(true);

      const ignored = await exportJson(inst, token, {
        view: 'issues',
        runId: LATEST_RUN_ID,
        from: '2099-01-01',
        to: '2099-01-02',
        granularity: 'bogus',
      });
      expect(ignored.status).toBe(200);
      expect(ignored.json.rowCount).toBe(full.json.rowCount);
      expect(ignored.json.from).toBe('2099-01-01');
      expect(ignored.json.to).toBe('2099-01-02');

      const tw = await exportJson(inst, token, { view: 'issues', runId: LATEST_RUN_ID, locale: 'zh-TW' });
      const en = await exportJson(inst, token, { view: 'issues', runId: LATEST_RUN_ID, locale: 'en-US' });
      expect(decodeXlsx(tw.json.contentBase64).header[1]).toBe('問題碼');
      expect(decodeXlsx(en.json.contentBase64).header[1]).toBe('Issue Code');
    } finally {
      await inst.close();
    }
  });

  it('空态：空运算五视图均导出合法空表（仅表头）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'e10-admin');
      for (const view of ['plans', 'grid', 'kitting', 'batches', 'issues'] as const) {
        const res = await exportJson(inst, token, { view, runId: EMPTY_RUN_ID });
        expect(res.status, view).toBe(200);
        expect(res.json.rowCount, view).toBe(0);
        const decoded = decodeXlsx(res.json.contentBase64);
        expect(decoded.header, view).toEqual([...HEADERS[view]]);
        expect(decoded.rows, view).toHaveLength(0);
      }
    } finally {
      await inst.close();
    }
  });
});

describe('A-8 导出 · 权限 / 只读许可 / 审计 / 既有导出回归', { timeout: 20_000 }, () => {
  it('export 权限：api-caller 403；readonly 可导出；未登录 401；只读许可下 GET 仍可导出', async () => {
    const inst = await startInstance();
    try {
      const adminToken = await login(inst.base, 'e10-admin');
      const readonlyToken = await login(inst.base, 'e10-readonly');
      const apiToken = await login(inst.base, 'e10-api');

      const denied = await exportJson(inst, apiToken, { view: 'plans', runId: LATEST_RUN_ID });
      expect(denied.status).toBe(403);
      expect(denied.json.error.code).toBe('FORBIDDEN');
      expect(denied.json.error.details.requiredPermission).toBe('export');

      const allowed = await exportJson(inst, readonlyToken, { view: 'plans', runId: LATEST_RUN_ID });
      expect(allowed.status).toBe(200);
      const adminAllowed = await exportJson(inst, adminToken, { view: 'plans', runId: LATEST_RUN_ID });
      expect(adminAllowed.status).toBe(200);

      const anon = await call(inst, 'GET', exportPath({ view: 'plans', runId: LATEST_RUN_ID }));
      expect(anon.status).toBe(401);

      // 审计：元数据齐全、不写文件内容
      const audit = inst.database.get<Record<string, any>>(
        "SELECT * FROM audit_log WHERE object_type = 'export' AND object_id = ? ORDER BY rowid DESC LIMIT 1",
        [`view:plans:${LATEST_RUN_ID}`],
      );
      expect(audit).toBeTruthy();
      expect(audit!.operator).toBe('e10-admin');
      expect(audit!.before_value).toBeNull();
      const after = JSON.parse(audit!.after_value);
      expect(after).toMatchObject({
        view: 'plans',
        runId: LATEST_RUN_ID,
        from: null,
        to: null,
        granularity: null,
        locale: 'zh-CN',
        format: 'xlsx',
        rowCount: 7,
      });
      expect(after.fileName).toMatch(/^mrp-plans-/);
      expect(audit!.after_value).not.toContain('contentBase64');
    } finally {
      await inst.close();
    }

    const roInst = await startInstance(READ_ONLY_VERIFY);
    try {
      const token = await login(roInst.base, 'e10-admin');
      const res = await exportJson(roInst, token, { view: 'issues', runId: LATEST_RUN_ID });
      expect(res.status).toBe(200);
      expect(res.json.rowCount).toBeGreaterThan(0);
    } finally {
      await roInst.close();
    }
  });

  it('既有 `/api/v1/export?table=` 原样保留（CSV / xlsx 不被区域格式影响）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'e10-admin');
      const materials = Number(
        (
          inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM material WHERE organization_id = ?', [
            SAMPLE_ORG_ID,
          ]) as { n: number }
        ).n,
      );
      const csv = await call(inst, 'GET', '/api/v1/export?table=material&format=csv', token);
      expect(csv.status).toBe(200);
      expect(csv.json.rowCount).toBe(materials);
      expect(csv.json.content).toContain('material_code');
      expect(csv.json.fileName).toMatch(/^material-.*\.csv$/);

      const xlsx = await call(inst, 'GET', '/api/v1/export?table=material&format=xlsx', token);
      expect(xlsx.status).toBe(200);
      expect(xlsx.json.rowCount).toBe(materials);
      const book = XLSX.read(Buffer.from(xlsx.json.contentBase64, 'base64'), { type: 'buffer' });
      expect(book.SheetNames[0]).toBe('material');
      expect(auditCount(inst)).toBeGreaterThan(0);
    } finally {
      await inst.close();
    }
  });
});
