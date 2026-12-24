/**
 * item 10 · M4 · Excel 导入 —— 真实 HTTP + 真实 SQLite 验收（临时库 + listen(0)，不碰 5089/4318）。
 *
 * 覆盖：五张模板下载/可解析（doc 79 + 销售订单）；预测（行级错误全类、对比四类、整批拒绝不写入、确认写入新批次且源批次不变、
 * 权限 403、只读许可 403、审计与失败回滚）；物料（仅新增、文件内/组织重复、枚举、Q3 提前期、数值非负、
 * 供应商不存在、成功写入默认 enabled/is_sample=false、整批拒绝、权限/审计/回滚）；BOM（分组多行、
 * 编码存在、用量/损耗率/日期、子=父、替代=子、已有同父同版本、同版本重复子件、全库环检测含既有边链路、
 * 成功建版本+行、整批拒绝、权限/审计/回滚）；预览为纯校验（不写业务行、不写审计）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
import { DomainError, type VerifyResult } from '@mrp/core';
import {
  buildRouter,
  createAuditTrail,
  createLicenseGuard,
  createRoleGuard,
  createServer,
  createSessionResolver,
  registerOrgRoutes,
  BOM_TEMPLATE_LEGACY_VERSION,
  IMPORT_TEMPLATE_PROFILES,
  IMPORT_TEMPLATE_VERSION,
  INVENTORY_TEMPLATE_VERSION,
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
  status: 'revoked',
  readOnly: true,
  reasonCode: 'LICENSE_REVOKED',
  reasonMessage: '许可已吊销，只读模式。',
} as VerifyResult;

const HEADERS = {
  forecast: ['物料编码', '物料名称', '期间开始', '期间结束', '数量', '单位', '版本'],
  material: [
    '物料编码',
    '物料名称',
    '物料类型',
    '取得方式',
    '基本单位',
    '采购提前期',
    '制造提前期',
    '安全库存',
    '最小起订量',
    '包装倍数',
    '默认供应商编码',
  ],
  bom: ['BOM版本号', '父件编码', '生效日期', '失效日期', '子件编码', '用量', '损耗率', '偏置期(天)', '替代料编码'],
  // doc 57 · item 10：只有四列——快照号系统生成、快照日取服务端当日，都不进表（进表就等于允许覆盖既有快照）
  inventory: ['物料编码', '即时库存', '在途数量', '已分配数量'],
  // doc 79 · SO-4：11 必填 + 选填非商务列；商务三件套（金额）不进模板
  'sales-order': ['订单号', '行号', '物料编码', '客户编码', '订单数量', '请求交付日期', '订单日期', '销售单位', '基本单位', '换算率', '订单状态', '收货方', '收货地址', '联系人', '电话', '源单类型', '源单编号', '合同号', '项目号', '销售部门', '销售员', '优先级', '备注'],
} as const;

/** 各 kind 的导入路径前缀（四张模板共用同一条断言，不再写三目链） */
const IMPORT_BASE = {
  forecast: '/api/v1/demand/forecasts',
  material: '/api/v1/master/materials',
  bom: '/api/v1/master/bom',
  inventory: '/api/v1/supply/inventory-snapshots',
  'sales-order': '/api/v1/demand/orders/lines',
} as const;

interface Instance {
  base: string;
  database: SqliteConnection;
  repos: ReturnType<typeof createBusinessRepositories>;
  setFailAudit(value: boolean): void;
  close(): Promise<void>;
}

async function startInstance(verify: VerifyResult = VERIFY): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'item10-import-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  const repos = createBusinessRepositories(connection);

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
  for (const [id, account, role] of [
    ['USR-I10-ADMIN', 'i10-admin', 'admin'],
    ['USR-I10-PLANNER', 'i10-planner', 'planner'],
    ['USR-I10-RO', 'i10-readonly', 'readonly'],
    ['USR-I10-API', 'i10-api', 'api-caller'],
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
    saveOrg: (record) => repos.organization.save({ ...record, createdAt: stamp, updatedAt: stamp } as never),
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
    repos,
    setFailAudit: (value) => {
      failAudit = value;
    },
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
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  token?: string,
  body?: unknown,
  /** 额外请求头（doc 59 裁决②：库存快照导入要带 `x-idempotency-key`） */
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${inst.base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { 'x-session': token } : {}),
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : JSON.parse(text) };
}

function xlsxBase64(aoa: unknown[][], sheetName = 'Sheet1'): string {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(aoa), sheetName);
  return (XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer).toString('base64');
}

function upload(
  kind: 'forecast' | 'material' | 'bom' | 'inventory' | 'sales-order',
  rows: unknown[][],
  fileName?: string,
) {
  return {
    fileName: fileName ?? `${kind}.xlsx`,
    fileBase64: xlsxBase64([[...HEADERS[kind]], ...rows]),
  };
}

function auditCount(inst: Instance): number {
  return Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_log') as { n: number }).n);
}

function latestAudit(inst: Instance, objectType: string): Record<string, any> | null {
  return (
    inst.database.get<Record<string, any>>(
      'SELECT * FROM audit_log WHERE object_type = ? ORDER BY rowid DESC LIMIT 1',
      [objectType],
    ) ?? null
  );
}

function materialCount(inst: Instance): number {
  return Number(
    (inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM material WHERE organization_id = ?') as { n: number }).n,
  );
}

function forecastBatchCount(inst: Instance): number {
  return Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM forecast_batch') as { n: number }).n);
}

/* ═══════════════════════════ 模板下载 ═══════════════════════════ */

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('五张 Excel 模板下载与解析', { timeout: 20_000 }, () => {
  it('GET 模板五张可下载、表头一致、可被本实现预览解析（示例行有效）', async () => {
    const inst = await startInstance();
    try {
      const readonlyToken = await login(inst.base, 'i10-readonly');
      const token = await login(inst.base, 'i10-admin');
      for (const kind of ['forecast', 'material', 'bom', 'inventory', 'sales-order'] as const) {
        const res = await call(inst, 'GET', `${IMPORT_BASE[kind]}/import/template`, readonlyToken);
        expect(res.status, kind).toBe(200);
        expect(res.json.kind).toBe(kind);
        expect(res.json.contentType).toContain('spreadsheetml');
        expect(res.json.headers).toEqual([...HEADERS[kind]]);
        const book = XLSX.read(Buffer.from(res.json.contentBase64, 'base64'), { type: 'buffer' });
        expect(book.SheetNames).toContain('填写说明');
        const aoa = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets[book.SheetNames[0]!]!, { header: 1, defval: '' });
        expect((aoa[0] ?? []).map((v) => String(v).trim())).toEqual([...HEADERS[kind]]);

        // 模板自身可被预览解析（示例行在示例组织下有效）
        const previewPath = `${IMPORT_BASE[kind]}/import/preview`;
        const preview = await call(inst, 'POST', previewPath, token, {
          fileName: res.json.fileName,
          fileBase64: res.json.contentBase64,
        });
        expect(preview.status, `${kind} 模板预览：${JSON.stringify(preview.json)}`).toBe(200);
        expect(preview.json.valid, `${kind} 模板预览应有 0 错误：${JSON.stringify(preview.json.errors)}`).toBe(true);
        expect(preview.json.totalRows).toBeGreaterThanOrEqual(1);
      }
    } finally {
      await inst.close();
    }
  });

  it('未登录下载模板 → 401；文件级错误 → 400 field=file（损坏 / 扩展名 / 缺表头 / 空表）', async () => {
    const inst = await startInstance();
    try {
      const anon = await call(inst, 'GET', '/api/v1/master/materials/import/template');
      expect(anon.status).toBe(401);
      const token = await login(inst.base, 'i10-admin');
      const corrupt = await call(inst, 'POST', '/api/v1/master/materials/import/preview', token, {
        fileName: 'bad.xlsx',
        fileBase64: Buffer.from('not-xlsx').toString('base64'),
      });
      expect(corrupt.status).toBe(400);
      expect(corrupt.json.error.code).toBe('VALIDATION_FAILED');
      expect(corrupt.json.error.details.field).toBe('file');

      const badExt = await call(inst, 'POST', '/api/v1/master/materials/import/preview', token, {
        fileName: 'bad.csv',
        fileBase64: xlsxBase64([[...HEADERS.material], ['X', 'x', '采购件', '采购', '件', 1, '', 0, 0, 0, '']]),
      });
      expect(badExt.status).toBe(400);
      expect(badExt.json.error.details.field).toBe('file');

      const badHeader = await call(inst, 'POST', '/api/v1/master/bom/import/preview', token, {
        fileBase64: xlsxBase64([['wrong', 'header'], ['a', 'b']]),
      });
      expect(badHeader.status).toBe(400);
      expect(badHeader.json.error.message).toContain('表头与模板不一致');

      const empty = await call(inst, 'POST', '/api/v1/demand/forecasts/import/preview', token, {
        fileBase64: xlsxBase64([[...HEADERS.forecast]]),
      });
      expect(empty.status).toBe(400);
      expect(empty.json.error.message).toContain('表格为空');
    } finally {
      await inst.close();
    }
  });
});

/* ═══════════════════════════ 预测导入 ═══════════════════════════ */

describe('预测导入 · 校验 / 对比 / 确认 / 权限 / 审计', { timeout: 20_000 }, () => {
  it('无上一批：全部按新增对比；有错整批拒绝不写入不写审计；确认写入新批次 source=excel', async () => {
    const inst = await startInstance();
    try {
      // 无上一批：清空现有预测批次/行
      inst.database.run('DELETE FROM forecast_line');
      inst.database.run('DELETE FROM forecast_batch');
      const token = await login(inst.base, 'i10-admin');

      const preview = await call(inst, 'POST', '/api/v1/demand/forecasts/import/preview', token, upload('forecast', [
        ['FG-HEADLAMP-L', '', '2026-12-07', '', 100, '', 'V1'],
        ['FG-HEADLAMP-L', '', '2026-12-14', '', 200, '台', 'V1'],
      ]));
      expect(preview.status).toBe(200);
      expect(preview.json.valid).toBe(true);
      expect(preview.json.comparison.previousBatch).toBeNull();
      expect(preview.json.comparison.items).toHaveLength(2);
      for (const item of preview.json.comparison.items) {
        expect(item.changeType).toBe('added');
        expect(item.previousQty).toBeNull();
        expect(item.delta).toBe(item.currentQty);
      }
      expect(preview.json.comparison.summary).toEqual({ added: 2, increased: 0, decreased: 0, unchanged: 0 });
      expect(forecastBatchCount(inst)).toBe(0);

      const confirm = await call(inst, 'POST', '/api/v1/demand/forecasts/import', token, upload('forecast', [
        ['FG-HEADLAMP-L', '', '2026-12-07', '', 100, '', 'V1'],
        ['FG-HEADLAMP-L', '', '2026-12-14', '', 200, '台', 'V1'],
      ]));
      expect(confirm.status).toBe(200);
      expect(confirm.json.kind).toBe('forecast');
      expect(confirm.json.batch.source).toBe('excel');
      expect(confirm.json.lineCount).toBe(2);
      expect(confirm.json.batch.isSample).toBe(false);
      expect(confirm.json.batch.operator).toBe('i10-admin');
      expect(confirm.json.comparison.summary.added).toBe(2);
      expect(forecastBatchCount(inst)).toBe(1);
      // MF-A 同类修（报告 63 §4）：下面按 [12-07, 12-14] 位置比对，必须钉住排序口径，
      // 不能靠 SQLite 的默认扫描序（改前无 ORDER BY，属同形概率面）
      const lines = inst.database.all<Record<string, any>>(
        'SELECT * FROM forecast_line WHERE batch_id = ? ORDER BY week_bucket_start',
        [confirm.json.batchId],
      );
      expect(lines).toHaveLength(2);
      expect(lines.map((l) => [l.material_id, l.week_bucket_start, l.qty, l.is_sample])).toEqual([
        ['FG-HEADLAMP-L', '2026-12-07', 100, 0],
        ['FG-HEADLAMP-L', '2026-12-14', 200, 0],
      ]);
      const audit = latestAudit(inst, 'forecast-import');
      expect(audit).not.toBeNull();
      expect(audit!.object_id).toBe(confirm.json.batchId);
      expect(audit!.operator).toBe('i10-admin');
      expect(audit!.before_value).toBeNull();
      const after = JSON.parse(audit!.after_value);
      expect(after).toMatchObject({
        kind: 'forecast',
        batchId: confirm.json.batchId,
        source: 'excel',
        fileName: 'forecast.xlsx',
        rowCount: 2,
        lineCount: 2,
      });
      expect(audit!.after_value).not.toContain('fileBase64');

      // 有错整批拒绝：预览给出行级错误；确认 400 且不写入任何数据 / 不写审计
      const badRows = [
        ['NO-SUCH-MAT', '', '2026-12-07', '', 10, '', ''],
        ['FG-HEADLAMP-L', '', '2026-12-08', '', 10, '', ''],
        ['FG-HEADLAMP-L', '', '2026-12-14', '2026-12-22', 10, '', ''],
        ['FG-HEADLAMP-L', '', '2026-12-21', '', 0, '', ''],
        ['FG-HEADLAMP-L', '', '2026-12-28', '', 10, '件', ''],
      ];
      const badPreview = await call(inst, 'POST', '/api/v1/demand/forecasts/import/preview', token, upload('forecast', badRows));
      expect(badPreview.status).toBe(200);
      expect(badPreview.json.valid).toBe(false);
      const fields = new Set(badPreview.json.errors.map((e: { field: string }) => e.field));
      expect(fields.has('物料编码')).toBe(true);
      expect(fields.has('期间开始')).toBe(true);
      expect(fields.has('期间结束')).toBe(true);
      expect(fields.has('数量')).toBe(true);
      expect(fields.has('单位')).toBe(true);
      expect(badPreview.json.errors.every((e: { row: number }) => typeof e.row === 'number' && e.row >= 2)).toBe(true);
      const batchesBefore = forecastBatchCount(inst);
      const linesBefore = Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM forecast_line') as { n: number }).n);
      const auditBefore = auditCount(inst);
      const badConfirm = await call(inst, 'POST', '/api/v1/demand/forecasts/import', token, upload('forecast', badRows));
      expect(badConfirm.status).toBe(400);
      expect(badConfirm.json.error.code).toBe('VALIDATION_FAILED');
      expect(badConfirm.json.error.details.errors.length).toBeGreaterThan(0);
      expect(forecastBatchCount(inst)).toBe(batchesBefore);
      expect(
        Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM forecast_line') as { n: number }).n),
      ).toBe(linesBefore);
      expect(auditCount(inst)).toBe(auditBefore);
    } finally {
      await inst.close();
    }
  });

  it('行级错误全类：停用物料 / 非法日期 / 数量非数字 / 同文件重复', async () => {
    const inst = await startInstance();
    try {
      inst.database.run(
        `INSERT INTO material (material_id, organization_id, material_code, material_name, material_type, acquisition, base_unit, safety_stock, min_order_qty, pack_multiple, fixed_lot, is_sample, status)
         VALUES ('MAT-DISABLED', ?, 'DISABLED-MAT', '停用物料', 'purchased', 'purchase', '件', 0, 0, 0, 0, 0, 'disabled')`,
        [SAMPLE_ORG_ID],
      );
      const token = await login(inst.base, 'i10-admin');
      const res = await call(inst, 'POST', '/api/v1/demand/forecasts/import/preview', token, upload('forecast', [
        ['DISABLED-MAT', '', '2026-12-07', '', 10, '', ''],
        ['FG-HEADLAMP-L', '', '2026-02-30', '', 10, '', ''],
        ['FG-HEADLAMP-L', '', '2026-12-07', '', 'abc', '', ''],
        ['RM-RES-0603', '', '2026-12-07', '', 5, '', ''],
        ['RM-RES-0603', '', '2026-12-07', '', 6, '', ''],
        ['FG-HEADLAMP-L', '', '2026-12-08', '', 10, '', ''],
      ]));
      expect(res.status).toBe(200);
      const errors = res.json.errors as { row: number; field: string; message: string; code?: string }[];
      expect(errors.some((e) => e.field === '物料编码' && e.message.includes('已停用'))).toBe(true);
      expect(errors.some((e) => e.field === '期间开始' && e.message.includes('不是有效的日历日期'))).toBe(true);
      expect(errors.some((e) => e.field === '期间开始' && e.message.includes('不是周一'))).toBe(true);
      expect(errors.some((e) => e.field === '数量' && e.message.includes('必须是数字'))).toBe(true);
      const dup = errors.filter((e) => e.code === 'DUPLICATE');
      expect(dup.map((e) => e.row).sort()).toEqual([5, 6]);
      expect(res.json.valid).toBe(false);
    } finally {
      await inst.close();
    }
  });

  it('对比四类：新增 / 增量 / 减量 / 持平；确认后新批次写入且源批次不变', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const prevBatch = await call(inst, 'POST', '/api/v1/demand/forecasts/batches', token, {
        batchNo: 'PREV-ITEM10',
        source: 'excel',
      });
      expect(prevBatch.status).toBe(200);
      const batchId = prevBatch.json.batchId as string;
      for (const [week, qty] of [
        ['2026-12-07', 80],
        ['2026-12-14', 120],
        ['2026-12-21', 100],
      ] as const) {
        const line = await call(inst, 'POST', '/api/v1/demand/forecasts/lines', token, {
          batchId,
          materialId: 'FG-HEADLAMP-L',
          weekBucketStart: week,
          qty,
        });
        expect(line.status).toBe(200);
      }
      const prevLinesBefore = inst.database.all<Record<string, any>>(
        'SELECT line_id, material_id, week_bucket_start, qty FROM forecast_line WHERE batch_id = ? ORDER BY line_id',
        [batchId],
      );

      const payload = upload('forecast', [
        ['FG-HEADLAMP-L', '', '2026-12-07', '', 100, '台', 'V1'],
        ['FG-HEADLAMP-L', '', '2026-12-14', '', 100, '台', 'V1'],
        ['FG-HEADLAMP-L', '', '2026-12-21', '', 100, '台', 'V1'],
        ['FG-HEADLAMP-L', '', '2026-12-28', '', 50, '台', 'V1'],
      ]);
      const preview = await call(inst, 'POST', '/api/v1/demand/forecasts/import/preview', token, payload);
      expect(preview.status).toBe(200);
      expect(preview.json.valid).toBe(true);
      expect(preview.json.comparison.previousBatch.batchNo).toBe('PREV-ITEM10');
      expect(preview.json.comparison.summary).toEqual({ added: 1, increased: 1, decreased: 1, unchanged: 1 });
      const byWeek = new Map(
        preview.json.comparison.items.map((item: { weekBucketStart: string }) => [item.weekBucketStart, item]),
      );
      expect(byWeek.get('2026-12-07')).toMatchObject({
        previousQty: 80,
        currentQty: 100,
        delta: 20,
        changeType: 'increased',
      });
      expect(byWeek.get('2026-12-14')).toMatchObject({
        previousQty: 120,
        currentQty: 100,
        delta: -20,
        changeType: 'decreased',
      });
      expect(byWeek.get('2026-12-21')).toMatchObject({
        previousQty: 100,
        currentQty: 100,
        delta: 0,
        changeType: 'unchanged',
      });
      expect(byWeek.get('2026-12-28')).toMatchObject({
        previousQty: null,
        currentQty: 50,
        delta: 50,
        changeType: 'added',
      });

      const confirm = await call(inst, 'POST', '/api/v1/demand/forecasts/import', token, payload);
      expect(confirm.status).toBe(200);
      expect(confirm.json.batchId).not.toBe(batchId);
      expect(confirm.json.batchNo).not.toBe('PREV-ITEM10');
      expect(confirm.json.lineCount).toBe(4);
      // 源批次及其行未改动
      const prevLinesAfter = inst.database.all<Record<string, any>>(
        'SELECT line_id, material_id, week_bucket_start, qty FROM forecast_line WHERE batch_id = ? ORDER BY line_id',
        [batchId],
      );
      expect(prevLinesAfter).toEqual(prevLinesBefore);
      const prevBatchRow = inst.database.get<Record<string, any>>('SELECT * FROM forecast_batch WHERE batch_id = ?', [
        batchId,
      ]);
      expect(prevBatchRow?.voided).toBe(0);
      expect(prevBatchRow?.batch_no).toBe('PREV-ITEM10');
    } finally {
      await inst.close();
    }
  });

  it('权限：只读 403、计划员可预览；只读许可 403 LICENSE_READ_ONLY；审计失败整体回滚', async () => {
    const inst = await startInstance();
    try {
      const readonlyToken = await login(inst.base, 'i10-readonly');
      const plannerToken = await login(inst.base, 'i10-planner');
      const valid = upload('forecast', [['FG-HEADLAMP-L', '', '2026-12-07', '', 10, '', '']]);

      const denied = await call(inst, 'POST', '/api/v1/demand/forecasts/import/preview', readonlyToken, valid);
      expect(denied.status).toBe(403);
      expect(denied.json.error.code).toBe('FORBIDDEN');
      const deniedConfirm = await call(inst, 'POST', '/api/v1/demand/forecasts/import', readonlyToken, valid);
      expect(deniedConfirm.status).toBe(403);

      const plannerPreview = await call(inst, 'POST', '/api/v1/demand/forecasts/import/preview', plannerToken, valid);
      expect(plannerPreview.status).toBe(200);

      // 审计失败 → 新批次与行整体回滚
      const adminToken = await login(inst.base, 'i10-admin');
      const batchesBefore = forecastBatchCount(inst);
      const auditBefore = auditCount(inst);
      inst.setFailAudit(true);
      const failed = await call(inst, 'POST', '/api/v1/demand/forecasts/import', adminToken, valid);
      inst.setFailAudit(false);
      expect(failed.status).toBeGreaterThanOrEqual(400);
      expect(forecastBatchCount(inst)).toBe(batchesBefore);
      expect(auditCount(inst)).toBe(auditBefore);
    } finally {
      await inst.close();
    }

    const roInst = await startInstance(READ_ONLY_VERIFY);
    try {
      const token = await login(roInst.base, 'i10-admin');
      const preview = await call(
        roInst,
        'POST',
        '/api/v1/demand/forecasts/import/preview',
        token,
        upload('forecast', [['FG-HEADLAMP-L', '', '2026-12-07', '', 10, '', '']]),
      );
      expect(preview.status).toBe(403);
      expect(preview.json.error.code).toBe('LICENSE_READ_ONLY');
      const template = await call(roInst, 'GET', '/api/v1/demand/forecasts/import/template', token);
      expect(template.status).toBe(200);
    } finally {
      await roInst.close();
    }
  });
});

/* ═══════════════════════════ 物料导入 ═══════════════════════════ */

describe('物料导入 · 仅新增 / 校验 / 确认 / 权限 / 审计', { timeout: 20_000 }, () => {
  it('成功新增：中文标签与接口码均可解析；默认 enabled / is_sample=false；同事务审计', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const rows = [
        ['MAT-I10-P', '采购物料', '采购件', '采购', '件', 5, '', 100, 10, 2, 'SUP-01'],
        ['MAT-I10-S', '自制物料', 'finished', 'self-made', '台', '', 0, 0, 0, 0, ''],
      ];
      const payload = upload('material', rows);
      const auditBeforePreview = auditCount(inst);
      const preview = await call(inst, 'POST', '/api/v1/master/materials/import/preview', token, payload);
      expect(preview.status, JSON.stringify(preview.json)).toBe(200);
      expect(preview.json.valid, JSON.stringify(preview.json.errors)).toBe(true);
      expect(preview.json.validRows).toBe(2);
      expect(auditCount(inst)).toBe(auditBeforePreview); // 预览纯校验不写审计

      const confirm = await call(inst, 'POST', '/api/v1/master/materials/import', token, payload);
      expect(confirm.status, JSON.stringify(confirm.json)).toBe(200);
      expect(confirm.json.importedCount).toBe(2);
      expect(confirm.json.materialIds).toHaveLength(2);
      const created = inst.database.all<Record<string, any>>(
        "SELECT * FROM material WHERE material_code IN ('MAT-I10-P','MAT-I10-S') ORDER BY material_code",
      );
      expect(created).toHaveLength(2);
      const purchased = created.find((m) => m.material_code === 'MAT-I10-P')!;
      expect(purchased).toMatchObject({
        material_name: '采购物料',
        material_type: 'purchased',
        acquisition: 'purchase',
        base_unit: '件',
        purchase_lead_time_days: 5,
        manufacturing_lead_time_days: null,
        safety_stock: 100,
        min_order_qty: 10,
        pack_multiple: 2,
        fixed_lot: 0,
        status: 'enabled',
        is_sample: 0,
      });
      expect(purchased.default_supplier_id).toBe('SUP-01');
      const selfMade = created.find((m) => m.material_code === 'MAT-I10-S')!;
      expect(selfMade).toMatchObject({
        material_type: 'finished',
        acquisition: 'self-made',
        purchase_lead_time_days: null,
        manufacturing_lead_time_days: 0,
        status: 'enabled',
        is_sample: 0,
      });

      const audit = latestAudit(inst, 'material-import');
      expect(audit).not.toBeNull();
      expect(audit!.operator).toBe('i10-admin');
      const after = JSON.parse(audit!.after_value);
      expect(after).toMatchObject({ kind: 'material', fileName: 'material.xlsx', rowCount: 2, importedCount: 2 });
      expect(after.codes).toEqual(['MAT-I10-P', 'MAT-I10-S']);
      expect(audit!.after_value).not.toContain('fileBase64');
    } finally {
      await inst.close();
    }
  });

  it('错误全类：文件内重复 / 组织重复 / 枚举 / Q3 提前期 / 数值非负 / 供应商不存在 / 长度；确认整批拒绝', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const invalidRows: unknown[][] = [
        ['FG-HEADLAMP-L', '重复编码', '采购件', '采购', '件', 5, '', 0, 0, 0, ''], // 组织重复
        ['DUP-CODE', '文件重复一', '采购件', '采购', '件', 5, '', 0, 0, 0, ''],
        ['DUP-CODE', '文件重复二', '采购件', '采购', '件', 5, '', 0, 0, 0, ''],
        ['E1', '', 'bogus', 'purchase', '件', 5, '', 0, 0, 0, ''], // 名称空 / 类型非法
        ['E2', '枚举非法', '采购件', 'bogus', '件', 5, '', 0, 0, 0, ''],
        ['E3', '采购无提前期', '采购件', 'purchase', '件', '', '', 0, 0, 0, ''],
        ['E4', '采购零提前期', '采购件', 'subcontract', '件', 0, '', 0, 0, 0, ''],
        ['E5', '自制无制造提前期', '成品', '自制', '台', '', '', 0, 0, 0, ''],
        ['E6', '数值负数', '采购件', 'purchase', '件', 5, '', -1, -2, -3, ''],
        ['E7', '供应商不存在', '采购件', 'purchase', '件', 5, '', 0, 0, 0, 'NO-SUP'],
        ['', '', '采购件', 'purchase', '件', 5, '', 0, 0, 0, ''], // 编码空
        ['X'.repeat(65), 'N'.repeat(65), '采购件', 'purchase', '件', 5, '', 0, 0, 0, ''],
      ];
      const payload = upload('material', invalidRows);
      const preview = await call(inst, 'POST', '/api/v1/master/materials/import/preview', token, payload);
      expect(preview.status).toBe(200);
      expect(preview.json.valid).toBe(false);
      const errors = preview.json.errors as { row: number | null; field: string; message: string; code?: string }[];
      const has = (row: number, field: string, code?: string) =>
        errors.some((e) => e.row === row && e.field === field && (code === undefined || e.code === code));
      // Excel 行号：表头第 1 行，首条数据第 2 行
      expect(has(2, '物料编码', 'DUPLICATE_ORG')).toBe(true);
      expect(errors.filter((e) => e.code === 'DUPLICATE_FILE').map((e) => e.row).sort()).toEqual([3, 4]);
      expect(has(5, '物料名称', 'REQUIRED')).toBe(true);
      expect(has(5, '物料类型', 'INVALID_ENUM')).toBe(true);
      expect(has(6, '取得方式', 'INVALID_ENUM')).toBe(true);
      expect(has(7, '采购提前期', 'REQUIRED')).toBe(true);
      expect(has(8, '采购提前期', 'NOT_POSITIVE')).toBe(true);
      expect(has(9, '制造提前期', 'REQUIRED')).toBe(true);
      expect(has(10, '安全库存', 'NEGATIVE')).toBe(true);
      expect(has(10, '最小起订量', 'NEGATIVE')).toBe(true);
      expect(has(10, '包装倍数', 'NEGATIVE')).toBe(true);
      expect(has(11, '默认供应商编码', 'NOT_FOUND')).toBe(true);
      expect(has(12, '物料编码', 'REQUIRED')).toBe(true);
      expect(has(13, '物料编码', 'TOO_LONG')).toBe(true);
      expect(has(13, '物料名称', 'TOO_LONG')).toBe(true);

      const before = materialCount(inst);
      const auditBefore = auditCount(inst);
      const confirm = await call(inst, 'POST', '/api/v1/master/materials/import', token, payload);
      expect(confirm.status).toBe(400);
      expect(confirm.json.error.details.errors.length).toBeGreaterThan(0);
      expect(materialCount(inst)).toBe(before);
      expect(auditCount(inst)).toBe(auditBefore);
    } finally {
      await inst.close();
    }
  });

  it('权限 / 回滚：只读与计划员（无 write-masterdata）403；审计失败整批回滚', async () => {
    const inst = await startInstance();
    try {
      const readonlyToken = await login(inst.base, 'i10-readonly');
      const plannerToken = await login(inst.base, 'i10-planner');
      const adminToken = await login(inst.base, 'i10-admin');
      const payload = upload('material', [
        ['MAT-I10-ROLLBACK', '回滚物料', '采购件', '采购', '件', 5, '', 0, 0, 0, ''],
      ]);
      for (const token of [readonlyToken, plannerToken]) {
        const res = await call(inst, 'POST', '/api/v1/master/materials/import/preview', token, payload);
        expect(res.status).toBe(403);
        expect(res.json.error.code).toBe('FORBIDDEN');
      }
      const before = materialCount(inst);
      const auditBefore = auditCount(inst);
      inst.setFailAudit(true);
      const failed = await call(inst, 'POST', '/api/v1/master/materials/import', adminToken, payload);
      inst.setFailAudit(false);
      expect(failed.status).toBeGreaterThanOrEqual(400);
      expect(materialCount(inst)).toBe(before);
      expect(auditCount(inst)).toBe(auditBefore);
    } finally {
      await inst.close();
    }
  });
});

/* ═══════════════════════════ BOM 导入 ═══════════════════════════ */

describe('BOM 导入 · 分组 / 校验 / 环检测 / 确认 / 权限 / 审计', { timeout: 20_000 }, () => {
  it('成功：按父件 + BOM版本号分组创建版本与多行；审计同事务', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const rows = [
        ['IMPORT-V1', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, 0, ''],
        ['IMPORT-V1', 'FG-HEADLAMP-L', '2026-01-01', '', 'RM-RES-0603', 2.5, 0.05, 0, 'RM-CAP-0805'],
      ];
      const payload = upload('bom', rows);
      const auditBeforePreview = auditCount(inst);
      const preview = await call(inst, 'POST', '/api/v1/master/bom/import/preview', token, payload);
      expect(preview.status, JSON.stringify(preview.json)).toBe(200);
      expect(preview.json.valid, JSON.stringify(preview.json.errors)).toBe(true);
      expect(preview.json.groups).toHaveLength(1);
      expect(preview.json.groups[0]).toMatchObject({
        parentCode: 'FG-HEADLAMP-L',
        versionNo: 'IMPORT-V1',
        effectiveFrom: '2026-01-01',
        effectiveTo: null,
        rowCount: 2,
      });
      expect(auditCount(inst)).toBe(auditBeforePreview);

      const confirm = await call(inst, 'POST', '/api/v1/master/bom/import', token, payload);
      expect(confirm.status, JSON.stringify(confirm.json)).toBe(200);
      expect(confirm.json).toMatchObject({ versionCount: 1, lineCount: 2, rowCount: 2 });
      const versionId = confirm.json.versionIds[0];
      expect(versionId).toMatch(/^BOMV-/);
      const version = inst.database.get<Record<string, any>>('SELECT * FROM bom_version WHERE version_id = ?', [
        versionId,
      ]);
      expect(version).toMatchObject({
        parent_material_id: 'FG-HEADLAMP-L',
        version_no: 'IMPORT-V1',
        effective_from: '2026-01-01',
        effective_to: null,
        is_sample: 0,
        voided: 0,
      });
      const lines = inst.database.all<Record<string, any>>('SELECT * FROM bom_line WHERE version_id = ? ORDER BY child_material_id', [
        versionId,
      ]);
      expect(lines).toHaveLength(2);
      const resLine = lines.find((l) => l.child_material_id === 'RM-RES-0603')!;
      expect(resLine).toMatchObject({
        usage: 2.5,
        scrap_rate: 0.05,
        substitute_material_id: 'RM-CAP-0805',
        substitute_ratio: null,
        is_sample: 0,
      });
      const audit = latestAudit(inst, 'bom-import');
      const after = JSON.parse(audit!.after_value);
      expect(after).toMatchObject({
        kind: 'bom',
        fileName: 'bom.xlsx',
        rowCount: 2,
        versionCount: 1,
        lineCount: 2,
      });
      expect(audit!.after_value).not.toContain('fileBase64');
    } finally {
      await inst.close();
    }
  });

  it('错误全类：编码不存在 / 用量 / 损耗率 / 日期 / 子=父 / 替代=子 / 已有同版本 / 同版本重复子件 / 组内日期不一致', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const rows: unknown[][] = [
        ['IMPORT-E1', 'NO-PARENT', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, 0, ''],
        ['IMPORT-E2', 'FG-HEADLAMP-L', '2026-01-01', '', 'NO-CHILD', 1, 0, 0, ''],
        ['IMPORT-E3', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 0, -0.1, 0, ''],
        ['IMPORT-E4', 'FG-HEADLAMP-L', '2026-01-01', '2025-12-31', 'SA-HEAD-DRV', 1, 0, 0, ''],
        ['IMPORT-E5', 'FG-HEADLAMP-L', '2026-01-01', '', 'FG-HEADLAMP-L', 1, 0, 0, ''],
        ['IMPORT-E6', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, 0, 'SA-HEAD-DRV'],
        ['IMPORT-E7', 'FG-HEADLAMP-L', '2026-01-01', '', 'NO-SUB', 1, 0, 0, 'NO-SUB'],
        ['A', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, ''], // 已有同父同版本
        ['IMPORT-DUP', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, 0, ''],
        ['IMPORT-DUP', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 2, 0, 0, ''],
        ['IMPORT-DATE', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, 0, ''],
        ['IMPORT-DATE', 'FG-HEADLAMP-L', '2026-02-01', '', 'RM-RES-0603', 1, 0, ''],
        ['IMPORT-BADDATE', 'FG-HEADLAMP-L', '2026-02-30', '', 'SA-HEAD-DRV', 1, 0, ''],
        ['IMPORT-BADTO', 'FG-HEADLAMP-L', '2026-01-01', '2026-13-01', 'SA-HEAD-DRV', 1, 0, 0, ''],
      ];
      const payload = upload('bom', rows);
      const preview = await call(inst, 'POST', '/api/v1/master/bom/import/preview', token, payload);
      expect(preview.status).toBe(200);
      expect(preview.json.valid).toBe(false);
      const errors = preview.json.errors as { row: number | null; field: string; message: string; code?: string }[];
      const has = (row: number, field: string, code?: string) =>
        errors.some((e) => e.row === row && e.field === field && (code === undefined || e.code === code));
      expect(has(2, '父件编码', 'NOT_FOUND')).toBe(true);
      expect(has(3, '子件编码', 'NOT_FOUND')).toBe(true);
      expect(errors.some((e) => e.row === 4 && e.field === '用量' && e.code === 'NOT_POSITIVE')).toBe(true);
      expect(errors.some((e) => e.row === 4 && e.field === '损耗率' && e.code === 'NEGATIVE')).toBe(true);
      expect(errors.some((e) => e.row === 5 && e.field === '失效日期' && e.code === 'DATE_ORDER')).toBe(true);
      expect(errors.some((e) => e.row === 14 && e.field === '生效日期' && e.code === 'INVALID_DATE')).toBe(true);
      expect(errors.some((e) => e.row === 15 && e.field === '失效日期' && e.code === 'INVALID_DATE')).toBe(true);
      expect(has(6, '子件编码', 'SELF_REFERENCE')).toBe(true);
      expect(has(7, '替代料编码', 'SUBSTITUTE_EQUALS_CHILD')).toBe(true);
      expect(has(8, '替代料编码', 'NOT_FOUND')).toBe(true);
      expect(has(9, 'BOM版本号', 'VERSION_EXISTS')).toBe(true);
      const dupChild = errors.filter((e) => e.code === 'DUPLICATE_CHILD').map((e) => e.row).sort();
      expect(dupChild).toEqual([10, 11]);
      const dateMismatch = errors.filter((e) => e.code === 'GROUP_DATE_MISMATCH').map((e) => e.row).sort();
      expect(dateMismatch).toEqual([12, 13]);

      const versionsBefore = Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_version') as { n: number }).n);
      const linesBefore = Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_line') as { n: number }).n);
      const auditBefore = auditCount(inst);
      const confirm = await call(inst, 'POST', '/api/v1/master/bom/import', token, payload);
      expect(confirm.status).toBe(400);
      expect(confirm.json.error.code).toBe('VALIDATION_FAILED');
      expect(
        Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_version') as { n: number }).n),
      ).toBe(versionsBefore);
      expect(
        Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_line') as { n: number }).n),
      ).toBe(linesBefore);
      expect(auditCount(inst)).toBe(auditBefore);
    } finally {
      await inst.close();
    }
  });

  it('全库环检测：沿既有 BOM 边指出链路 A → B → A；确认 400 不写入', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      // 既有图：FG-HEADLAMP-L → SA-HEAD-DRV → RM-RES-0603；本次导入 RM-RES-0603 → FG-HEADLAMP-L 成环
      const payload = upload('bom', [
        ['CYCLE-1', 'RM-RES-0603', '2026-01-01', '', 'FG-HEADLAMP-L', 1, 0, 0, ''],
      ]);
      const preview = await call(inst, 'POST', '/api/v1/master/bom/import/preview', token, payload);
      expect(preview.status).toBe(200);
      expect(preview.json.valid).toBe(false);
      const cycleError = (preview.json.errors as { row: number | null; code?: string; message: string }[]).find(
        (e) => e.code === 'CYCLE',
      );
      expect(cycleError).toBeTruthy();
      expect(cycleError!.row).toBe(2);
      expect(cycleError!.message).toContain('RM-RES-0603 → FG-HEADLAMP-L → SA-HEAD-DRV → RM-RES-0603');
      expect(cycleError!.message).toContain('循环引用');

      const versionsBefore = Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_version') as { n: number }).n);
      const auditBefore = auditCount(inst);
      const confirm = await call(inst, 'POST', '/api/v1/master/bom/import', token, payload);
      expect(confirm.status).toBe(400);
      expect(
        Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_version') as { n: number }).n),
      ).toBe(versionsBefore);
      expect(auditCount(inst)).toBe(auditBefore);
    } finally {
      await inst.close();
    }
  });

  it('全库环检测：本次导入自身形成多组环（两行互相引用）同样判红并指链路', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const payload = upload('bom', [
        ['CYCLE-X', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-TAIL-DRV', 1, 0, 0, ''],
        ['CYCLE-Y', 'SA-TAIL-DRV', '2026-01-01', '', 'FG-HEADLAMP-L', 1, 0, 0, ''],
      ]);
      const preview = await call(inst, 'POST', '/api/v1/master/bom/import/preview', token, payload);
      expect(preview.status).toBe(200);
      expect(preview.json.valid).toBe(false);
      const cycles = (preview.json.errors as { row: number | null; code?: string; message: string }[]).filter(
        (e) => e.code === 'CYCLE',
      );
      expect(cycles.map((e) => e.row).sort()).toEqual([2, 3]);
      expect(cycles.some((e) => e.message.includes('FG-HEADLAMP-L → SA-TAIL-DRV → FG-HEADLAMP-L'))).toBe(true);
      expect(cycles.some((e) => e.message.includes('SA-TAIL-DRV → FG-HEADLAMP-L → SA-TAIL-DRV'))).toBe(true);
    } finally {
      await inst.close();
    }
  });

  it('权限 / 回滚：只读与计划员 403；审计失败整体回滚', async () => {
    const inst = await startInstance();
    try {
      const readonlyToken = await login(inst.base, 'i10-readonly');
      const plannerToken = await login(inst.base, 'i10-planner');
      const adminToken = await login(inst.base, 'i10-admin');
      const payload = upload('bom', [
        ['IMPORT-RB', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, 0, ''],
      ]);
      for (const token of [readonlyToken, plannerToken]) {
        const res = await call(inst, 'POST', '/api/v1/master/bom/import/preview', token, payload);
        expect(res.status).toBe(403);
        expect(res.json.error.code).toBe('FORBIDDEN');
      }
      const versionsBefore = Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_version') as { n: number }).n);
      const linesBefore = Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_line') as { n: number }).n);
      const auditBefore = auditCount(inst);
      inst.setFailAudit(true);
      const failed = await call(inst, 'POST', '/api/v1/master/bom/import', adminToken, payload);
      inst.setFailAudit(false);
      expect(failed.status).toBeGreaterThanOrEqual(400);
      expect(
        Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_version') as { n: number }).n),
      ).toBe(versionsBefore);
      expect(
        Number((inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_line') as { n: number }).n),
      ).toBe(linesBefore);
      expect(auditCount(inst)).toBe(auditBefore);
    } finally {
      await inst.close();
    }
  });
});

/* ═══════════════════════ doc 38 §1 · O2b：BOM 模板偏置期列 + 版本化兼容 ═══════════════════════ */

describe('BOM 导入 · 偏置期(天) 列与模板版本兼容（真 HTTP 往返）', { timeout: 20_000 }, () => {
  it('当前模板：填 5 / −2 → 预览与落库逐值一致（含负值）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const rows = [
        ['OFFSET-V1', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, 5, ''],
        ['OFFSET-V1', 'FG-HEADLAMP-L', '2026-01-01', '', 'RM-RES-0603', 2, 0, -2, ''],
      ];
      const payload = upload('bom', rows);
      const preview = await call(inst, 'POST', '/api/v1/master/bom/import/preview', token, payload);
      expect(preview.status, JSON.stringify(preview.json)).toBe(200);
      expect(preview.json.valid, JSON.stringify(preview.json.errors)).toBe(true);
      expect(preview.json.templateVersion).toBe(IMPORT_TEMPLATE_VERSION);
      expect(preview.json.groups[0].lines.map((line: any) => line.offsetDays)).toEqual([5, -2]);

      const confirm = await call(inst, 'POST', '/api/v1/master/bom/import', token, payload);
      expect(confirm.status, JSON.stringify(confirm.json)).toBe(200);
      expect(confirm.json.templateVersion).toBe(IMPORT_TEMPLATE_VERSION);
      const versionId = confirm.json.versionIds[0];
      const lines = inst.database
        .all<Record<string, any>>('SELECT child_material_id, offset_days FROM bom_line WHERE version_id = ? ORDER BY child_material_id', [versionId])
        .map((row) => [row.child_material_id, Number(row.offset_days)]);
      expect(lines).toEqual([
        ['RM-RES-0603', -2],
        ['SA-HEAD-DRV', 5],
      ]);
    } finally {
      await inst.close();
    }
  });

  it('旧模板（无该列）：预览命中旧档位、落库 offset_days = 0，其余口径不变', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const legacyHeader = HEADERS.bom.filter((header) => header !== '偏置期(天)');
      const payload = {
        fileName: 'bom-legacy.xlsx',
        fileBase64: xlsxBase64([
          [...legacyHeader],
          ['LEGACY-V1', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, ''],
        ]),
      };
      const preview = await call(inst, 'POST', '/api/v1/master/bom/import/preview', token, payload);
      expect(preview.status, JSON.stringify(preview.json)).toBe(200);
      expect(preview.json.valid, JSON.stringify(preview.json.errors)).toBe(true);
      expect(preview.json.templateVersion).toBe(BOM_TEMPLATE_LEGACY_VERSION);

      const confirm = await call(inst, 'POST', '/api/v1/master/bom/import', token, payload);
      expect(confirm.status, JSON.stringify(confirm.json)).toBe(200);
      const line = inst.database.get<Record<string, any>>(
        'SELECT offset_days FROM bom_line WHERE version_id = ?',
        [confirm.json.versionIds[0]],
      );
      expect(Number(line?.offset_days)).toBe(0);
    } finally {
      await inst.close();
    }
  });

  it('非法偏置（小数 / 超 ±3650）→ 行级报错、整批不写入；模板下载带版本与新列', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const payload = upload('bom', [
        ['BAD-V1', 'FG-HEADLAMP-L', '2026-01-01', '', 'SA-HEAD-DRV', 1, 0, 1.5, ''],
        ['BAD-V1', 'FG-HEADLAMP-L', '2026-01-01', '', 'RM-RES-0603', 2, 0, 4000, ''],
      ]);
      const before = inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_line')?.n ?? 0;
      const preview = await call(inst, 'POST', '/api/v1/master/bom/import/preview', token, payload);
      expect(preview.json.valid).toBe(false);
      const fields = (preview.json.errors as { field: string }[]).map((e) => e.field);
      expect(fields).toContain('偏置期(天)');

      const confirm = await call(inst, 'POST', '/api/v1/master/bom/import', token, payload);
      expect(confirm.status).toBe(400);
      expect(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM bom_line')?.n).toBe(before);

      // 模板下载：版本号与新列同时到位（用户拿到的表就是校验认的那张）
      const template = await call(inst, 'GET', '/api/v1/master/bom/import/template', token);
      expect(template.status).toBe(200);
      expect(template.json.templateVersion).toBe(IMPORT_TEMPLATE_VERSION);
      expect(template.json.headers).toContain('偏置期(天)');
    } finally {
      await inst.close();
    }
  });
});

/* ═════════════════ doc 57 · item 10 库存快照导入（PRD 5.5.1 的「导入」那一半） ═════════════════ */

describe('库存快照导入 · 预览 / 确认 / 只追加 / 端到端 / 契约对账', { timeout: 20_000 }, () => {
  /** 演示库真实物料编码（seed 档案）；三行含 0 库存与在途，覆盖「可为 0 但必填」那条 */
  const SNAPSHOT_ROWS: unknown[][] = [
    ['FG-HEADLAMP-L', 91800, 0, 12000],
    ['SA-HEAD-DRV', 4600, 300, 0],
    ['RM-RES-0603', 0, 0, 0],
  ];

  function snapshotLines(inst: Instance, snapshotNo: string) {
    return inst.database.all<Record<string, unknown>>(
      `SELECT * FROM inventory_snapshot_line WHERE snapshot_no = ? ORDER BY material_id`,
      [snapshotNo],
    );
  }

  it('导入往返：预览给合计与快照日 → 确认落一份新快照（头 + 3 行、is_sample=0、组织来自会话）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-planner');
      const headersBefore = Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header')!.n);
      const linesBefore = Number(
        inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM inventory_snapshot_line')!.n,
      );
      const payload = upload('inventory', SNAPSHOT_ROWS, 'stock-2026-12-16.xlsx');

      const preview = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import/preview`, token, payload);
      expect(preview.status, JSON.stringify(preview.json)).toBe(200);
      expect(preview.json.kind).toBe('inventory');
      expect(preview.json.valid).toBe(true);
      expect(preview.json.totalRows).toBe(3);
      expect(preview.json.templateVersion).toBe(INVENTORY_TEMPLATE_VERSION);
      expect(preview.json.snapshotDate).toBe('2026-12-16');
      // 合计是三行之和（91800 + 4600 + 0）；0 库存那行照样计入，不是「没数」
      expect(preview.json.totals).toEqual({ onHand: 96400, inTransit: 300, allocated: 12000 });
      // 预览把领域层那三条边界句原样带回（屏侧不许自己再写一份「可编辑」口径）
      expect((preview.json.notes as string[]).join('｜')).toContain('不可修改');
      // 预览零写库（纯校验口径，与预测 / 物料 / BOM 同一条）
      expect(Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header')!.n)).toBe(
        headersBefore,
      );

      const confirm = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import`, token, payload, {
        'x-idempotency-key': 'stock-2026-12-16.xlsx',
      });
      expect(confirm.status, JSON.stringify(confirm.json)).toBe(200);
      expect(confirm.json.kind).toBe('inventory');
      expect(confirm.json.lineCount).toBe(3);
      expect(confirm.json.snapshotDate).toBe(preview.json.snapshotDate);
      const snapshotNo = String(confirm.json.snapshotNo);
      expect(snapshotNo.startsWith('SNAP-')).toBe(true);

      // 真库逐列核（不信响应自述）：头一行、行三行、0 库存那行仍在、is_sample=0、组织来自会话
      expect(Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header')!.n)).toBe(
        headersBefore + 1,
      );
      expect(Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM inventory_snapshot_line')!.n)).toBe(
        linesBefore + 3,
      );
      const lines = snapshotLines(inst, snapshotNo);
      expect(lines).toHaveLength(3);
      expect(lines.every((line) => Number(line.is_sample) === 0)).toBe(true);
      expect(lines.every((line) => String(line.organization_id) === SAMPLE_ORG_ID)).toBe(true);
      expect(lines.map((line) => [String(line.material_id), Number(line.on_hand), Number(line.allocated)])).toEqual([
        ['FG-HEADLAMP-L', 91800, 12000],
        ['RM-RES-0603', 0, 0],
        ['SA-HEAD-DRV', 4600, 0],
      ]);

      // 只读口回读同数（同一份数据的第二个证据面）
      const readback = await call(inst, 'GET', `${IMPORT_BASE.inventory}/${snapshotNo}/lines`, token);
      expect(readback.status).toBe(200);
      expect(readback.json.lineCount).toBe(3);
      expect(Number(readback.json.lines.find((l: Record<string, unknown>) => l.materialId === 'RM-RES-0603').onHand)).toBe(0);

      // 审计：与手工录入口同一条 object_type（两条路混成两种审计对象就是谎报）
      const audit = latestAudit(inst, 'inventory-snapshot');
      expect(audit).not.toBeNull();
      expect(String(audit!.after_value)).toContain('stock-2026-12-16.xlsx');
      expect(String(audit!.after_value)).toContain('3 行');
    } finally {
      await inst.close();
    }
  });

  it('非法值整批拒 400：未知编码 / 负数 / 即时库存留空 / 同料两行 / 空表，一行都不落', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-planner');
      const headersBefore = Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header')!.n);
      const linesBefore = Number(
        inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM inventory_snapshot_line')!.n,
      );
      /** `key` 必须是 latin-1（HTTP 头值限制），故一律 ASCII 短码 */
      const cases: { name: string; key: string; rows: unknown[][]; needle: string }[] = [
        { name: '未知编码', key: 'bad-unknown-code', rows: [['NOPE-CODE', 1, 0, 0]], needle: '不在本组织物料档案' },
        { name: '负数', key: 'bad-negative', rows: [['FG-HEADLAMP-L', -1, 0, 0]], needle: '不可为负' },
        { name: '即时库存留空', key: 'bad-blank-onhand', rows: [['FG-HEADLAMP-L', '', 0, 0]], needle: '即时库存必填' },
        { name: '同料两行', key: 'bad-dup-material', rows: [['FG-HEADLAMP-L', 1, 0, 0], ['FG-HEADLAMP-L', 2, 0, 0]], needle: '一颗料只能一行' },
        { name: '非数字', key: 'bad-not-number', rows: [['FG-HEADLAMP-L', 'abc', 0, 0]], needle: '必须是数字' },
      ];
      for (const bad of cases) {
        const payload = upload('inventory', bad.rows, `${bad.name}.xlsx`);
        const preview = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import/preview`, token, payload);
        expect(preview.status, bad.name).toBe(200);
        expect(preview.json.valid, bad.name).toBe(false);
        const text = JSON.stringify(preview.json.errors);
        expect(text, `${bad.name} 预览未点名：${text}`).toContain(bad.needle);
        // 预览能点名，确认就必须拒（两侧同一份判据，不许「预览红但确认能写」）
        const confirm = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import`, token, payload, {
          'x-idempotency-key': bad.key,
        });
        expect(confirm.status, bad.name).toBe(400);
        // 必须是被**内容**拒掉，而不是被「缺幂等键」拒掉（否则这条用例测的是别的事）
        expect(JSON.stringify(confirm.json)).not.toContain('x-idempotency-key');
        expect(confirm.json.error.code).toBe('VALIDATION_FAILED');
      }
      /**
       * 空表（只有表头）在**文件层**就先拒（`表格为空：没有数据行`，与预测 / 物料 / BOM 同一道闸），
       * 轮不到领域层那句「至少要有一行」—— 两道闸同口径，这里钉第一道。
       */
      const empty = upload('inventory', [], 'empty.xlsx');
      const emptyPreview = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import/preview`, token, empty);
      expect(emptyPreview.status).toBe(400);
      expect(JSON.stringify(emptyPreview.json)).toContain('没有数据行');
      expect(
        (await call(inst, 'POST', `${IMPORT_BASE.inventory}/import`, token, empty, { 'x-idempotency-key': 'empty-file' })).status,
      ).toBe(400);

      expect(Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header')!.n)).toBe(
        headersBefore,
      );
      expect(Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM inventory_snapshot_line')!.n)).toBe(
        linesBefore,
      );
    } finally {
      await inst.close();
    }
  });

  it('表头档位：错位 / 多列判红（复用 BOM 同一条兼容通道，不放宽成「列名对上就行」）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-planner');
      // 列序错位（把即时库存与在途对调表头）→ 必须判文件级错误
      const shuffled = {
        fileName: 'shuffled.xlsx',
        fileBase64: xlsxBase64([['物料编码', '在途数量', '即时库存', '已分配数量'], ...SNAPSHOT_ROWS]),
      };
      const badPreview = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import/preview`, token, shuffled);
      expect(badPreview.status, JSON.stringify(badPreview.json)).toBe(400);
      expect(badPreview.json.error.message + JSON.stringify(badPreview.json.error.details ?? {})).toContain('表头');

      // 多一列（快照号列：导入不许带号）→ 表头之外不得有非空列，判红
      const withNo = {
        fileName: 'with-no.xlsx',
        fileBase64: xlsxBase64([['快照号', ...HEADERS.inventory], ['SNAP-HACK', ...SNAPSHOT_ROWS[0]!]]),
      };
      expect((await call(inst, 'POST', `${IMPORT_BASE.inventory}/import/preview`, token, withNo)).status).toBe(400);

      // 反空转：同一张表的当前档位必须真的能过（否则上面两条只是恒红）
      const okPreview = await call(
        inst,
        'POST',
        `${IMPORT_BASE.inventory}/import/preview`,
        token,
        upload('inventory', SNAPSHOT_ROWS),
      );
      expect(okPreview.json.valid).toBe(true);
      expect(okPreview.json.templateVersion).toBe(INVENTORY_TEMPLATE_VERSION);
      // 档位表形状：inventory 目前只有一档（新 kind 没有历史档位可容忍），BOM 仍是「当前 + 旧档」两档
      expect(IMPORT_TEMPLATE_PROFILES.inventory?.map((profile) => profile.version)).toEqual([
        INVENTORY_TEMPLATE_VERSION,
      ]);
      expect(IMPORT_TEMPLATE_PROFILES.bom?.map((profile) => profile.version)).toEqual([
        IMPORT_TEMPLATE_VERSION,
        BOM_TEMPLATE_LEGACY_VERSION,
      ]);
    } finally {
      await inst.close();
    }
  });

  it('只追加：两次导入生成两个号、既有快照一字未动；改删口与行级写口仍 404', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-planner');
      const first = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import`, token, upload('inventory', SNAPSHOT_ROWS), {
        'x-idempotency-key': 'append-A',
      });
      // 换了键 ⇒ 才是「另取一份数」；同键重投的幂等形状在下一条用例里单独测
      const second = await call(
        inst,
        'POST',
        `${IMPORT_BASE.inventory}/import`,
        token,
        upload('inventory', [['FG-HEADLAMP-L', 1, 0, 0]]),
        { 'x-idempotency-key': 'append-B' },
      );
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const firstNo = String(first.json.snapshotNo);
      const secondNo = String(second.json.snapshotNo);
      expect(secondNo).not.toBe(firstNo);
      // 第一份没被第二份覆盖（同数、同行数）
      expect(snapshotLines(inst, firstNo)).toHaveLength(3);
      expect(Number(snapshotLines(inst, firstNo)[0]!.on_hand)).toBe(91800);
      expect(snapshotLines(inst, secondNo)).toHaveLength(1);

      for (const [method, path] of [
        ['PUT', `${IMPORT_BASE.inventory}/${firstNo}`],
        ['DELETE', `${IMPORT_BASE.inventory}/${firstNo}`],
        ['POST', '/api/v1/supply/inventory-snapshot-lines'],
      ] as const) {
        const res = await call(inst, method, path, token, {});
        expect(res.status, `${method} ${path}`).toBe(404);
      }
    } finally {
      await inst.close();
    }
  });

  it('端到端：导入的快照被下一轮运算选中并冻结，O7b 逐单登记随之激活', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-planner');
      const imported = await call(
        inst,
        'POST',
        `${IMPORT_BASE.inventory}/import`,
        token,
        upload('inventory', [['FG-HEADLAMP-L', 600, 0, 500]]),
        { 'x-idempotency-key': 'e2e-real-1' },
        // 快照日 2026-12-16（服务端当日）比示例库最新一批 2026-12-04 更新 ⇒ 选法应挑中它
      );
      expect(imported.status, JSON.stringify(imported.json)).toBe(200);
      const snapshotNo = String(imported.json.snapshotNo);

      const run = await call(inst, 'POST', '/api/v1/runs', token, {});
      expect(run.status, JSON.stringify(run.json)).toBe(200);
      const runId = String(run.json.runId);
      const stage = inst.database.get<{ detail: string | null }>(
        `SELECT detail FROM stage_event WHERE run_id = ? AND stage = 'snapshot'`,
        [runId],
      )!;
      expect(String(stage.detail)).toContain(`库存来源快照 ${snapshotNo}`);
      expect(String(stage.detail)).toContain('冻结 1 行');
      const frozen = inst.database.all<{ on_hand: number; allocated: number }>(
        `SELECT l.on_hand, l.allocated FROM inventory_snapshot_line l
           JOIN run_task r ON r.snapshot_no = l.snapshot_no WHERE r.run_id = ?`,
        [runId],
      );
      expect(frozen).toHaveLength(1);
      expect(Number(frozen[0]!.on_hand)).toBe(600);
      expect(Number(frozen[0]!.allocated)).toBe(500);
      // 登记链路（doc 53 O7b）自然出现真实逐单行
      const ledger = inst.database.get<{ n: number; docs: number }>(
        `SELECT COUNT(*) AS n, COUNT(DISTINCT doc_no) AS docs FROM plan_allocation_source WHERE run_id = ?`,
        [runId],
      )!;
      expect(Number(ledger.n)).toBeGreaterThan(0);
      expect(Number(ledger.docs)).toBeGreaterThan(0);
    } finally {
      await inst.close();
    }
  });

  /**
   * 裁决②（doc 59）：导入这一条路**必带 `x-idempotency-key`**。
   * 缺键 → 400 点名（不是静默生成两份）；同键重投 → 复用同一份快照，头与行都不许多出来。
   */
  it('导入幂等键：缺键 400 且指名字段，同键重投不产第二份，换键才是一份新快照', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-planner');
      const headersOf = () => Number(inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM snapshot_header')!.n);
      const payload = upload('inventory', SNAPSHOT_ROWS, 'stock-key.xlsx');
      const before = headersOf();

      const missing = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import`, token, payload);
      expect(missing.status).toBe(400);
      expect(missing.json.error.code).toBe('VALIDATION_FAILED');
      expect(missing.json.error.message).toContain('x-idempotency-key');
      expect(JSON.stringify(missing.json)).toContain('幂等键');
      expect(headersOf()).toBe(before);

      const first = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import`, token, payload, {
        'x-idempotency-key': 'stock-key-1',
      });
      expect(first.status, JSON.stringify(first.json)).toBe(200);
      const snapshotNo = String(first.json.snapshotNo);
      expect(snapshotNo).toMatch(/^SNAP-[0-9a-f]{32}$/);
      expect(first.json.idempotent).toBe(false);
      // 导入的快照同样回显「下一轮会不会用上」（与录入口同一份判据）
      expect(first.json.willBeUsedByNextRun).toBe(true);

      const again = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import`, token, payload, {
        'x-idempotency-key': 'stock-key-1',
      });
      expect(again.status, JSON.stringify(again.json)).toBe(200);
      expect(String(again.json.snapshotNo)).toBe(snapshotNo);
      expect(again.json.idempotent).toBe(true);
      expect(headersOf()).toBe(before + 1);
      expect(
        inst.database.all<Record<string, unknown>>(
          `SELECT line_id FROM inventory_snapshot_line WHERE snapshot_no = ?`,
          [snapshotNo],
        ),
      ).toHaveLength(3);

      const other = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import`, token, payload, {
        'x-idempotency-key': 'stock-key-2',
      });
      expect(String(other.json.snapshotNo)).not.toBe(snapshotNo);
      expect(headersOf()).toBe(before + 2);

      // 反向探针形态：同键 + 不同内容必须判冲突（否则「一份键两份数」又回来了）
      const clash = await call(
        inst,
        'POST',
        `${IMPORT_BASE.inventory}/import`,
        token,
        upload('inventory', [['FG-HEADLAMP-L', 1, 0, 0]], 'stock-key.xlsx'),
        { 'x-idempotency-key': 'stock-key-1' },
      );
      expect(clash.status).toBe(409);
      expect(JSON.stringify(clash.json)).toContain('幂等键');
      expect(headersOf()).toBe(before + 2);
    } finally {
      await inst.close();
    }
  });

  it('权限与契约：只读角色 403、只读许可 403、0 新增权限位；api-client 路径与服务端逐条对齐', async () => {
    const inst = await startInstance();
    try {
      const roToken = await login(inst.base, 'i10-readonly');
      const payload = upload('inventory', SNAPSHOT_ROWS);
      const denied = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import/preview`, roToken, payload);
      expect(denied.status).toBe(403);
      expect(denied.json.error.code).not.toBe('NOT_FOUND');
      const deniedConfirm = await call(inst, 'POST', `${IMPORT_BASE.inventory}/import`, roToken, payload);
      expect(deniedConfirm.status).toBe(403);
      // 只读许可态：预览与确认都按 LICENSE_READ_ONLY 挡（写侧闸门，与三条既有导入同口径）
      const roInst = await startInstance(READ_ONLY_VERIFY);
      try {
        const roLicenseToken = await login(roInst.base, 'i10-planner');
        const licenseBlocked = await call(
          roInst,
          'POST',
          `${IMPORT_BASE.inventory}/import`,
          roLicenseToken,
          payload,
        );
        expect(licenseBlocked.status).toBe(403);
        expect(licenseBlocked.json.error.code).toBe('LICENSE_READ_ONLY');
      } finally {
        await roInst.close();
      }

      /**
       * 契约对账（不新增跨包 import，直接实读两侧源）：三条路径在**服务端注册**与**契约层路径表**
       * 里必须一字不差 —— 屏侧写错路径只会 404，tsc 与守卫都不报（doc 50 §2 那族形状）。
       */
      const serverRoutes = readFileSync(resolve(REPO, 'packages/server/src/routes/excelImport.ts'), 'utf8');
      const apiPaths = readFileSync(resolve(REPO, 'packages/api-client/src/excelImportApi.ts'), 'utf8');
      for (const path of [
        '/api/v1/supply/inventory-snapshots/import/template',
        '/api/v1/supply/inventory-snapshots/import/preview',
        '/api/v1/supply/inventory-snapshots/import',
      ]) {
        expect(serverRoutes, `服务端未注册 ${path}`).toContain(`'${path}'`);
        expect(apiPaths, `契约层缺 ${path}`).toContain(`'${path}'`);
      }
      // 权限面：库存快照相关写路径没有新增权限位（仍复用 write-supply）
      const guards = readFileSync(resolve(REPO, 'apps/personal/server/guardRules.ts'), 'utf8');
      expect(guards).toContain("'/api/v1/supply/*'");
      expect(guards).not.toContain('inventory-snapshot');
    } finally {
      await inst.close();
    }
  });
});

/* ═══════════════════════ doc 79 · SO-4 · 销售订单导入 / 导出 ═══════════════════════ */

describe('销售订单导入 · 校验继承 / approved 拦截 / 往返 / 导出（doc 79）', { timeout: 20_000 }, () => {
  const SO_BASE = IMPORT_BASE['sales-order'];

  /** 两行合法数据（第二行带选填列 + 中文状态别名）；行值与 seed 示例组织（FG-HEADLAMP-L / CUST-01）对齐 */
  function salesRows(): unknown[][] {
    return [
      ['XSDD-IMP-A', 1, 'FG-HEADLAMP-L', 'CUST-01', 100, '2027-01-18', '2027-01-05', '台', '台', 1, 'draft', '', '', '', '', '', '', '', '', '', '', '', ''],
      ['XSDD-IMP-B', 1, 'FG-HEADLAMP-L', 'CUST-01', 250, '2026-12-20', '2026-12-10', '台', '台', 2.5, '已审核', '收货方B', '地址B', '联系人B', '0571-0000', '合同', 'CT-90', 'HT-90', 'PRJ-90', '销售一部', '李四', 'high', '导入备注B'],
    ];
  }

  function orderCount(inst: Instance): number {
    return Number(
      (inst.database.get<{ n: number }>('SELECT COUNT(*) AS n FROM sales_order_line WHERE organization_id = ?', [SAMPLE_ORG_ID]) as { n: number }).n,
    );
  }

  it('① 行级校验继承 parseOrderLine：缺订单日期 / 换算率 0 / 未知物料 / 未知客户 / 非法状态逐行点名；预览零写库', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const before = orderCount(inst);
      const auditsBefore = auditCount(inst);
      const rows: unknown[][] = [
        // 缺订单日期（订单日期列留空）
        ['XSDD-E1', 1, 'FG-HEADLAMP-L', 'CUST-01', 10, '2027-01-18', '', '台', '台', 1, 'draft', '', '', '', '', '', '', '', '', '', '', '', ''],
        // 换算率 0
        ['XSDD-E2', 1, 'FG-HEADLAMP-L', 'CUST-01', 10, '2027-01-18', '2027-01-05', '台', '台', 0, 'draft', '', '', '', '', '', '', '', '', '', '', '', ''],
        // 未知物料
        ['XSDD-E3', 1, 'NO-SUCH-MAT', 'CUST-01', 10, '2027-01-18', '2027-01-05', '台', '台', 1, 'draft', '', '', '', '', '', '', '', '', '', '', '', ''],
        // 未知客户
        ['XSDD-E4', 1, 'FG-HEADLAMP-L', 'NO-CUST', 10, '2027-01-18', '2027-01-05', '台', '台', 1, 'draft', '', '', '', '', '', '', '', '', '', '', '', ''],
        // 非法状态
        ['XSDD-E5', 1, 'FG-HEADLAMP-L', 'CUST-01', 10, '2027-01-18', '2027-01-05', '台', '台', 1, 'no-such-status', '', '', '', '', '', '', '', '', '', '', '', ''],
        // 缺行号
        ['XSDD-E6', '', 'FG-HEADLAMP-L', 'CUST-01', 10, '2027-01-18', '2027-01-05', '台', '台', 1, 'draft', '', '', '', '', '', '', '', '', '', '', '', ''],
      ];
      const preview = await call(inst, 'POST', `${SO_BASE}/import/preview`, token, upload('sales-order', rows));
      expect(preview.status).toBe(200);
      expect(preview.json.valid).toBe(false);
      expect(preview.json.totalRows).toBe(6);
      const byRow = new Map<number, any>((preview.json.errors as any[]).map((e) => [e.row, e]));
      expect(byRow.get(2)?.message).toContain('订单日期');
      expect(byRow.get(3)?.message).toContain('换算率');
      expect(byRow.get(4)?.field).toBe('物料编码');
      expect(byRow.get(5)?.field).toBe('客户编码');
      expect(byRow.get(6)?.message).toContain('订单状态');
      expect(byRow.get(7)?.message).toContain('行号');
      // 预览是纯校验：不写业务行、不写审计
      expect(orderCount(inst)).toBe(before);
      expect(auditCount(inst)).toBe(auditsBefore);
      // 确认带错整批拒（400），库内零写
      const confirm = await call(inst, 'POST', `${SO_BASE}/import`, token, upload('sales-order', rows));
      expect(confirm.status).toBe(400);
      expect(orderCount(inst)).toBe(before);
    } finally {
      await inst.close();
    }
  });

  it('② approved 单号导入：行级 CONFLICT + 指引反审核；确认整批拒零写', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      // seed 示例订单 XSDD000001 行 1 = approved；draft 行不存在 ⇒ 用同单号新行号 2 不撞；同行号才拦
      const rows: unknown[][] = [
        ['XSDD000001', 1, 'FG-HEADLAMP-L', 'CUST-01', 999, '2027-03-01', '2027-02-01', '台', '台', 1, 'draft', '', '', '', '', '', '', '', '', '', '', '', ''],
        ['XSDD000001', 2, 'FG-HEADLAMP-L', 'CUST-01', 5, '2027-03-01', '2027-02-01', '台', '台', 1, 'draft', '', '', '', '', '', '', '', '', '', '', '', ''],
      ];
      const preview = await call(inst, 'POST', `${SO_BASE}/import/preview`, token, upload('sales-order', rows));
      expect(preview.status).toBe(200);
      expect(preview.json.valid).toBe(false);
      const conflicts = (preview.json.errors as any[]).filter((e) => e.row === 2);
      expect(conflicts).toHaveLength(1);
      expect(conflicts[0]!.code).toBe('CONFLICT');
      expect(conflicts[0]!.message).toContain('反审核');
      expect(conflicts[0]!.message).toContain(':unapprove');
      // 行 3（新行号 2）不撞库内行，应能通过行级校验（valid=false 仅因行 2）
      expect((preview.json.errors as any[]).some((e) => e.row === 3)).toBe(false);
      const before = orderCount(inst);
      const confirm = await call(inst, 'POST', `${SO_BASE}/import`, token, upload('sales-order', rows));
      expect(confirm.status).toBe(400);
      expect(orderCount(inst)).toBe(before);
    } finally {
      await inst.close();
    }
  });

  it('③ 导入往返：预览 valid → 确认落行（35 列形状逐列读回、中文状态别名落 approved、SOL 前缀）+ 同事务审计一条', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const before = orderCount(inst);
      const auditsBefore = auditCount(inst);
      const preview = await call(inst, 'POST', `${SO_BASE}/import/preview`, token, upload('sales-order', salesRows()));
      expect(preview.status).toBe(200);
      expect(preview.json.valid, JSON.stringify(preview.json.errors)).toBe(true);
      expect(preview.json.totalRows).toBe(2);
      expect(preview.json.rows).toHaveLength(2);
      expect(preview.json.templateVersion).toBe('2026.12-so4.1');
      expect(orderCount(inst)).toBe(before); // 预览零写库
      expect(auditCount(inst)).toBe(auditsBefore);
      const confirm = await call(inst, 'POST', `${SO_BASE}/import`, token, upload('sales-order', salesRows()));
      expect(confirm.status, JSON.stringify(confirm.json)).toBe(200);
      expect(confirm.json.kind).toBe('sales-order');
      expect(confirm.json.lineCount).toBe(2);
      expect(orderCount(inst)).toBe(before + 2);
      // 35 列形状：真库逐列读回（迁移 0026 新列 + 既有列）
      const rowsA = inst.database.all<Record<string, unknown>>(
        'SELECT * FROM sales_order_line WHERE order_no = ? AND organization_id = ? ORDER BY line_no',
        ['XSDD-IMP-A', SAMPLE_ORG_ID],
      ) as Record<string, unknown>[];
      const rowsB = inst.database.all<Record<string, unknown>>(
        'SELECT * FROM sales_order_line WHERE order_no = ? AND organization_id = ? ORDER BY line_no',
        ['XSDD-IMP-B', SAMPLE_ORG_ID],
      ) as Record<string, unknown>[];
      expect(rowsA).toHaveLength(1);
      expect(rowsB).toHaveLength(1);
      const a = rowsA[0]!;
      expect(String(a.line_id)).toMatch(/^SOL/);
      expect(a.order_status).toBe('draft');
      expect(a.qty).toBe(100);
      expect(a.delivery_date).toBe('2027-01-18');
      expect(a.order_date).toBe('2027-01-05');
      expect(a.sales_unit).toBe('台');
      expect(a.base_unit).toBe('台');
      expect(Number(a.conversion_rate)).toBe(1);
      expect(a.note).toBeNull(); // 空备注 = NULL（不造假空串）
      const bb = rowsB[0]!;
      expect(bb.order_status).toBe('approved'); // 中文别名「已审核」→ approved
      expect(Number(bb.conversion_rate)).toBe(2.5);
      expect(bb.receiver).toBe('收货方B');
      expect(bb.receiver_address).toBe('地址B');
      expect(bb.receiver_contact).toBe('联系人B');
      expect(bb.receiver_phone).toBe('0571-0000');
      expect(bb.source_type).toBe('合同');
      expect(bb.source_no).toBe('CT-90');
      expect(bb.contract_no).toBe('HT-90');
      expect(bb.project_no).toBe('PRJ-90');
      expect(bb.sales_dept).toBe('销售一部');
      expect(bb.salesperson).toBe('李四');
      expect(bb.priority).toBe('high');
      expect(bb.note).toBe('导入备注B');
      // 同事务审计一条（汇总形态，不逐行刷审计）
      const audit = latestAudit(inst, 'sales-order-import');
      expect(audit).not.toBeNull();
      expect(String(audit!.after_value)).toContain('2 行');
      expect(auditCount(inst)).toBe(auditsBefore + 1);
      // 权限：只读账号预览/确认 403（write-demand 域前缀规则，零新增权限位）
      const ro = await login(inst.base, 'i10-readonly');
      const roPreview = await call(inst, 'POST', `${SO_BASE}/import/preview`, ro, upload('sales-order', salesRows()));
      expect(roPreview.status).toBe(403);
    } finally {
      await inst.close();
    }
  });

  it('④ 商务三件套不进模板与导出（表头反向断言）+ 模板说明页写明口径', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'i10-admin');
      const tpl = await call(inst, 'GET', `${SO_BASE}/import/template`, token);
      expect(tpl.status).toBe(200);
      const headers = tpl.json.headers as string[];
      for (const banned of ['无税金额', '税额', '价税合计']) {
        expect(headers, `模板不得含商务列：${banned}`).not.toContain(banned);
      }
      expect(headers).toHaveLength(23);
      // 模板说明页写明商务口径（xlsx 第二张「填写说明」）
      const book = XLSX.read(Buffer.from(tpl.json.contentBase64, 'base64'), { type: 'buffer' });
      expect(book.SheetNames).toContain('填写说明');
      const notesText = XLSX.utils
        .sheet_to_json<unknown[]>(book.Sheets['填写说明']!, { header: 1, defval: '' })
        .map((row) => row.map((v) => String(v)).join(' '))
        .join('\n');
      expect(notesText).toContain('不进本模板');
      expect(notesText).toContain('反审核');
      // 导出列同样不含商务三件套
      const exportRes = await call(inst, 'GET', `${SO_BASE}/export`, token);
      expect(exportRes.status).toBe(200);
      const exportHeaders = exportRes.json.columns as string[];
      for (const banned of ['无税金额', '税额', '价税合计']) {
        expect(exportHeaders, `导出不得含商务列：${banned}`).not.toContain(banned);
      }
      expect(exportHeaders).toHaveLength(26);
    } finally {
      await inst.close();
    }
  });

  it('⑤ 导出：按请求交付日期闭区间过滤 + 表头/内容往返；from>to 400；未登录 401', async () => {
    const inst = await startInstance();
    try {
      const anon = await call(inst, 'GET', `${SO_BASE}/export`);
      expect(anon.status).toBe(401);
      const token = await login(inst.base, 'i10-admin');
      // 导入两行（2027-01-18 / 2026-12-20）；seed 另有 8 条示例订单行
      const confirm = await call(inst, 'POST', `${SO_BASE}/import`, token, upload('sales-order', salesRows()));
      expect(confirm.status).toBe(200);
      const badRange = await call(inst, 'GET', `${SO_BASE}/export?from=2027-01-02&to=2026-12-01`, token);
      expect(badRange.status).toBe(400);
      expect(badRange.json.error.details.field).toBe('from');
      // 闭区间含端点：只罩住 2026-12-20 那行（seed 行最早 2026-11-30）
      const ranged = await call(inst, 'GET', `${SO_BASE}/export?from=2026-12-01&to=2026-12-31`, token);
      expect(ranged.status).toBe(200);
      // seed 示例订单交付日在 12 月窗口内的共 5 行（12-07 / 12-14×2 / 12-21 / 12-28）+ 本批导入 1 行
      expect(ranged.json.rowCount).toBe(6);
      const rangedRows = inst.database.all<Record<string, unknown>>(
        "SELECT order_no FROM sales_order_line WHERE organization_id = ? AND delivery_date BETWEEN '2026-12-01' AND '2026-12-31'",
        [SAMPLE_ORG_ID],
      ) as Record<string, unknown>[];
      expect(rangedRows.some((r) => r.order_no === 'XSDD-IMP-B')).toBe(true);
      expect(rangedRows.every((r) => r.order_no !== 'XSDD-IMP-A')).toBe(true); // 2027-01-18 行不在 12 月窗口
      const book = XLSX.read(Buffer.from(ranged.json.contentBase64, 'base64'), { type: 'buffer' });
      expect(book.SheetNames).toContain('销售订单');
      const aoa = XLSX.utils.sheet_to_json<unknown[]>(book.Sheets['销售订单']!, { header: 1, defval: '' });
      expect((aoa[0] ?? []).map((v) => String(v))).toEqual(ranged.json.columns);
      const bodyRow = (aoa[1] ?? []).map((v) => String(v));
      expect(bodyRow[0]).toBe('XSDD-IMP-B'); // 订单号
      expect(bodyRow[4]).toBe('250'); // 订单数量（locale 千分位口径，数值原样）
      // 不带 from/to：全量（≥ 导入 2 行 + seed 8 行）
      const all = await call(inst, 'GET', `${SO_BASE}/export`, token);
      expect(all.status).toBe(200);
      expect(all.json.rowCount).toBeGreaterThanOrEqual(10);
      // 导出审计一条（objectType=export，元数据带 from/to/locale/rowCount/fileName）
      const audit = latestAudit(inst, 'export');
      expect(audit).not.toBeNull();
      const after = JSON.parse(String(audit!.after_value)) as Record<string, unknown>;
      expect(after.fileName).toBe(all.json.fileName);
      expect(after.rowCount).toBe(all.json.rowCount);
    } finally {
      await inst.close();
    }
  });
});
