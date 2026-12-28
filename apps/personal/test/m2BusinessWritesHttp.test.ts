/**
 * docs/91 · M2 · A-15 —— 写端点的**真实 HTTP 验收**（临时端口 + 临时库，不碰 4318 / 5089）。
 *
 * 为什么单元测之外还要这一层：`packages/server/test/m2BusinessWrites.test.ts` 用内存假件
 * 证明了「校验与组织范围」的口径，但**假件不会骗人地证明端点真的挂上了**——
 * 路由注册、`roleGuard` 权限位、`licenseGuard` 只读闸、`createAdapters` 的端口适配、
 * 数据层停用通道的实际受影响行数，这一串只有走真实 HTTP + 真实 SQLite 才验得到。
 *
 * ⚠️ **docs/92 · 第 4 项（用户裁决，`18` 号 §6④）：11 条 DELETE 端点已收敛为停用 / 软删。**
 * 方法与路径不变，落库改成 `UPDATE`（`material` / `supplier` 落既有状态位，
 * 其余 9 张表落迁移 0014 补的 `voided` 列），行留在库里、读通道不再返回它。
 * 因此④的断言从「行没了」改写成「行还在 + 状态落对 + 读通道拿不到」，并**直接查库**钉住行还在
 * （HTTP 读通道看不出行在不在，物理删除与软删在它面前长得一模一样）。逐条登记在 docs/92 §4.4。
 *
 * 验收对照（任务书 ④）：「A-15 各域写端点可用（新增 / 编辑 / 删除 + 权限位 + 校验）」
 *  - ① 管理员录入物料 → 200，且**只读通道能查到**（写进去的行读得出来才算可用）；
 *  - ② 编码重复 → 409；引用不存在 → 400 且 `details.field` 指名字段；
 *  - ③ 计划员能写需求与供应，**不能写主数据** → 403（权限位归属，PRD 6.3）；
 *  - ④ 只读账号任何写 → 403；
 *  - ⑤ 停用（docs/92 · 第 4 项：原「删除」）：停得掉、再停 → 404（不谎报成功）；
 *    停 BOM 版本连带停行，且**行还在库里**（直接查库钉住，见④）；
 *  - ⑥ 跨组织：切到第 2 组织后停第 1 组织的物料 → 404，且列表互不可见（组织范围写进 WHERE）；
 *  - ⑦ 反向探针：未注册路径 → 404；请求体塞 `orgId` 不能改归属。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import { BUSINESS_MIGRATIONS, SAMPLE_ORG_ID, SqliteConnection, createBusinessRepositories, runMigrations } from '@mrp/data';
import type { VerifyResult } from '@mrp/core';
import {
  buildRouter,
  createSessionResolver,
  createRoleGuard,
  createLicenseGuard,
  createServer,
  registerOrgRoutes,
} from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';
import { previewSamplePurge, purgeSampleMasterData } from '../../personal/server/purgeSample';
import { createAccountStore, hashPassword } from '../../personal/server/accountStore';
import { MRP_ROLE_RULES, PERSONAL_PUBLIC_PATHS, publicPathNames } from '../../personal/server/guardRules';
import { MRP_LICENSE_RULES } from '../../personal/server/licenseRules';

const cleanup: (() => void)[] = [];
afterAll(() => {
  for (const fn of cleanup.splice(0)) fn();
});

function randomSalt(): string {
  return randomBytes(16).toString('hex');
}

interface Instance {
  base: string;
  /**
   * 直连的库连接（docs/92 · 第 4 项新增）。
   * 为什么要它：停用 / 软删的收益是「**行还在库里**，只是读通道拿不到」，
   * 而 HTTP 读通道恰恰看不出行在不在 —— 只靠端点断言，物理删除与软删长得一模一样。
   * 所以④里直接查库钉住「行还在 + `voided = 1`」，那是本项收敛的唯一硬证据。
   */
  database: SqliteConnection;
  close(): Promise<void>;
}

/** 与 `apps/personal/server/main.ts` 同构的隔离实例（临时库 + 随机端口） */
async function startInstance(): Promise<Instance> {
  const dir = mkdtempSync(join(tmpdir(), 'a15-writes-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  const repos = createBusinessRepositories(connection);
  const accounts = createAccountStore(connection.database);
  const ids = createIdGenerator();

  const stamp = new Date().toISOString();
  repos.organization.save({
    organizationId: SAMPLE_ORG_ID, orgCode: 'HZ01', orgName: '杭州基地',
    parentOrganizationId: null, timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    erpOrgCode: null, status: 'enabled', createdAt: stamp, updatedAt: stamp,
  } as never);
  for (const [id, account, role, orgIds] of [
    ['USR-ADMIN', 'admin', 'admin', [SAMPLE_ORG_ID]],
    ['USR-PLANNER', 'u-planner', 'planner', [SAMPLE_ORG_ID]],
    ['USR-RO', 'u-readonly', 'readonly', [SAMPLE_ORG_ID]],
  ] as const) {
    accounts.saveUser(
      {
        userId: id, account, displayName: account, role,
        orgIds: [...orgIds], grantedPermissions: [], status: 'enabled',
        createdAt: stamp, updatedAt: stamp,
      },
      hashPassword('pw-0000', randomSalt()),
    );
  }

  const activeVerify: VerifyResult = {
    status: 'active',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: [] }],
    limits: { orgLimit: 5, userLimit: 10, snapshotRetention: 12, instanceLimit: 5 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: '许可有效',
  } as VerifyResult;

  const router = buildRouter({
    ...createAdapters(repos, connection),
    /**
     * doc 46 · O6a：清除示例数据的 HTTP 口径要用**真实实现**（`purgeSample.ts`），
     * 不能塞个空桩——⑨c 断言的正是「路由把 app 层的拒绝原样抛成 409」。
     * `load` 本文件不测，保留明确报错而不是静默成功（防下一个人误以为它被覆盖了）。
     */
    sampleData: {
      load: async () => {
        throw new Error('本文件不覆盖示例数据载入');
      },
      previewPurge: async () => previewSamplePurge(connection, SAMPLE_ORG_ID),
      purge: async () => ({
        purgeId: 'PURGE-HTTP',
        deletedCount: purgeSampleMasterData(connection, SAMPLE_ORG_ID),
      }),
    },
    ids,
    clock: { now: () => new Date() },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts,
    licenseStatus: async () => activeVerify,
  } as never);

  registerOrgRoutes(router, {
    listOrgs: () => repos.organization.list(),
    findOrg: (id) => repos.organization.findById(id),
    findOrgByCode: (code) => repos.organization.findByCode(code),
    saveOrg: (record) =>
      repos.organization.save({
        ...record,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as never),
    currentUser: () => accounts.currentUser(),
    currentOrgId: () => accounts.currentSession()?.orgId ?? SAMPLE_ORG_ID,
    switchOrg: (orgId, token) => accounts.switchOrg(orgId, token),
    grantOrgToCreator: (account, orgId) => accounts.grantOrgToAccount(account, orgId),
    newId: () => ids.next('ORG'),
    now: () => new Date(),
    verify: () => activeVerify,
  });

  const server = createServer(router, {
    resolveSession: createSessionResolver({
      findSession: (token) => accounts.findSession(token),
      publicPaths: publicPathNames(PERSONAL_PUBLIC_PATHS),
      anonymousOrgId: SAMPLE_ORG_ID,
    }),
    roleGuard: createRoleGuard({ routes: MRP_ROLE_RULES, publicPaths: PERSONAL_PUBLIC_PATHS }),
    licenseGuard: createLicenseGuard({ productLine: 'mrp', routes: MRP_LICENSE_RULES }),
    resolveVerify: () => activeVerify,
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  return {
    base,
    database: connection,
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
  base: string,
  method: Method,
  path: string,
  token?: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> | null }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { 'x-session': token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, json: text === '' ? null : (JSON.parse(text) as Record<string, unknown>) };
}

/** 错误体里的 code（统一错误体 `{ error: { code, message, details } }`） */
function codeOf(res: { json: Record<string, unknown> | null }): string | null {
  const error = res.json?.error as { code?: string } | undefined;
  return error?.code ?? null;
}
function fieldOf(res: { json: Record<string, unknown> | null }): string | null {
  const error = res.json?.error as { details?: { field?: string } } | undefined;
  return error?.details?.field ?? null;
}
function itemsOf(res: { json: Record<string, unknown> | null }): Record<string, unknown>[] {
  return (res.json?.items as Record<string, unknown>[]) ?? [];
}

/** 采购件（不触发提前期必填分叉） */
const purchased = (code: string, name: string): Record<string, unknown> => ({
  code, name, materialType: 'purchased', acquisition: 'purchase', purchaseLeadTimeDays: 5, baseUnit: 'PC',
});

// MF-A（报告 62 根因二 / 报告 63）：本文件用例起真实 HTTP 实例 + 真实 SQLite，全量 195 worker 冷启下
// 会撞默认 5s（实测单文件 1.55s / 3.56s，负载抖动即穿）。这里给**用例级**显式预算 20s；
// 全局默认仍是 5s（不动 vitest.config.ts），纯函数用例继续由默认阈值兜住。
describe('docs/91 · M2 · A-15 写端点（真实 HTTP + 真实 SQLite）', { timeout: 20_000 }, () => {
  it('① 管理员录入物料 → 200 → 只读通道查得到，且 isSample 为 false', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');
    const created = await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-A15', 'A15 物料'));
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ code: 'MAT-A15', orgId: SAMPLE_ORG_ID, isSample: false });
    const list = await call(inst.base, 'GET', '/api/v1/master/materials', admin);
    expect(list.status).toBe(200);
    expect(itemsOf(list).map((m) => m.code)).toContain('MAT-A15');
    await inst.close();
  });

  it('② 校验：编码重复 → 409；引用不存在 → 400 且指名字段；必填缺失 → 400', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');
    await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-DUP', '重复件'));
    const dup = await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-DUP', '重复件二号'));
    expect(dup.status).toBe(409);
    expect(codeOf(dup)).toBe('CONFLICT');

    const missing = await call(inst.base, 'POST', '/api/v1/master/materials', admin, { name: '缺编码' });
    expect(missing.status).toBe(400);
    expect(codeOf(missing)).toBe('VALIDATION_FAILED');
    expect(fieldOf(missing)).toBe('code');

    // BOM 行指向不存在的版本 → 400（不自创外键值）
    const badLine = await call(inst.base, 'POST', '/api/v1/master/bom/lines', admin, {
      versionId: 'BV-NOT-EXIST', childMaterialId: 'MAT-X', usage: 1,
    });
    expect(badLine.status).toBe(400);
    expect(fieldOf(badLine)).toBe('versionId');
    await inst.close();
  });

  it('③ 权限位归属：计划员写需求 / 供应可以，写主数据 403；只读账号一律 403', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');
    const planner = await login(inst.base, 'u-planner');
    const readonly = await login(inst.base, 'u-readonly');
    const mat = await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-P', '计划件'));
    const materialId = (mat.json as { materialId: string }).materialId;

    // 主数据：计划员无 write-masterdata → 403
    const master = await call(inst.base, 'POST', '/api/v1/master/partners/suppliers', planner, {
      code: 'SUP-P', name: '计划员供应商',
    });
    expect(master.status).toBe(403);
    // 需求：计划员可写 → 200
    const batch = await call(inst.base, 'POST', '/api/v1/demand/forecasts/batches', planner, {
      batchNo: 'FB-P', source: 'excel',
    });
    expect(batch.status).toBe(200);
    const batchId = (batch.json as { batchId: string }).batchId;
    const line = await call(inst.base, 'POST', '/api/v1/demand/forecasts/lines', planner, {
      batchId, materialId, weekBucketStart: '2026-12-14', qty: 100,
    });
    expect(line.status).toBe(200);
    expect(line.json).toMatchObject({ offsetQty: 0, remainingQty: 100, isSample: false });
    // 供应：计划员可写 → 200
    const supply = await call(inst.base, 'POST', '/api/v1/supply/batches', planner, {
      materialId, batchNo: 'SB-P', supplyType: 'on-hand', qty: 7,
    });
    expect(supply.status).toBe(200);

    // 只读账号：三位写权限都没有
    for (const [method, path, body] of [
      ['POST', '/api/v1/master/materials', purchased('MAT-RO', '只读件')],
      ['POST', '/api/v1/demand/forecasts/batches', { batchNo: 'FB-RO', source: 'excel' }],
      ['POST', '/api/v1/supply/batches', { materialId, batchNo: 'SB-RO', supplyType: 'on-hand', qty: 1 }],
    ] as const) {
      const res = await call(inst.base, method, path, readonly, body);
      expect(res.status, `${method} ${path} 应对只读账号 403`).toBe(403);
    }
    await inst.close();
  });

  it('④ 停用：停得掉、再停 404；停 BOM 版本连带停行（行还在库里，读通道拿不到）', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');
    const mat = await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-DEL', '停用件'));
    expect(mat.status).toBe(200);
    const materialId = (mat.json as { materialId: string }).materialId;

    /*
      ⚠️ **docs/92 · 第 4 项改写（登记在 docs/92 §4.4）**：旧断言是
      `expect(removed.json).toEqual({ deleted: true, id })` + 「物料从列表里消失」。
      11 条 DELETE 端点已收敛为停用 / 软删（用户裁决，`18` 号 §6④），
      所以响应体改说 `voided`，且**行必须还在**：物料落 `status = 'disabled'`、
      仍在档案列表里可见（PRD 4.1 是「停用物料不参与运算」，不是「从档案里消失」）。
      新断言比旧断言**更严**：多钉住了「行还在、状态落对」这两件事。
    */
    const removed = await call(inst.base, 'DELETE', `/api/v1/master/materials/${materialId}`, admin);
    expect(removed.status).toBe(200);
    expect(removed.json).toEqual({ voided: true, id: materialId });
    const again = await call(inst.base, 'DELETE', `/api/v1/master/materials/${materialId}`, admin);
    expect(again.status).toBe(404);
    expect(codeOf(again)).toBe('NOT_FOUND');

    // 停用的物料仍在档案列表里（带状态），只是运算侧 `isPlannable()` 会筛掉它
    const afterList = await call(inst.base, 'GET', '/api/v1/master/materials', admin);
    const mine = itemsOf(afterList).find((m) => m.materialId === materialId);
    expect(mine).toBeDefined();
    expect(mine?.status).toBe('disabled');

    // BOM：版本 + 行 → 停版本 → 行也读不到了（数据层连带停用，不留「版本停用、行还进展开」的半截结构）
    // 另立一个父件：上面那条物料已停用，这里用新父件走引用校验
    const parent = await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-BOM', 'BOM 父件'));
    const parentId = (parent.json as { materialId: string }).materialId;
    const version = await call(inst.base, 'POST', '/api/v1/master/bom/versions', admin, {
      parentMaterialId: parentId, versionNo: 'V1', effectiveFrom: '2026-01-01',
    });
    expect(version.status).toBe(200);
    const versionId = (version.json as { versionId: string }).versionId;
    const bomLine = await call(inst.base, 'POST', '/api/v1/master/bom/lines', admin, {
      versionId, childMaterialId: parentId, usage: 2,
    });
    expect(bomLine.status).toBe(200);
    /*
      计数一律**按 versionId 过滤**，不断言全表条数：
      `runMigrations(BUSINESS_MIGRATIONS)` 会落种子业务行（本库实测有 8 条 BOM 行），
      断言绝对条数会把种子数据算进来，测的是「种子有几行」而不是「连带停用有没有生效」。
    */
    const linesOf = (res: { json: Record<string, unknown> | null }): Record<string, unknown>[] =>
      ((res.json as { lines: { items: Record<string, unknown>[] } }).lines.items).filter(
        (l) => l.versionId === versionId,
      );
    expect(linesOf(await call(inst.base, 'GET', '/api/v1/master/bom', admin))).toHaveLength(1);
    const versionRemoved = await call(inst.base, 'DELETE', `/api/v1/master/bom/versions/${versionId}`, admin);
    expect(versionRemoved.status).toBe(200);
    const afterDelete = await call(inst.base, 'GET', '/api/v1/master/bom', admin);
    expect(linesOf(afterDelete)).toHaveLength(0);
    const versions = (afterDelete.json as { versions: { items: Record<string, unknown>[] } }).versions.items;
    expect(versions.filter((v) => v.versionId === versionId)).toHaveLength(0);

    /*
      **软删的收益要能被看见**：行还在库里（`voided = 1`），只是读通道拿不到。
      这一条直接查库，是「停用 ≠ 物理删除」在真实 SQLite 上的唯一硬证据 ——
      只靠 HTTP 读通道是看不出行在不在的（旧实现在这里会把行真删掉）。
    */
    const stillThere = inst.database
      .all<{ c: number }>('SELECT COUNT(*) AS c FROM bom_version WHERE version_id = ?', [versionId]);
    expect(Number(stillThere[0]?.c)).toBe(1);
    const voided = inst.database.all<{ c: number }>(
      'SELECT COUNT(*) AS c FROM bom_line WHERE version_id = ? AND voided = 1',
      [versionId],
    );
    expect(Number(voided[0]?.c)).toBe(1);
    await inst.close();
  });

  it('⑤ 跨组织：切到第 2 组织后停第 1 组织的物料 → 404，列表互不可见', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');
    const mat = await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-O1', '一组的料'));
    const materialId = (mat.json as { materialId: string }).materialId;

    const org = await call(inst.base, 'POST', '/api/v1/orgs', admin, {
      orgCode: 'SZFAC1', orgName: '苏州工厂', timezone: 'Asia/Shanghai', defaultCalendarId: 'CAL-STD',
    });
    expect(org.status).toBe(200);
    const orgId = (org.json as { organizationId: string }).organizationId;
    const switched = await call(inst.base, 'POST', '/api/v1/session/org', admin, { orgId });
    expect(switched.status).toBe(200);

    // 第 2 组织的列表里看不到第 1 组织的物料
    const list2 = await call(inst.base, 'GET', '/api/v1/master/materials', admin);
    expect(itemsOf(list2).map((m) => m.code)).not.toContain('MAT-O1');
    // 停第 1 组织的物料 → 404（组织范围写进 WHERE，不跨组织停）
    const removed = await call(inst.base, 'DELETE', `/api/v1/master/materials/${materialId}`, admin);
    expect(removed.status).toBe(404);
    expect(codeOf(removed)).toBe('NOT_FOUND');
    // 第 1 组织的物料没被越权停掉：直查库它仍是 enabled（此刻会话在第 2 组织，列表接口查不到它）
    const untouched = inst.database.all<{ status: string }>(
      'SELECT status FROM material WHERE material_id = ?',
      [materialId],
    );
    expect(untouched[0]?.status).toBe('enabled');
    await inst.close();
  });

  it('⑥ 反向探针：未注册路径 404；请求体塞 orgId 不能改归属；在途批次缺日期 400', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');
    const mat = await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-PRB', '探针件'));
    const materialId = (mat.json as { materialId: string }).materialId;

    // 库存快照行不在本轮写通道内（PRD 09 快照不可修改）→ 没有端点
    const snapshot = await call(inst.base, 'POST', '/api/v1/supply/inventory-snapshot-lines', admin, {
      snapshotNo: 'SNAP-1', materialId, qty: 1,
    });
    expect(snapshot.status).toBe(404);

    // 请求体塞 orgId / organizationId 一律被忽略（组织只从会话来）
    const batch = await call(inst.base, 'POST', '/api/v1/supply/batches', admin, {
      materialId, batchNo: 'SB-PRB', supplyType: 'on-hand', qty: 4, organizationId: 'ORG-OTHER',
    });
    expect(batch.status).toBe(200);
    expect(batch.json).toMatchObject({ organizationId: SAMPLE_ORG_ID, isSample: false });

    // 在途批次缺预计到货日期 → 400 且指名字段（PRD 5.7.4 批次追溯）
    const transit = await call(inst.base, 'POST', '/api/v1/supply/batches', admin, {
      materialId, batchNo: 'SB-PRB2', supplyType: 'purchase-in-transit', qty: 4, sourceDocNo: 'PO-1',
    });
    expect(transit.status).toBe(400);
    expect(fieldOf(transit)).toBe('expectedDate');

    // 自创供应类型 → 400（词表里没有 purchase-order）
    const invented = await call(inst.base, 'POST', '/api/v1/supply/batches', admin, {
      materialId, batchNo: 'SB-PRB3', supplyType: 'purchase-order', qty: 4,
    });
    expect(invented.status).toBe(400);
    await inst.close();
  });

  /**
   * ⑧ 其余 **9 条**停用端点逐条走真实 HTTP + 真实 SQLite（docs/92 · 第 4 项收口补的覆盖面）。
   *
   * 为什么要有这一条：④ 只端到端走了 `materials` 与 `bom/versions` 两条，其余 9 条在交付测试里
   * 只有**假件**覆盖（`packages/server/test/m2BusinessWrites.test.ts`）—— 假件验的是接入层口径，
   * 验不到「表名 / 列名 / 实际受影响行数」这些**只有真库才会暴露**的错误。
   * 表名写错一个字母，语句照样「成功」执行、`changes = 0`，接入层于是把停用判成 404
   * （**静默失效比报错更难查** —— `base.ts` 的 `updateScoped` 注释里就记过这一回）。
   *
   * 每条钉三件事：
   *  ① `200` + `{ voided: true, id }`（名字说实话：不返回 `{ deleted: true }` 却把行留在库里）；
   *  ② **行还在库里**且停用标记落对 —— Track A（`supplier`）落既有状态位 `suspended`，
   *     Track B（其余 8 张）落迁移 0014 补的 `voided = 1`；
   *  ③ 重复停 → `404 NOT_FOUND`（与旧「重复删除 404、不谎报成功」同口径）。
   *
   * 计数与存在性一律**按主键过滤 / 直查库**，不断言全表条数：`runMigrations` 会落种子业务行。
   */
  it('⑧ 其余 9 条停用端点逐条走真库：停得掉、行还在、重复停 404', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');

    /** 建一条实体并取回主键（建不出来当场判红，不让后面的断言空转） */
    async function create(path: string, body: Record<string, unknown>, idKey: string): Promise<string> {
      const res = await call(inst.base, 'POST', path, admin, body);
      expect(res.status, `POST ${path} 建不出实体：${JSON.stringify(res.json)}`).toBe(200);
      const id = (res.json as Record<string, unknown>)[idKey];
      expect(typeof id === 'string' && id.length > 0, `POST ${path} 响应里没有 ${idKey}`).toBe(true);
      return id as string;
    }

    /** 逐条核一条停用端点：200 + `{voided:true,id}` → 行还在 + 标记落对 → 重复停 404 */
    async function voidOne(c: {
      path: string;
      id: string;
      table: string;
      idColumn: string;
      markColumn: string;
      markValue: string | number;
    }): Promise<void> {
      const url = c.path.replace('{id}', c.id);
      const first = await call(inst.base, 'DELETE', url, admin);
      expect(first.status, `停用 ${url} 应 200`).toBe(200);
      expect(first.json, `停用 ${url} 的响应体必须说实话`).toEqual({ voided: true, id: c.id });

      const rows = inst.database.all<Record<string, unknown>>(
        `SELECT * FROM "${c.table}" WHERE "${c.idColumn}" = ?`,
        [c.id],
      );
      expect(rows, `${c.table} 的行必须还在库里（停用 ≠ 物理删除）`).toHaveLength(1);
      expect(rows[0]![c.markColumn], `${c.table} 的停用标记必须落对`).toBe(c.markValue);

      const again = await call(inst.base, 'DELETE', url, admin);
      expect(again.status, `重复停用 ${url} 应 404（不谎报成功）`).toBe(404);
      expect(codeOf(again)).toBe('NOT_FOUND');
    }

    /*
      ── 先把 9 条端点各自要停的实体建出来 ──
      停用顺序有依赖：
       - 例外日要在日历停用之前停（日历停用会连带停例外日）；
       - 预测行要在预测批次停用之前停（item 6 · Q2 起批次停用会连带停无冲销行，
         否则后面的「预测行停用」端点会被前一步连带停掉而只剩 404，覆盖不到该端点）。
    */
    const mat = await create('/api/v1/master/materials', purchased('MAT-V8', '停用件'), 'materialId');
    const supplierId = await create('/api/v1/master/partners/suppliers', { code: 'SUP-V8', name: '停用供应商' }, 'supplierId');
    const customerId = await create('/api/v1/master/partners/customers', { code: 'CUS-V8', name: '停用客户' }, 'customerId');

    const parentId = await create('/api/v1/master/materials', purchased('MAT-V8P', 'BOM 父件'), 'materialId');
    const versionId = await create(
      '/api/v1/master/bom/versions',
      { parentMaterialId: parentId, versionNo: 'V8', effectiveFrom: '2026-01-01' },
      'versionId',
    );
    const bomLineId = await create('/api/v1/master/bom/lines', { versionId, childMaterialId: parentId, usage: 2 }, 'lineId');

    const calendarId = await create('/api/v1/master/calendar', { code: 'CAL-V8', name: '停用日历' }, 'calendarId');
    const exceptionId = await create(
      '/api/v1/master/calendar/exceptions',
      { calendarId, date: '2026-12-25', isWorkingDay: false, name: '停用的例外日' },
      'exceptionId',
    );

    const batchId = await create('/api/v1/demand/forecasts/batches', { batchNo: 'FB-V8', source: 'excel' }, 'batchId');
    const forecastLineId = await create(
      '/api/v1/demand/forecasts/lines',
      { batchId, materialId: mat, weekBucketStart: '2026-12-14', qty: 100 },
      'lineId',
    );
    const orderLineId = await create(
      '/api/v1/demand/orders/lines',
      { materialId: mat, customerId, qty: 10, orderNo: 'SO-V8', lineNo: 1, deliveryDate: '2026-12-31', orderDate: '2026-12-20' },
      'lineId',
    );
    const supplyBatchId = await create(
      '/api/v1/supply/batches',
      { materialId: mat, batchNo: 'SB-V8', supplyType: 'on-hand', qty: 7 },
      'batchId',
    );

    /* ── 例外日**先**停：日历一停就连带停它的例外日，先停日历会让这条端点判成 404（测不到东西） ── */
    await voidOne({
      path: '/api/v1/master/calendar/exceptions/{id}',
      id: exceptionId,
      table: 'calendar_exception',
      idColumn: 'exception_id',
      markColumn: 'voided',
      markValue: 1,
    });
    await voidOne({
      path: '/api/v1/master/calendar/{id}',
      id: calendarId,
      table: 'work_calendar',
      idColumn: 'calendar_id',
      markColumn: 'voided',
      markValue: 1,
    });

    for (const c of [
      // Track A：表里已有语义就是停用的状态列 → 落既有状态位，**不补 voided 列**
      {
        path: '/api/v1/master/partners/suppliers/{id}',
        id: supplierId,
        table: 'supplier',
        idColumn: 'supplier_id',
        markColumn: 'status',
        markValue: 'suspended',
      },
      // Track B：迁移 0014 补的 voided 列
      {
        path: '/api/v1/master/bom/lines/{id}',
        id: bomLineId,
        table: 'bom_line',
        idColumn: 'line_id',
        markColumn: 'voided',
        markValue: 1,
      },
      {
        path: '/api/v1/master/partners/customers/{id}',
        id: customerId,
        table: 'customer',
        idColumn: 'customer_id',
        markColumn: 'voided',
        markValue: 1,
      },
      {
        path: '/api/v1/demand/forecasts/lines/{id}',
        id: forecastLineId,
        table: 'forecast_line',
        idColumn: 'line_id',
        markColumn: 'voided',
        markValue: 1,
      },
      {
        path: '/api/v1/demand/forecasts/batches/{id}',
        id: batchId,
        table: 'forecast_batch',
        idColumn: 'batch_id',
        markColumn: 'voided',
        markValue: 1,
      },
      {
        path: '/api/v1/demand/orders/lines/{id}',
        id: orderLineId,
        table: 'sales_order_line',
        idColumn: 'line_id',
        markColumn: 'voided',
        markValue: 1,
      },
      {
        path: '/api/v1/supply/batches/{id}',
        id: supplyBatchId,
        table: 'supply_batch',
        idColumn: 'batch_id',
        markColumn: 'voided',
        markValue: 1,
      },
    ] as const) {
      await voidOne({ ...c, id: c.id as string });
    }

    /*
      覆盖面账：④ 端到端核过 `materials`（Track A，落 `status = 'disabled'`）与
      `bom/versions`（Track B，连带停行）两条，本条核其余 9 条 → **11 条停用端点全部有真库覆盖**。
      这个「9 + 2 = 11」不写成断言（写死数字只会随端点数变化而假红），
      而是由下面那条源码机检钉住：DELETE 端点条数与本文覆盖的条数必须对得上。
    */
    const deleteRoutes = readFileSync(
      resolve(import.meta.dirname, '../../../packages/server/src/routes/businessWrites.ts'),
      'utf8',
    ).match(/router\.add\('DELETE', '\/api\/v1\/[^']+'/g) ?? [];
    expect(deleteRoutes, '11 条停用端点必须全部在册（少一条说明端点被摘掉，多一条说明新端点没被本文件覆盖）').toHaveLength(11);
    await inst.close();
  });

  /**
   * doc 46 · O6a：停用**示例**父记录会连带停用其下真实子行 ⇒ fail-closed 拒绝。
   *
   * 走的是真实世界最容易踩的那条路：`POST /api/v1/master/bom/lines` 的写路径把 `isSample`
   * 恒写 `false`（本文件头注逐字写明），所以**往示例版本里加一行，天然就是「示例父 + 真实子」**。
   */
  it('⑨ 示例版本 / 示例日历含真实子行 → 停用 409 且零写；处理后照旧可停', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');

    // 种子里的示例 BOM 版本（不写死编号，按 isSample 找）
    const bom = await call(inst.base, 'GET', '/api/v1/master/bom?page=1&pageSize=500', admin);
    const versions = (bom.json as { versions: { items: Record<string, unknown>[] } }).versions.items;
    const sampleVersion = versions.find((v) => v.isSample === true);
    expect(sampleVersion, '演示库应有示例 BOM 版本可供本用例使用').toBeDefined();
    const versionId = String(sampleVersion!.versionId);

    // 往示例版本里加一行真实 BOM 行（子件取该组织内已存在的物料）
    const materials = await call(inst.base, 'GET', '/api/v1/master/materials?page=1&pageSize=50', admin);
    const childId = String((materials.json as { items: Record<string, unknown>[] }).items[0]!.materialId);
    const created = await call(inst.base, 'POST', '/api/v1/master/bom/lines', admin, {
      versionId,
      childMaterialId: childId,
      usage: 1,
    });
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    const newLineId = String((created.json as { lineId: string }).lineId);
    expect((created.json as { isSample: boolean }).isSample).toBe(false);

    // ── 拒绝 ──
    const denied = await call(inst.base, 'DELETE', `/api/v1/master/bom/versions/${versionId}`, admin);
    console.log('⑨ 停示例版本 ->', JSON.stringify({ status: denied.status, code: (denied.json as any)?.error?.code }));
    expect(denied.status).toBe(409);
    expect((denied.json as any).error.code).toBe('SAMPLE_DATA_CONFLICT');
    const message = String((denied.json as any).error.message);
    expect(message).toContain('真实录入的BOM 行');
    expect(message).toContain(versionId);
    expect(message).toContain('已拒绝');
    const details = (denied.json as any).error.details;
    expect(details.realChildTotal).toBeGreaterThanOrEqual(1);
    expect(details.blockers.map((b: { childTable: string }) => b.childTable)).toContain('bom_line');
    // **零写**：版本与真实行都还在读通道里（不是停完再回滚）
    const still = await call(inst.base, 'GET', '/api/v1/master/bom?page=1&pageSize=500', admin);
    const stillVersions = (still.json as { versions: { items: Record<string, unknown>[] } }).versions.items;
    expect(stillVersions.some((v) => v.versionId === versionId), '被拒后示例版本必须仍可查').toBe(true);
    expect(
      (still.json as { lines: { items: Record<string, unknown>[] } }).lines.items.some((l) => l.lineId === newLineId),
      '被拒后真实行必须仍有效',
    ).toBe(true);
    expect(
      inst.database.get<{ voided: number }>(`SELECT voided FROM bom_version WHERE version_id = ?`, [versionId])!.voided,
    ).toBe(0);

    // ── 处理后放行：先停掉那条真实行（用户自己清掉牵连），再停版本 ──
    const removed = await call(inst.base, 'DELETE', `/api/v1/master/bom/lines/${newLineId}`, admin);
    expect(removed.status).toBe(200);
    const okAgain = await call(inst.base, 'DELETE', `/api/v1/master/bom/versions/${versionId}`, admin);
    expect(okAgain.status, JSON.stringify(okAgain.json)).toBe(200);
    expect((okAgain.json as { voided: boolean }).voided).toBe(true);

    // ── 日历同形：示例日历 + 真实例外 → 停日历 409 ──
    const calendars = await call(inst.base, 'GET', '/api/v1/master/calendar?page=1&pageSize=500', admin);
    expect(calendars.status).toBe(200);
    const sampleCalendar = (calendars.json as { calendars: { items: Record<string, unknown>[] } }).calendars.items.find(
      (c) => c.isSample === true,
    );
    expect(sampleCalendar, '演示库应有示例工作日历').toBeDefined();
    const calendarId = String(sampleCalendar!.calendarId);
    const exception = await call(inst.base, 'POST', '/api/v1/master/calendar/exceptions', admin, {
      calendarId,
      date: '2026-11-14',
      isWorkingDay: false,
      name: '真实录入的调休',
    });
    expect(exception.status, JSON.stringify(exception.json)).toBe(200);
    const deniedCalendar = await call(inst.base, 'DELETE', `/api/v1/master/calendar/${calendarId}`, admin);
    console.log('⑨ 停示例日历 ->', JSON.stringify({ status: deniedCalendar.status, code: (deniedCalendar.json as any)?.error?.code }));
    expect(deniedCalendar.status).toBe(409);
    expect((deniedCalendar.json as any).error.details.blockers.map((b: { childTable: string }) => b.childTable)).toEqual([
      'calendar_exception',
    ]);
    expect(String((deniedCalendar.json as any).error.message)).toContain('真实录入的日历例外');
    expect(
      inst.database.get<{ voided: number }>(`SELECT voided FROM work_calendar WHERE calendar_id = ?`, [calendarId])!.voided,
    ).toBe(0);
    expect(
      inst.database
        .get<{ voided: number }>(`SELECT voided FROM calendar_exception WHERE exception_id = ?`, [
          String((exception.json as { exceptionId: string }).exceptionId),
        ])!
        .voided,
      '被拒后真实例外必须仍未停用',
    ).toBe(0);
    // ── 纯示例父不回归：把日历标成示例、底下没有真实例外 → 停用照旧放行 ──
    // （写路由恒把 `is_sample` 写成 false，所以「示例父」只能用 SQL 落库造，别以为 POST 能带出来）
    const pure = await call(inst.base, 'POST', '/api/v1/master/calendar', admin, {
      code: 'CAL-O6A-PURE',
      name: 'O6a 纯示例日历',
      defaultWorkingDays: [true, true, true, true, true, false, false],
    });
    expect(pure.status, JSON.stringify(pure.json)).toBe(200);
    const pureId = String((pure.json as { calendarId: string }).calendarId);
    expect((pure.json as { isSample: boolean }).isSample, '写路由造出来的行必是真实行').toBe(false);
    inst.database.run('UPDATE work_calendar SET is_sample = 1 WHERE calendar_id = ?', [pureId]);
    const pureVoid = await call(inst.base, 'DELETE', `/api/v1/master/calendar/${pureId}`, admin);
    expect(pureVoid.status, JSON.stringify(pureVoid.json)).toBe(200);
    await inst.close();
  });

  it('⑨b 反向探针：真实父记录不受牵连、已停用的真实子行不再构成牵连', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');
    const parent = await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-O6A-P', 'O6a 真实父件'));
    expect(parent.status, JSON.stringify(parent.json)).toBe(200);
    const parentId = String((parent.json as { materialId: string }).materialId);
    const child = await call(inst.base, 'POST', '/api/v1/master/materials', admin, purchased('MAT-O6A-C', 'O6a 真实子件'));
    expect(child.status, JSON.stringify(child.json)).toBe(200);
    const childId = String((child.json as { materialId: string }).materialId);
    const makeVersion = async (versionNo: string): Promise<string> => {
      const created = await call(inst.base, 'POST', '/api/v1/master/bom/versions', admin, {
        parentMaterialId: parentId,
        versionNo,
        effectiveFrom: '2026-01-01',
      });
      expect(created.status, JSON.stringify(created.json)).toBe(200);
      return String((created.json as { versionId: string }).versionId);
    };
    const makeLine = async (versionId: string): Promise<string> => {
      const created = await call(inst.base, 'POST', '/api/v1/master/bom/lines', admin, {
        versionId,
        childMaterialId: childId,
        usage: 1,
      });
      expect(created.status, JSON.stringify(created.json)).toBe(200);
      return String((created.json as { lineId: string }).lineId);
    };

    // 形状 1：**真实父 + 真实子** = 正常业务，停用照旧放行（本批不是把停用端点关死）
    const realVersion = await makeVersion('O6A-REAL');
    const realLine = await makeLine(realVersion);
    const voidReal = await call(inst.base, 'DELETE', `/api/v1/master/bom/versions/${realVersion}`, admin);
    expect(voidReal.status, JSON.stringify(voidReal.json)).toBe(200);
    expect((voidReal.json as { voided: boolean }).voided).toBe(true);
    // 真实父底下连带停行是**既有正常业务**（本批只给示例父加拒绝），钉住它没被顺手改掉
    expect(
      inst.database
        .get<{ voided: number }>(`SELECT voided FROM bom_line WHERE line_id = ?`, [realLine])!
        .voided,
      '真实 BOM 版本停用仍连带停其行',
    ).toBe(1);

    // 形状 2：**示例父 + 真实子** → 409；把那条真实子行停用（牵连已不存在）后 → 放行
    const sampleVersion = await makeVersion('O6A-SAMPLE');
    inst.database.run('UPDATE bom_version SET is_sample = 1 WHERE version_id = ?', [sampleVersion]);
    const sampleLine = await makeLine(sampleVersion);
    const denied = await call(inst.base, 'DELETE', `/api/v1/master/bom/versions/${sampleVersion}`, admin);
    expect(denied.status).toBe(409);
    expect((denied.json as any).error.code).toBe('SAMPLE_DATA_CONFLICT');
    expect(String((denied.json as any).error.message)).toContain('1 行真实录入的BOM 行');
    const released = await call(inst.base, 'DELETE', `/api/v1/master/bom/lines/${sampleLine}`, admin);
    expect(released.status, JSON.stringify(released.json)).toBe(200);
    const voidSample = await call(inst.base, 'DELETE', `/api/v1/master/bom/versions/${sampleVersion}`, admin);
    expect(voidSample.status, JSON.stringify(voidSample.json)).toBe(200);
    /**
     * 反空转：守卫里 `realChildrenOf` 若漏掉 `voided !== true` 这一支，上面第二步就会一直 409
     * ——「已停用的行没有可被连带停用的东西」正是该过滤存在的理由，这里钉住它。
     */
    expect(
      inst.database.get<{ voided: number }>(`SELECT voided FROM bom_version WHERE version_id = ?`, [sampleVersion])!
        .voided,
    ).toBe(1);
    await inst.close();
  });

  /**
   * doc 46 · O6a：清除示例数据的 **HTTP 口径**（app 层拒绝 → 路由 409，预览先显拒绝）。
   * 界面在 MRP-02 的确认框里读的是同一份 `blockReason`，故这里只需证明服务端不说两套话。
   */
  it('⑨c purge-preview 显拒绝 → purge 409 且库内零写', async () => {
    const inst = await startInstance();
    const admin = await login(inst.base, 'admin');
    const bom = await call(inst.base, 'GET', '/api/v1/master/bom?page=1&pageSize=500', admin);
    const sampleVersion = (bom.json as { versions: { items: Record<string, unknown>[] } }).versions.items.find(
      (v) => v.isSample === true,
    );
    expect(sampleVersion).toBeDefined();
    const versionId = String(sampleVersion!.versionId);
    const materials = await call(inst.base, 'GET', '/api/v1/master/materials?page=1&pageSize=500', admin);
    const childId = String((materials.json as { items: Record<string, unknown>[] }).items[0]!.materialId);

    // 未造混合形状前：预览不拒绝（否则本用例是在测空库）
    const before = await call(inst.base, 'GET', '/api/v1/setup/sample-data/purge-preview', admin);
    expect(before.status).toBe(200);
    expect((before.json as { blocked: boolean }).blocked, String((before.json as { blockReason?: string }).blockReason ?? '')).toBe(false);

    const line = await call(inst.base, 'POST', '/api/v1/master/bom/lines', admin, {
      versionId,
      childMaterialId: childId,
      usage: 1,
    });
    expect(line.status, JSON.stringify(line.json)).toBe(200);

    // 预览就回传拒绝项（不等点确认才报错）
    const preview = await call(inst.base, 'GET', '/api/v1/setup/sample-data/purge-preview', admin);
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ blocked: true });
    const previewBlockers = (preview.json as { blockers: { childTable: string; parentId: string }[] }).blockers;
    expect(previewBlockers.some((b) => b.childTable === 'bom_line' && b.parentId === versionId)).toBe(true);
    expect(String((preview.json as { blockReason: string }).blockReason)).toContain('真实录入的BOM 行');
    expect(String((preview.json as { blockReason: string }).blockReason)).toContain('已拒绝');

    // 确认执行 → 409，且示例行与真实行都还在（零写）
    const purgeRecordBefore = inst.database
      .get<{ n: number }>(`SELECT COUNT(*) AS n FROM purge_record`)!
      .n;
    const sampleLine = await call(inst.base, 'POST', '/api/v1/master/bom/lines', admin, {
      versionId,
      childMaterialId: String((materials.json as { items: Record<string, unknown>[] }).items[1]!.materialId),
      usage: 2,
    });
    expect(sampleLine.status, JSON.stringify(sampleLine.json)).toBe(200);
    inst.database.run('UPDATE bom_line SET is_sample = 1 WHERE line_id = ?', [
      String((sampleLine.json as { lineId: string }).lineId),
    ]);
    const denied = await call(inst.base, 'POST', '/api/v1/setup/sample-data:purge', admin, {});
    console.log('⑨c purge ->', JSON.stringify({ status: denied.status, code: (denied.json as any)?.error?.code }));
    expect(denied.status).toBe(409);
    expect(codeOf(denied)).toBe('SAMPLE_DATA_CONFLICT');
    expect(
      inst.database
        .get<{ n: number }>(`SELECT COUNT(*) AS n FROM bom_line WHERE is_sample = 1 AND voided = 0`)!
        .n,
      '被拒后示例行必须一条没删',
    ).toBeGreaterThan(0);
    expect(
      inst.database.get<{ n: number }>(`SELECT COUNT(*) AS n FROM purge_record`)!.n,
      '被拒后不留清除台账',
    ).toBe(purgeRecordBefore);
    await inst.close();
  });
});

/** 机检：写端点确实接进了 `buildRouter`（不是只在单测里挂着） */
describe('docs/91 · M2 · A-15 装配机检', { timeout: 20_000 }, () => {
  it('`routes/index.ts` 调用 registerBusinessWrites，且 9 条前缀权限规则在册', () => {
    const repo = resolve(import.meta.dirname, '../../..');
    const indexSrc = readFileSync(join(repo, 'packages/server/src/routes/index.ts'), 'utf8');
    expect(indexSrc).toContain('registerBusinessWrites(router, {');
    const guardSrc = readFileSync(join(repo, 'apps/personal/server/guardRules.ts'), 'utf8');
    for (const area of ['master', 'demand', 'supply']) {
      for (const method of ['POST', 'PUT', 'DELETE']) {
        expect(
          guardSrc,
          `缺少 { path: '/api/v1/${area}/*', method: '${method}' } 规则`,
        ).toContain(`{ path: '/api/v1/${area}/*', method: '${method}',`);
      }
    }
  });
});


/* ───────────── 批30 · B-05：单行读取契约（先写失败基线；路由缺位时 GET 404） ───────────── */
describe('批30 · B-05 · 单行读取契约 GET /api/v1/demand/orders/lines/{lineId}', () => {
  it('存在行按组织回读（编辑回填契约）；不存在行 404', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'admin');
      const post = async (path: string, body: Record<string, unknown>, idKey: string): Promise<string> => {
        const res = await call(inst.base, 'POST', path, token, body);
        expect(res.status, `POST ${path} 建不出实体：${JSON.stringify(res.json)}`).toBe(200);
        const id = (res.json as Record<string, unknown>)[idKey];
        expect(typeof id === 'string' && id.length > 0, `POST ${path} 响应里没有 ${idKey}`).toBe(true);
        return id as string;
      };
      const mat = await post('/api/v1/master/materials', {
        code: 'MAT-B05', name: '单行读取物料', materialType: 'purchased', acquisition: 'purchase',
        baseUnit: 'PC', safetyStock: 0, minOrderQty: 0, packMultiple: 0, fixedLot: 0,
      }, 'materialId');
      const customerId = await post('/api/v1/master/partners/customers', { code: 'CUS-B05', name: '单行读取客户' }, 'customerId');
      const lineId = await post('/api/v1/demand/orders/lines', {
        materialId: mat, customerId, qty: 10, orderNo: 'SO-B05', lineNo: 1,
        deliveryDate: '2026-12-31', orderDate: '2026-12-20',
      }, 'lineId');

      const read = await call(inst.base, 'GET', `/api/v1/demand/orders/lines/${lineId}`, token);
      expect(read.status, JSON.stringify(read.json)).toBe(200);
      expect(read.json?.lineId).toBe(lineId);
      expect(read.json?.orderNo).toBe('SO-B05');
      expect(read.json?.qty).toBe(10);
      expect(read.json?.status).toBe('draft');

      const missing = await call(inst.base, 'GET', '/api/v1/demand/orders/lines/SOL-NOPE', token);
      expect(missing.status).toBe(404);
    } finally {
      await inst.close();
    }
  });
});

/* ───────────── 批31 · P1-6：销售单头一致性（先写失败基线） ───────────── */
describe('批31 · P1-6 销售单头一致性', () => {
  it('① 同号异行可录（同客户）；② 同号不同客户拒绝；③ 完全重复行拒绝；④ 作废行占号保留（不复用）', async () => {
    const inst = await startInstance();
    try {
      const token = await login(inst.base, 'admin');
      const post = async (path: string, body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> | null }> =>
        call(inst.base, 'POST', path, token, body);
      const mat = await (async () => {
        const res = await post('/api/v1/master/materials', {
          code: 'MAT-P16', name: '单头一致性物料', materialType: 'purchased', acquisition: 'purchase',
          baseUnit: 'PC', safetyStock: 0, minOrderQty: 0, packMultiple: 0, fixedLot: 0,
        });
        return String(res.json?.materialId ?? '');
      })();
      const cusA = String((await post('/api/v1/master/partners/customers', { code: 'CUS-P16A', name: '客户甲' })).json?.customerId ?? '');
      const cusB = String((await post('/api/v1/master/partners/customers', { code: 'CUS-P16B', name: '客户乙' })).json?.customerId ?? '');
      expect(mat).not.toBe('');
      expect(cusA).not.toBe('');
      expect(cusB).not.toBe('');

      const line = (lineNo: number, customerId: string) => post('/api/v1/demand/orders/lines', {
        materialId: mat, customerId, qty: 5, orderNo: 'SO-P16', lineNo,
        deliveryDate: '2026-12-31', orderDate: '2026-12-20',
      });

      // ① 同号异行可录（同客户、lineNo 不同）
      const first = await line(1, cusA);
      expect(first.status, JSON.stringify(first.json)).toBe(200);
      const second = await line(2, cusA);
      expect(second.status, JSON.stringify(second.json)).toBe(200);

      // ② 同号不同客户拒绝
      const diffCustomer = await line(3, cusB);
      expect([400, 409]).toContain(diffCustomer.status);

      // ③ 完全重复行拒绝（同号同行同物料——结构化拒绝，不是裸 500）
      const dup = await post('/api/v1/demand/orders/lines', {
        materialId: mat, customerId: cusA, qty: 5, orderNo: 'SO-P16', lineNo: 1,
        deliveryDate: '2026-12-31', orderDate: '2026-12-20',
      });
      expect([400, 409]).toContain(dup.status);

      // ④ 作废行占号保留：作废 line 1 后同号同行重录被拒（不复用作废号）
      const lineId1 = String(first.json?.lineId ?? '');
      const voided = await call(inst.base, 'DELETE', `/api/v1/demand/orders/lines/${lineId1}`, token);
      expect(voided.status, voided.json ? JSON.stringify(voided.json) : '').toBe(200);
      const reuse = await line(1, cusA);
      expect([400, 409]).toContain(reuse.status);
    } finally {
      await inst.close();
    }
  });
});
