/**
 * 个人版「清除示例数据」的**范围口径**（docs/92 · D-1 地雷修复批 / doc 38 §4）。
 *
 * ## 为什么单独成模块
 *
 * 这两段逻辑原先写死在 `apps/personal/server/main.ts` 里，与 `@mrp/data/purge` 的权威实现
 * **各抄一份谓词**：接入层那份统一按 `organization_id = ? AND is_sample = 1` 删，
 * 而 `bom_line` 与 `calendar_exception` 两张表**没有 `organization_id` 列**
 * （实读 schema + 实测：`no such column: organization_id`）。
 * 后果不是「少删两行」，而是**预览与清除两个入口一进就抛错、事务整体回滚**——
 * 演示机的「清除示例数据」按钮实际不可用，而当时没有任何用例走到这条路径。
 *
 * ## 修法（最小正确，不是把谓词删掉）
 *
 * 谓词唯一一份在 `@mrp/data/purge` 的 `sampleScopeFor()`：
 * 有 `organization_id` 的表按列判，缺列的两张子表**经父表 join 收口**
 * （BOM 行归 `bom_version`、日历例外归 `work_calendar`）。
 * ⚠️ 不能改成「不带组织条件按 `is_sample` 删」——那会跨组织清数据，
 * 是把越权缺陷伪装成修复；本模块与 `purgeSampleScope.test.ts` 一起把这条钉住。
 *
 * 事务边界沿用改造前：`BEGIN IMMEDIATE` → 逐表删除 → `onBeforeCommit`（写 `purge_record` 与审计）
 * → `COMMIT`，任一步失败整体回滚（docs/97 · M3 · A-11：不留「删了却没留痕」）。
 */
import {
  assertNoSampleConflict,
  PURGE_WORDING,
  sampleConflictSummary,
  type SampleChildBlocker,
} from '@mrp/core';
import {
  APPEND_ONLY_PURGE_TABLES,
  SAMPLE_MASTER_PURGE_TABLES,
  sampleDeletionBlockers,
  sampleScopeFor,
  type SqliteConnection,
} from '@mrp/data';

/** 运行域表：按「带示例标记的运算编号」删除（与主数据表两套范围，沿用改造前口径） */
const RUN_SCOPED_TABLES: readonly string[] = [
  'ai_suggestion_evidence',
  'ai_suggestion',
  'kitting_result',
  'issue',
  'explosion_path',
  'stage_event',
  'offset_detail',
];

export interface SamplePurgePreview {
  readonly previewCount: number;
  readonly tables: readonly { table: string; count: number }[];
  readonly relatedRunIds: readonly string[];
  /**
   * doc 46 · O6a（用户裁决 fail-closed）：示例父记录（BOM 版本 / 工作日历）底下
   * 挂着**真实录入的子行**时，本次清除会被整批拒绝——上一批只做到「真实子行不被删」，
   * 但父记录仍会被删，留下指向已删父记录的真实孤儿子行。宁可拒也不留悬空引用。
   */
  readonly blockers: readonly SampleChildBlocker[];
  readonly blocked: boolean;
  readonly blockReason: string;
}

function sampleRunIds(connection: SqliteConnection, orgId: string): string[] {
  return connection
    .all<{ run_id: string }>(
      'SELECT run_id FROM run_task WHERE organization_id = ? AND input_contains_sample_data = 1 ORDER BY run_id',
      [orgId],
    )
    .map((row: { run_id: string }) => row.run_id);
}

/** 清除预览：统计带示例标记的行（谓词来自唯一一份实现） */
export function previewSamplePurge(connection: SqliteConnection, orgId: string): SamplePurgePreview {
  const runIds = sampleRunIds(connection, orgId);
  const tables: { table: string; count: number }[] = [];
  let previewCount = 0;

  const countOr = (sql: string, params: readonly (string | number)[]): number => {
    try {
      return Number(connection.get<{ n: number }>(sql, params)?.n ?? 0);
    } catch (error) {
      // 不静默吞：范围口径错了必须冒到调用方（本地雷原先就是「崩在运行时、无人知道」）
      throw new Error(`清除预览失败（表范围口径问题）：${(error as Error).message}`);
    }
  };

  for (const table of RUN_SCOPED_TABLES) {
    if (runIds.length === 0) continue;
    const placeholders = runIds.map(() => '?').join(', ');
    const count = countOr(`SELECT COUNT(*) AS n FROM ${table} WHERE run_id IN (${placeholders})`, runIds);
    if (count > 0) {
      tables.push({ table, count });
      previewCount += count;
    }
  }
  if (runIds.length > 0) {
    const placeholders = runIds.map(() => '?').join(', ');
    const planSources = countOr(
      `SELECT COUNT(*) AS n FROM plan_source WHERE plan_id IN (SELECT plan_id FROM plan_order WHERE run_id IN (${placeholders}))`,
      runIds,
    );
    for (const [table, count] of [
      ['plan_source', planSources],
      ['plan_order', countOr(`SELECT COUNT(*) AS n FROM plan_order WHERE run_id IN (${placeholders})`, runIds)],
      ['run_task', countOr(`SELECT COUNT(*) AS n FROM run_task WHERE run_id IN (${placeholders})`, runIds)],
    ] as [string, number][]) {
      if (count > 0) {
        tables.push({ table, count });
        previewCount += count;
      }
    }
  }

  for (const table of SAMPLE_MASTER_PURGE_TABLES) {
    const { where, params } = sampleScopeFor(table, orgId);
    const count = countOr(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params);
    if (count > 0) {
      tables.push({ table, count });
      previewCount += count;
    }
  }

  // 只读统计拒绝项（与数据层共用同一份谓词来源，不另写一份 SQL 口径）
  const blockers = sampleDeletionBlockers(connection, orgId);
  return {
    previewCount,
    tables,
    relatedRunIds: runIds,
    blockers,
    blocked: blockers.length > 0,
    blockReason: blockers.length === 0 ? '' : sampleConflictSummary(blockers, PURGE_WORDING),
  };
}


/**
 * 清除：按下游到上游顺序删除带示例标记的行；真实数据保留。
 * `onBeforeCommit` 在删除完成后、`COMMIT` 前执行（写 `purge_record` 与审计），
 * 任一步失败连同删除一并回滚。
 */
export function purgeSampleMasterData(
  connection: SqliteConnection,
  orgId: string,
  onBeforeCommit?: (deletedCount: number, preview: SamplePurgePreview) => void,
): number {
  const preview = previewSamplePurge(connection, orgId);
  const runIds = preview.relatedRunIds;
  let deleted = 0;

  /**
   * fail-closed 闸门必须在开事务之前：拒绝时**一条都不写**，
   * 而不是「删了一半再回滚」（回滚依赖调用方，闸门不依赖）。
   */
  assertNoSampleConflict(preview.blockers, PURGE_WORDING, { orgId });

  connection.exec('BEGIN IMMEDIATE');
  try {
    /** 追加保护表必须走归档通道（`kitting_result` / `explosion_path` / `offset_detail` …） */
    const remove = (table: string, sql: string, params: readonly (string | number)[]): number => {
      const run = () => connection.run(sql, params).changes;
      return APPEND_ONLY_PURGE_TABLES.includes(table) ? connection.withArchivePermit(table, run) : run();
    };

    for (const runId of runIds) {
      for (const table of RUN_SCOPED_TABLES) {
        deleted += remove(table, `DELETE FROM ${table} WHERE run_id = ?`, [runId]);
      }
      deleted += remove(
        'plan_source',
        'DELETE FROM plan_source WHERE plan_id IN (SELECT plan_id FROM plan_order WHERE run_id = ?)',
        [runId],
      );
      deleted += remove('plan_order', 'DELETE FROM plan_order WHERE run_id = ?', [runId]);
      deleted += remove('run_task', 'DELETE FROM run_task WHERE run_id = ?', [runId]);
    }
    for (const table of SAMPLE_MASTER_PURGE_TABLES) {
      const { where, params } = sampleScopeFor(table, orgId);
      deleted += remove(table, `DELETE FROM ${table} WHERE ${where}`, params);
    }
    onBeforeCommit?.(deleted, preview);
    connection.exec('COMMIT');
  } catch (error) {
    connection.exec('ROLLBACK');
    throw error;
  }
  return deleted;
}
