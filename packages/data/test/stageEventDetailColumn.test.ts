/**
 * doc 40 顺带① —— 迁移 0023 `stage_event.detail`（阶段执行明细留痕）。
 *
 * 来源：doc 39 §7① 登记的盲点——期间批量回灌改成不动点迭代后，
 * 「本轮到底展开了几轮、第几轮定的量」只体现在计划行数量上，运算详情的阶段列表看不见。
 *
 * 钉住：
 *  ① 只增不改：0023 在链上、只发一条 ALTER、**可空**且不建表（业务表 43 张 = 0025 起，本迁移不增表）；
 *  ② 仓储「携带才写」：不带该字段的第二次写入**不得把既有留痕抹成 NULL**
 *     （阶段事件是 begin→end 两次写同一主键，与 0013 `voided` / 0022 `scheduling_basis` 同一坑位）；
 *  ③ 0023 之前落库的历史事件读回 `null`（界面标「未记录」，不回填推断值）；
 *  ④ 留痕文案唯一一份在 `periodFeedbackStageDetail()`，`off` 返回 `null` = 什么都不写
 *     （默认关闭路径的阶段事件与改造前逐值一致）；
 *  ⑤ 机检：`runMrp` 与 `replayRun` **两处都写**该留痕——只改一处就会「原运算有说明、重放没有」。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { periodFeedbackStageDetail } from '../../core/src/domain/engine/periodFeedback';
import {
  BUSINESS_MIGRATIONS,
  SqliteConnection,
  STAGE_EVENT_DETAIL_COLUMN,
  createBusinessRepositories,
  migration0023,
  renderMigrationStatements,
  runMigrations,
  seedSampleData,
  sqliteDialect,
  stageEventDetailStatements,
} from '../src/index';

const REPO = resolve(import.meta.dirname, '../../..');
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function openBusiness(): SqliteConnection {
  const dir = mkdtempSync(join(tmpdir(), 'mrp-a3-stage-'));
  dirs.push(dir);
  const connection = SqliteConnection.open(join(dir, 'business.db'));
  runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
  seedSampleData(connection);
  return connection;
}

describe('顺带① · 迁移 0023 与阶段留痕', () => {
  it('只发一条可空补列语句、不建表，且仍在链上', () => {
    const sqlite = stageEventDetailStatements(sqliteDialect);
    expect(sqlite).toEqual(['ALTER TABLE "stage_event" ADD COLUMN "detail" TEXT NULL']);
    expect(renderMigrationStatements(sqliteDialect, migration0023)).toEqual(sqlite);
    expect(sqlite[0]).not.toMatch(/CREATE TABLE/i);

    const versions = BUSINESS_MIGRATIONS.map((m) => m.version);
    // 只钉「在本批链上 + 严格递增 + 其后无空洞」，不钉「必须是最后一支」（同 0019 / 0021 的处置口径）
    expect(versions).toContain(23);
    expect(new Set(versions).size).toBe(versions.length);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(STAGE_EVENT_DETAIL_COLUMN).toBe('detail');

    const connection = openBusiness();
    expect(connection.listTables().length).toBe(43);
    connection.close();
  });

  it('往返：begin 不带留痕不写列；end 带留痕写入；第三次不带留痕不得抹掉既有留痕', () => {
    const connection = openBusiness();
    const repos = createBusinessRepositories(connection);
    const runId = String(connection.get<Record<string, unknown>>(`SELECT run_id FROM run_task LIMIT 1`)!.run_id);

    repos.stageEvent.save({
      eventId: 'EVT-A3-1',
      runId,
      stage: 'explode',
      startedAt: '2026-12-04T02:00:00.000Z',
      endedAt: null,
      result: 'running',
      errorCode: null,
    });
    expect(repos.stageEvent.listByRun(runId).find((e) => e.eventId === 'EVT-A3-1')?.detail).toBeNull();

    repos.stageEvent.save({
      eventId: 'EVT-A3-1',
      runId,
      stage: 'explode',
      startedAt: '2026-12-04T02:00:00.000Z',
      endedAt: '2026-12-04T02:00:03.000Z',
      result: 'succeeded',
      errorCode: null,
      detail: '期间批量（按周）子件回灌 2 轮收敛，1 项物料的父件量在回灌后被抬高。',
    });
    const written = repos.stageEvent.listByRun(runId).find((e) => e.eventId === 'EVT-A3-1')!.detail!;
    expect(written).toContain('回灌 2 轮收敛');

    // 第三次不带该字段（老代码路径）：既有留痕必须原样保留
    repos.stageEvent.save({
      eventId: 'EVT-A3-1',
      runId,
      stage: 'explode',
      startedAt: '2026-12-04T02:00:00.000Z',
      endedAt: '2026-12-04T02:00:05.000Z',
      result: 'succeeded',
      errorCode: null,
    });
    expect(repos.stageEvent.listByRun(runId).find((e) => e.eventId === 'EVT-A3-1')!.detail).toBe(written);
    connection.close();
  });

  it('0023 之前落库的历史事件读回 null（不伪造留痕）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mrp-a3-legacy-'));
    dirs.push(dir);
    const connection = SqliteConnection.open(join(dir, 'business.db'));
    runMigrations(connection, BUSINESS_MIGRATIONS.filter((m) => m.version < 23), { target: 'business' });
    seedSampleData(connection);
    const runId = String(connection.get<Record<string, unknown>>(`SELECT run_id FROM run_task LIMIT 1`)!.run_id);
    const before = createBusinessRepositories(connection).stageEvent.listByRun(runId);
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((event) => event.detail === undefined || event.detail === null)).toBe(true);

    // 升级补列后仍读回 null：历史行不回填一句推断出来的说明
    runMigrations(connection, BUSINESS_MIGRATIONS, { target: 'business' });
    const after = createBusinessRepositories(connection).stageEvent.listByRun(runId);
    expect(after.map((event) => event.eventId)).toEqual(before.map((event) => event.eventId));
    expect(after.every((event) => event.detail === null)).toBe(true);
    connection.close();
  });

  it('留痕文案唯一一份：off 不写、未收敛写「仅供参考」、收敛写轮次', () => {
    const feedback = { passes: 3, converged: true, adjustedMaterials: ['FG', 'SA'], unresolvedMaterials: [] };
    expect(periodFeedbackStageDetail('off', feedback)).toBeNull();
    expect(periodFeedbackStageDetail('week', feedback)).toBe(
      '期间批量（按周）子件回灌 3 轮收敛，2 项物料的父件量在回灌后被抬高。',
    );
    expect(
      periodFeedbackStageDetail('day', { passes: 6, converged: false, adjustedMaterials: [], unresolvedMaterials: ['FG'] }),
    ).toBe('期间批量（按日）子件回灌 6 轮未收敛（1 项建议量仍在变化），本轮结果仅供参考。');
  });

  it('机检：runMrp 与 replayRun 两处都写阶段留痕（原运算与重放同一口径）', () => {
    for (const file of [
      'packages/core/src/application/usecases/runMrp.ts',
      'packages/core/src/application/usecases/replayRun.ts',
    ]) {
      const src = readFileSync(join(REPO, file), 'utf8');
      expect(src, file).toContain('periodFeedbackStageDetail');
      expect(src, file).toContain('detail?: string');
    }
  });
});
