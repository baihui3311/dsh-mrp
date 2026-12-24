/**
 * doc 40 · A-3 —— 例外工作台的批量取数（契约层唯一一份）。
 *
 * 钉住：
 *  ① 同一计划行命中多码 → **只处置一次**（否则批量作废会把同一行连做两次，第二次必被状态机拒）；
 *  ② 没有计划行的行（EX-07 主数据类例外）不进目标、但必须计入跳过说明；
 *  ③ 当前状态不可执行该动作的行同样计入跳过说明（含状态名，不许只报「失败」）；
 *  ④ 行的 `dispositions` 已由服务端与 6.1 状态机求交 → 本函数**不再判状态**，
 *     反向探针：把行的 dispositions 清空后，该行必须从目标里消失（不是被这里兜底放行）。
 */
import { describe, expect, it } from 'vitest';
import { exceptionDispositionTargets, type RunExceptionRow } from '../src/index';

const row = (over: Partial<RunExceptionRow> & { code: RunExceptionRow['code']; planId: string | null }): RunExceptionRow => ({
  key: 'excess',
  label: '例外',
  severity: 'medium',
  materialId: 'M-1',
  materialCode: 'IC-0805',
  status: 'suggested',
  statusLabel: '建议',
  qty: 10,
  basis: '依据',
  message: '消息',
  action: '建议动作',
  screen: 'MRP-04 计划清单',
  dispositions: [{ action: 'void', label: '作废', permission: 'confirm-plan', requiresReason: true }],
  ...over,
});

describe('doc 40 · 例外批量取数', () => {
  it('去重到计划行粒度：同一行两码只算一次', () => {
    const rows = [
      row({ code: 'EX-05', planId: 'PL-1', materialCode: 'A' }),
      row({ code: 'EX-02', planId: 'PL-1', materialCode: 'A', basis: '已逾期' }),
    ];
    expect(exceptionDispositionTargets(rows, 'void').targets).toEqual([{ planId: 'PL-1', materialCode: 'A' }]);
    expect(exceptionDispositionTargets(rows, 'void').skipped).toEqual([]);
  });

  it('无计划行与状态不可执行都进跳过说明，且带原因与条数', () => {
    const rows = [
      row({ code: 'EX-05', planId: 'PL-1' }),
      row({ code: 'EX-07', planId: null, status: null, statusLabel: '—', dispositions: [], materialCode: 'X' }),
      row({ code: 'EX-05', planId: 'PL-2', statusLabel: '已投放', status: 'released', dispositions: [] }),
    ];
    const result = exceptionDispositionTargets(rows, 'void');
    expect(result.targets.map((item) => item.planId)).toEqual(['PL-1']);
    expect(result.skipped).toEqual([
      { reason: expect.stringContaining('没有关联计划订单'), count: 1 },
      { reason: expect.stringContaining('已投放'), count: 1 },
    ]);
  });

  it('反向探针：动作不在行的可执行集合里就不会被选中（本层不兜底放行）', () => {
    const rows = [row({ code: 'EX-05', planId: 'PL-1', dispositions: [{ action: 'submit', label: '提交确认', permission: 'trigger-run' }] })];
    expect(exceptionDispositionTargets(rows, 'void').targets).toEqual([]);
    expect(exceptionDispositionTargets(rows, 'submit').targets).toEqual([{ planId: 'PL-1', materialCode: 'IC-0805' }]);
  });
});
