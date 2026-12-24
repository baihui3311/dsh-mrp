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

  const net = floorZero(q4(gross - onHand - inTransit - wip + allocated));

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
