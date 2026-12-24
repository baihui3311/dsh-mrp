/**
 * 齐套与缺口 —— PRD 7.5。
 *
 * 齐套缺口 = 需求数量 − 供应数量，下限为 0；
 * 供应数量 = 现存 + 采购在途 + 生产在制 + 内部已确认计划；
 * 缺口按物料汇总后逐层向上汇总到成品，影响父件列出缺口物料与数量。
 * 汇总规则：同一物料的缺口只汇总一次；向上汇总时按父件 BOM 用量换算到父件口径；
 * 已确认计划计入供应，建议态计划不计入。
 */
import { floorZero, q4, q6 } from '../../shared/decimal';

export interface KittingSupply {
  readonly onHand: number;
  readonly purchaseInTransit: number;
  readonly productionWip: number;
  /** 只计「已确认」，建议态不计入 */
  readonly internalConfirmedPlan: number;
}

export interface KittingInput {
  readonly materialId: string;
  readonly demandQty: number;
  readonly supply: KittingSupply;
}

export interface KittingRow {
  readonly materialId: string;
  readonly demandQty: number;
  readonly supplyQty: number;
  readonly shortageQty: number;
  readonly shortageDemandDate: string | null;
  readonly affectedParentMaterialId: string | null;
}

export function supplyTotal(supply: KittingSupply): number {
  return q4(supply.onHand + supply.purchaseInTransit + supply.productionWip + supply.internalConfirmedPlan);
}

export function computeShortage(demandQty: number, supplyQty: number): number {
  return floorZero(q4(demandQty - supplyQty));
}

/** 供应批次的最小形状（端口 `SupplyBatchRecord` 的读侧子集，避免反向依赖端口类型） */
export interface SupplyBatchLike {
  readonly materialId: string;
  readonly supplyType: 'on-hand' | 'purchase-in-transit' | 'production-wip' | 'internal-confirmed-plan';
  readonly qty: number;
}

/**
 * 由供应批次组装 5.7.3 的供给四项。
 *
 * doc 49 · A-7 抽出来的原因：这段 `sumByType` 此前在 `runMrp` 阶段五与 `replayRun` 阶段五
 * **各抄了一份**（逐字相同），可满足性视图要是再抄第三份，「齐套页的缺口」与「承诺视图的可满足量」
 * 就会出现两个来源——两处漏掉同一种 supplyType 时两边还各自「看着都对」。
 * 现在三个调用方共用这一份，加supplyType 只改这里。
 *
 * `onHand` 取计划行的快照列（与改造前一致）：批次表里的 `on-hand` 类型不参与合计，
 * 它是快照现存拆到批次粒度的展示用口径（见 PRD 5.7.4 与 `supplyBatch.countsAsExpectedReceipt`）。
 */
export function kittingSupplyFor(
  materialId: string,
  onHand: number,
  batches: readonly SupplyBatchLike[],
): KittingSupply {
  const sumByType = (type: SupplyBatchLike['supplyType']): number =>
    batches
      .filter((batch) => batch.materialId === materialId && batch.supplyType === type)
      .reduce((acc, batch) => acc + batch.qty, 0);
  return {
    onHand,
    purchaseInTransit: sumByType('purchase-in-transit'),
    productionWip: sumByType('production-wip'),
    // 已确认计划计入供应，建议态不计入（本轮产出的计划均为建议态，故不计）
    internalConfirmedPlan: sumByType('internal-confirmed-plan'),
  };
}

/**
 * 逐层向上汇总到成品。
 * `parentsOf` 给出「子件 → 父件及其用量」的映射；
 * 同一物料缺口只汇总一次（用 visited 去重）。
 */
export function rollUpShortages(
  rows: readonly KittingInput[],
  parentsOf: ReadonlyMap<string, readonly { parentMaterialId: string; usage: number }[]>,
  demandDateOf: ReadonlyMap<string, string>,
): readonly KittingRow[] {
  const base: KittingRow[] = rows.map((row) => {
    const supplyQty = supplyTotal(row.supply);
    const shortage = computeShortage(row.demandQty, supplyQty);
    return {
      materialId: row.materialId,
      demandQty: q4(row.demandQty),
      supplyQty,
      shortageQty: shortage,
      shortageDemandDate: shortage > 0 ? (demandDateOf.get(row.materialId) ?? null) : null,
      affectedParentMaterialId: null,
    };
  });

  // 向上汇总：把缺口按父件用量换算后挂到直接父件，再继续向上直到成品
  const byMaterial = new Map(base.map((row) => [row.materialId, row]));
  const visited = new Set<string>();

  const climb = (materialId: string, shortage: number, origin: string): void => {
    if (shortage <= 0) return;
    const parents = parentsOf.get(materialId) ?? [];
    for (const parent of parents) {
      const parentRow = byMaterial.get(parent.parentMaterialId);
      if (!parentRow) continue;
      // 按父件 BOM 用量换算到父件口径
      const converted = q4(shortage / q6(parent.usage));
      const key = `${origin}->${parent.parentMaterialId}`;
      if (visited.has(key)) continue;
      visited.add(key);
      if (parentRow.affectedParentMaterialId === null) {
        byMaterial.set(parent.parentMaterialId, {
          ...parentRow,
          affectedParentMaterialId: materialId,
        });
      }
      // 父件缺口累加后继续向上
      const nextShortage = q4(parentRow.shortageQty + converted);
      byMaterial.set(parent.parentMaterialId, { ...byMaterial.get(parent.parentMaterialId)!, shortageQty: nextShortage });
      climb(parent.parentMaterialId, converted, materialId);
    }
  };

  for (const row of base) {
    if (row.shortageQty > 0) climb(row.materialId, row.shortageQty, row.materialId);
  }

  return [...byMaterial.values()];
}
