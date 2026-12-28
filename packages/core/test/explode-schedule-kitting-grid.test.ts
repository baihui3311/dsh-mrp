/**
 * PRD 07 章算例单测 · BOM 展开（7.2）、倒排（7.6）、齐套（7.5）、需求计算表（R-07）。
 *
 * R-02 验收：7.2 三算例 10,800 块 / 388,400 件 / 425,160 件；环检测终止并指出链路。
 * R-05 验收：7.6 两口径 2026-12-08 vs 2026-12-04，必须实现「含日历例外」。
 * R-06 验收：7.5 缺口逐层汇总到成品；已确认计入供应、建议态不计入。
 * R-07 验收：六条计算行与计划清单同源同值；预测按七天均摊。
 */
import { describe, expect, it } from 'vitest';
import { explodeBom, selectEffectiveVersion } from '../src/domain/engine/explode';
import { backwardSchedule, countWorkingDaysBetween } from '../src/domain/engine/backwardSchedule';
import { computeShortage, rollUpShortages, supplyTotal } from '../src/domain/engine/kitting';
import { buildRequirementGrid, spreadWeeklyForecast } from '../src/domain/engine/requirementGrid';
import type { BomLine, BomVersion, Material } from '../src/domain/masterdata/types';

const SNAPSHOT = '2026-12-04';

function material(
  code: string,
  acquisition: Material['acquisition'],
  overrides: Partial<Material> = {},
): Material {
  return {
    materialId: code,
    orgId: 'ORG',
    code,
    name: code,
    materialType: acquisition === 'purchase' ? 'purchased' : 'finished',
    acquisition,
    baseUnit: 'PCS',
    purchaseLeadTimeDays: acquisition === 'purchase' ? 45 : null,
    manufacturingLeadTimeDays: acquisition === 'self-made' ? 10 : null,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: null,
    isSample: true,
    status: 'enabled',
    ...overrides,
  };
}

describe('7.2 BOM 逐层展开', () => {
  const materials = new Map<string, Material>([
    ['FG-HEADLAMP-L', material('FG-HEADLAMP-L', 'self-made')],
    ['SA-HEAD-DRV', material('SA-HEAD-DRV', 'self-made')],
    ['RM-DRV-IC-7080', material('RM-DRV-IC-7080', 'purchase')],
  ]);

  const versions: BomVersion[] = [
    {
      versionId: 'V1',
      orgId: 'ORG',
      parentMaterialId: 'FG-HEADLAMP-L',
      versionNo: 'A',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
      isSample: true,
    },
    {
      versionId: 'V2',
      orgId: 'ORG',
      parentMaterialId: 'SA-HEAD-DRV',
      versionNo: 'A',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
      isSample: true,
    },
  ];

  const lines: BomLine[] = [
    {
      lineId: 'L1',
      versionId: 'V1',
      childMaterialId: 'SA-HEAD-DRV',
      usage: 1,
      scrapRate: 0,
      substituteMaterialId: null,
      substituteRatio: null,
      isSample: true,
      offsetDays: 0,
    },
    {
      lineId: 'L2',
      versionId: 'V2',
      childMaterialId: 'RM-DRV-IC-7080',
      usage: 2,
      scrapRate: 0,
      substituteMaterialId: null,
      substituteRatio: null,
      isSample: true,
      offsetDays: 0,
    },
  ];

  const independentGross = new Map<string, number>([
    ['FG-HEADLAMP-L', 10100],
    ['SA-HEAD-DRV', 700],
    ['RM-DRV-IC-7080', 12000],
  ]);

  const inventory = new Map([
    ['SA-HEAD-DRV', { onHand: 320, inTransit: 500, allocated: 100 }],
  ]);

  it('A-01 各深度的父贡献汇合后再展开，与独立需求顺序无关', () => {
    const edges = [['A','X'], ['B','C'], ['C','D'], ['D','X'], ['X','Y']] as const;
    for (const roots of [['A','B'], ['B','A']]) {
      const result = explodeBom({
        snapshotDate: SNAPSHOT,
        materials: new Map(Array.from('ABCDXY', id => [id, material(id, id === 'Y' ? 'purchase' : 'self-made')])),
        bomVersions: edges.map(([id]) => ({ ...versions[0]!, versionId: id, parentMaterialId: id })),
        bomLines: edges.map(([id, child]) => ({ ...lines[0]!, lineId: id, versionId: id, childMaterialId: child })),
        independentGross: new Map(roots.map(id => [id, 1])),
        inventory: new Map(),
        includeScrap: false,
      });
      expect(result.materials.find(row => row.materialId === 'X')?.grossRequirement).toBe(2);
      expect(result.materials.find(row => row.materialId === 'Y')?.grossRequirement).toBe(2);
    }
  });

  it('算例一：子件毛需求 10,800 块；孙件毛需求 32,160 件', () => {
    const result = explodeBom({
      snapshotDate: SNAPSHOT,
      materials,
      bomVersions: versions,
      bomLines: lines,
      independentGross,
      inventory,
      includeScrap: true,
    });
    const byId = new Map(result.materials.map((m) => [m.materialId, m]));

    // 父件建议量 10,100
    expect(byId.get('FG-HEADLAMP-L')!.suggestedQty).toBe(10100);
    // 子件：上游展开 10,100 + 自身独立需求 700 = 10,800
    expect(byId.get('SA-HEAD-DRV')!.upstreamContribution).toBe(10100);
    expect(byId.get('SA-HEAD-DRV')!.independentDemand).toBe(700);
    expect(byId.get('SA-HEAD-DRV')!.grossRequirement).toBe(10800);
    // 子件净需求 10,800 − 320 − 500 + 100 = 10,080；建议量 10,080
    expect(byId.get('SA-HEAD-DRV')!.netRequirement).toBe(10080);
    expect(byId.get('SA-HEAD-DRV')!.suggestedQty).toBe(10080);
    // 孙件：上游展开 20,160 + 独立 12,000 = 32,160
    expect(byId.get('RM-DRV-IC-7080')!.upstreamContribution).toBe(20160);
    expect(byId.get('RM-DRV-IC-7080')!.grossRequirement).toBe(32160);
  });

  it('采购件停止展开', () => {
    const result = explodeBom({
      snapshotDate: SNAPSHOT,
      materials,
      bomVersions: versions,
      bomLines: lines,
      independentGross,
      inventory,
      includeScrap: true,
    });
    // RM-DRV-IC-7080 是采购件：它只接收上游贡献，不产生任何下游贡献
    const rm = result.materials.find((m) => m.materialId === 'RM-DRV-IC-7080')!;
    expect(rm.contributions.length).toBe(1);
    expect(rm.contributions[0]!.parentMaterialId).toBe('SA-HEAD-DRV');
    const downstream = result.materials.flatMap((m) =>
      m.contributions.filter((c) => c.parentMaterialId === 'RM-DRV-IC-7080'),
    );
    expect(downstream.length).toBe(0);
  });

  it('算例二：多路径合并 388,400 件（0603 电阻）', () => {
    const mats = new Map<string, Material>([
      ['SA-HEAD-DRV', material('SA-HEAD-DRV', 'self-made')],
      ['SA-TAIL-DRV', material('SA-TAIL-DRV', 'self-made')],
      ['RM-RES-0603', material('RM-RES-0603', 'purchase')],
    ]);
    const vers: BomVersion[] = [
      { versionId: 'A', orgId: 'ORG', parentMaterialId: 'SA-HEAD-DRV', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
      { versionId: 'B', orgId: 'ORG', parentMaterialId: 'SA-TAIL-DRV', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
    ];
    const lns: BomLine[] = [
      { lineId: 'L1', versionId: 'A', childMaterialId: 'RM-RES-0603', usage: 25, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
      { lineId: 'L2', versionId: 'B', childMaterialId: 'RM-RES-0603', usage: 20, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
    ];
    const result = explodeBom({
      snapshotDate: SNAPSHOT,
      materials: mats,
      bomVersions: vers,
      bomLines: lns,
      // 父件建议量由各自净需求决定：10,080 与 6,820
      independentGross: new Map([
        ['SA-HEAD-DRV', 10080],
        ['SA-TAIL-DRV', 6820],
      ]),
      inventory: new Map(),
      includeScrap: true,
    });
    const res = result.materials.find((m) => m.materialId === 'RM-RES-0603')!;
    // 252,000 + 136,400 = 388,400
    expect(res.upstreamContribution).toBe(388400);
    expect(res.grossRequirement).toBe(388400);
  });

  it('算例三：多路径合并 425,160 件（0805 电容）', () => {
    const mats = new Map<string, Material>([
      ['SA-HEAD-DRV', material('SA-HEAD-DRV', 'self-made')],
      ['SA-TAIL-DRV', material('SA-TAIL-DRV', 'self-made')],
      ['RM-CAP-0805', material('RM-CAP-0805', 'purchase')],
    ]);
    const vers: BomVersion[] = [
      { versionId: 'A', orgId: 'ORG', parentMaterialId: 'SA-HEAD-DRV', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
      { versionId: 'B', orgId: 'ORG', parentMaterialId: 'SA-TAIL-DRV', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
    ];
    const lns: BomLine[] = [
      { lineId: 'L1', versionId: 'A', childMaterialId: 'RM-CAP-0805', usage: 30, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
      { lineId: 'L2', versionId: 'B', childMaterialId: 'RM-CAP-0805', usage: 18, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
    ];
    const result = explodeBom({
      snapshotDate: SNAPSHOT,
      materials: mats,
      bomVersions: vers,
      bomLines: lns,
      independentGross: new Map([
        ['SA-HEAD-DRV', 10080],
        ['SA-TAIL-DRV', 6820],
      ]),
      inventory: new Map(),
      includeScrap: true,
    });
    const cap = result.materials.find((m) => m.materialId === 'RM-CAP-0805')!;
    // 302,400 + 122,760 = 425,160
    expect(cap.upstreamContribution).toBe(425160);
  });

  it('损耗率放大毛需求', () => {
    const mats = new Map<string, Material>([
      ['P', material('P', 'self-made')],
      ['C', material('C', 'purchase')],
    ]);
    const vers: BomVersion[] = [
      { versionId: 'A', orgId: 'ORG', parentMaterialId: 'P', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
    ];
    const lns: BomLine[] = [
      { lineId: 'L1', versionId: 'A', childMaterialId: 'C', usage: 1, scrapRate: 0.1, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
    ];
    const base = {
      snapshotDate: SNAPSHOT,
      materials: mats,
      bomVersions: vers,
      bomLines: lns,
      independentGross: new Map([['P', 100]]),
      inventory: new Map(),
    };
    const withScrap = explodeBom({ ...base, includeScrap: true });
    const withoutScrap = explodeBom({ ...base, includeScrap: false });
    expect(withScrap.materials.find((m) => m.materialId === 'C')!.upstreamContribution).toBe(110);
    expect(withoutScrap.materials.find((m) => m.materialId === 'C')!.upstreamContribution).toBe(100);
  });

  it('环检测：终止并指出链路', () => {
    const mats = new Map<string, Material>([
      ['A', material('A', 'self-made')],
      ['B', material('B', 'self-made')],
    ]);
    const vers: BomVersion[] = [
      { versionId: 'VA', orgId: 'ORG', parentMaterialId: 'A', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
      { versionId: 'VB', orgId: 'ORG', parentMaterialId: 'B', versionNo: 'A', effectiveFrom: '2026-01-01', effectiveTo: null, isSample: true },
    ];
    const lns: BomLine[] = [
      { lineId: 'L1', versionId: 'VA', childMaterialId: 'B', usage: 1, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
      { lineId: 'L2', versionId: 'VB', childMaterialId: 'A', usage: 1, scrapRate: 0, substituteMaterialId: null, substituteRatio: null, isSample: true, offsetDays: 0 },
    ];
    const result = explodeBom({
      snapshotDate: SNAPSHOT,
      materials: mats,
      bomVersions: vers,
      bomLines: lns,
      independentGross: new Map([['A', 100]]),
      inventory: new Map(),
      includeScrap: true,
    });
    expect(result.cycles.length).toBeGreaterThan(0);
    const chain = result.cycles[0]!;
    // 链路首尾相同，指出完整环
    expect(chain[0]).toBe(chain[chain.length - 1]);
    expect(chain).toContain('A');
    expect(chain).toContain('B');
  });

  it('生效 BOM 版本：快照日落在生效期内才被采用', () => {
    const vers: BomVersion[] = [
      { versionId: 'OLD', orgId: 'ORG', parentMaterialId: 'P', versionNo: 'A', effectiveFrom: '2025-01-01', effectiveTo: '2026-06-30', isSample: true },
      { versionId: 'NEW', orgId: 'ORG', parentMaterialId: 'P', versionNo: 'B', effectiveFrom: '2026-07-01', effectiveTo: null, isSample: true },
    ];
    expect(selectEffectiveVersion(vers, 'P', '2026-12-04')!.versionId).toBe('NEW');
    expect(selectEffectiveVersion(vers, 'P', '2026-03-01')!.versionId).toBe('OLD');
    expect(selectEffectiveVersion(vers, 'P', '2024-12-31')).toBeNull();
  });
});

describe('7.6 提前期倒排与最晚下单日', () => {
  const weekendOnly = { exceptions: new Map<string, boolean>() };
  // 2027 春节假期（2027-02-05 周五、2027-02-08 周一）为非工作日
  const withExceptions = {
    exceptions: new Map<string, boolean>([
      ['2027-02-05', false],
      ['2027-02-08', false],
    ]),
  };

  it('只跳周末：2027-02-09 倒排 45 个工作日 → 2026-12-08', () => {
    const result = backwardSchedule({
      demandDate: '2027-02-09',
      leadTimeDays: 45,
      calendar: weekendOnly,
    });
    expect(result).toBe('2026-12-08');
  });

  it('含日历例外：→ 2026-12-04（必须应用日历例外）', () => {
    const result = backwardSchedule({
      demandDate: '2027-02-09',
      leadTimeDays: 45,
      calendar: withExceptions,
    });
    expect(result).toBe('2026-12-04');
  });

  it('调休上班为工作日', () => {
    // 2027-02-06 是周六，正常为非工作日；调休上班后为工作日
    const calendar = {
      exceptions: new Map<string, boolean>([
        ['2027-02-05', false],
        ['2027-02-06', true],
        ['2027-02-08', false],
      ]),
    };
    const result = backwardSchedule({ demandDate: '2027-02-09', leadTimeDays: 45, calendar });
    // 比「含 2 个节假日」多 1 个工作日，结果应晚 1 个工作日
    expect(result).toBe('2026-12-07');
  });

  it('提前期为 0 时返回需求日', () => {
    expect(
      backwardSchedule({ demandDate: '2027-02-09', leadTimeDays: 0, calendar: weekendOnly }),
    ).toBe('2027-02-09');
  });

  it('RS-01：顺延能力是可选参数，默认不启用', () => {
    // 需求日 2027-02-06 是周六；提前期 0 → 不顺延时原样返回
    expect(
      backwardSchedule({ demandDate: '2027-02-06', leadTimeDays: 0, calendar: weekendOnly }),
    ).toBe('2027-02-06');
    // 启用顺延后落到下一个工作日（周一 2027-02-08）
    expect(
      backwardSchedule({
        demandDate: '2027-02-06',
        leadTimeDays: 0,
        calendar: weekendOnly,
        rollForwardIfNonWorkday: true,
      }),
    ).toBe('2027-02-08');
  });

  it('两口径差异：2026-12-08 与 2026-12-04 之间为 2 个工作日（4 个自然日）', () => {
    const diff = countWorkingDaysBetween('2026-12-04', '2026-12-08', weekendOnly);
    expect(diff).toBe(2);
  });
});

describe('7.5 齐套与缺口', () => {
  it('供应数量 = 现存 + 采购在途 + 生产在制 + 内部已确认计划', () => {
    expect(
      supplyTotal({ onHand: 100, purchaseInTransit: 50, productionWip: 30, internalConfirmedPlan: 20 }),
    ).toBe(200);
  });

  it('缺口 = 需求 − 供应，下限 0', () => {
    expect(computeShortage(100, 60)).toBe(40);
    expect(computeShortage(60, 100)).toBe(0);
  });

  it('建议态计划不计入供应（由调用方只传已确认计划）', () => {
    // 供应只含已确认的 20；建议态 999 不传
    const supply = supplyTotal({ onHand: 0, purchaseInTransit: 0, productionWip: 0, internalConfirmedPlan: 20 });
    expect(computeShortage(100, supply)).toBe(80);
  });

  it('缺口逐层向上汇总到成品，同一物料只汇总一次', () => {
    const rows = [
      { materialId: 'FG', demandQty: 100, supply: { onHand: 100, purchaseInTransit: 0, productionWip: 0, internalConfirmedPlan: 0 } },
      { materialId: 'SA', demandQty: 100, supply: { onHand: 40, purchaseInTransit: 0, productionWip: 0, internalConfirmedPlan: 0 } },
      { materialId: 'RM', demandQty: 100, supply: { onHand: 10, purchaseInTransit: 0, productionWip: 0, internalConfirmedPlan: 0 } },
    ];
    const parentsOf = new Map([
      ['RM', [{ parentMaterialId: 'SA', usage: 2 }]],
      ['SA', [{ parentMaterialId: 'FG', usage: 1 }]],
    ]);
    const demandDateOf = new Map([
      ['RM', '2027-01-10'],
      ['SA', '2027-01-20'],
      ['FG', '2027-01-30'],
    ]);
    const result = rollUpShortages(rows, parentsOf, demandDateOf);
    const byId = new Map(result.map((r) => [r.materialId, r]));

    expect(byId.get('RM')!.shortageQty).toBe(90);
    // SA 自身缺口 60 + RM 缺口按用量换算 90 ÷ 2 = 45
    expect(byId.get('SA')!.shortageQty).toBe(105);
    // FG 自身缺口 0 + SA 换算 105 ÷ 1 = 105
    expect(byId.get('FG')!.shortageQty).toBe(105);
    // 影响父件指向直接缺口来源
    expect(byId.get('SA')!.affectedParentMaterialId).toBe('RM');
    expect(byId.get('FG')!.affectedParentMaterialId).toBe('SA');
  });
});

describe('R-07 需求计算表', () => {
  it('预测按七天均摊', () => {
    const spread = spreadWeeklyForecast('2026-12-07', 700);
    expect(spread.length).toBe(7);
    expect(spread.reduce((a, b) => a + b.qty, 0)).toBe(700);
    expect(spread[0]!.date).toBe('2026-12-07');
    expect(spread[6]!.date).toBe('2026-12-13');
  });

  it('六条计算行与净需求同源同值', () => {
    const grid = buildRequirementGrid(
      [
        { date: '2026-12-07', grossQty: 32160, onHand: 2600, inTransit: 3000, allocated: 600 },
      ],
      'week',
    );
    expect(grid.columns).toEqual(['2026-12-07']);
    expect(grid.rows['gross-requirement'][0]).toBe(32160);
    expect(grid.rows['minus-on-hand'][0]).toBe(2600);
    expect(grid.rows['minus-in-transit'][0]).toBe(3000);
    expect(grid.rows['plus-expected-receipt'][0]).toBe(3000);
    expect(grid.rows['plus-allocated'][0]).toBe(600);
    expect(grid.rows['net-requirement'][0]).toBe(27160);
    expect(grid.rowTotals['net-requirement']).toBe(27160);
  });

  it('日视图下周桶按七天均摊展开', () => {
    const grid = buildRequirementGrid([{ date: '2026-12-07', grossQty: 700 }], 'day');
    expect(grid.columns.length).toBe(7);
    expect(grid.rowTotals['gross-requirement']).toBe(700);
  });

  it('月视图按月初聚合', () => {
    const grid = buildRequirementGrid(
      [
        { date: '2026-12-07', grossQty: 100 },
        { date: '2026-12-21', grossQty: 50 },
        { date: '2027-01-04', grossQty: 30 },
      ],
      'month',
    );
    expect(grid.columns).toEqual(['2026-12-01', '2027-01-01']);
    expect(grid.rows['gross-requirement']).toEqual([150, 30]);
  });
});
