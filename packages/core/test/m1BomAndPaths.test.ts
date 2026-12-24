/**
 * M1 · B-7 / B-8 —— BOM 版本选取与环检测归属、多路径合并拆回单测。
 *
 * **B-7**：改造前「按快照日取生效版本」只存在于展开内核 `engine/explode.ts` 的私有函数里，
 * 主数据侧没有对应能力，于是「谁负责选版本、选不到怎么办」无主：
 * 内核选不到就 `continue` **静默跳过**，与 10.3 已登记的风险口径相反
 * （「BOM 缺版本或缺行会导致缺口漏报 → 展开阶段遇到缺版本即终止并报出问题，不做静默跳过」）。
 * 现在版本选取与环检测收口到 `domain/masterdata/bom.ts` 唯一一份实现，
 * 内核 `selectEffectiveVersion` 保留为**向后兼容的再导出**，并新增 `bomGaps` 缺版本清单。
 *
 * **B-8**：`plan_source` 与 `explosion_path` 两张表都在，运算时把同一物料在多条路径下的
 * 贡献量合并成一行（7.2），但合并之后拆不回去，10.2 的验收口径
 * 「抽查任一子件计划行 → 能查到父件计划、用量与贡献量，多路径合并可拆」无法达成。
 * 现在由 `domain/plan/explosionPaths.ts` 纯函数拆回，并核对「各路径贡献量之和 == 合并后毛需求」
 * （7.2 算例二：252,000 + 136,400 = 388,400）。
 */
import { describe, expect, it } from 'vitest';
import type { BomLine, BomVersion, Material } from '../src/domain/masterdata/types';
import {
  buildBomGraph,
  detectBomCycles,
  expandableGaps,
  formatBomCycle,
  isVersionEffectiveAt,
  selectBomVersion,
} from '../src/domain/masterdata/bom';
import { explodeBom, selectEffectiveVersion } from '../src/domain/engine/explode';
import {
  splitAllMergedContributions,
  splitMergedContributions,
  type SplitPathRow,
  type SplitPlanRow,
  type SplitSourceRow,
} from '../src/domain/plan/explosionPaths';

/* ─────────────  fixtures  ───────────── */

const SNAPSHOT = '2026-12-14';

function material(overrides: Partial<Material> = {}): Material {
  return {
    materialId: 'M-1',
    orgId: 'ORG-A',
    code: 'CODE-1',
    name: '物料一',
    materialType: 'semi-finished',
    acquisition: 'self-made',
    baseUnit: 'PCS',
    purchaseLeadTimeDays: null,
    manufacturingLeadTimeDays: 3,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    isSample: false,
    status: 'enabled',
    ...overrides,
  };
}

function version(overrides: Partial<BomVersion> = {}): BomVersion {
  return {
    versionId: 'V-1',
    orgId: 'ORG-A',
    parentMaterialId: 'M-1',
    versionNo: 'V1',
    effectiveFrom: '2026-01-01',
    effectiveTo: null,
    isSample: false,
    ...overrides,
  };
}

function line(overrides: Partial<BomLine> = {}): BomLine {
  return {
    lineId: 'L-1',
    versionId: 'V-1',
    childMaterialId: 'M-2',
    usage: 2,
    scrapRate: 0,
    substituteMaterialId: null,
    substituteRatio: null,
    isSample: false,
    offsetDays: 0,
    ...overrides,
  };
}

/* ───────────── 1 · B-7 版本选取 ───────────── */

describe('B-7 · 按快照日取生效版本', () => {
  const versions = [
    version({ versionId: 'V-OLD', versionNo: 'V0', effectiveFrom: '2025-01-01', effectiveTo: '2025-12-31' }),
    version({ versionId: 'V-NOW', versionNo: 'V1', effectiveFrom: '2026-01-01', effectiveTo: null }),
    version({ versionId: 'V-FUTURE', versionNo: 'V2', effectiveFrom: '2027-01-01', effectiveTo: null }),
  ];

  it('effectiveFrom ≤ 快照日 ≤ effectiveTo；effectiveTo 为空 = 长期有效', () => {
    expect(selectBomVersion(versions, 'M-1', SNAPSHOT)!.versionId).toBe('V-NOW');
    expect(selectBomVersion(versions, 'M-1', '2025-06-01')!.versionId).toBe('V-OLD');
    expect(selectBomVersion(versions, 'M-1', '2025-12-31')!.versionId).toBe('V-OLD');
    expect(selectBomVersion(versions, 'M-1', '2026-01-01')!.versionId).toBe('V-NOW');
    // 未到生效起 → 选不到（不是选最接近的那个）
    expect(selectBomVersion(versions, 'M-1', '2026-12-31')!.versionId).toBe('V-NOW');
  });

  it('选不到给 null（调用方必须报问题，不得静默跳过）', () => {
    expect(selectBomVersion(versions, 'M-UNKNOWN', SNAPSHOT)).toBeNull();
    expect(selectBomVersion([], 'M-1', SNAPSHOT)).toBeNull();
    expect(
      selectBomVersion([version({ effectiveFrom: '2027-01-01' })], 'M-1', SNAPSHOT),
    ).toBeNull();
  });

  it('多版本并存取生效起最晚的（与改造前内核口径一致，未改判定）', () => {
    const overlapping = [
      version({ versionId: 'V-A', versionNo: 'VA', effectiveFrom: '2026-01-01', effectiveTo: '2026-12-31' }),
      version({ versionId: 'V-B', versionNo: 'VB', effectiveFrom: '2026-06-01', effectiveTo: '2026-12-31' }),
    ];
    expect(selectBomVersion(overlapping, 'M-1', '2026-07-01')!.versionId).toBe('V-B');
    expect(selectBomVersion(overlapping, 'M-1', '2026-03-01')!.versionId).toBe('V-A');
  });

  it('isVersionEffectiveAt 与 selectBomVersion 同一判定', () => {
    expect(isVersionEffectiveAt(versions[0]!, '2025-06-01')).toBe(true);
    expect(isVersionEffectiveAt(versions[0]!, '2026-01-01')).toBe(false);
    expect(isVersionEffectiveAt(versions[1]!, SNAPSHOT)).toBe(true);
  });

  it('内核的 selectEffectiveVersion 是**同一份实现**的再导出（历史调用方不受影响）', () => {
    expect(selectEffectiveVersion).toBe(selectBomVersion);
    expect(selectEffectiveVersion(versions, 'M-1', SNAPSHOT)!.versionId).toBe('V-NOW');
  });
});

/* ───────────── 2 · B-7 结构图 / 环检测 / 缺版本清单 ───────────── */

describe('B-7 · 结构图、环检测与缺版本清单', () => {
  const materials = [
    material({ materialId: 'M-1', code: 'ASSY' }),
    material({ materialId: 'M-2', code: 'SUB', acquisition: 'purchase' }),
    material({ materialId: 'M-3', code: 'NOBOM' }),
    material({ materialId: 'M-4', code: 'EMPTY' }),
  ];

  it('只把「有生效版本且有行」的物料当父件', () => {
    const graph = buildBomGraph({
      materials,
      bomVersions: [version({ versionId: 'V-1', parentMaterialId: 'M-1' }), version({ versionId: 'V-4', parentMaterialId: 'M-4' })],
      bomLines: [line({ lineId: 'L-1', versionId: 'V-1', childMaterialId: 'M-2' })],
      snapshotDate: SNAPSHOT,
    });
    expect([...graph.parents]).toEqual(['M-1']);
    expect(graph.children.get('M-1')!.map((e) => e.line.childMaterialId)).toEqual(['M-2']);
    // 展开贡献要带版本号（5.6.3 表）
    expect(graph.children.get('M-1')![0]!.versionNo).toBe('V1');
  });

  it('缺版本物料清单：no-version 与 no-lines 分开报，按物料标识排序', () => {
    const graph = buildBomGraph({
      materials,
      bomVersions: [version({ versionId: 'V-1', parentMaterialId: 'M-1' }), version({ versionId: 'V-4', parentMaterialId: 'M-4' })],
      bomLines: [line({ lineId: 'L-1', versionId: 'V-1', childMaterialId: 'M-2' })],
      snapshotDate: SNAPSHOT,
    });
    // 图层面照实报全部缺版本物料（M-2 采购件也没有 BOM）；
    // 「哪些需要报问题」由 `expandableGaps` 按取得方式再筛（采购件没有 BOM 属正常）
    expect(graph.gaps).toEqual([
      { materialId: 'M-2', code: 'no-version', versionNo: null },
      { materialId: 'M-3', code: 'no-version', versionNo: null },
      { materialId: 'M-4', code: 'no-lines', versionNo: 'V1' },
    ]);
  });

  it('入参既接受 Map 也接受数组（两种既有调用形态）', () => {
    const byMap = new Map(materials.map((m) => [m.materialId, m]));
    const fromMap = buildBomGraph({
      materials: byMap,
      bomVersions: [version({ versionId: 'V-1', parentMaterialId: 'M-1' })],
      bomLines: [line({ lineId: 'L-1', versionId: 'V-1', childMaterialId: 'M-2' })],
      snapshotDate: SNAPSHOT,
    });
    const fromList = buildBomGraph({
      materials,
      bomVersions: [version({ versionId: 'V-1', parentMaterialId: 'M-1' })],
      bomLines: [line({ lineId: 'L-1', versionId: 'V-1', childMaterialId: 'M-2' })],
      snapshotDate: SNAPSHOT,
    });
    expect([...fromMap.parents]).toEqual([...fromList.parents]);
    expect(fromMap.gaps.map((g) => g.materialId)).toEqual(fromList.gaps.map((g) => g.materialId));
  });

  it('环检测终止并给出**完整链路**（首尾同一物料）', () => {
    const cycleMaterials = [
      material({ materialId: 'A' }),
      material({ materialId: 'B' }),
      material({ materialId: 'C' }),
    ];
    const versionsAll = ['A', 'B', 'C'].map((id, i) => version({ versionId: `V-${id}`, parentMaterialId: id, versionNo: `V${i}` }));
    const lines = [
      line({ lineId: 'LA', versionId: 'V-A', childMaterialId: 'B' }),
      line({ lineId: 'LB', versionId: 'V-B', childMaterialId: 'C' }),
      line({ lineId: 'LC', versionId: 'V-C', childMaterialId: 'A' }),
    ];
    const cycles = detectBomCycles({ materials: cycleMaterials, bomVersions: versionsAll, bomLines: lines, snapshotDate: SNAPSHOT });
    expect(cycles).toHaveLength(1);
    // 链路完整且首尾同一物料：A → B → C → A（每个父件只访问一次，故链路唯一且必然终止）
    expect(cycles[0]).toEqual(['A', 'B', 'C', 'A']);
    expect(formatBomCycle(cycles[0]!)).toBe('A → B → C → A');
  });

  it('无环时 cycles 为空；自环也能识别', () => {
    const graph = buildBomGraph({
      materials: [material({ materialId: 'A' }), material({ materialId: 'B' })],
      bomVersions: [version({ versionId: 'V-A', parentMaterialId: 'A' }), version({ versionId: 'V-B', parentMaterialId: 'B' })],
      bomLines: [line({ lineId: 'LA', versionId: 'V-A', childMaterialId: 'B' })],
      snapshotDate: SNAPSHOT,
    });
    expect(graph.cycles).toEqual([]);

    const selfLoop = buildBomGraph({
      materials: [material({ materialId: 'A' })],
      bomVersions: [version({ versionId: 'V-A', parentMaterialId: 'A' })],
      bomLines: [line({ lineId: 'LA', versionId: 'V-A', childMaterialId: 'A' })],
      snapshotDate: SNAPSHOT,
    });
    expect(selfLoop.cycles).toEqual([['A', 'A']]);
  });

  it('expandableGaps：采购件没有 BOM 属正常，只报需要展开的件', () => {
    const gaps = [
      { materialId: 'M-2', code: 'no-version' as const, versionNo: null },
      { materialId: 'M-3', code: 'no-version' as const, versionNo: null },
      { materialId: 'M-4', code: 'no-lines' as const, versionNo: 'V1' },
    ];
    expect(expandableGaps(gaps, materials).map((g) => g.materialId)).toEqual(['M-3', 'M-4']);
    // 物料清单里没有的物料无从判定取得方式 → 不进清单（采购件 M-2 同样不进）
    expect(expandableGaps(gaps, materials.slice(0, 2)).map((g) => g.materialId)).toEqual([]);
  });
});

/* ───────────── 3 · B-7 内核接线：缺版本不再静默跳过 ───────────── */

describe('B-7 · explodeBom 报出缺版本清单（10.3 不做静默跳过）', () => {
  const materials = [
    material({ materialId: 'TOP', code: 'TOP' }),
    material({ materialId: 'GAP', code: 'GAP' }),
    material({ materialId: 'BUY', code: 'BUY', acquisition: 'purchase', purchaseLeadTimeDays: 5 }),
    material({ materialId: 'OK', code: 'OK' }),
  ];
  const byId = new Map(materials.map((m) => [m.materialId, m]));
  const bomVersions = [
    version({ versionId: 'V-TOP', parentMaterialId: 'TOP' }),
    version({ versionId: 'V-OK', parentMaterialId: 'OK' }),
  ];
  const bomLines = [
    line({ lineId: 'L1', versionId: 'V-TOP', childMaterialId: 'GAP' }),
    line({ lineId: 'L2', versionId: 'V-TOP', childMaterialId: 'BUY' }),
    line({ lineId: 'L3', versionId: 'V-OK', childMaterialId: 'OK' }),
  ];

  it('有毛需求且无生效版本的自制件进 bomGaps；采购件不进', () => {
    const result = explodeBom({
      snapshotDate: SNAPSHOT,
      materials: byId,
      bomVersions,
      bomLines,
      independentGross: new Map([['TOP', 100]]),
      inventory: new Map(),
      includeScrap: false,
    });
    expect(result.bomGaps.map((g) => g.materialId)).toEqual(['GAP']);
    expect(result.bomGaps[0]!.code).toBe('no-version');
    // 采购件 GAP 之外的 BUY 没有 BOM 也不报（采购件没有 BOM 属正常）
    expect(result.bomGaps.some((g) => g.materialId === 'BUY')).toBe(false);
  });

  it('没有毛需求的缺版本物料不报（避免问题清单被无关物料刷屏）', () => {
    // IDLE：自制件、无生效版本、且本次运算没有任何需求
    const idle = material({ materialId: 'IDLE', code: 'IDLE' });
    const withIdle = new Map([...byId, ['IDLE', idle]]);
    const result = explodeBom({
      snapshotDate: SNAPSHOT,
      materials: withIdle,
      bomVersions,
      bomLines,
      independentGross: new Map([['TOP', 100]]),
      inventory: new Map(),
      includeScrap: false,
    });
    // GAP 有上游贡献（TOP 100 × 用量 2）→ 报；IDLE 无需求 → 不报
    expect(result.bomGaps.map((g) => g.materialId)).toEqual(['GAP']);
  });

  it('环链路照旧终止并指出链路（口径未改，只换了归属）', () => {
    const cycleMaterials = [material({ materialId: 'A' }), material({ materialId: 'B' })];
    const result = explodeBom({
      snapshotDate: SNAPSHOT,
      materials: new Map(cycleMaterials.map((m) => [m.materialId, m])),
      bomVersions: [
        version({ versionId: 'V-A', parentMaterialId: 'A' }),
        version({ versionId: 'V-B', parentMaterialId: 'B' }),
      ],
      bomLines: [
        line({ lineId: 'LA', versionId: 'V-A', childMaterialId: 'B' }),
        line({ lineId: 'LB', versionId: 'V-B', childMaterialId: 'A' }),
      ],
      independentGross: new Map([['A', 10]]),
      inventory: new Map(),
      includeScrap: false,
    });
    expect(result.cycles).toHaveLength(1);
    expect(result.cycles[0]![0]).toBe('A');
  });
});

/* ───────────── 4 · B-8 多路径合并拆回 ───────────── */

describe('B-8 · 多路径合并可拆（PRD 7.2 算例二 / 10.2 验收）', () => {
  /**
   * 7.2 算例二：贴片电阻 0603 在两条路径下出现
   *  （大灯驱动板 252,000 + 尾灯控制板 136,400 = 388,400）。
   */
  const plan: SplitPlanRow = {
    planId: 'PL-R',
    runId: 'RUN-1',
    materialId: 'RES-0603',
    materialCode: 'RES-0603',
    grossRequirement: 388400,
  };
  const plans: SplitPlanRow[] = [
    plan,
    { planId: 'PL-L', runId: 'RUN-1', materialId: 'ASSY-L', materialCode: 'ASSY-L', grossRequirement: 100 },
    { planId: 'PL-T', runId: 'RUN-1', materialId: 'ASSY-T', materialCode: 'ASSY-T', grossRequirement: 100 },
  ];
  const sources: SplitSourceRow[] = [
    {
      sourceId: 'SRC-1',
      planId: 'PL-R',
      sourceType: 'upstream-explosion',
      sourceDocNo: null,
      parentPlanId: 'PL-L',
      usage: 2,
      contribution: 252000,
    },
    {
      sourceId: 'SRC-2',
      planId: 'PL-R',
      sourceType: 'upstream-explosion',
      sourceDocNo: null,
      parentPlanId: 'PL-T',
      usage: 1,
      contribution: 136400,
    },
  ];
  const paths: SplitPathRow[] = [
    {
      pathId: 'PATH-1',
      runId: 'RUN-1',
      parentPlanId: 'PL-L',
      childPlanId: 'PL-R',
      level: 2,
      usage: 2,
      scrapRate: 0.01,
      contribution: 252000,
      bomVersionNo: 'V1',
    },
    {
      pathId: 'PATH-2',
      runId: 'RUN-1',
      parentPlanId: 'PL-T',
      childPlanId: 'PL-R',
      level: 2,
      usage: 1,
      scrapRate: 0.02,
      contribution: 136400,
      bomVersionNo: 'V2',
    },
  ];

  it('拆回逐路径贡献：两条路径各自带上父件、用量、损耗率、版本号', () => {
    const split = splitMergedContributions({ plan, sources, paths, planByPlanId: new Map(plans.map((p) => [p.planId, p])) });
    expect(split.mergedGrossRequirement).toBe(388400);
    expect(split.independentDemand).toBe(0);
    expect(split.upstreamContribution).toBe(388400);
    expect(split.total).toBe(388400);
    expect(split.balanced).toBe(true);
    expect(split.residual).toBe(0);
    expect(split.unmatchedPaths).toEqual([]);

    expect(split.sources.map((s) => s.parentMaterialCode)).toEqual(['ASSY-L', 'ASSY-T']);
    expect(split.sources.map((s) => s.contribution)).toEqual([252000, 136400]);
    expect(split.sources.map((s) => s.usage)).toEqual([2, 1]);
    expect(split.sources.map((s) => s.bomVersionNo)).toEqual(['V1', 'V2']);
    expect(split.sources.map((s) => s.scrapRate)).toEqual([0.01, 0.02]);
    expect(split.sources.map((s) => s.pathId)).toEqual(['PATH-1', 'PATH-2']);
    expect(split.sources.map((s) => s.parentPlanId)).toEqual(['PL-L', 'PL-T']);
  });

  it('独立需求行排在前面，且无父件 / 无用量 / 无路径', () => {
    const mixed: SplitSourceRow[] = [
      { sourceId: 'SRC-2', planId: 'PL-R', sourceType: 'upstream-explosion', sourceDocNo: null, parentPlanId: 'PL-L', usage: 2, contribution: 252000 },
      { sourceId: 'SRC-1', planId: 'PL-R', sourceType: 'independent-demand', sourceDocNo: 'SO-1', parentPlanId: null, usage: null, contribution: 136400 },
    ];
    const split = splitMergedContributions({
      plan,
      sources: mixed,
      paths,
      planByPlanId: new Map(plans.map((p) => [p.planId, p])),
    });
    expect(split.sources[0]!.sourceType).toBe('independent-demand');
    expect(split.sources[0]!.sourceDocNo).toBe('SO-1');
    expect(split.sources[0]!.parentMaterialId).toBeNull();
    expect(split.sources[0]!.usage).toBeNull();
    expect(split.sources[0]!.pathId).toBeNull();
    expect(split.independentDemand).toBe(136400);
    expect(split.upstreamContribution).toBe(252000);
    // 合计 388,400 == 合并后毛需求 → 平衡
    expect(split.total).toBe(388400);
    expect(split.balanced).toBe(true);
  });

  it('合计与合并后毛需求不一致 → balanced=false 并给差额（不静默返回矛盾数据）', () => {
    const split = splitMergedContributions({
      plan: { ...plan, grossRequirement: 388401 },
      sources,
      paths,
      planByPlanId: new Map(plans.map((p) => [p.planId, p])),
    });
    expect(split.balanced).toBe(false);
    expect(split.residual).toBe(1);
  });

  it('配不到来源行的展开路径进 unmatchedPaths 显式报出，不静默丢弃', () => {
    const extraPath: SplitPathRow = {
      pathId: 'PATH-3',
      runId: 'RUN-1',
      parentPlanId: 'PL-L',
      childPlanId: 'PL-R',
      level: 2,
      usage: 5,
      scrapRate: 0,
      contribution: 999,
      bomVersionNo: 'V1',
    };
    const split = splitMergedContributions({
      plan,
      sources,
      paths: [...paths, extraPath],
      planByPlanId: new Map(plans.map((p) => [p.planId, p])),
    });
    expect(split.unmatchedPaths).toEqual([
      { pathId: 'PATH-3', parentPlanId: 'PL-L', usage: 5, contribution: 999 },
    ]);
    // 已配上的两条不受影响
    expect(split.sources.map((s) => s.pathId)).toEqual(['PATH-1', 'PATH-2']);
  });

  it('同一组合出现多次时按出现顺序一一对应（多重集匹配，plan_source 与 explosion_path 无外键）', () => {
    const dupSources: SplitSourceRow[] = [
      { sourceId: 'SRC-A', planId: 'PL-R', sourceType: 'upstream-explosion', sourceDocNo: null, parentPlanId: 'PL-L', usage: 2, contribution: 100 },
      { sourceId: 'SRC-B', planId: 'PL-R', sourceType: 'upstream-explosion', sourceDocNo: null, parentPlanId: 'PL-L', usage: 2, contribution: 100 },
    ];
    const dupPaths: SplitPathRow[] = [
      { pathId: 'P-1', runId: 'RUN-1', parentPlanId: 'PL-L', childPlanId: 'PL-R', level: 2, usage: 2, scrapRate: 0, contribution: 100, bomVersionNo: 'V1' },
      { pathId: 'P-2', runId: 'RUN-1', parentPlanId: 'PL-L', childPlanId: 'PL-R', level: 2, usage: 2, scrapRate: 0.05, contribution: 100, bomVersionNo: 'V2' },
    ];
    const split = splitMergedContributions({
      plan: { ...plan, grossRequirement: 200 },
      sources: dupSources,
      paths: dupPaths,
      planByPlanId: new Map(plans.map((p) => [p.planId, p])),
    });
    expect(split.sources.map((s) => s.pathId)).toEqual(['P-1', 'P-2']);
    expect(split.sources.map((s) => s.bomVersionNo)).toEqual(['V1', 'V2']);
    expect(split.unmatchedPaths).toEqual([]);
    expect(split.balanced).toBe(true);
  });

  it('父计划行不在本次运算结果里 → 父件物料为 null（显式缺，不猜）', () => {
    const split = splitMergedContributions({ plan, sources, paths });
    expect(split.sources.every((s) => s.parentMaterialId === null)).toBe(true);
    expect(split.sources.every((s) => s.parentMaterialCode === null)).toBe(true);
    // 但路径信息照旧带上
    expect(split.sources.map((s) => s.bomVersionNo)).toEqual(['V1', 'V2']);
  });

  it('整次运算拆回：按物料标识排序，并单列不平衡 / 有未配路径的物料', () => {
    const all = splitAllMergedContributions({ plans, sources, paths });
    expect(all.splits.map((s) => s.materialId)).toEqual(['ASSY-L', 'ASSY-T', 'RES-0603']);
    expect(all.splits.find((s) => s.materialId === 'RES-0603')!.balanced).toBe(true);
    // 两个父件计划行在本组数据里没有来源行 → 合计 0，与毛需求 100 不平 → 单列出来
    expect(all.unbalanced).toEqual(['ASSY-L', 'ASSY-T']);
    expect(all.withUnmatchedPaths).toEqual([]);
  });

  it('7.2 算例一（贴片电容 0805：302,400 + 122,760 = 425,160）同口径可拆', () => {
    const cap: SplitPlanRow = {
      planId: 'PL-C',
      runId: 'RUN-1',
      materialId: 'CAP-0805',
      materialCode: 'CAP-0805',
      grossRequirement: 425160,
    };
    const split = splitMergedContributions({
      plan: cap,
      sources: [
        { sourceId: 'S1', planId: 'PL-C', sourceType: 'upstream-explosion', sourceDocNo: null, parentPlanId: 'PL-L', usage: 4, contribution: 302400 },
        { sourceId: 'S2', planId: 'PL-C', sourceType: 'upstream-explosion', sourceDocNo: null, parentPlanId: 'PL-T', usage: 2, contribution: 122760 },
      ],
      paths: [
        { pathId: 'P1', runId: 'RUN-1', parentPlanId: 'PL-L', childPlanId: 'PL-C', level: 2, usage: 4, scrapRate: 0, contribution: 302400, bomVersionNo: 'V1' },
        { pathId: 'P2', runId: 'RUN-1', parentPlanId: 'PL-T', childPlanId: 'PL-C', level: 2, usage: 2, scrapRate: 0, contribution: 122760, bomVersionNo: 'V2' },
      ],
    });
    expect(split.total).toBe(425160);
    expect(split.balanced).toBe(true);
    expect(split.sources.map((s) => s.contribution)).toEqual([302400, 122760]);
  });
});