/**
 * 静态 BOM 反查（where-used）—— 报告 33 §3 A-9 / 批次记录 doc 50。
 *
 * ## 补的是哪个洞
 *
 * 现有链路只能**从上往下**：`buildBomGraph` 建的是「父件 → 子件」的邻接表，
 * 而 `parentsOf`（齐套折算、来源拆回用的那份）是**从运算结果 `plan_source` 里现攒的**
 * ——没跑过运算就没有它。计划员改料号 / 停一个子件前先问的却是反过来的那句：
 * 「这颗料被哪些父件用着、往上追到哪些成品」。本模块用纯 BOM 档案回答它，**不调运算引擎**。
 *
 * ## 四条口径
 *
 *  1. **生效版本口径与运算同源**：父件用哪个 BOM 版本，走的是 `selectBomVersion()`
 *     （区间内取 `effectiveFrom` 最晚的一份），与 `buildBomGraph` / 展开层同一个判定。
 *     反查要是自己按「所有未停用版本」算，就会把不参与运算的历史引用也算成「在用」，
 *     那是比漏报更糟的误导（用户会以为停一颗料会影响五个成品）。
 *  2. **未生效引用不静默丢**：其他版本里对该物料的引用照样列出来，但标
 *     `effective: false` + 原因（版本未生效 / 已过失效期），由界面分开显示。
 *  3. **向上追到顶并给出累计用量**：一条链的累计用量 = 各级用量之积
 *     （`∏ usage`，与 7.2 展开层对子件贡献的算法同向），
 *     「1 个总成用 2 块驱动板、1 块驱动板用 3 颗芯片」这种问题一次答完。
 *  4. **环不静默跳过**：与 `buildBomGraph` 的三色检测同口径（遇到回到路径上的节点即记一条环），
 *     链路文本复用 `formatBomCycle()`，不另写一份渲染；到深度上限时**如实标截断**，
 *     不假装追到顶了。
 *
 * 纯函数：只读 BOM 档案，不写任何表、不触发引擎、不新增单据 / 对象 / 状态。
 */
import { q6 } from '../../shared/decimal';
import { formatBomCycle, selectBomVersion } from '../masterdata/bom';
import type { BomLine, BomVersion } from '../masterdata/types';

/** 向上追溯的默认深度上限（防畸形 BOM 把界面拖死；到顶截断会如实标注） */
export const WHERE_USED_MAX_DEPTH = 12;

export interface WhereUsedInput {
  readonly materialId: string;
  readonly bomVersions: readonly BomVersion[];
  readonly bomLines: readonly BomLine[];
  /** 生效基准日（版本选择用，与运算的快照日同口径）；不传即不按生效期过滤，全部版本都算「候选」 */
  readonly asOfDate?: string;
  readonly maxDepth?: number;
}

/** 一条「父件在本物料之上」的引用 */
export interface WhereUsedReference {
  readonly parentMaterialId: string;
  readonly versionId: string;
  readonly versionNo: string;
  readonly lineId: string;
  readonly usage: number;
  readonly scrapRate: number;
  readonly offsetDays: number;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  /** 该父件在基准日**实际选用**的就是这个版本吗；false = 引用存在但不参与运算 */
  readonly effective: boolean;
  /** `effective=false` 时的原因（不写「未知」这种没用的话） */
  readonly reason: string | null;
}

/** 一条向上追到顶的链 */
export interface WhereUsedChain {
  /** 从本物料向上的物料号序列（`[自身, 父件, 祖父件, …]`） */
  readonly path: readonly string[];
  readonly depth: number;
  /** 各级用量之积（本物料对链顶成品的单件消耗） */
  readonly cumulativeUsage: number;
  /** 链上每一级的引用（与 path 对齐，长度 = path.length - 1） */
  readonly references: readonly WhereUsedReference[];
  /** 链顶是否已无父件（true = 追到成品/独立需求件） */
  readonly reachedTop: boolean;
}

export interface WhereUsedResult {
  readonly materialId: string;
  readonly asOfDate: string | null;
  /** 生效口径下的直接父件引用（去重后按父件 + 版本排序，稳定可核对） */
  readonly references: readonly WhereUsedReference[];
  /** 参与运算的直接父件数（去重物料号） */
  readonly parentCount: number;
  /** 向上追到顶的链（生效引用为主；同一条链按路径稳定排序） */
  readonly chains: readonly WhereUsedChain[];
  /** 存在但**不参与运算**的引用（版本未生效 / 已过期），显式列出不静默丢 */
  readonly inactiveReferences: readonly WhereUsedReference[];
  /** 环：每条是一个物料号序列，渲染串见 `cycleTexts` */
  readonly cycles: readonly (readonly string[])[];
  readonly cycleTexts: readonly string[];
  /** 是否触到深度上限（true = 有链没追到顶，界面要明说） */
  readonly truncated: boolean;
  /** 本物料在 BOM 档案里根本没被引用 */
  readonly unused: boolean;
}

const byOrder = (a: WhereUsedReference, b: WhereUsedReference): number =>
  a.parentMaterialId.localeCompare(b.parentMaterialId) || a.versionNo.localeCompare(b.versionNo);

export function buildWhereUsedIndex(input: WhereUsedInput): WhereUsedResult {
  const maxDepth = input.maxDepth ?? WHERE_USED_MAX_DEPTH;
  const asOfDate = input.asOfDate ?? null;

  /** 子件 → 引用它的行（反向索引；正式代码此前**没有**这份，正向图见 `buildBomGraph`） */
  const parentsByChild = new Map<string, readonly BomLine[]>();
  for (const line of input.bomLines) {
    const list = parentsByChild.get(line.childMaterialId) ?? [];
    parentsByChild.set(line.childMaterialId, [...list, line]);
  }
  const versionById = new Map(input.bomVersions.map((version) => [version.versionId, version]));
  /** 父件在基准日实际选用的版本（与展开层同一个判定函数） */
  const selectedVersionOf = new Map<string, BomVersion | null>();
  const selectedOf = (parentMaterialId: string): BomVersion | null => {
    if (selectedVersionOf.has(parentMaterialId)) return selectedVersionOf.get(parentMaterialId) ?? null;
    const picked =
      asOfDate === null ? null : selectBomVersion(input.bomVersions, parentMaterialId, asOfDate);
    selectedVersionOf.set(parentMaterialId, picked);
    return picked;
  };

  const toReference = (line: BomLine): WhereUsedReference | null => {
    const version = versionById.get(line.versionId);
    if (!version) {
      // 行挂在查不到的版本上（数据断链）：如实给一条「不参与运算」的引用，不静默丢
      return {
        parentMaterialId: '',
        versionId: line.versionId,
        versionNo: '',
        lineId: line.lineId,
        usage: line.usage,
        scrapRate: line.scrapRate,
        offsetDays: line.offsetDays ?? 0,
        effectiveFrom: '',
        effectiveTo: null,
        effective: false,
        reason: `BOM 行 ${line.lineId} 指向的版本 ${line.versionId} 查不到档案（数据断链），该引用不参与运算。`,
      };
    }
    const selected = selectedOf(version.parentMaterialId);
    if (asOfDate === null) {
      return {
        ...baseRef(line, version),
        effective: true,
        reason: null,
      };
    }
    if (selected?.versionId === version.versionId) {
      return { ...baseRef(line, version), effective: true, reason: null };
    }
    const expired = version.effectiveTo !== null && version.effectiveTo !== '' && version.effectiveTo < asOfDate;
    return {
      ...baseRef(line, version),
      effective: false,
      reason: selected
        ? `父件 ${version.parentMaterialId} 在 ${asOfDate} 实际选用版本 ${selected.versionNo}，本引用挂在版本 ${version.versionNo} 上，不参与运算。`
        : expired
          ? `版本 ${version.versionNo} 已于 ${version.effectiveTo} 失效，不参与运算。`
          : `父件 ${version.parentMaterialId} 在 ${asOfDate} 没有生效版本，本引用不参与运算。`,
    };
  };

  const referencesOf = (materialId: string): WhereUsedReference[] =>
    (parentsByChild.get(materialId) ?? [])
      .map(toReference)
      .filter((item): item is WhereUsedReference => item !== null)
      .sort(byOrder);
  /**
   * 向上的每一级里，「存在但不参与运算」的引用也要收出来（不静默丢）。
   * 只在生效引用上继续爬，否则会被历史版本的引用带进无边的遍历。
   */
  const collectInactive = (root: string): WhereUsedReference[] => {
    const found: WhereUsedReference[] = [];
    const seen = new Set<string>([root]);
    const queue: string[] = [root];
    while (queue.length > 0 && seen.size < 500) {
      const current = queue.shift()!;
      for (const ref of referencesOf(current)) {
        if (ref.effective) {
          if (!seen.has(ref.parentMaterialId)) {
            seen.add(ref.parentMaterialId);
            queue.push(ref.parentMaterialId);
          }
        } else {
          found.push(ref);
        }
      }
    }
    return found;
  };

  const references = referencesOf(input.materialId).filter((item) => item.effective);
  const inactiveReferences = [
    ...referencesOf(input.materialId).filter((item) => !item.effective),
    // 没生效的那份也要看得到：向上追的每一级同样收集
    ...collectInactive(input.materialId),
  ];

  /** 沿生效引用向上枚举到顶；环与深度上限各自如实记录 */
  const chains: WhereUsedChain[] = [];
  const cycles: (readonly string[])[] = [];
  let truncated = false;

  const walk = (
    materialId: string,
    path: readonly string[],
    referencesSoFar: readonly WhereUsedReference[],
    cumulative: number,
    onPath: ReadonlySet<string>,
  ): void => {
    const nextRefs = referencesOf(materialId).filter((item) => item.effective);
    if (nextRefs.length === 0) {
      // 没有任何一跳的「只有自己」不算一条链（反查无人用时给空清单，不给假链）
      if (referencesSoFar.length === 0) return;
      chains.push({
        path,
        depth: path.length - 1,
        cumulativeUsage: q6(cumulative),
        references: referencesSoFar,
        reachedTop: true,
      });
      return;
    }
    for (const ref of nextRefs) {
      if (onPath.has(ref.parentMaterialId)) {
        const start = path.indexOf(ref.parentMaterialId);
        cycles.push([...path.slice(start === -1 ? 0 : start), ref.parentMaterialId]);
        continue;
      }
      if (path.length - 1 >= maxDepth) {
        truncated = true;
        chains.push({
          path: [...path, ref.parentMaterialId],
          depth: path.length - 1,
          cumulativeUsage: q6(cumulative * ref.usage),
          references: [...referencesSoFar, ref],
          reachedTop: false,
        });
        continue;
      }
      walk(
        ref.parentMaterialId,
        [...path, ref.parentMaterialId],
        [...referencesSoFar, ref],
        cumulative * ref.usage,
        new Set([...onPath, ref.parentMaterialId]),
      );
    }
  };

  walk(input.materialId, [input.materialId], [], 1, new Set([input.materialId]));

  const dedupedCycles = dedupeCycles(cycles);
  chains.sort((a, b) => a.path.join('/').localeCompare(b.path.join('/')));

  return {
    materialId: input.materialId,
    asOfDate,
    references,
    parentCount: new Set(references.map((item) => item.parentMaterialId)).size,
    chains,
    inactiveReferences: dedupeRefs(inactiveReferences),
    cycles: dedupedCycles,
    cycleTexts: dedupedCycles.map((cycle) => formatBomCycle([...cycle])),
    truncated,
    unused: references.length === 0,
  };
}

function baseRef(line: BomLine, version: BomVersion) {
  return {
    parentMaterialId: version.parentMaterialId,
    versionId: version.versionId,
    versionNo: version.versionNo,
    lineId: line.lineId,
    usage: line.usage,
    scrapRate: line.scrapRate,
    offsetDays: line.offsetDays ?? 0,
    effectiveFrom: version.effectiveFrom,
    effectiveTo: version.effectiveTo,
  };
}


function dedupeRefs(items: readonly WhereUsedReference[]): readonly WhereUsedReference[] {
  const seen = new Set<string>();
  const out: WhereUsedReference[] = [];
  for (const item of items) {
    const key = `${item.lineId}|${item.parentMaterialId}|${item.versionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.sort(byOrder);
}

function dedupeCycles(cycles: readonly (readonly string[])[]): readonly (readonly string[])[] {
  const seen = new Set<string>();
  const out: (readonly string[])[] = [];
  for (const cycle of cycles) {
    const key = cycle.join('→');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cycle);
  }
  return out;
}
