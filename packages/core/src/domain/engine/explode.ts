/**
 * BOM 逐层展开 —— PRD 7.2 / 5.6.3。
 *
 * 子件毛需求 = Σ（父件建议量 × 用量 ×（1 + 损耗率））+ 自身独立需求；
 * 父件建议量取父件净需求经批量取整后的值；
 * 同一物料在多条路径出现时按物料合并；
 * 自制与委外件继续向下展开，采购件停止；
 * 出现循环引用时终止并指出链路。
 */
import { q4, q6 } from '../../shared/decimal';
import type { BomLine, BomVersion, Material } from '../masterdata/types';
import { buildBomGraph, selectBomVersion, type BomVersionGap } from '../masterdata/bom';
import type { LotSizingRuleSelection } from './lotSizing';
import { computeNetRequirement } from './netRequirement';
import { applyLotSizing } from './lotSizing';

export interface InventoryPosition {
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
}

export interface ExplosionContribution {
  readonly parentMaterialId: string;
  readonly childMaterialId: string;
  readonly parentSuggestedQty: number;
  readonly usage: number;
  readonly scrapRate: number;
  readonly contribution: number;
  readonly bomVersionNo: string;
  /**
   * 该 BOM 行的偏置期（天）。数量口径**不受偏置影响**（偏置只动日期），
   * 带上它是为了让阶段四在同一个数据结构里就能算子件需求日（PRD 7.6 · doc 33 A-1）。
   */
  readonly offsetDays: number;
}

export interface ExplodedMaterial {
  readonly materialId: string;
  readonly level: number;
  /** 自身独立需求（订单剩余 + 预测剩余） */
  readonly independentDemand: number;
  /** 上游展开贡献量之和 */
  readonly upstreamContribution: number;
  readonly grossRequirement: number;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
  readonly netRequirement: number;
  readonly safetyStock: number;
  readonly suggestedQty: number;
  readonly roundingBasis: string;
  readonly contributions: readonly ExplosionContribution[];
}

export interface ExplodeInput {
  readonly mps?: boolean;
  readonly substitute?: boolean;
  readonly snapshotDate: string;
  readonly materials: ReadonlyMap<string, Material>;
  readonly bomVersions: readonly BomVersion[];
  readonly bomLines: readonly BomLine[];
  /** 冲销后的独立需求毛需求（按物料） */
  readonly independentGross: ReadonlyMap<string, number>;
  readonly inventory: ReadonlyMap<string, InventoryPosition>;
  /** 损耗计入：为真时毛需求按损耗率放大 */
  readonly includeScrap: boolean;
  /**
   * 批量规则（运算参数 5.6.1，A-2 接线）。
   * 缺省 = 按 7.4 顺序应用全部已配置规则（改造前口径）；传具体规则则只应用该规则。
   */
  readonly lotSizingRule?: LotSizingRuleSelection | null;
  /**
   * **期间批量回灌**（doc 39 / PRD 7.4 第五条）：给定物料的建议量时，展开层用该量向下传导
   * 子件贡献，而不是自己凑整的那个数。
   *
   * 缺省（不传 / 该物料不在表内）= 完全保持改造前口径；本参数**只由
   * `domain/engine/periodFeedback.ts` 的不动点循环使用**，不是给调用方手工指定数量的后门
   * （计划行的建议量仍以期间合并结果为准，见 `runMrp` 阶段四）。
   */
  readonly suggestedQtyOverride?: ReadonlyMap<string, number> | null;
}

export interface ExplodeResult {
  readonly materials: readonly ExplodedMaterial[];
  /** 循环引用链路，每个元素是一条环 */
  readonly cycles: readonly (readonly string[])[];
  /**
   * **缺版本且确实需要展开**的物料（B-7 / 10.3：不做静默跳过）。
   * 判定口径：自制或委外件 + 有毛需求（独立需求或上游贡献 > 0）+ 快照日无生效 BOM 版本
   * （或该版本下无 BOM 行）。采购件没有 BOM 属正常，不列入。
   * 运算据此按 5.7.5 出「BOM 缺版本」问题。
   */
  readonly bomGaps: readonly BomVersionGap[];
}

const ZERO_INVENTORY: InventoryPosition = { onHand: 0, inTransit: 0, allocated: 0 };

/**
 * 取快照日生效的 BOM 版本 —— **实现已归到 `domain/masterdata/bom.ts` 的 `selectBomVersion`**
 * （B-7：版本选取属主数据侧能力，内核不再各自实现一份）。
 * 这里保留同名再导出，历史调用方与既有断言不受影响。
 */
export const selectEffectiveVersion = selectBomVersion;

export function explodeBom(input: ExplodeInput): ExplodeResult {
  // B-7：结构图、环检测与缺版本清单统一由主数据侧 `buildBomGraph` 产出（唯一一份实现）
  const graph = buildBomGraph({
    materials: input.materials,
    bomVersions: input.bomVersions,
    bomLines: input.bomLines,
    snapshotDate: input.snapshotDate,
  });
  const { children, cycles } = graph;

  // 环上的边不参与展开（终止并指出链路）
  const cyclicPairs = new Set<string>();
  for (const cycle of cycles) {
    for (let i = 0; i + 1 < cycle.length; i += 1) {
      cyclicPairs.add(`${cycle[i]}->${cycle[i + 1]}`);
    }
  }

  const accumulated = new Map<string, { independent: number; upstream: number; contributions: ExplosionContribution[] }>();
  const ensure = (materialId: string) => {
    let entry = accumulated.get(materialId);
    if (!entry) {
      entry = { independent: input.independentGross.get(materialId) ?? 0, upstream: 0, contributions: [] };
      accumulated.set(materialId, entry);
    }
    return entry;
  };

  for (const [materialId, gross] of input.independentGross) {
    if (gross > 0) ensure(materialId);
  }

  const alternative = (line: BomLine) => {
    const id = line.substituteMaterialId;
    return input.substitute && id && id !== line.childMaterialId && (line.substituteRatio ?? 0) > 0
      && input.materials.get(id)?.status === 'enabled' ? id : null;
  };

  // 只统计需求可达且参与展开的边。父件全部结算后才能对汇合件取整一次。
  const reachable = new Set(accumulated.keys());
  const incoming = new Map<string, number>();
  const edges = new Map<string, string[]>();
  for (const parent of reachable) {
    if (input.mps || input.materials.get(parent)?.acquisition === 'purchase') continue;
    const outgoing: string[] = [];
    for (const { line } of children.get(parent) ?? []) {
      const child = line.childMaterialId;
      if (cyclicPairs.has(`${parent}->${child}`)) continue;
      for (const id of [child, alternative(line)]) {
        if (!id) continue;
        reachable.add(id);
        outgoing.push(id);
        incoming.set(id, (incoming.get(id) ?? 0) + 1);
      }
    }
    edges.set(parent, outgoing);
  }

  const levelOf = new Map<string, number>();
  const queue = [...reachable].filter(id => !incoming.has(id));
  for (const materialId of queue) {
    for (const child of edges.get(materialId) ?? []) {
      const remaining = incoming.get(child)! - 1;
      incoming.set(child, remaining);
      if (remaining === 0) queue.push(child);
    }
    if (input.mps || !accumulated.has(materialId)) continue;
    const material = input.materials.get(materialId);
    if (!material) continue;
    // 采购件停止展开
    if (material.acquisition === 'purchase') continue;

    const entry = ensure(materialId);
    const gross = q4(entry.independent + entry.upstream);
    if (gross <= 0) continue;

    const position = input.inventory.get(materialId) ?? ZERO_INVENTORY;
    const net = computeNetRequirement({
      grossRequirement: gross,
      onHand: position.onHand,
      inTransit: position.inTransit,
      allocated: position.allocated,
      // 批28 · P0-2：安全库存按目标库存水平计入净需求（取整前不再重复叠加）
      safetyStock: material.safetyStock,
    }).netRequirement;
    const lot = applyLotSizing({
      netRequirement: net,
      safetyStock: 0,
      minOrderQty: material.minOrderQty,
      packMultiple: material.packMultiple,
      fixedLot: material.fixedLot,
      lotSizingRule: input.lotSizingRule,
    });

    const level = levelOf.get(materialId) ?? 0;

    /**
     * doc 39：回灌轮的父件量 = 上一轮「按期间合并后的合计建议量」。
     * 未给 override 时仍是 `lot.suggestedQty`（改造前口径，逐值不变）。
     */
    const effectiveQty =
      input.suggestedQtyOverride?.has(materialId) === true
        ? q4(input.suggestedQtyOverride.get(materialId)!)
        : lot.suggestedQty;

    for (const edge of children.get(materialId) ?? []) {
      const childId = edge.line.childMaterialId;
      if (cyclicPairs.has(`${materialId}->${childId}`)) continue;

      const scrapFactor = input.includeScrap ? 1 + edge.line.scrapRate : 1;
      const required = q4(effectiveQty * edge.line.usage * scrapFactor);
      const alt = alternative(edge.line);
      const stock = input.inventory.get(childId) ?? ZERO_INVENTORY;
      const used = accumulated.get(childId);
      const available = Math.max(0, q4(stock.onHand + stock.inTransit - stock.allocated
        - (used?.independent ?? 0) - (used?.upstream ?? 0)));
      const shortage = alt ? q4(Math.max(0, required - available)) : 0;
      const add = (id: string, contribution: number) => {
        const childEntry = ensure(id);
        childEntry.upstream = q4(childEntry.upstream + contribution);
        childEntry.contributions.push({
          parentMaterialId: materialId,
          childMaterialId: id,
          parentSuggestedQty: effectiveQty,
          usage: q6(shortage && effectiveQty ? contribution / (effectiveQty * scrapFactor) : edge.line.usage),
          scrapRate: q6(edge.line.scrapRate),
          contribution,
          bomVersionNo: edge.versionNo,
          offsetDays: edge.line.offsetDays,
        });
        levelOf.set(id, Math.max(levelOf.get(id) ?? 0, level + 1));
      };
      if (!shortage || required > shortage) add(childId, q4(required - shortage));
      if (alt && shortage) add(alt, q4(shortage * edge.line.substituteRatio!));
    }
  }
  if (queue.length !== reachable.size) throw new Error('替代料引入循环引用，无法展开');

  const result: ExplodedMaterial[] = [];
  for (const [materialId, entry] of accumulated) {
    const material = input.materials.get(materialId);
    const position = input.inventory.get(materialId) ?? ZERO_INVENTORY;
    const gross = q4(entry.independent + entry.upstream);
    const net = computeNetRequirement({
      grossRequirement: gross,
      onHand: position.onHand,
      inTransit: position.inTransit,
      allocated: position.allocated,
      // 批28 · P0-2：安全库存按目标库存水平计入净需求（取整前不再重复叠加）
      safetyStock: material?.safetyStock ?? 0,
    }).netRequirement;
    const lot = applyLotSizing({
      netRequirement: net,
      safetyStock: 0,
      minOrderQty: material?.minOrderQty ?? 0,
      packMultiple: material?.packMultiple ?? 0,
      fixedLot: material?.fixedLot ?? 0,
      lotSizingRule: input.lotSizingRule,
    });

    result.push({
      materialId,
      level: levelOf.get(materialId) ?? 0,
      independentDemand: q4(entry.independent),
      upstreamContribution: q4(entry.upstream),
      grossRequirement: gross,
      onHand: position.onHand,
      inTransit: position.inTransit,
      allocated: position.allocated,
      netRequirement: net,
      safetyStock: material?.safetyStock ?? 0,
      // 回灌轮里计划行用的就是这个量，展开结果必须同值，否则「建议量」与「贡献依据」两套数
      suggestedQty:
        input.suggestedQtyOverride?.has(materialId) === true
          ? q4(input.suggestedQtyOverride.get(materialId)!)
          : lot.suggestedQty,
      roundingBasis: lot.roundingBasis,
      contributions: entry.contributions,
    });
  }

  result.sort((a, b) => a.level - b.level || a.materialId.localeCompare(b.materialId));

  /**
   * B-7 / 10.3：缺版本**且确实需要展开**的物料要报出来，不做静默跳过。
   * 口径：自制或委外件 + 有毛需求 + 快照日无生效版本（或版本下无行）。
   * 采购件无 BOM 属正常；无需求的缺版本件本轮不出计划行，也不报（避免噪声）。
   */
  const bomGaps = graph.gaps.filter((gap) => {
    const material = input.materials.get(gap.materialId);
    if (!material || material.acquisition === 'purchase') return false;
    const entry = accumulated.get(gap.materialId);
    const gross = entry
      ? q4(entry.independent + entry.upstream)
      : q4(input.independentGross.get(gap.materialId) ?? 0);
    return gross > 0;
  });

  return { materials: result, cycles: input.mps ? [] : cycles, bomGaps: input.mps ? [] : bomGaps };
}
