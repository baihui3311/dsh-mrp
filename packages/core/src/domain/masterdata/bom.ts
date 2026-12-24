/**
 * BOM 版本选取与结构图 —— PRD 4.2（`shared/ch04_masterdata.md`）/ 5.6.3 / 7.2 / 10.3。
 *
 * **归属（B-7）**：改造前「按快照日取生效版本」只存在于展开内核 `engine/explode.ts`
 * 的私有函数 `selectEffectiveVersion` 里，主数据侧没有对应能力，
 * 于是「谁负责选版本、选不到怎么办」无主：内核选不到就 `continue` **静默跳过**，
 * 与 10.3 已登记的风险口径相反 ——
 * 「BOM 缺版本或缺行会导致缺口漏报 → **展开阶段遇到缺版本即终止并报出问题，不做静默跳过**」。
 *
 * 本模块把两件事收成**唯一一份实现**：
 *  ① `selectBomVersion()` —— 按快照日取生效版本（`effectiveFrom ≤ 快照日 ≤ effectiveTo`，
 *     `effectiveTo` 为空表示长期有效；多版本并存取生效起最晚的）；
 *  ② `buildBomGraph()` —— 由版本与行建结构图，**环检测终止并给出完整链路**，
 *     同时报出「无生效版本 / 版本无行」的物料（缺版本清单），供运算按 5.7.5 出问题。
 *
 * `engine/explode.ts` 改为调用本模块（不再各自实现），`selectEffectiveVersion`
 * 保留为**向后兼容的再导出**，历史调用方与断言不受影响。
 */
import type { BomLine, BomVersion, Material } from './types';

/** 快照日生效的 BOM 版本；`null` = 无生效版本（调用方必须报问题，不得静默跳过） */
export function selectBomVersion(
  versions: readonly BomVersion[],
  parentMaterialId: string,
  snapshotDate: string,
): BomVersion | null {
  const candidates = versions.filter(
    (v) =>
      v.parentMaterialId === parentMaterialId &&
      v.effectiveFrom <= snapshotDate &&
      (v.effectiveTo === null || snapshotDate <= v.effectiveTo),
  );
  if (candidates.length === 0) return null;
  // 多版本并存时取生效起最晚的（与改造前内核口径一致，未改判定）
  return candidates.reduce((a, b) => (b.effectiveFrom > a.effectiveFrom ? b : a));
}

/** 某版本在某快照日是否生效 */
export function isVersionEffectiveAt(version: BomVersion, snapshotDate: string): boolean {
  return version.effectiveFrom <= snapshotDate && (version.effectiveTo === null || snapshotDate <= version.effectiveTo);
}

/** 结构图的一条边：BOM 行 + 它所属版本的版本号（展开贡献要带版本号，PRD 5.6.3 表） */
export interface BomEdge {
  readonly line: BomLine;
  readonly versionNo: string;
}

/** 缺版本物料：`no-version` = 快照日无生效版本；`no-lines` = 有生效版本但版本下无 BOM 行 */
export interface BomVersionGap {
  readonly materialId: string;
  readonly code: 'no-version' | 'no-lines';
  readonly versionNo: string | null;
}

export interface BomGraphInput {
  readonly materials: ReadonlyMap<string, Material> | readonly Material[];
  readonly bomVersions: readonly BomVersion[];
  readonly bomLines: readonly BomLine[];
  readonly snapshotDate: string;
}

export interface BomGraph {
  /** 父件 → 子件边（只含有生效版本且有行的物料，与改造前内核同口径） */
  readonly children: ReadonlyMap<string, readonly BomEdge[]>;
  /** 有子件边的父件集合 */
  readonly parents: readonly string[];
  /** 每条环是一条**完整链路**（首尾同一物料），如 `['A','B','A']` */
  readonly cycles: readonly (readonly string[])[];
  /** 缺版本 / 缺行的物料（按物料标识排序，便于稳定断言） */
  readonly gaps: readonly BomVersionGap[];
}

/** 显式类型守卫：`ReadonlyMap | readonly Material[]` 两种入参形态统一成数组 */
function isMaterialMap(materials: BomGraphInput['materials']): materials is ReadonlyMap<string, Material> {
  return materials instanceof Map;
}

function toList(materials: BomGraphInput['materials']): readonly Material[] {
  return isMaterialMap(materials) ? Array.from(materials.values()) : [...materials];
}

/**
 * 建结构图 + 环检测（DFS 三色标记）+ 缺版本清单。
 *
 * 环检测口径（与改造前内核一致，未改判定，只换了归属）：
 *  - 白（0）未访问 / 灰（1）在栈上 / 黑（2）已完成；
 *  - 遇到灰节点即成环，链路取**栈上从该节点到栈顶再回到该节点**，首尾重复；
 *  - 每个父件只访问一次，故环链路唯一且**必然终止**（无递归爆炸）。
 */
export function buildBomGraph(input: BomGraphInput): BomGraph {
  const children = new Map<string, BomEdge[]>();
  const linesByVersion = new Map<string, BomLine[]>();
  for (const line of input.bomLines) {
    const list = linesByVersion.get(line.versionId);
    if (list) list.push(line);
    else linesByVersion.set(line.versionId, [line]);
  }

  const parents: string[] = [];
  const gaps: BomVersionGap[] = [];

  for (const material of toList(input.materials)) {
    const version = selectBomVersion(input.bomVersions, material.materialId, input.snapshotDate);
    if (!version) {
      gaps.push({ materialId: material.materialId, code: 'no-version', versionNo: null });
      continue;
    }
    const lines = linesByVersion.get(version.versionId) ?? [];
    if (lines.length === 0) {
      // 有生效版本但无行 = 10.3「BOM 缺行」，同样不得静默跳过
      gaps.push({ materialId: material.materialId, code: 'no-lines', versionNo: version.versionNo });
      continue;
    }
    parents.push(material.materialId);
    children.set(
      material.materialId,
      lines.map((line) => ({ line, versionNo: version.versionNo })),
    );
  }

  const cycles: (readonly string[])[] = [];
  const color = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];

  const visit = (node: string) => {
    color.set(node, 1);
    stack.push(node);
    for (const edge of children.get(node) ?? []) {
      const child = edge.line.childMaterialId;
      const state = color.get(child) ?? 0;
      if (state === 1) {
        const start = stack.indexOf(child);
        cycles.push([...stack.slice(start), child]);
      } else if (state === 0) {
        visit(child);
      }
    }
    stack.pop();
    color.set(node, 2);
  };

  for (const parent of parents) {
    if ((color.get(parent) ?? 0) === 0) visit(parent);
  }

  return {
    children,
    parents,
    cycles,
    gaps: gaps.sort((a, b) => a.materialId.localeCompare(b.materialId)),
  };
}

/** 只取环链路（B-7 的「环检测且终止并指出链路」能力入口） */
export function detectBomCycles(input: BomGraphInput): readonly (readonly string[])[] {
  return buildBomGraph(input).cycles;
}

/** 把链路渲染成可读文本（问题清单 `path` 字段与消息共用一份渲染） */
export function formatBomCycle(cycle: readonly string[]): string {
  return cycle.join(' → ');
}

/**
 * 缺版本物料中**需要展开**的那些：自制与委外件必须有 BOM 才能展开，
 * 采购件没有 BOM 是正常的（8.1「物料一对多 BOM 行」只约束需要展开的件）。
 * 运算据此按 5.7.5 出「BOM 缺版本」问题（10.3：不做静默跳过）。
 */
export function expandableGaps(
  gaps: readonly BomVersionGap[],
  materials: ReadonlyMap<string, Material> | readonly Material[],
): readonly BomVersionGap[] {
  const byId = new Map<string, Material>();
  for (const material of toList(materials)) byId.set(material.materialId, material);
  return gaps.filter((gap) => {
    const material = byId.get(gap.materialId);
    return material !== undefined && material.acquisition !== 'purchase';
  });
}