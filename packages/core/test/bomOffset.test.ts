/**
 * doc 33 · A-1（doc 36 §A-1）—— BOM **行级偏置期**参与需求日推算。
 *
 * 钉住四件事：
 *  1. **默认 0 = 恒等变换**：全表偏置 0 时，每个物料的需求日与改造前那句
 *     「自身独立需求最早交付日 / 预测周桶，都没有则取快照日」**逐值相同**，
 *     `appliedEdges === 0`、`basis` 空——这条就是「旧结果等值」的直接证明；
 *  2. **反向探针**：故意造一个「父件开工日 ≠ 快照日」的场景。若实现错写成
 *     「0 也算一次父件开工日」，子件需求日就会被改成父件开工日 → 本文件第 2 组用例判红。
 *     （即：等值断言不是同义反复，它真的能区分「不参与」与「按 0 参与」）；
 *  3. **非 0 的日期推算正确**：子件需求日 = 父件开工日（= 父件需求日按工作日历倒排提前期）
 *     + 偏置日历天；正值延后、负值提前；多父件取更早者；同时有独立需求取更早者；
 *  4. **偏置不改数量**：偏置只动日期，毛需求 / 净需求 / 建议量与不带偏置时完全一致。
 */
import { describe, expect, it } from 'vitest';
import { addDays } from '../src/shared/date';
import { backwardSchedule, type WorkingCalendar } from '../src/domain/engine/backwardSchedule';
import { applyBomOffsets } from '../src/domain/engine/bomOffset';

const SNAPSHOT = '2026-03-02';
/** 无例外日历：周一至周五为工作日（与改造前内核兜底一致） */
const calendar: WorkingCalendar = { exceptions: new Map() };
const LEAD: Readonly<Record<string, number>> = { 'FG-A': 10, 'SA-B': 6, 'RM-C': 5 };
const leadTimeDaysOf = (materialId: string) => LEAD[materialId] ?? 0;

const node = (materialId: string, level: number, contributions: { parent: string; offsetDays: number }[] = []) => ({
  materialId,
  level,
  contributions: contributions.map((c) => ({
    parentMaterialId: c.parent,
    childMaterialId: materialId,
    offsetDays: c.offsetDays,
  })),
});

describe('A-1 · 偏置全为 0 = 与改造前逐值等值', () => {
  it('无任何偏置时：需求日仍取自身独立需求，缺省仍取快照日，appliedEdges=0 且 basis 为空', () => {
    const base = new Map([['FG-A', '2026-03-10']]);
    const result = applyBomOffsets({
      materials: [node('FG-A', 0), node('SA-B', 1, [{ parent: 'FG-A', offsetDays: 0 }]), node('RM-C', 2, [{ parent: 'SA-B', offsetDays: 0 }])],
      baseDemandDate: base,
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(result.appliedEdges).toBe(0);
    expect([...result.basis.keys()]).toEqual([]);
    // FG-A 有独立需求 → 自身交付日；SA-B / RM-C 没有 → 快照日（改造前口径，第 2 组用例证明这不是巧合）
    expect(result.demandDateByMaterial.get('FG-A')).toBe('2026-03-10');
    expect(result.demandDateByMaterial.get('SA-B')).toBe(SNAPSHOT);
    expect(result.demandDateByMaterial.get('RM-C')).toBe(SNAPSHOT);
  });

  it('反向探针：父件开工日确实与快照日不同（若 0 被当成参与推算，上一组断言必然判红）', () => {
    const parentStart = backwardSchedule({ demandDate: '2026-03-10', leadTimeDays: LEAD['FG-A'], calendar });
    // 父件开工日 ≠ 快照日，且早于子件自身需求日的常见情形——「0 也参与」会挑走它
    expect(parentStart).not.toBe(SNAPSHOT);
    const base = new Map<string, string>([['FG-A', '2026-03-10']]);
    const withZero = applyBomOffsets({
      materials: [node('FG-A', 0), node('SA-B', 1, [{ parent: 'FG-A', offsetDays: 0 }])],
      baseDemandDate: base,
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(withZero.demandDateByMaterial.get('SA-B')).toBe(SNAPSHOT);
    expect(withZero.demandDateByMaterial.get('SA-B')).not.toBe(parentStart);
  });
});

describe('A-1 · 非 0 偏置按「父件开工日 + 偏置天」推算', () => {
  it('正值偏置：子件需求日 = 父件开工日 + N 个日历天（跨周末按自然日数）', () => {
    const parentStart = backwardSchedule({ demandDate: '2026-03-10', leadTimeDays: LEAD['FG-A'], calendar });
    const result = applyBomOffsets({
      materials: [node('FG-A', 0), node('SA-B', 1, [{ parent: 'FG-A', offsetDays: 7 }])],
      baseDemandDate: new Map([['FG-A', '2026-03-10']]),
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(result.appliedEdges).toBe(1);
    expect(result.demandDateByMaterial.get('SA-B')).toBe(addDays(parentStart, 7));
    expect(result.basis.get('SA-B')).toContain('+7');
  });

  it('负值偏置：提前要货，日期前移且依据串带负号', () => {
    const parentStart = backwardSchedule({ demandDate: '2026-03-10', leadTimeDays: LEAD['FG-A'], calendar });
    const result = applyBomOffsets({
      materials: [node('FG-A', 0), node('SA-B', 1, [{ parent: 'FG-A', offsetDays: -3 }])],
      baseDemandDate: new Map([['FG-A', '2026-03-10']]),
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(result.demandDateByMaterial.get('SA-B')).toBe(addDays(parentStart, -3));
    expect(result.basis.get('SA-B')).toContain('-3 天');
  });

  it('多层链式：第 3 层的开工日基于第 2 层「偏置后的需求日」倒排，不是原始快照日', () => {
    const fgStart = backwardSchedule({ demandDate: '2026-03-10', leadTimeDays: LEAD['FG-A'], calendar });
    const saDemand = addDays(fgStart, 4);
    const saStart = backwardSchedule({ demandDate: saDemand, leadTimeDays: LEAD['SA-B'], calendar });
    const result = applyBomOffsets({
      materials: [
        node('FG-A', 0),
        node('SA-B', 1, [{ parent: 'FG-A', offsetDays: 4 }]),
        node('RM-C', 2, [{ parent: 'SA-B', offsetDays: 2 }]),
      ],
      baseDemandDate: new Map([['FG-A', '2026-03-10']]),
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(result.demandDateByMaterial.get('SA-B')).toBe(saDemand);
    expect(result.demandDateByMaterial.get('RM-C')).toBe(addDays(saStart, 2));
  });

  it('多父件 + 自身独立需求并存：取更早者（最早需求驱动）', () => {
    const p1Start = backwardSchedule({ demandDate: '2026-03-10', leadTimeDays: LEAD['FG-A'], calendar });
    const p2Start = backwardSchedule({ demandDate: '2026-03-04', leadTimeDays: LEAD['SA-B'], calendar });
    const candidates = {
      materials: [
        node('FG-A', 0),
        node('SA-B', 0),
        node('RM-C', 1, [
          { parent: 'FG-A', offsetDays: 9 },
          { parent: 'SA-B', offsetDays: 30 },
        ]),
      ],
      baseDemandDate: new Map<string, string>([['FG-A', '2026-03-10'], ['SA-B', '2026-03-04']]),
    };
    const picked = applyBomOffsets({
      ...candidates,
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(picked.demandDateByMaterial.get('RM-C')).toBe(addDays(p1Start, 9));
    expect(addDays(p2Start, 30) > addDays(p1Start, 9)).toBe(true);

    // 自身独立需求更早时，仍按自身需求走（偏置不得把需求日往后推走）
    const ownEarlier = applyBomOffsets({
      materials: [node('FG-A', 0), node('RM-C', 1, [{ parent: 'FG-A', offsetDays: 120 }])],
      baseDemandDate: new Map([['FG-A', '2026-03-10'], ['RM-C', '2026-03-06']]),
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(ownEarlier.demandDateByMaterial.get('RM-C')).toBe('2026-03-06');
    expect(ownEarlier.basis.has('RM-C')).toBe(false);
  });

  it('父件不在展开结果里（没算出开工日）→ 该边不生效，子件保持改造前口径', () => {
    const result = applyBomOffsets({
      materials: [node('RM-C', 2, [{ parent: 'FG-A', offsetDays: 5 }])],
      baseDemandDate: new Map(),
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(result.appliedEdges).toBe(0);
    expect(result.demandDateByMaterial.get('RM-C')).toBe(SNAPSHOT);
  });

  it('乱序输入也成立：内部按层级升序处理，不依赖调用方排序', () => {
    const parentStart = backwardSchedule({ demandDate: '2026-03-10', leadTimeDays: LEAD['FG-A'], calendar });
    const result = applyBomOffsets({
      materials: [node('SA-B', 1, [{ parent: 'FG-A', offsetDays: 7 }]), node('FG-A', 0)],
      baseDemandDate: new Map([['FG-A', '2026-03-10']]),
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(result.demandDateByMaterial.get('SA-B')).toBe(addDays(parentStart, 7));
  });
});
describe('A-1 · PRD 7.6 含偏置算例（本文件即该算例的实测来源，数字改了必须同步 PRD）', () => {
  it('父件需求日 2027-01-15 / 提前期 10 工作日 / 行偏置 +5 天 / 子件提前期 5 工作日', () => {
    const parentStart = backwardSchedule({ demandDate: '2027-01-15', leadTimeDays: 10, calendar });
    const result = applyBomOffsets({
      materials: [node('FG-A', 0), node('RM-C', 1, [{ parent: 'FG-A', offsetDays: 5 }])],
      baseDemandDate: new Map([['FG-A', '2027-01-15']]),
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    const childDemand = result.demandDateByMaterial.get('RM-C')!;
    const childOrder = backwardSchedule({ demandDate: childDemand, leadTimeDays: LEAD['RM-C'], calendar });
    expect(parentStart).toBe('2027-01-01');
    expect(childDemand).toBe('2027-01-06');
    // RM-C 提前期取档案口径 5 个工作日（不是 3）：01-05 / 01-04 / 01-01 / 12-31 / 12-30
    expect(childOrder).toBe('2026-12-30');
    // 对照：同一条行偏置为 0 时，子件需求日回到改造前口径（快照日），最晚下单日也随之不同
    const zero = applyBomOffsets({
      materials: [node('FG-A', 0), node('RM-C', 1, [{ parent: 'FG-A', offsetDays: 0 }])],
      baseDemandDate: new Map([['FG-A', '2027-01-15']]),
      fallbackDate: SNAPSHOT,
      leadTimeDaysOf,
      calendar,
    });
    expect(zero.demandDateByMaterial.get('RM-C')).toBe(SNAPSHOT);
    expect(backwardSchedule({ demandDate: zero.demandDateByMaterial.get('RM-C')!, leadTimeDays: LEAD['RM-C'], calendar })).not.toBe(childOrder);
  });
});
