/**
 * 清除示例数据 —— PRD 5.1.10「示例数据清除」/ 10.2「先删下游后删上游，无孤儿行，真实数据保留」。
 *
 * 口径：
 * - 只删 `is_sample = 1` 的行，以及「输入含示例数据」的运算产出的全部结果
 *   （`run_task.input_contains_sample_data = 1` → 结果整体视为示例结果，PRD 8.2）。
 * - 快照类表（只追加）在归档许可下删除，避免触发只追加触发器。
 * - 删除前先出预览；预览条数与实际删除条数必须一致（PRD 10.2 验收）。
 * - 组织行**不删**：8.4.1 没有示例标记字段，组织是账套而不是示例数据。
 */
import {
  assertNoSampleConflict,
  PURGE_WORDING,
  sampleConflictSummary,
  type SampleChildBlocker,
} from '@mrp/core';
import type { SqliteConnection } from './connection';
import { LICENSE_TABLE_NAMES } from './migrations/0005_init_license';
import { q } from './repositories/base';

export interface PurgePreview {
  readonly orgId: string;
  /** 预览阶段统计（将删除条数） */
  readonly previewCount: number;
  readonly byTable: Readonly<Record<string, number>>;
  readonly relatedRunIds: readonly string[];
  /**
   * doc 46 · O6a：会被 fail-closed 挡下的父记录清单（空数组 = 可以清除）。
   * 预览就要说清楚，不能等用户点「确认清除」才拿到 409。
   */
  readonly blockers: readonly SampleChildBlocker[];
  readonly blocked: boolean;
  readonly blockReason: string;
}

export interface PurgeResult {
  readonly orgId: string;
  readonly previewCount: number;
  readonly deletedCount: number;
  readonly byTable: Readonly<Record<string, number>>;
  readonly relatedRunIds: readonly string[];
  readonly purgeId: string;
}

/** 下游 → 上游的删除顺序（PRD 10.2「无孤儿行」） */
interface PurgeStep {
  readonly table: string;
  readonly appendOnly: boolean;
  /** 以示例运算编号为范围 */
  readonly runScoped: boolean;
  /** 以 `is_sample = 1` 且属于本组织为范围 */
  readonly sampleScoped: boolean;
  readonly orgColumn: string | null;
}

const PURGE_STEPS: readonly PurgeStep[] = [
  { table: 'demand_pool_component', appendOnly: true, runScoped: true, sampleScoped: false, orgColumn: 'organization_id' },
  { table: 'explosion_path', appendOnly: true, runScoped: true, sampleScoped: false, orgColumn: null },
  { table: 'kitting_result', appendOnly: true, runScoped: true, sampleScoped: false, orgColumn: null },
  { table: 'plan_source', appendOnly: true, runScoped: false, sampleScoped: false, orgColumn: null },
  // docs/96 · M3：示例运算产出的 AI 建议与证据链随示例运算一并清理（无孤儿行）
  { table: 'ai_suggestion_evidence', appendOnly: false, runScoped: true, sampleScoped: false, orgColumn: null },
  { table: 'ai_suggestion', appendOnly: false, runScoped: true, sampleScoped: false, orgColumn: null },
  { table: 'issue', appendOnly: false, runScoped: true, sampleScoped: false, orgColumn: null },
  { table: 'offset_detail', appendOnly: true, runScoped: true, sampleScoped: false, orgColumn: null },
  { table: 'plan_order', appendOnly: false, runScoped: true, sampleScoped: false, orgColumn: null },
  { table: 'stage_event', appendOnly: false, runScoped: true, sampleScoped: false, orgColumn: null },
  { table: 'inventory_snapshot_line', appendOnly: true, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'snapshot_header', appendOnly: true, runScoped: false, sampleScoped: false, orgColumn: 'organization_id' },
  { table: 'run_task', appendOnly: false, runScoped: false, sampleScoped: false, orgColumn: 'organization_id' },
  { table: 'forecast_line', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'sales_order_line', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'forecast_batch', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'bom_line', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: null },
  { table: 'bom_version', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'supply_batch', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'in_transit_ledger', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'wip_ledger', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'calendar_exception', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: null },
  { table: 'work_calendar', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'material', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'supplier', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
  { table: 'customer', appendOnly: false, runScoped: false, sampleScoped: true, orgColumn: 'organization_id' },
];

function sampleRunIds(connection: SqliteConnection, orgId: string): string[] {
  return connection
    .all<{ run_id: string }>(
      `SELECT run_id FROM run_task WHERE organization_id = ? AND input_contains_sample_data = 1 ORDER BY run_id`,
      [orgId],
    )
    .map((row) => row.run_id);
}

/** 许可表永远不在清除范围内（D-AUTH-01） */
function assertNotLicenseTable(table: string): void {
  if (LICENSE_TABLE_NAMES.includes(table)) {
    throw new Error(`清除范围不得包含许可表：${table}`);
  }
}

/**
 * **示例主数据清除范围的唯一一份谓词实现**（docs/92 · D-1 地雷的收口点）。
 *
 * 起因：`apps/personal/server/main.ts` 自己抄了一份「按 `organization_id + is_sample` 删」的清单，
 * 而 `bom_line` 与 `calendar_exception` **两张表根本没有 `organization_id` 列**
 * （实测 `SELECT … FROM bom_line WHERE organization_id = ?` → `no such column: organization_id`）。
 * 两份清单迟早分叉，这次是分叉到了「运行时必崩」的程度。
 *
 * 因此：谓词由本模块**统一产出**，接入层只给表顺序与事务钩子；
 * 缺列的两张表按其真实归属**经父表 join 收口**（BOM 行归版本、日历例外归日历），
 * **不是删掉组织谓词**——删掉就会跨组织清数据。
 */
export const SAMPLE_MASTER_PURGE_TABLES: readonly string[] = [
  'supply_batch',
  'in_transit_ledger',
  'wip_ledger',
  'inventory_snapshot_line',
  'sales_order_line',
  'forecast_line',
  'forecast_batch',
  'bom_line',
  'bom_version',
  'material',
  'customer',
  'supplier',
  'calendar_exception',
  'work_calendar',
];

/**
 * 只允许追加的表（清除必须走归档通道）。清单从 `PURGE_STEPS` 派生，
 * 接入层据此包 `withArchivePermit`，不再各抄一份「哪些表有 append-only 触发器」。
 * （个人版原先直接 `DELETE FROM kitting_result …` 会被触发器拒掉：
 * `快照表只允许追加（需走归档通道）`——同一处地雷的第二种表现。）
 */
export const APPEND_ONLY_PURGE_TABLES: readonly string[] = PURGE_STEPS.filter((step) => step.appendOnly).map(
  (step) => step.table,
);

/** 无 `organization_id` 列的表 → 经哪张父表收口（新增子表必须在这里登记，否则机检用例判红） */
export const SAMPLE_SCOPE_VIA_PARENT: Readonly<Record<string, { parentTable: string; childColumn: string; parentColumn: string }>> = {
  bom_line: { parentTable: 'bom_version', childColumn: 'version_id', parentColumn: 'version_id' },
  calendar_exception: { parentTable: 'work_calendar', childColumn: 'calendar_id', parentColumn: 'calendar_id' },
};

/**
 * 某表的示例范围谓词（**示例判定看本行，组织范围经父表**）。
 *
 * ⚠️ **doc 44 · O5 必须修 #1 订正了子表分支**：上一版把「本行是否示例」也交给父表
 * （`WHERE … IN (SELECT … FROM 父表 WHERE organization_id = ? AND is_sample = 1)`），
 * 子表自己的 `is_sample` 一次都没参与 → 两个方向都坏：
 *  - **误删真实数据**：人工录入的 BOM 行（`businessWrites.ts` 的写路径 `isSample` 恒 `false`）
 *    只要挂在示例版本下就会被连手删掉，而用户点的是「清除示例数据」；
 *  - **删不净留孤儿**：示例版本一旦被 `PUT /api/v1/master/bom/versions/{id}` 转成非示例
 *    （该处硬写 `isSample: false`，属既有契约、本批只登记不改），其下 `is_sample = 1` 的行
 *    从此匹配不到谓词，永久留在库里——直接违背本模块自己登记的「再预览为 0」收尾断言。
 * 现口径与 `repositories/masterdata.ts` 的 `includeSample === false → is_sample = 0`
 * 同为「**示例标记按本行看**」；父表只用来收组织范围（这两张子表没有 `organization_id` 列，
 * 反向探针 `no such column` 仍钉着这一点），**不再判父表的示例标记**。
 */
export function sampleScopeFor(table: string, orgId: string): { where: string; params: (string | number)[] } {
  const viaParent = SAMPLE_SCOPE_VIA_PARENT[table];
  if (viaParent) {
    return {
      where:
        `${q('is_sample')} = 1 AND ${q(viaParent.childColumn)} IN (` +
        `SELECT ${q(viaParent.parentColumn)} FROM ${q(viaParent.parentTable)} WHERE ${q('organization_id')} = ?)`,
      params: [orgId],
    };
  }
  return { where: `${q('organization_id')} = ? AND ${q('is_sample')} = 1`, params: [orgId] };
}

/**
 * 找出「示例父记录下挂着真实子行」的那些父记录（PRD 5.1.10 / 10.2「真实数据保留」/ doc 46 · O6a）。
 *
 * 口径与 `sampleScopeFor()` 严格配对：清除会删掉的父记录 = 本组织 + 本行示例标记，
 * 而这些父记录底下的**真实**子行（`is_sample = 0`）不在删除范围内 ——
 * 若照样删父，这些真实行就留下指向已删父记录的悬空引用（O5 修完剩下的那一半）。
 *
 * 逐父记录计数（不是只给一个总数）：用户要能知道该去改哪一条。
 */
export function sampleDeletionBlockers(connection: SqliteConnection, orgId: string): SampleChildBlocker[] {
  const blockers: SampleChildBlocker[] = [];
  for (const [childTable, viaParent] of Object.entries(SAMPLE_SCOPE_VIA_PARENT)) {
    const rows = connection.all<{ parent_id: string; n: number }>(
      `SELECT ${q(viaParent.childColumn)} AS parent_id, COUNT(*) AS n FROM ${q(childTable)} ` +
        `WHERE ${q('is_sample')} = 0 AND ${q(viaParent.childColumn)} IN (` +
        `SELECT ${q(viaParent.parentColumn)} FROM ${q(viaParent.parentTable)} ` +
        `WHERE ${q('organization_id')} = ? AND ${q('is_sample')} = 1) ` +
        `GROUP BY ${q(viaParent.childColumn)} ORDER BY 1`,
      [orgId],
    );
    for (const row of rows) {
      const count = Number(row.n ?? 0);
      // 0 行不可能出现（GROUP BY 出来的都有行），但真出现也不该把它当成一个 blocker
      if (count === 0) continue;
      blockers.push({
        childTable,
        parentTable: viaParent.parentTable,
        parentId: String(row.parent_id),
        realChildCount: count,
      });
    }
  }
  return blockers;
}

function buildWhere(step: PurgeStep, orgId: string, runIds: readonly string[]): { where: string; params: (string | number)[] } {
  if (step.runScoped) {
    if (runIds.length === 0) return { where: '1 = 0', params: [] };
    return {
      where: `run_id IN (${runIds.map(() => '?').join(', ')})`,
      params: [...runIds],
    };
  }
  if (step.table === 'plan_source') {
    if (runIds.length === 0) return { where: '1 = 0', params: [] };
    return {
      where: `plan_id IN (SELECT plan_id FROM plan_order WHERE run_id IN (${runIds.map(() => '?').join(', ')}))`,
      params: [...runIds],
    };
  }
  if (step.table === 'run_task') {
    return { where: 'organization_id = ? AND input_contains_sample_data = 1', params: [orgId] };
  }
  if (step.table === 'snapshot_header') {
    return {
      where: `organization_id = ? AND snapshot_no IN (SELECT snapshot_no FROM run_task WHERE organization_id = ? AND input_contains_sample_data = 1)`,
      params: [orgId, orgId],
    };
  }
  /**
   * doc 44 · O5 必须修 #1 配套：**这里不再自己抄一份谓词**。
   * 此前 `bom_line` / `calendar_exception` 在本函数里被第二次手写（且写成了「父表示例才算示例」），
   * 与 `sampleScopeFor()` 是同一事实的两份清单——本文件头注点名的分叉风险就在这儿落地了
   * （接入层走 `sampleScopeFor`、数据层走 `buildWhere`，改一处另一处不跟）。
   * 现在示例主数据一律走 `sampleScopeFor`，`step.orgColumn` 仅保留给机检核对列名用。
   */
  if (step.sampleScoped) return sampleScopeFor(step.table, orgId);
  // 既不按运算范围、也不按示例范围 = 新步骤忘了归类。**不猜**（猜成 `is_sample = 1`
  // 就是上一版那种「按一份没根据的谓词删真实数据」的形态），直接抛错让装配期就暴露。
  throw new Error(
    `清除步骤 ${step.table} 未声明范围口径（runScoped / sampleScoped 至少一项为真），拒绝生成谓词。`,
  );
}

export function previewPurge(connection: SqliteConnection, orgId: string): PurgePreview {
  // doc 46 · O6a：先算拒绝项（只读，不改任何数据），预览响应就带上原因
  const blockers = sampleDeletionBlockers(connection, orgId);
  const runIds = sampleRunIds(connection, orgId);
  const byTable: Record<string, number> = {};
  let previewCount = 0;
  for (const step of PURGE_STEPS) {
    assertNotLicenseTable(step.table);
    const { where, params } = buildWhere(step, orgId, runIds);
    const row = connection.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${q(step.table)} WHERE ${where}`, params);
    const count = Number(row?.n ?? 0);
    byTable[step.table] = count;
    previewCount += count;
  }
  return {
    orgId,
    previewCount,
    byTable,
    relatedRunIds: runIds,
    blockers,
    blocked: blockers.length > 0,
    blockReason: blockers.length === 0 ? '' : sampleConflictSummary(blockers, PURGE_WORDING),
  };
}

/** 数据层用的聚合文案（动作名与接入层一致，避免两处措辞分叉） */
export function purgeSampleData(
  connection: SqliteConnection,
  orgId: string,
  options: { operator?: string; now?: string; purgeId?: string } = {},
): PurgeResult {
  const preview = previewPurge(connection, orgId);
  // fail-closed：有任何示例父记录下挂真实子行 → 一条都不删，先把原因回给用户
  assertNoSampleConflict(preview.blockers, PURGE_WORDING, { orgId });
  const operator = options.operator ?? 'system:purge';
  const now = options.now ?? new Date().toISOString();
  const purgeId = options.purgeId ?? `PURGE-${orgId}-${now}`;

  const byTable: Record<string, number> = {};
  let deletedCount = 0;

  connection.transaction(() => {
    for (const step of PURGE_STEPS) {
      const { where, params } = buildWhere(step, orgId, preview.relatedRunIds);
      const run = () => connection.run(`DELETE FROM ${q(step.table)} WHERE ${where}`, params).changes;
      const deleted = step.appendOnly ? connection.withArchivePermit(step.table, run) : run();
      byTable[step.table] = deleted;
      deletedCount += deleted;
    }

    // 引导进度：示例数据标记复位（不删进度行）
    connection.run(`UPDATE setup_progress SET sample_data_loaded = 0, updated_at = ? WHERE organization_id = ?`, [
      now,
      orgId,
    ]);

    // 清除记录留痕（8.4.20）
    connection.run(
      `INSERT INTO purge_record (purge_id, organization_id, object_type, preview_count, deleted_count,
        related_run_ids, purged_at, operator)
       VALUES (?, ?, 'masterdata', ?, ?, ?, ?, ?)
       ON CONFLICT (purge_id) DO UPDATE SET deleted_count = excluded.deleted_count, purged_at = excluded.purged_at`,
      [purgeId, orgId, preview.previewCount, deletedCount, preview.relatedRunIds.join(','), now, operator],
    );
  });

  return {
    orgId,
    previewCount: preview.previewCount,
    deletedCount,
    byTable,
    relatedRunIds: preview.relatedRunIds,
    purgeId,
  };
}
