/**
 * item 6 · Q2 数据层验收：预测批次停用连带停用未冲销行 + 只读预查询 + 事务回滚 + 迁移 0016。
 *
 * 真实 SQLite（临时库）直测数据层仓储（不经 HTTP），与
 * `apps/personal/test/item6MasterDataBackendHttp.test.ts` 的端到端验收互补：
 *  - 连带判定：活动行 `offset_qty = 0` 且无 `offset_detail` → 停用；有冲销记录（含部分冲销、
 *    `offset_qty = 0` 但有明细）→ 保留；只处理当前组织 / 该批次 / 活动行；
 *  - `voidImpact()` 与 `void()` 返回计数一致；
 *  - 数据层无外层事务时自带事务：中途失败批次头与连带行整体回滚；
 *  - 迁移 0016：双方言出「删旧全量唯一索引 + 建仅活动行过滤唯一索引」语句，库里索引已切换。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUSINESS_MIGRATIONS,
  CALENDAR_EXCEPTION_ACTIVE_UNIQUE_INDEX,
  CALENDAR_EXCEPTION_LEGACY_UNIQUE_INDEX,
  SqliteConnection,
  calendarExceptionActiveUniqueStatements,
  createBusinessRepositories,
  dialectOf,
  migration0016,
  renderMigrationStatements,
  runMigrations,
} from '../src/index';

function tempPath(name: string): string {
  return join(mkdtempSync(join(tmpdir(), 'mrp-item6-data-')), name);
}

function openBusiness(): SqliteConnection {
  const connection = SqliteConnection.open(tempPath('business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  return connection;
}

const ORG = 'ORG-DATA-Q2';
const OTHER_ORG = 'ORG-DATA-Q2-OTHER';
const NOW = '2026-12-16T00:00:00.000Z';

function seedOrg(connection: SqliteConnection, orgId: string): void {
  connection.run(
    `INSERT INTO organization (organization_id, org_code, org_name, timezone, default_calendar_id, status)
     VALUES (?, ?, ?, 'Asia/Shanghai', 'CAL-STD', 'enabled')`,
    [orgId, orgId, orgId],
  );
}

function saveBatch(connection: SqliteConnection, batchId: string, orgId: string): void {
  const repos = createBusinessRepositories(connection);
  repos.forecastBatch.save({
    batchId,
    orgId,
    batchNo: batchId,
    source: 'excel',
    sourceBatch: null,
    importedAt: NOW,
    operator: 'tester',
    isSample: false,
  });
}

function saveLine(
  connection: SqliteConnection,
  lineId: string,
  batchId: string,
  orgId: string,
  offsetQty = 0,
  qty = 100,
): void {
  const repos = createBusinessRepositories(connection);
  repos.forecastLine.save({
    lineId,
    batchId,
    orgId,
    materialId: 'MAT-DATA-Q2',
    weekBucketStart: '2026-12-21',
    qty,
    offsetQty,
    remainingQty: qty - offsetQty,
    isSample: false,
  });
}

function appendDetail(connection: SqliteConnection, lineId: string, qty: number, sequence: number): void {
  const repos = createBusinessRepositories(connection);
  repos.offsetDetail.append({
    detailId: `OD-${lineId}`,
    runId: 'RUN-DATA-Q2',
    orderLineId: 'SOL-DATA-Q2',
    forecastLineId: lineId,
    qty,
    sequence,
    offsetAt: NOW,
  });
}

describe('item 6 · Q2 预测批次停用连带口径（数据层真实 SQLite）', () => {
  it('无冲销行随批次停用；有 offset_detail 行（含部分冲销 / 0 冲量但有明细）保留；计数与预查询一致；读通道口径正确', () => {
    const connection = openBusiness();
    try {
      seedOrg(connection, ORG);
      seedOrg(connection, OTHER_ORG);
      saveBatch(connection, 'FB-Q2', ORG);
      saveLine(connection, 'FL-VOID', 'FB-Q2', ORG);
      saveLine(connection, 'FL-PARTIAL', 'FB-Q2', ORG, 40, 100);
      appendDetail(connection, 'FL-PARTIAL', 40, 1);
      // 边界：offset_qty=0 但有 offset_detail 记录 → 保留
      saveLine(connection, 'FL-DETAIL-ZERO', 'FB-Q2', ORG, 0, 100);
      appendDetail(connection, 'FL-DETAIL-ZERO', 10, 2);
      // 已停用的活动行不参与统计 / 不再计数
      saveLine(connection, 'FL-ALREADY-VOIDED', 'FB-Q2', ORG, 0, 100);
      connection.run(`UPDATE forecast_line SET voided = 1 WHERE line_id = 'FL-ALREADY-VOIDED'`);
      // 同批次的别组织行 / 别批次的行都不动
      saveLine(connection, 'FL-OTHER-ORG', 'FB-Q2', OTHER_ORG, 0, 50);
      saveBatch(connection, 'FB-OTHER', ORG);
      saveLine(connection, 'FL-OTHER-BATCH', 'FB-OTHER', ORG, 0, 60);

      const repos = createBusinessRepositories(connection);
      expect(repos.forecastBatch.voidImpact(ORG, 'FB-Q2')).toEqual({ willVoidCount: 1, retainCount: 2 });
      expect(repos.forecastBatch.voidImpact(OTHER_ORG, 'FB-Q2')).toBeNull();
      expect(repos.forecastBatch.voidImpact(ORG, 'FB-NOT-EXIST')).toBeNull();

      const outcome = repos.forecastBatch.void(ORG, 'FB-Q2');
      expect(outcome).toEqual({ batchVoided: 1, willVoidCount: 1, retainCount: 2 });

      const voidedOf = (lineId: string): number =>
        Number(
          (
            connection.get<{ voided: number }>('SELECT voided FROM forecast_line WHERE line_id = ?', [
              lineId,
            ]) as { voided: number }
          ).voided,
        );
      expect(voidedOf('FL-VOID')).toBe(1);
      expect(voidedOf('FL-PARTIAL')).toBe(0);
      expect(voidedOf('FL-DETAIL-ZERO')).toBe(0);
      expect(voidedOf('FL-ALREADY-VOIDED')).toBe(1);
      expect(voidedOf('FL-OTHER-ORG')).toBe(0);
      expect(voidedOf('FL-OTHER-BATCH')).toBe(0);
      // 行没有被物理删除；offset_qty / offset_detail 仍原样保留
      const rows = connection.all<{ line_id: string; offset_qty: number }>(
        `SELECT line_id, offset_qty FROM forecast_line WHERE batch_id = 'FB-Q2' ORDER BY line_id`,
      );
      expect(rows).toHaveLength(5);
      expect(rows.find((r) => r.line_id === 'FL-PARTIAL')?.offset_qty).toBe(40);
      expect(
        Number(
          (
            connection.get<{ n: number }>(
              `SELECT COUNT(*) AS n FROM offset_detail WHERE forecast_line_id IN ('FL-PARTIAL', 'FL-DETAIL-ZERO')`,
            ) as { n: number }
          ).n,
        ),
      ).toBe(2);

      // 读通道：停用批次与连带停用行不再返回；保留行仍返回（即使所属批次已停用）
      expect(repos.forecastBatch.listByOrg(ORG).map((b) => b.batchId)).toEqual(['FB-OTHER']);
      expect(repos.forecastLine.listByOrg(ORG).map((l) => l.lineId).sort()).toEqual([
        'FL-DETAIL-ZERO',
        'FL-OTHER-BATCH',
        'FL-PARTIAL',
      ]);
      // 重复停用 / 停用后预查询 → 0 / null
      expect(repos.forecastBatch.void(ORG, 'FB-Q2')).toEqual({
        batchVoided: 0,
        willVoidCount: 0,
        retainCount: 0,
      });
      expect(repos.forecastBatch.voidImpact(ORG, 'FB-Q2')).toBeNull();
    } finally {
      connection.close();
    }
  });

  it('数据层自带事务：中途失败时批次头与连带停用行整体回滚（后续重试成功）', () => {
    const connection = openBusiness();
    try {
      seedOrg(connection, ORG);
      saveBatch(connection, 'FB-TX', ORG);
      saveLine(connection, 'FL-TX-1', 'FB-TX', ORG);
      saveLine(connection, 'FL-TX-2', 'FB-TX', ORG);
      const repos = createBusinessRepositories(connection);

      // 注入：预测行停用 UPDATE 抛错（模拟连带步骤失败）
      connection.run(
        `CREATE TRIGGER fail_forecast_line_void BEFORE UPDATE ON forecast_line
         WHEN NEW.voided = 1
         BEGIN SELECT RAISE(ABORT, 'probe-forecast-line-void-fail'); END`,
      );
      expect(() => repos.forecastBatch.void(ORG, 'FB-TX')).toThrow(/probe-forecast-line-void-fail/);

      // 批次头已 UPDATE 过，但事务必须整体回滚 → 仍是活动态，连带行也未被停用
      const batch = connection.get<{ voided: number }>(
        `SELECT voided FROM forecast_batch WHERE batch_id = 'FB-TX'`,
      ) as { voided: number };
      expect(Number(batch.voided), '连带步骤失败后批次头必须回滚').toBe(0);
      const lineVoided = connection.all<{ voided: number }>(
        `SELECT voided FROM forecast_line WHERE batch_id = 'FB-TX' ORDER BY line_id`,
      );
      expect(lineVoided.map((r) => Number(r.voided))).toEqual([0, 0]);
      expect(repos.forecastBatch.voidImpact(ORG, 'FB-TX')).toEqual({ willVoidCount: 2, retainCount: 0 });

      // 移除注入后重试成功
      connection.run(`DROP TRIGGER fail_forecast_line_void`);
      expect(repos.forecastBatch.void(ORG, 'FB-TX')).toEqual({
        batchVoided: 1,
        willVoidCount: 2,
        retainCount: 0,
      });
      const lineVoidedAfter = connection.all<{ voided: number }>(
        `SELECT voided FROM forecast_line WHERE batch_id = 'FB-TX' ORDER BY line_id`,
      );
      expect(lineVoidedAfter.map((r) => Number(r.voided))).toEqual([1, 1]);
    } finally {
      connection.close();
    }
  });
});

describe('item 6 · Q4 迁移 0016：日历例外唯一约束改为仅活动行占位', () => {
  it('双方言都出「删旧全量唯一索引 + 建 voided=0 过滤唯一索引」两条语句', () => {
    for (const name of ['sqlite', 'mssql'] as const) {
      const statements = renderMigrationStatements(dialectOf(name), migration0016);
      expect(statements).toHaveLength(2);
      expect(statements[0]).toContain(CALENDAR_EXCEPTION_LEGACY_UNIQUE_INDEX);
      expect(statements[0]?.toLowerCase()).toContain('drop index');
      expect(statements[1]).toContain(CALENDAR_EXCEPTION_ACTIVE_UNIQUE_INDEX);
      expect(statements[1]?.toLowerCase()).toContain('unique index');
      expect(statements[1]).toContain('voided');
      expect(calendarExceptionActiveUniqueStatements(dialectOf(name)).every((sql) => sql.length > 0)).toBe(true);
    }
    expect(migration0016.version).toBe(16);
    expect(migration0016.target).toBe('business');
    expect(BUSINESS_MIGRATIONS.some((m) => m.version === 16)).toBe(true);
  });

  it('库内索引已切换：旧全量唯一索引不存在，新过滤唯一索引对活动行生效、放行 voided=1 行', () => {
    const connection = openBusiness();
    try {
      const indexes = connection.listIndexes();
      expect(indexes.find((i) => i.name === CALENDAR_EXCEPTION_LEGACY_UNIQUE_INDEX)).toBeUndefined();
      expect(indexes.find((i) => i.name === CALENDAR_EXCEPTION_ACTIVE_UNIQUE_INDEX)).toMatchObject({
        table: 'calendar_exception',
        unique: true,
        columns: ['calendar_id', 'exception_date'],
      });
      seedOrg(connection, ORG);
      connection.run(
        `INSERT INTO work_calendar (calendar_id, organization_id, calendar_code, calendar_name)
         VALUES ('CAL-M16', ?, 'CAL-M16', '迁移测试日历')`,
        [ORG],
      );
      const insert = (id: string, voided: number) =>
        connection.run(
          `INSERT INTO calendar_exception (exception_id, calendar_id, exception_date, is_working_day, exception_name, is_sample, voided)
           VALUES (?, 'CAL-M16', '2026-12-25', 0, '圣诞节', 0, ?)`,
          [id, voided],
        );
      // 停用行不占位：可先留下一条 voided=1，再建活动行
      insert('CE-OLD', 1);
      insert('CE-ACTIVE', 0);
      // 再插同日期活动行 → 数据库唯一约束拒绝
      expect(() => insert('CE-DUP', 0)).toThrow();
      // 再插同日期停用行（历史归档）→ 放行（只约束活动行）
      expect(() => insert('CE-OLD-2', 1)).not.toThrow();
    } finally {
      connection.close();
    }
  });
});
