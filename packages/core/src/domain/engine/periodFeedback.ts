/**
 * 期间批量的**子件贡献回灌**（二次展开求不动点）—— PRD 7.4 第五条补句（doc 39；
 * 用户裁决「修：二次展开回灌」，缺口由 doc 37 §7② 登记）。
 *
 * ## 要修的缺口
 *
 * 期间合并会把父件建议量抬高（每个期间各自满足起订量 / 包装倍数）。改造到本批之前，
 * 7.2 逐层展开用的仍是**合并前**的父件建议量，于是子件毛需求与贡献被系统性低估
 * ——父件按周凑出 200 件、子件却只按 140 件备料，缺料被算少了。
 * 这不是舍入误差，是口径不一致：同一批运算里「计划行建议量」和「展开用的量」是两个数。
 *
 * ## 做法
 *
 * 1. 先按改造前口径展开一次（`overrides = null`，逐值等同旧路径）；
 * 2. 用展开结果算每个物料的「按期间合并后合计建议量」；
 * 3. 有差异就把这份量作为**展开层的父件建议量**再展开一次（子件贡献随之更新）；
 * 4. 循环到量不再变化 = 不动点；`PERIOD_FEEDBACK_MAX_PASSES` 是迭代上限，
 *    另有**振荡守卫**（出现重复的量向量即判不收敛）。
 * 5. **不收敛不静默截断**：返回 `converged: false`，由用例侧按 5.7.5 出一条问题行，
 *    并把最后一轮结果如实交出去（宁可给「带告警的结果」，也不给「看起来收敛的假结果」）。
 *
 * ## 为什么这个循环一定该收敛（上限只是护栏，不是算法的一部分）
 *
 * BOM 展开前先做环检测，**环上的边不参与展开**（`explode.ts` 的 `cyclicPairs`），
 * 所以参与回灌的结构是有向无环图；量只自上而下传导，第 k 轮之后第 < k 层的量已稳定。
 * 因此「层数 + 1」轮内必然到达不动点，上限取 6 是留给深层 BOM 的余量，
 * 撞到上限说明数据异常（例如外部灌入了环状结构却没被检出），必须报问题而不是继续加轮次。
 *
 * ## `off` 路径不参与本循环
 *
 * 期间批量基准为 `off`（默认）时，合计建议量恒等于 7.4 一次性凑整的结果，
 * 与展开层用的是**同一个数**，回灌是无意义的重复计算。
 * 用例侧因此只在 `off` 之外调用本函数；`off` 的逐值等值由既有断言与本文件对应用例双重钉住。
 */
import { q4 } from '../../shared/decimal';
import type { ExplodeResult } from './explode';
import { PERIOD_LOT_BASIS_LABELS, type PeriodLotBasisSelection } from './periodLotSizing';

/** 回灌迭代上限（护栏，不是算法参数；理由见模块头注） */
export const PERIOD_FEEDBACK_MAX_PASSES = 6;

/** 量差小于该值视为不再变化（数量一律 q4 到 4 位小数，这里只挡浮点噪声） */
export const PERIOD_FEEDBACK_EPSILON = 1e-6;

export interface PeriodFeedbackInput<T> {
  /**
   * 一轮展开。`overrides = null` = 首轮（改造前口径，展开层自行凑整）；
   * 否则用上一轮算出的合计建议量作为父件量向下传导。
   */
  readonly explode: (overrides: ReadonlyMap<string, number> | null) => ExplodeResult;
  /**
   * 把一轮展开结果换算成「每个物料按期间合并后的合计建议量」，
   * 并带回本阶段后续真正要用的分析产物（需求日 / 分组明细），避免调用方重算第二遍。
   */
  readonly analyze: (exploded: ExplodeResult) => {
    readonly mergedQty: ReadonlyMap<string, number>;
    readonly detail: T;
  };
  readonly maxPasses?: number;
}

export interface PeriodFeedbackResult<T> {
  readonly exploded: ExplodeResult;
  readonly analysis: { readonly mergedQty: ReadonlyMap<string, number>; readonly detail: T };
  /** 实际展开轮次（1 = 首轮即不动点，无需回灌） */
  readonly passes: number;
  readonly converged: boolean;
  /** 因回灌而改变了量的物料（供问题行与测试断言） */
  readonly adjustedMaterials: readonly string[];
  /** 未收敛时最后一轮仍在变化的物料 */
  readonly unresolvedMaterials: readonly string[];
}

/** 量向量指纹（顺序无关，用于振荡守卫） */
function fingerprint(overrides: ReadonlyMap<string, number>): string {
  return [...overrides.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([id, qty]) => `${id}=${q4(qty)}`)
    .join(';');
}

export function explodeWithPeriodFeedback<T>(
  input: PeriodFeedbackInput<T>,
): PeriodFeedbackResult<T> {
  const maxPasses = input.maxPasses ?? PERIOD_FEEDBACK_MAX_PASSES;
  const seen = new Set<string>();
  const adjusted = new Set<string>();
  /**
   * 累积覆盖量（批28 · P0-2 连带修复）：每轮把「本轮仍与展开层不同」的物料并进来，
   * **已调整过的物料其覆盖量不丢**。
   * 旧实现每轮只传本轮差异集，于是某物料在某一轮恰好不再差异时覆盖量被丢弃、
   * 下一轮它的量回退成展开层一次性凑整值——在期间余量传递（批28 · P0-2）下
   * 子件合并量与展开层量会出现 0.0001 级差，触发「差异集反复横跳」的假振荡。
   * 模块头注写的是「用上一轮算出的合计建议量作为父件量向下传导」，累积才是该口径。
   */
  const overrides = new Map<string, number>();

  let exploded = input.explode(null);
  let analysis = input.analyze(exploded);
  let passes = 1;

  for (;;) {
    const next = new Map<string, number>();
    for (const item of exploded.materials) {
      const want = analysis.mergedQty.get(item.materialId);
      if (want === undefined) continue;
      if (Math.abs(q4(want) - q4(item.suggestedQty)) > PERIOD_FEEDBACK_EPSILON) {
        next.set(item.materialId, q4(want));
        adjusted.add(item.materialId);
      }
    }
    if (next.size === 0) {
      return {
        exploded,
        analysis,
        passes,
        converged: true,
        adjustedMaterials: [...adjusted].sort(),
        unresolvedMaterials: [],
      };
    }
    for (const [materialId, qty] of next) overrides.set(materialId, qty);
    // 振荡守卫：同一组量再次出现 → 再迭代也不会变，判不收敛
    if (passes >= maxPasses || seen.has(fingerprint(overrides))) {
      return {
        exploded,
        analysis,
        passes,
        converged: false,
        adjustedMaterials: [...adjusted].sort(),
        unresolvedMaterials: [...next.keys()].sort(),
      };
    }
    seen.add(fingerprint(overrides));
    exploded = input.explode(overrides);
    analysis = input.analyze(exploded);
    passes += 1;
  }
}

/** 回灌结果里需要留痕的那部分（`runMrp` / `replayRun` 的 feedback 对象结构同形） */
export interface PeriodFeedbackTrace {
  readonly passes: number;
  readonly converged: boolean;
  readonly adjustedMaterials: readonly string[];
  readonly unresolvedMaterials: readonly string[];
}

/**
 * 阶段事件留痕文案（PRD 5.6.2 · doc 40 顺带①，关闭 doc 39 §7① 登记的盲点）。
 *
 * **两个用例共用这一份措辞**：原运算与重放要是各写一句，运算详情里同一阶段的说明
 * 就会分叉，而分叉会被当成「重放不复现」的新缺陷去查。
 *
 * - `off`（默认）返回 `null`：没跑回灌就没什么可记，写一句「关闭」反而是给历史等值添噪音；
 * - 收敛：写轮次与被抬大量级的物料数；
 * - 未收敛：写「结果仅供参考」——与 5.7.5 那条高优先级问题行同口径，不粉饰。
 */
export function periodFeedbackStageDetail(
  basis: PeriodLotBasisSelection,
  feedback: PeriodFeedbackTrace,
): string | null {
  if (basis === 'off') return null;
  const label = PERIOD_LOT_BASIS_LABELS[basis];
  if (!feedback.converged) {
    return (
      `期间批量（${label}）子件回灌 ${String(feedback.passes)} 轮未收敛` +
      `（${String(feedback.unresolvedMaterials.length)} 项建议量仍在变化），本轮结果仅供参考。`
    );
  }
  return (
    `期间批量（${label}）子件回灌 ${String(feedback.passes)} 轮收敛` +
    `，${String(feedback.adjustedMaterials.length)} 项物料的父件量在回灌后被抬高。`
  );
}
