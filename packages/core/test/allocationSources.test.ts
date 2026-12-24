/**
 * doc 50 · P1-3（A-8）—— 已分配拆来源单据的领域验收。
 *
 * 先说清这套数是什么：**系统只把已分配量记到物料级**（`plan_order.allocated` ←
 * `inventory_snapshot_line.allocated`，全链路没有逐单占用记录，见 doc 50 §1 的证据），
 * 所以本视图给的是「按写死的顺序规则摊分」的结果，不是登记过的占用事实。
 * 于是必须钉三条：
 *  ① **恒等式在任何输入下都成立**：`Σ 摊分量 + 未记录余额 === 已分配`（不许靠补数凑平）；
 *  ② 摊分规则可复算（需求日最早优先、同日按单号与行号，每行带依据串）；
 *  ③ 没有单据证据时**整笔留在余额里**并如实说，而不是摊一个看起来合理的数。
 */
import { describe, expect, it } from 'vitest';
import { ALLOCATION_SOURCE_NOTES, buildAllocationSources, type AllocationDocumentFact } from '../src/domain/engine/allocationSources';

const doc = (over: Partial<AllocationDocumentFact> = {}): AllocationDocumentFact => ({
  docType: 'sales-order',
  docNo: 'SO-1',
  lineNo: '1',
  materialId: 'RM',
  demandQty: 100,
  remainingQty: 100,
  needDate: '2027-01-05',
  hasSourceDocNo: true,
  ...over,
});

describe('doc 50 · 已分配拆来源单据', () => {
  it('手算：按需求日最早优先摊，同日再按单号与行号', () => {
    const result = buildAllocationSources({
      allocated: 500,
      documents: [
        doc({ docNo: 'SO-B', lineNo: '1', remainingQty: 300, needDate: '2027-01-05' }),
        doc({ docNo: 'SO-A', lineNo: '2', remainingQty: 400, needDate: '2027-01-03' }),
        doc({ docNo: 'SO-A', lineNo: '1', remainingQty: 50, needDate: '2027-01-03' }),
      ],
    });
    // 2027-01-03 先：SO-A 行 1（50）→ SO-A 行 2（400）⇒ 已摊 450，剩 50 给 01-05 的 SO-B
    expect(result.rows.map((row) => `${row.docNo}/${row.lineNo}:${row.occupiedQty}`)).toEqual([
      'SO-A/1:50',
      'SO-A/2:400',
      'SO-B/1:50',
    ]);
    expect(result.recordedQty).toBe(500);
    expect(result.unrecordedQty).toBe(0);
    expect(result.balanced).toBe(true);
    expect(result.rows[0]!.basis).toContain('需求日 2027-01-03');
    expect(result.rows[2]!.basis).toContain('已分配余 50');
  });

  it('单据不够摊：余额原样留在 unrecordedQty，不折算不补齐', () => {
    const result = buildAllocationSources({
      allocated: 1000,
      documents: [doc({ docNo: 'SO-1', remainingQty: 400 }), doc({ docNo: 'SO-2', remainingQty: 300, needDate: '2027-01-06' })],
    });
    expect(result.recordedQty).toBe(700);
    expect(result.unrecordedQty).toBe(300);
    expect(result.balanced).toBe(true);
    expect(result.rows).toHaveLength(2);
  });

  it('没有单据证据：整笔留在余额里并标 noDocumentEvidence', () => {
    const result = buildAllocationSources({
      allocated: 4000,
      documents: [doc({ hasSourceDocNo: false, docNo: '' }), doc({ docNo: '', remainingQty: 0 })],
    });
    expect(result.noDocumentEvidence).toBe(true);
    expect(result.rows).toEqual([]);
    expect(result.recordedQty).toBe(0);
    expect(result.unrecordedQty).toBe(4000);
    expect(result.balanced).toBe(true);
  });

  it('恒等式对一组形状各异的输入都成立（含零、超额、部分剩余未知）', () => {
    const cases: { allocated: number; documents: readonly AllocationDocumentFact[] }[] = [
      { allocated: 0, documents: [doc()] },
      { allocated: 100, documents: [] },
      { allocated: 100, documents: [doc({ remainingQty: 0 }), doc({ docNo: 'SO-2', remainingQty: null })] },
      { allocated: 7, documents: [doc({ remainingQty: 3 }), doc({ docNo: 'SO-2', remainingQty: 3 }), doc({ docNo: 'SO-3', remainingQty: 3 })] },
      { allocated: 999, documents: [doc({ remainingQty: -5 })] },
    ];
    for (const item of cases) {
      const result = buildAllocationSources(item);
      expect(result.recordedQty + result.unrecordedQty, JSON.stringify(item.allocated)).toBe(result.allocated);
      expect(result.balanced).toBe(true);
      expect(result.rows.every((row) => row.occupiedQty > 0)).toBe(true);
    }
  });

  it('边界措辞随结果下发：摊分性质、缺明细的事实、只读三句都在', () => {
    const result = buildAllocationSources({ allocated: 10, documents: [doc({ remainingQty: 4 })] });
    expect(result.notes).toBe(ALLOCATION_SOURCE_NOTES);
    expect(result.notes.join('')).toContain('按规则摊分');
    expect(result.notes.join('')).toContain('不是系统逐单记录的占用事实');
    expect(result.notes.join('')).toContain('只读');
    expect(result.rows).toHaveLength(1);
    expect(result.unrecordedQty).toBe(6);
  });
});
