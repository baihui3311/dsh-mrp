/**
 * doc 50 · P1-3（A-9）—— 静态 BOM 反查的领域验收（纯函数，无仓储）。
 *
 * 钉四件事：多层链与累计用量、**生效版本口径与运算同源**（未生效引用单列不静默丢）、
 * 环检测沿用同一份渲染、深度上限截断要如实标注（不假装追到顶）。
 */
import { describe, expect, it } from 'vitest';
import { WHERE_USED_MAX_DEPTH, buildWhereUsedIndex } from '../src/domain/engine/whereUsed';
import { selectBomVersion } from '../src/domain/masterdata/bom';
import type { BomLine, BomVersion } from '../src/domain/masterdata/types';

const V = (versionId: string, parent: string, versionNo: string, from: string, to: string | null): BomVersion => ({
  versionId,
  orgId: 'ORG-1',
  parentMaterialId: parent,
  versionNo,
  effectiveFrom: from,
  effectiveTo: to,
  isSample: false,
});
const L = (lineId: string, versionId: string, child: string, usage: number, scrapRate = 0): BomLine => ({
  lineId,
  versionId,
  childMaterialId: child,
  usage,
  scrapRate,
  substituteMaterialId: null,
  substituteRatio: null,
  isSample: false,
  offsetDays: 0,
});

describe('doc 50 · 静态 BOM 反查', () => {
  it('三层链：累计用量是各级之积，且追到顶', () => {
    // 总成 ← 驱动板（用量 2）← 芯片（用量 3）
    const versions = [V('V-FG', 'FG', 'A', '2026-01-01', null), V('V-SA', 'SA', 'A', '2026-01-01', null)];
    const lines = [L('BL-1', 'V-FG', 'SA', 2), L('BL-2', 'V-SA', 'RM', 3)];
    const result = buildWhereUsedIndex({
      materialId: 'RM',
      bomVersions: versions,
      bomLines: lines,
      asOfDate: '2026-06-01',
    });
    expect(result.parentCount).toBe(1);
    expect(result.chains).toHaveLength(1);
    const chain = result.chains[0]!;
    expect(chain.path).toEqual(['RM', 'SA', 'FG']);
    expect(chain.depth).toBe(2);
    expect(chain.cumulativeUsage).toBe(6);
    expect(chain.reachedTop).toBe(true);
    expect(result.unused).toBe(false);
    expect(result.cycleTexts).toEqual([]);
  });

  it('多个父件同时用一颗料：逐条链都列出来，不合并成一句「被 2 个父件用」', () => {
    const versions = [V('V-A', 'PA', 'A', '2026-01-01', null), V('V-B', 'PB', 'A', '2026-01-01', null)];
    const lines = [L('BL-1', 'V-A', 'RM', 4), L('BL-2', 'V-B', 'RM', 10)];
    const result = buildWhereUsedIndex({ materialId: 'RM', bomVersions: versions, bomLines: lines, asOfDate: '2026-06-01' });
    expect(result.parentCount).toBe(2);
    expect(result.chains.map((chain) => `${chain.path.join('>')}:${chain.cumulativeUsage}`)).toEqual(['RM>PA:4', 'RM>PB:10']);
  });

  it('生效版本口径与运算同源：挂在未生效版本上的引用进未生效清单并带原因', () => {
    const versions = [
      V('V-NEW', 'FG', 'B', '2026-05-01', null),
      V('V-OLD', 'FG', 'A', '2026-01-01', '2026-04-30'),
    ];
    const lines = [L('BL-NEW', 'V-NEW', 'RM', 1), L('BL-OLD', 'V-OLD', 'RM', 9)];
    // 先自证选版判定（同源的那一步）
    expect(selectBomVersion(versions, 'FG', '2026-06-01')?.versionId).toBe('V-NEW');

    const result = buildWhereUsedIndex({ materialId: 'RM', bomVersions: versions, bomLines: lines, asOfDate: '2026-06-01' });
    expect(result.references.map((item) => item.versionNo)).toEqual(['B']);
    expect(result.inactiveReferences).toHaveLength(1);
    expect(result.inactiveReferences[0]!.versionNo).toBe('A');
    expect(result.inactiveReferences[0]!.reason).toContain('实际选用版本 B');
    expect(result.chains.map((chain) => chain.cumulativeUsage)).toEqual([1]);
    // 反向探针：若不再区分生效与否，未生效清单就会变空
    expect(result.inactiveReferences.length).toBeGreaterThan(0);
  });

  it('不传基准日 = 不按生效期筛（全部版本都算候选），并如实说明', () => {
    const versions = [V('V-A', 'FG', 'A', '2026-01-01', '2026-04-30')];
    const lines = [L('BL-1', 'V-A', 'RM', 5)];
    const result = buildWhereUsedIndex({ materialId: 'RM', bomVersions: versions, bomLines: lines });
    expect(result.asOfDate).toBeNull();
    expect(result.references).toHaveLength(1);
    expect(result.inactiveReferences).toEqual([]);
  });

  it('环：向上遇到回到路径上的节点即记录，链路文本沿用同一份渲染', () => {
    const versions = [V('V-A', 'A', 'A', '2026-01-01', null), V('V-B', 'B', 'A', '2026-01-01', null)];
    const lines = [L('BL-1', 'V-A', 'B', 1), L('BL-2', 'V-B', 'A', 1)];
    const result = buildWhereUsedIndex({ materialId: 'A', bomVersions: versions, bomLines: lines, asOfDate: '2026-06-01' });
    expect(result.cycles.length).toBeGreaterThanOrEqual(1);
    expect(result.cycleTexts[0]).toContain('→');
    // 环上的引用仍然算「在用」（否则用户以为没人用这颗料）
    expect(result.parentCount).toBe(1);
  });

  it('深度上限：到顶截断要如实标 reachedTop=false 且 truncated=true', () => {
    const versions: BomVersion[] = [];
    const lines: BomLine[] = [];
    for (let i = 0; i < 6; i += 1) {
      versions.push(V(`V-${i}`, `M${i}`, 'A', '2026-01-01', null));
      lines.push(L(`BL-${i}`, `V-${i}`, `M${i + 1}`, 2));
    }
    const capped = buildWhereUsedIndex({
      materialId: 'M6',
      bomVersions: versions,
      bomLines: lines,
      asOfDate: '2026-06-01',
      maxDepth: 2,
    });
    expect(capped.truncated).toBe(true);
    expect(capped.chains.every((chain) => chain.depth <= 2)).toBe(true);
    expect(capped.chains.some((chain) => !chain.reachedTop)).toBe(true);
    const deep = buildWhereUsedIndex({ materialId: 'M6', bomVersions: versions, bomLines: lines, asOfDate: '2026-06-01' });
    expect(deep.truncated).toBe(false);
    expect(deep.chains[0]!.depth).toBe(6);
    expect(WHERE_USED_MAX_DEPTH).toBeGreaterThan(deep.chains[0]!.depth);
  });

  it('没人用这颗料：unused 为真且不给假链', () => {
    const result = buildWhereUsedIndex({
      materialId: 'ORPHAN',
      bomVersions: [V('V-A', 'FG', 'A', '2026-01-01', null)],
      bomLines: [L('BL-1', 'V-A', 'RM', 1)],
      asOfDate: '2026-06-01',
    });
    expect(result.unused).toBe(true);
    expect(result.parentCount).toBe(0);
    expect(result.chains).toEqual([]);
  });

  it('行挂在查不到的版本上（数据断链）：如实列为不参与运算，不静默丢', () => {
    const result = buildWhereUsedIndex({
      materialId: 'RM',
      bomVersions: [],
      bomLines: [L('BL-1', 'V-GONE', 'RM', 3)],
      asOfDate: '2026-06-01',
    });
    expect(result.references).toEqual([]);
    expect(result.inactiveReferences).toHaveLength(1);
    expect(result.inactiveReferences[0]!.reason).toContain('查不到档案');
  });
});
