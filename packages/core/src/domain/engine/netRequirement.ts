/**
 * 净需求与建议量 —— PRD 7.3。
 * 净需求 = 毛需求 − 即时库存 − 预计入库 + 已分配，下限为 0。
 *
 * **在制（wip）**：
 * - MRP 线 PRD 7.3 的公式**不含在制**，默认 `wip = 0`，既有行为与 235 条单测不变；
 * - 滚动线 PRD 7.5 的公式**含在制**（毛需求 − 库存 − 在途 − 在制 + 已分配），
 *   传 `wip` 即可。
 *
 * 这是 RS 风格的可选参数：**不新建第二个净需求函数**（附录 C：禁止重复实现第二套口径）。
 */
import { floorZero, q4 } from '../../shared/decimal';

export interface NetRequirementInput {
  readonly grossRequirement: number;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
  /**
   * 在制数量（滚动 PRD 7.5 口径）。**默认 0**，MRP 线不传即保持 7.3 原口径。
   */
  readonly wip?: number;
  /**
   * 安全库存 = **目标库存水平**（批28 · P0-2）：
   * 净需求 = max(0, 毛需求 + 目标 − 可用供应)，即「需求发生并扣掉供应后，库存仍要留到目标水平」。
   * 缺省 0 = 改造前口径（安全库存只在取整前叠加，见 `lotSizing`）。
   */
  readonly safetyStock?: number;
}

export interface NetRequirementResult {
  readonly netRequirement: number;
  /** 需求计算表的六条计算行，与计划清单同源同值（PRD 5.7.2 / R-07） */
  readonly rows: {
    readonly grossRequirement: number;
    readonly minusOnHand: number;
    readonly minusInTransit: number;
    /** 在制扣减（滚动线口径；MRP 线恒为 0） */
    readonly minusWip: number;
    readonly plusExpectedReceipt: number;
    readonly plusAllocated: number;
    readonly netRequirement: number;
  };
}

export function computeNetRequirement(input: NetRequirementInput): NetRequirementResult {
  const gross = q4(input.grossRequirement);
  const onHand = q4(input.onHand);
  const inTransit = q4(input.inTransit);
  const allocated = q4(input.allocated);
  const wip = q4(input.wip ?? 0);
  const safetyStock = q4(input.safetyStock ?? 0);

  /**
   * 批28 · P0-2：安全库存按**目标库存水平**计入（毛需求 + 目标 − 可用供应）。
   * 旧口径把安全库存放在取整前无条件叠加（`lotSizing`），于是「库存 200 / 毛需 100 / 目标 20」
   * 也会建出一笔起订量单——零缺口却下单。目标水平口径下该场景净需求为 0，不建单。
   */
  const net = floorZero(q4(gross + safetyStock - onHand - inTransit - wip + allocated));

  return {
    netRequirement: net,
    rows: {
      grossRequirement: gross,
      minusOnHand: onHand,
      minusInTransit: inTransit,
      minusWip: wip,
      // 「加预计入库」在计算表上按正值展示，净需求公式中为减项
      plusExpectedReceipt: inTransit,
      plusAllocated: allocated,
      netRequirement: net,
    },
  };
}
