/**
 * 建议锁定的领域口径 —— PRD 6.4（锁定行不被重算覆盖）/ 5.7.1（锁定入口）
 * （doc 41 · 第二波 A-5；差距 G-8「每次重算都会改写建议」；用户裁决 C-1 / C-4）。
 *
 * ## 为什么需要单独一个模块
 *
 * 锁定这件事会被**四处**用到：运算编排（两处：`runMrp` 与 `replayRun`，必须逐值同口径）、
 * 计划处置用例（`:lock` / `:unlock`）、例外码判定（EX-09）、界面显示。
 * 任何一处自己写一遍「什么算冲突、哪些行算锁定」就会分叉——
 * 分叉的表现是「原运算说不冲突、重放说冲突」或「界面显示已锁定但重算照样改写」。
 * 所以判定与措辞都收在这里，一处一份。
 *
 * ## 三条硬口径
 *
 * 1. **锁定不是状态**（裁决 C-1）：本模块只读 `locked` 布尔，绝不改 `status` / `version`，
 *    也不出现在 `planOrderStatus.ts` 的动作表里（那里是 6.1 的七条状态迁移动作）。
 * 2. **只有「当前版的活行」才算锁定基准**：被新版取代（`supersededBy`）、已作废（`voided`）
 *    的行不再约束重算——否则一次作废之后这行物料会被永久锁住。
 * 3. **冲突判定逐值可核对**：比较建议量、需求日、最晚下单日三个已落库值，
 *    一致就什么都不产（不给计划员添噪声），不一致才出 EX-09，并把两侧数值原样写进依据。
 */
import { q4 } from '../../shared/decimal';

/** 一条锁定基准行（只取锁定语义需要的四个字段，不复制整行计划） */
export interface LockedPlanLine {
  readonly planId: string;
  readonly materialId: string;
  readonly suggestedQty: number;
  readonly demandDate: string;
  readonly latestOrderDate: string;
}

/** 候选行（运算读取上一轮计划行时的最小形状） */
export interface LockCandidateRow extends LockedPlanLine {
  readonly locked?: boolean;
  readonly voided?: boolean;
  readonly supersededBy?: string | null;
}

/**
 * 该行**能不能**充当锁定基准；不能时给出可核对的原因（`null` = 可以）。
 *
 * ⚠️ doc 44 · O5 必须修 #2：判定从 `collectLockedLines` 里**提出来**成一份，
 * 因为同一件事现在有两侧要用：
 *  - 读取侧（重算）：按它过滤基准行；
 *  - 写入侧（`:lock`）：按它给用户 `warnings`，说明「这把锁不会生效」。
 * 两侧各写一份的话，「告警说生效、重算却不读」这种更坏的形态完全可能出现。
 * 文案里带上判定依据的原值（作废 / 被谁取代），用户能自己去核，而不是只听一句结论。
 */
export function lockBaselineRejection(row: LockCandidateRow): string | null {
  if (row.voided === true) return '该行已作废（6.4：终态且不可恢复），重算不再读取它';
  if (row.supersededBy !== undefined && row.supersededBy !== null) {
    return `该行已被计划行 ${row.supersededBy} 取代（6.4：当前版才是基准）`;
  }
  return null;
}

/**
 * 取「每个物料的锁定基准行」：同物料有多行时取**第一条当前版活行**
 * （与计划清单的排序口径一致；同一物料在单轮运算里本就该只有一行，多行属异常数据，
 * 这里不猜哪条更该锁——留给计划员在界面上选，不静默覆盖）。
 */
export function collectLockedLines(
  rows: readonly LockCandidateRow[],
): ReadonlyMap<string, LockedPlanLine> {
  const locked = new Map<string, LockedPlanLine>();
  for (const row of rows) {
    if (row.locked !== true) continue;
    if (lockBaselineRejection(row) !== null) continue;
    if (locked.has(row.materialId)) continue;
    locked.set(row.materialId, {
      planId: row.planId,
      materialId: row.materialId,
      suggestedQty: q4(row.suggestedQty),
      demandDate: row.demandDate,
      latestOrderDate: row.latestOrderDate,
    });
  }
  return locked;
}

/** 一次锁定保护的判定结果 */
export interface LockApplyResult {
  /** 本行是否按锁定值落库 */
  readonly carried: boolean;
  /** 落库用的建议量（未锁定 = 本轮计算值） */
  readonly suggestedQty: number;
  readonly demandDate: string;
  readonly latestOrderDate: string;
  /** 是否与本轮计算结果不一致（不一致才产 EX-09） */
  readonly conflicts: boolean;
  /** 本轮若无锁定会算出的值（写进 EX-09 依据，让计划员看得见差在哪） */
  readonly computed: {
    readonly suggestedQty: number;
    readonly demandDate: string;
    readonly latestOrderDate: string;
  };
}

/**
 * 把锁定值套到本轮这一行上（PRD 6.4「锁定行不被重算覆盖」的唯一实现）。
 *
 * 数量比较走 `q4`（4 位小数，与落库精度一致），日期按字符串比较（业务日期一律 `YYYY-MM-DD`）。
 * 未锁定时原样返回计算值——**默认路径与改造前逐值相同**，这是本批的等值前提。
 */
export function applyLock(
  materialId: string,
  computed: { readonly suggestedQty: number; readonly demandDate: string; readonly latestOrderDate: string },
  locks: ReadonlyMap<string, LockedPlanLine>,
): LockApplyResult {
  const locked = locks.get(materialId);
  if (locked === undefined) {
    return { carried: false, ...computed, conflicts: false, computed };
  }
  const conflicts =
    q4(locked.suggestedQty) !== q4(computed.suggestedQty) ||
    locked.demandDate !== computed.demandDate ||
    locked.latestOrderDate !== computed.latestOrderDate;
  return {
    carried: true,
    suggestedQty: locked.suggestedQty,
    demandDate: locked.demandDate,
    latestOrderDate: locked.latestOrderDate,
    conflicts,
    computed,
  };
}

/** 锁定保留的措辞（数量依据与提前期依据共用，两个用例不各写一句） */
export function lockCarryNote(locked: LockedPlanLine): string {
  return `；锁定保留（值来自 ${locked.planId}，本轮重算不覆盖）`;
}

/** EX-09 依据串：两侧数值原样列出，计划员可在界面上逐值核对 */
export function lockConflictBasis(locked: LockedPlanLine, computed: LockApplyResult['computed']): string {
  const parts: string[] = [];
  if (q4(locked.suggestedQty) !== q4(computed.suggestedQty)) {
    parts.push(`建议量 ${q4(locked.suggestedQty)} → 本轮算得 ${q4(computed.suggestedQty)}`);
  }
  if (locked.demandDate !== computed.demandDate) {
    parts.push(`需求日 ${locked.demandDate} → 本轮算得 ${computed.demandDate}`);
  }
  if (locked.latestOrderDate !== computed.latestOrderDate) {
    parts.push(`最晚下单日 ${locked.latestOrderDate} → 本轮算得 ${computed.latestOrderDate}`);
  }
  return parts.join('；');
}
