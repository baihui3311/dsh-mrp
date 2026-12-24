/**
 * 示例父记录与真实子记录冲突的守卫 —— PRD 5.1.10「示例数据清除」/ 10.2「真实数据保留」的收口（doc 46 · O6a）。
 * 编号按成品实测：5.1.4 是「示例数据载入」，清除口径在 5.1.10（由共用片段 `mod_setup_b.md` 落地）。
 *
 * ## 为什么要有这一份
 *
 * 上一批（doc 44 · O5 必须修 #1）把「示例判定看本行」修对了：**真实子行不再被连手删掉**。
 * 但那只保住了一半——父记录（示例 BOM 版本 / 示例工作日历）本身仍会被删掉或停用：
 *  - 清除示例数据：父记录被物理删除，它底下那些真实行留下**指向已删父记录的悬空引用**；
 *  - 停用版本 / 停用日历：数据层**连带停用**该父记录下的全部子行（`repositories/masterdata.ts`
 *    的 BOM 版本 `void()`，实测在该文件 212-219 行），真实行跟着一起失效。
 * 两个入口的坏结果都是同一个：用户操作的是示例数据，遭殃的是自己的真实数据。
 *
 * 用户裁决：**fail-closed** —— 宁可拒绝这次操作并说清原因，也不能伤到真实数据。
 *
 * ## 三条口径
 *  1. **只挡「示例父 + 真实子」这一种混合形状**：真实父记录底下挂真实子行是正常业务，
 *     照旧可停；纯示例父（子行全是示例）也照旧可清 / 可停，不构成回归。
 *  2. **拒绝必须可核对**：消息逐表给出真实子行条数与父记录编号，预览同样回传，
 *     用户看完就知道该把哪几行迁走；不给「操作失败请重试」这种没用的话。
 *  3. **措辞只有一份**：本模块给消息与聚合文案，三个调用方（数据层 `purge.ts` 的批量清除、
 *     应用层 `purgeSample.ts` 的预览与清除、接入层 `businessWrites.ts` 的两条单条停用）
 *     都调它，不允许两处各写一句「含 N 行真实数据」。
 *
 * 错误码取既有的 `SAMPLE_DATA_CONFLICT`（`domain/errors/codes.ts`，接入层已映射为 409），
 * **不新增错误码**；也完全不涉及功能位 / 权限位 / 单据状态。
 */
import { DomainError } from '../errors/codes';

/** 一个被挡下的父记录：哪张子表、哪个父、底下有几行真实数据 */
export interface SampleChildBlocker {
  readonly childTable: string;
  readonly parentTable: string;
  readonly parentId: string;
  readonly realChildCount: number;
}

/** 入口差异：`entryLabel` 是用户点的那件事，`harmVerb` 是会连带发生的事 */
export interface SampleConflictWording {
  readonly entryLabel: string;
  readonly harmVerb: string;
}

/** 清除示例数据（批量、物理删除） */
export const PURGE_WORDING: SampleConflictWording = { entryLabel: '清除示例数据', harmVerb: '删除' };
/** 停用示例 BOM 版本（单条、连带停行） */
export const VERSION_VOID_WORDING: SampleConflictWording = {
  entryLabel: '停用该 BOM 版本',
  harmVerb: '停用这些行',
};
/** 停用示例工作日历（单条、连带停例外） */
export const CALENDAR_VOID_WORDING: SampleConflictWording = {
  entryLabel: '停用该工作日历',
  harmVerb: '停用这些例外',
};

/** 子表中文名（消息用；找不到就原样输出表名，不编一个名字糊弄用户） */
const CHILD_TABLE_LABEL: Readonly<Record<string, string>> = {
  bom_line: 'BOM 行',
  calendar_exception: '日历例外',
};

const PARENT_TABLE_LABEL: Readonly<Record<string, string>> = {
  bom_version: 'BOM 版本',
  work_calendar: '工作日历',
};

export function childTableLabel(table: string): string {
  return CHILD_TABLE_LABEL[table] ?? table;
}

export function parentTableLabel(table: string): string {
  return PARENT_TABLE_LABEL[table] ?? table;
}

/** 单个父记录的拒绝句 */
export function sampleConflictMessage(blocker: SampleChildBlocker, wording: SampleConflictWording): string {
  return (
    `示例${parentTableLabel(blocker.parentTable)} ${blocker.parentId} 底下有 ` +
    `${String(blocker.realChildCount)} 行真实录入的${childTableLabel(blocker.childTable)}，` +
    `${wording.entryLabel}会连带${wording.harmVerb}（PRD 5.1.10 / 10.2「真实数据保留」），已拒绝。` +
    '请先把这些行迁到真实记录、或确认它们本就是示例后再操作。'
  );
}

/** 多个父记录 / 多张子表时聚合成一条（逐表给总数，再逐条列依据，不合并成一句「有冲突」） */
export function sampleConflictSummary(blockers: readonly SampleChildBlocker[], wording: SampleConflictWording): string {
  if (blockers.length === 0) return '';
  const byTable = new Map<string, number>();
  for (const blocker of blockers) {
    byTable.set(blocker.childTable, (byTable.get(blocker.childTable) ?? 0) + blocker.realChildCount);
  }
  const totals = [...byTable.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([table, count]) => `${childTableLabel(table)} ${String(count)} 行`)
    .join('、');
  const details = blockers
    .slice()
    .sort((a, b) => a.childTable.localeCompare(b.childTable) || a.parentId.localeCompare(b.parentId))
    .map((blocker) => sampleConflictMessage(blocker, wording))
    .join(' ');
  return `${wording.entryLabel}被拒绝：共 ${String(blockers.length)} 个示例记录含真实数据（${totals}）。${details}`;
}

/** 抛错入口：数据层与接入层共用，保证错误码、消息与 details 形状一致 */
export function assertNoSampleConflict(
  blockers: readonly SampleChildBlocker[],
  wording: SampleConflictWording,
  extra: Record<string, unknown> = {},
): void {
  if (blockers.length === 0) return;
  throw new DomainError('SAMPLE_DATA_CONFLICT', sampleConflictSummary(blockers, wording), {
    entry: wording.entryLabel,
    realChildTotal: blockers.reduce((sum, blocker) => sum + blocker.realChildCount, 0),
    blockers,
    ...extra,
  });
}

/**
 * 数出「真实且仍有效」的子行（接入层手里已经是仓储读出的清单，用这个数一遍）。
 *
 * `isSample !== true` 即算真实数据（缺字段按真实处理，宁可多挡一次也不静默放行）；
 * `voided === true` 的行排除（已经停用的行没有可被连带停用的东西）。
 * 注意读通道本身已过滤停用行，这里再判一次是为兼容直接注入的清单。
 */
export function realChildrenOf<T extends { isSample?: boolean; voided?: boolean }>(
  children: readonly T[],
): readonly T[] {
  return children.filter((child) => child.isSample !== true && child.voided !== true);
}
