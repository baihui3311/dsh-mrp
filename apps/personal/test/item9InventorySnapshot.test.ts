/**
 * item 9 联调 · 第 2 项：`GET /api/v1/supply/inventory` 纯增量补快照号 / 快照日期（真实 SQLite + 真实路由）。
 *
 * 口径（docs/102）：
 *  - 现存批次表 `supply_batch` 没有 snapshot_no 外键；`snapshot_header` 才有本组织真实快照号 / 日期；
 *    最小正确口径 = 取本组织**最新快照头**（snapshot_date DESC，同日 snapshot_no DESC），
 *    顶层与每条现存批次行都带 `snapshotNo` / `snapshotDate`；无快照头时均为 null（界面诚实「—」）。
 *  - **纯增量**：既有 `inTransit` / `onHandBatches` 条数、字段、数值与结构一字不改。
 */
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  createBusinessRepositories,
  runMigrations,
  SAMPLE_ORG_ID,
  seedSampleData,
  SqliteConnection,
} from '@mrp/data';
import { buildRouter, type ServerDeps } from '@mrp/server';
import { createAdapters, createIdGenerator } from '../../personal/server/adapters';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const FIXED_NOW = '2026-12-16T02:00:00.000Z';

function open(): { connection: SqliteConnection; repos: ReturnType<typeof createBusinessRepositories> } {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-item9-inventory-'));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  return { connection, repos: createBusinessRepositories(connection) };
}

function buildTestRouter(connection: SqliteConnection, repos: ReturnType<typeof createBusinessRepositories>) {
  const adapted = createAdapters(repos, connection);
  const router = buildRouter({
    ...adapted,
    ids: createIdGenerator(),
    clock: { now: () => new Date(FIXED_NOW) },
    orgTimeZone: 'Asia/Shanghai',
    hasher: { sha256Hex: (input: string) => createHash('sha256').update(input).digest('hex') },
    accounts: {} as never,
    sampleData: {} as never,
    licenseStatus: async () => ({}),
  } as unknown as ServerDeps);
  return router;
}

async function callInventory(
  router: ReturnType<typeof buildRouter>,
  orgId: string,
  query = 'page=1&pageSize=200',
): Promise<{
  snapshotNo: string | null;
  snapshotDate: string | null;
  inTransit: { items: { materialId: string; qty: number; expectedDate: string | null }[]; total: number };
  onHandBatches: { items: (Record<string, unknown> & { snapshotNo: string | null; snapshotDate: string | null })[]; total: number };
}> {
  const matched = router.match('GET', '/api/v1/supply/inventory');
  if (!matched) throw new Error('未注册 GET /api/v1/supply/inventory');
  return (await matched.handler({
    method: 'GET',
    path: '/api/v1/supply/inventory',
    query: new URLSearchParams(query),
    params: matched.params,
    headers: {},
    body: undefined,
    orgId,
    operator: 'tester',
    user: { account: 'tester', role: 'planner' },
    idempotencyKey: null,
  } as never)) as never;
}

describe('item 9 · GET /api/v1/supply/inventory 快照号 / 快照日期（最新快照头映射）', () => {
  it('示例组织：返回最新快照头 4c9f6d3… / 2026-12-04；现存批次行附加同值；既有字段/条数/数值不变', async () => {
    const { connection, repos } = open();
    try {
      const router = buildTestRouter(connection, repos);
      const body = await callInventory(router, SAMPLE_ORG_ID);

      // 数据层真实来源：snapshot_header 4 条，最新 = 2026-12-04
      const headers = repos.snapshotHeader.listByOrg(SAMPLE_ORG_ID);
      expect(headers).toHaveLength(4);
      const latest = [...headers].sort(
        (a, b) => b.snapshotDate.localeCompare(a.snapshotDate) || b.snapshotNo.localeCompare(a.snapshotNo),
      )[0]!;
      expect(latest.snapshotDate).toBe('2026-12-04');
      expect(body.snapshotNo).toBe(latest.snapshotNo);
      expect(body.snapshotDate).toBe('2026-12-04');

      // 现存批次 3 条（SB-6/7/8）都带真实快照头；无 null
      expect(body.onHandBatches.items).toHaveLength(3);
      for (const row of body.onHandBatches.items) {
        expect(row.snapshotNo).toBe(latest.snapshotNo);
        expect(row.snapshotDate).toBe('2026-12-04');
      }

      // 纯增量：去掉新增字段后与数据层现存批次逐字段一致（条数/数值/结构未改）
      const originalOnHand = repos.supplyBatch
        .listByOrg(SAMPLE_ORG_ID)
        .filter((b) => b.supplyType === 'on-hand')
        .map((b) => ({ ...b }));
      const stripped = body.onHandBatches.items.map((row) => {
        const { snapshotNo: _s, snapshotDate: _d, ...rest } = row;
        return rest;
      });
      expect(stripped).toEqual(originalOnHand);

      // 既有在途返回也不改（4 条，只多顶层 snapshot 字段，不改 inTransit 结构）
      expect(body.inTransit.items).toHaveLength(4);
      expect(body.inTransit.items.map((t) => [t.materialId, t.qty, t.expectedDate])).toEqual(
        repos.inTransitLedger.listByOrg(SAMPLE_ORG_ID).map((r) => [r.materialId, r.inTransitQty, r.expectedArrivalDate]),
      );
    } finally {
      connection.close();
    }
  });

  it('无快照头的组织：snapshotNo / snapshotDate 为 null（顶层与行），界面据此显示「—」，不造假', async () => {
    const { connection, repos } = open();
    try {
      const orgId = 'ORG-NO-SNAP';
      repos.supplyBatch.save({
        batchId: 'SB-NOSNAP',
        organizationId: orgId,
        materialId: 'M-1',
        batchNo: 'OH-NOSNAP',
        supplyType: 'on-hand',
        qty: 12,
        expectedDate: null,
        sourceDocNo: null,
        isSample: false,
      });
      const router = buildTestRouter(connection, repos);
      const body = await callInventory(router, orgId);
      expect(body.snapshotNo).toBeNull();
      expect(body.snapshotDate).toBeNull();
      expect(body.onHandBatches.items).toHaveLength(1);
      expect(body.onHandBatches.items[0]).toMatchObject({
        batchId: 'SB-NOSNAP',
        qty: 12,
        snapshotNo: null,
        snapshotDate: null,
      });
    } finally {
      connection.close();
    }
  });

  it('多快照头时取最新（按 snapshot_date DESC，同日按 snapshot_no DESC；与仓储返回顺序无关）', async () => {
    const { connection, repos } = open();
    try {
      const orgId = 'ORG-MULTI-SNAP';
      const append = (snapshotNo: string, snapshotDate: string) =>
        repos.snapshotHeader.append({
          snapshotNo,
          organizationId: orgId,
          snapshotDate,
          inputHash: 'h',
          createdAt: `${snapshotDate}T00:00:00.000Z`,
        });
      // 故意乱序插入：旧日期在后、同日两个取 snapshot_no 字典序更大者
      append('SNAP-OLD', '2026-11-30');
      append('SNAP-NEW-A', '2026-12-10');
      append('SNAP-NEW-B', '2026-12-10');
      repos.supplyBatch.save({
        batchId: 'SB-MULTI',
        organizationId: orgId,
        materialId: 'M-1',
        batchNo: 'OH-MULTI',
        supplyType: 'on-hand',
        qty: 5,
        expectedDate: null,
        sourceDocNo: null,
        isSample: false,
      });
      const router = buildTestRouter(connection, repos);
      const body = await callInventory(router, orgId);
      expect(body.snapshotNo).toBe('SNAP-NEW-B');
      expect(body.snapshotDate).toBe('2026-12-10');
      expect(body.onHandBatches.items[0]).toMatchObject({
        snapshotNo: 'SNAP-NEW-B',
        snapshotDate: '2026-12-10',
      });
    } finally {
      connection.close();
    }
  });

  it('源码机检：路由必须接入 snapshotRepo.listByOrg 并透出 snapshotNo/snapshotDate（抹掉即判红）', () => {
    // 该机检由独立反向探针在 evidence 中复跑；这里只做本地源码指纹断言
    const routesSrc = readFileSync(
      resolve(import.meta.dirname, '../../../packages/server/src/routes/index.ts'),
      'utf8',
    );
    const wired = (src: string): boolean =>
      src.includes('deps.snapshotRepo.listByOrg(ctx.orgId)') &&
      src.includes('snapshotNo: latestSnapshot?.snapshotNo ?? null') &&
      src.includes('snapshotDate: latestSnapshot?.snapshotDate ?? null');
    expect(wired(routesSrc)).toBe(true);
    const corrupted = routesSrc.replace('deps.snapshotRepo.listByOrg(ctx.orgId)', 'Promise.resolve([])');
    expect(corrupted).not.toBe(routesSrc);
    expect(wired(corrupted)).toBe(false);
  });
});
