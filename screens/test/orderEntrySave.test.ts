/**
 * 批30 · A-04 保存失败误报成功——回归测试（先写失败，再最小改动）。
 *
 * 缺陷（交接单第 9 项）：`submitOrderLine` / `performWrite` 失败时**正常 resolve**
 * `{ ok: false, ... }`（不抛异常），而 `MRP11OrderEntry.save()` 只 `await` 不看结果——
 * 失败也走成功分支（清空表单 / 跳转列表 / 显示「已保存」）。
 *
 * 修法：提交结果的「处置决策」收敛成纯函数 `resolveSaveOutcome`（域逻辑可单测），
 * 页面按决策执行：失败 → 保留输入 + 字段错误定位 + 全量错误可见；成功 → 按按钮分流。
 */
import { describe, expect, it } from 'vitest';
import { resolveSaveOutcome } from '../src/mrp/masterDataModel';
import type { WriteOutcome } from '../src/mrp/masterDataModel';

describe('批30 · A-04 保存结果处置决策（resolveSaveOutcome）', () => {
  it('① 校验失败（数量为零）→ fail：字段错误定位 + 保留输入', () => {
    const outcome: WriteOutcome = { ok: false, fieldErrors: { qty: '数量必须大于 0。' }, error: null };
    const d = resolveSaveOutcome(outcome, false);
    expect(d.kind).toBe('fail');
    if (d.kind === 'fail') {
      expect(d.fieldErrors.qty).toBe('数量必须大于 0。');
      expect(d.message).toContain('数量');
    }
  });

  it('② 审核冲突（409 无字段级错误）→ fail：全局错误可见（不吞进空串）', () => {
    const outcome: WriteOutcome = {
      ok: false,
      fieldErrors: {},
      error: { path: '/x', status: 409, code: 'CONFLICT', message: '已审核行改动关键字段前请先反审核。' } as WriteOutcome['error'],
    };
    const d = resolveSaveOutcome(outcome, false);
    expect(d.kind).toBe('fail');
    if (d.kind === 'fail') expect(d.message).toContain('反审核');
  });

  it('③ 服务异常（500）→ fail：错误原样可见', () => {
    const outcome: WriteOutcome = {
      ok: false,
      fieldErrors: {},
      error: { path: '/x', status: 500, code: 'INTERNAL', message: '服务异常，请稍后重试。' } as WriteOutcome['error'],
    };
    const d = resolveSaveOutcome(outcome, false);
    expect(d.kind).toBe('fail');
    if (d.kind === 'fail') expect(d.message).toContain('服务异常');
  });

  it('④ 成功 + 保存 → navigate（返回列表）；成功 + 保存并新增 → reset（准备下一行）', () => {
    const ok: WriteOutcome = { ok: true, fieldErrors: {}, error: null };
    expect(resolveSaveOutcome(ok, false).kind).toBe('navigate');
    const reset = resolveSaveOutcome(ok, true);
    expect(reset.kind).toBe('reset');
    if (reset.kind === 'reset') expect(reset.note).toContain('已保存');
  });
});
