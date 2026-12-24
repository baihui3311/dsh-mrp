/**
 * doc 40 · A-3 —— MRP-04 例外工作台的屏侧契约（无 DOM：静态渲染 + 元素树 + 源码机检）。
 *
 * 钉住四类：
 *  ① **动作集合不扩**：批量只映射到既有的单行处置接口，端点一个都不新增；
 *  ② **两类门禁不混用**（与计划行详情同一口径）：角色无权限 = 不渲染 + 角色说明；
 *     版本缺 `plan-execution` = 置灰 + 「企业版」标签 + 不挂 onClick；
 *  ③ **屏规格不破**：例外队列数据列 ≤ 6，行选择走表格自带复选框（批量取数与选择同源）；
 *  ④ **诚实空态**：例外接口未挂 / 零命中 / 无上一轮基准，三种情况各有明确文案，
 *     不拿「暂无数据」冒充「判定基准缺失」。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Fragment, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { RunExceptionRow, RunExceptions } from '@mrp/api-client';
import { Button } from '@mrp/ui';
import {
  EXCEPTION_BATCH_ACTIONS,
  EXCEPTION_COLUMNS,
  ExceptionWorkbenchActions,
  MRP04Plans,
  type ExceptionBatchAction,
} from '@mrp/screens/mrp/MRP04Plans';

const SCREEN_SRC = readFileSync(resolve(import.meta.dirname, '../src/mrp/MRP04Plans.tsx'), 'utf8');

function stripComments(source: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const rawLine of source.split('\n')) {
    let line = rawLine;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    if (/^\s*\/\*/.test(line)) {
      if (!line.includes('*/')) {
        inBlock = true;
        continue;
      }
      line = line.replace(/^\s*\/\*.*?\*\//, '');
    }
    line = line.replace(/\/\*[\s\S]*?\*\//g, '');
    if (/^\s*\/\//.test(line)) continue;
    const at = line.indexOf('//');
    if (at > 0 && line[at - 1] !== ':') line = line.slice(0, at);
    out.push(line);
  }
  return out.join('\n');
}

const row = (over: Partial<RunExceptionRow> & { code: RunExceptionRow['code'] }): RunExceptionRow => ({
  label: '超量',
  severity: 'medium',
  materialId: 'MAT-1',
  materialCode: 'IC-0805',
  planId: 'PL-1',
  status: 'suggested',
  statusLabel: '建议',
  qty: 40,
  basis: '建议量 140 − 净需求 100 = 40',
  message: '建议量高出净需求',
  action: '变更建议量',
  screen: 'MRP-04 计划清单详情',
  dispositions: [{ action: 'void', label: '作废', permission: 'confirm-plan', requiresReason: true }],
  ...over,
});

const exceptions = (over: Partial<RunExceptions> = {}): RunExceptions =>
  ({
    runId: 'run-1',
    snapshotDate: '2026-12-04',
    counts: Object.fromEntries(
      ['EX-01', 'EX-02', 'EX-03', 'EX-04', 'EX-05', 'EX-06', 'EX-07', 'EX-08', 'EX-09'].map((code) => [code, 0]),
    ),
    codes: ['EX-01', 'EX-02', 'EX-03', 'EX-04', 'EX-05', 'EX-06', 'EX-07', 'EX-08', 'EX-09'],
    codeTable: [
      {
        code: 'EX-05',
        label: '超量',
        severity: 'medium',
        trigger: '建议量 > 净需求',
        action: '变更建议量或作废',
        screen: 'MRP-04 计划清单详情',
        active: true,
      },
      {
        code: 'EX-09',
        label: '锁定建议与重算冲突',
        severity: 'medium',
        trigger: '锁定值被重算改动',
        action: '解除锁定或改本轮',
        screen: 'MRP-04 例外工作台',
        active: false,
      },
    ],
    reservedCodes: ['EX-09'],
    previousRun: null,
    notes: [],
    rows: [row({ code: 'EX-05' })],
    ...over,
  }) as RunExceptions;

function plansApiWithExceptions(data: RunExceptions | null) {
  return {
    listPlans: vi.fn(async () => ({ items: [], total: 0, page: 1, pageSize: 20 })),
    listKitting: vi.fn(async () => []),
    listIssues: vi.fn(async () => []),
    listExceptions: data === null ? undefined : vi.fn(async () => data),
    getRequirementGrid: vi.fn(async () => null),
  };
}

describe('① 批量动作不扩集合：只映射既有单行端点', () => {
  it('五条动作键与映射目标都在既有 API 方法之内', () => {
    expect(Object.keys(EXCEPTION_BATCH_ACTIONS).sort()).toEqual([
      'approve',
      'force-close',
      'reject',
      'submit',
      'void',
    ]);
    // 反向探针：映射表体里出现 fetch / 请求路径字面量，说明屏侧另开了一条写通道 → 判红
    const at = SCREEN_SRC.indexOf('export const EXCEPTION_BATCH_ACTIONS');
    const block = SCREEN_SRC.slice(at, SCREEN_SRC.indexOf('};', at));
    expect(block.length).toBeGreaterThan(0);
    expect(block).not.toMatch(/fetch\(|\/api\/v1\//);
    for (const [action, invoke] of Object.entries(EXCEPTION_BATCH_ACTIONS)) {
      const calls: string[] = [];
      const api = new Proxy(
        {},
        {
          get: (_t, prop: string) => async () => {
            calls.push(prop);
            return { actionLabel: action };
          },
        },
      );
      void invoke(api as never, 'PL-1', '原因');
      expect(calls.length).toBe(1);
      expect(
        ['submitPlan', 'confirmPlan', 'rejectPlan', 'voidPlan', 'forceClosePlan', 'changePlan', 'releasePlan'],
        `${action} → ${calls[0]}`,
      ).toContain(calls[0]);
    }
  });

  it('机检：屏侧没有第二条写通道（批量只调 plansApi 既有方法）', () => {
    const code = stripComments(SCREEN_SRC);
    const at = code.indexOf('async function handleBatchException(');
    const end = code.indexOf('const canExport', at);
    expect(at).toBeGreaterThan(0);
    const body = code.slice(at, end);
    expect(body).toContain('EXCEPTION_BATCH_ACTIONS[action]');
    expect(body).toContain('exceptionDispositionTargets(');
    expect(body).not.toMatch(/fetch\(|client\.request|plansApi\.(?!submitPlan|confirmPlan|rejectPlan|voidPlan|forceClosePlan)/);
  });
});


interface FoundButton {
  readonly label: string;
  readonly disabled: boolean;
  readonly hasClick: boolean;
  readonly fire: () => void;
}

/**
 * 与 `planExecutionGate.test.ts` 同一手法：本屏的动作条不调 hook，可直接求值；
 * vendor `Button` 含 hook，**不求值**，只读取传给它的 props（disabled / onClick）。
 */
function collectButtons(node: ReactNode, out: FoundButton[] = []): FoundButton[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectButtons(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === Fragment) return collectButtons(el.props.children, out);
  if (typeof el.type === 'function') {
    // 动作条内部复用计划行详情那颗按钮组件（含 hook 的 vendor Button 才是不求值的那一层）
    if (el.type.name === 'PlanActionButton') {
      return collectButtons((el.type as (props: unknown) => ReactNode)(el.props), out);
    }
    if (el.type === Button) {
      const onClick = el.props.onClick as ((event?: unknown) => void) | undefined;
      out.push({
        label: String(el.props.children ?? ''),
        disabled: el.props.disabled === true,
        hasClick: typeof onClick === 'function',
        fire: () => onClick?.({ preventDefault: () => undefined }),
      });
    }
    return out;
  }
  return collectButtons(el.props.children, out);
}

describe('② 两类门禁与计划行详情同一口径', () => {
  const actions: readonly ExceptionBatchAction[] = [
    { disposition: { action: 'void', label: '作废', permission: 'confirm-plan', requiresReason: true }, eligibleCount: 2 },
    { disposition: { action: 'approve', label: '审批通过', permission: 'confirm-plan' }, eligibleCount: 1 },
  ];

  it('角色无权限 → 不渲染按钮 + 角色说明（不是 disabled 冒充无权）', () => {
    const html = renderToStaticMarkup(
      createElement(ExceptionWorkbenchActions, {
        selectedCount: 2,
        actions,
        permissions: ['read'],
        hasPlanExecution: true,
        busyAction: null,
        reason: '',
        skipped: [],
        unlockCount: 0,
        canLock: true,
        onReasonChange: () => {},
        onRun: () => {},
        onUnlock: () => {},
      }),
    );
    expect(html).not.toContain('aria-disabled');
    expect(html).toContain('入口不显示');
    expect(html).toContain('已选 2 行');
  });

  it('缺 plan-execution → 只有执行动作置灰，批量「作废」仍可点（doc 42 处置 ≠ 执行）', () => {
    const onRun = vi.fn();
    const barProps = {
      selectedCount: 2,
      actions,
      permissions: ['confirm-plan', 'read'],
      hasPlanExecution: false,
      busyAction: null,
      reason: '批量处置',
      skipped: [],
      unlockCount: 0,
      canLock: false,
      onReasonChange: () => {},
      onRun,
      onUnlock: () => {},
    };
    const html = renderToStaticMarkup(createElement(ExceptionWorkbenchActions, barProps));
    // 置灰**只有一颗**（审批通过），不是整排——批量动作条与计划行详情同一份逐动作判定
    expect(html.match(/mrp-plan-action is-locked/g)?.length).toBe(1);
    expect(html).toContain('data-feature="plan-execution"');
    expect(html).toContain('企业版');
    expect(html).toContain('disabled=""');

    const buttons = collectButtons(ExceptionWorkbenchActions(barProps));
    const approve = buttons.find((b) => b.label.includes('审批通过'))!;
    expect(approve.disabled, '审批通过属执行，标准版应置灰').toBe(true);
    expect(approve.hasClick).toBe(false);
    approve.fire();
    expect(onRun, '被门禁的动作不得发起回调').not.toHaveBeenCalled();

    const voidBtn = buttons.find((b) => b.label.includes('作废'))!;
    expect(voidBtn.disabled, '作废属处置，标准版不该被档位置灰').toBe(false);
    expect(voidBtn.hasClick).toBe(true);
    voidBtn.fire();
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(onRun).toHaveBeenCalledWith('void');
    // 原因框：所选动作里有**可点的**处置动作就必须能填（不得整框置灰）
    expect(html).toContain('处置原因');
    expect(buttons.length).toBe(2);
  });

  it('必填原因未填 → 该动作不可点；填了才可点并回调动作名', () => {
    const onRun = vi.fn();
    const baseProps = {
      selectedCount: 2,
      actions,
      permissions: ['confirm-plan', 'read'],
      hasPlanExecution: true,
      busyAction: null,
      skipped: [] as readonly string[],
      onReasonChange: () => {},
      onRun,
    };
    const props = (reason: string) =>
      createElement(ExceptionWorkbenchActions, {
        selectedCount: 2,
        actions,
        permissions: ['confirm-plan', 'read'],
        hasPlanExecution: true,
        busyAction: null,
        reason,
        skipped: [],
        unlockCount: 0,
        canLock: true,
        onReasonChange: () => {},
        onRun,
        onUnlock: () => {},
      });
    // 只有「必填原因」的动作在场时才出现原因框
    expect(renderToStaticMarkup(props(''))).toContain('处置原因');
    const buttonsNoReason = collectButtons(ExceptionWorkbenchActions({ ...baseProps, reason: '' }));
    expect(buttonsNoReason.map((button) => button.label)).toEqual(['作废（2）', '审批通过（1）']);
    expect(buttonsNoReason.find((button) => button.label.startsWith('作废'))!.disabled).toBe(true);
    // 原因填上后可点，且回调的是动作名（不是按钮文案）
    const buttonsWithReason = collectButtons(ExceptionWorkbenchActions({ ...baseProps, reason: '本轮重复下单，作废' }));
    const voidButton = buttonsWithReason.find((button) => button.label.startsWith('作废'))!;
    expect(voidButton.disabled).toBe(false);
    expect(voidButton.hasClick).toBe(true);
    voidButton.fire();
    expect(onRun).toHaveBeenCalledWith('void');
  });

  it('EX-09 的「解除锁定」不受功能位门禁（锁定不是状态迁移），无 trigger-run 时不显示', () => {
    const baseProps = {
      selectedCount: 1,
      actions: [] as readonly ExceptionBatchAction[],
      permissions: ['read'],
      hasPlanExecution: false,
      busyAction: null,
      reason: '',
      skipped: [] as readonly string[],
      unlockCount: 0,
      canLock: true,
      onReasonChange: () => {},
      onRun: () => {},
      onUnlock: () => {},
    };
    // 无 trigger-run（父层据此传 canLock=false）：连入口都不渲染（与七动作同一分法）
    const noPerm = renderToStaticMarkup(
      createElement(ExceptionWorkbenchActions, { ...baseProps, canLock: false, unlockCount: 2 }),
    );
    expect(noPerm).not.toContain('解除锁定');

    const buttons = collectButtons(
      ExceptionWorkbenchActions({ ...baseProps, permissions: ['read', 'trigger-run'], unlockCount: 2 }),
    );
    expect(buttons.map((b) => b.label)).toEqual(['解除锁定（2）']);
    // 关键：标准版（缺 plan-execution）下这颗按钮**不置灰**——锁定不触发执行后果
    expect(buttons[0]!.disabled).toBe(false);
    expect(buttons[0]!.hasClick).toBe(true);
    buttons[0]!.fire();
  });

  it('可执行数为 0 时按钮禁用，跳过原因如实列出', () => {
    const html = renderToStaticMarkup(
      createElement(ExceptionWorkbenchActions, {
        selectedCount: 1,
        actions: [{ ...actions[0]!, eligibleCount: 0 }],
        permissions: ['confirm-plan', 'read'],
        hasPlanExecution: true,
        busyAction: null,
        reason: '原因',
        skipped: ['1 行没有关联计划订单（主数据类例外，先到落点屏修数据）'],
        unlockCount: 0,
        canLock: true,
        onReasonChange: () => {},
        onRun: () => {},
        onUnlock: () => {},
      }),
    );
    expect(html).toContain('disabled=""');
    expect(html).toContain('没有关联计划订单');
  });
});

describe('③④ 屏规格与诚实空态（整屏静态渲染）', () => {
  it('例外队列数据列不超过 6 个（屏规格全局约定）', () => {
    expect(EXCEPTION_COLUMNS.length).toBeLessThanOrEqual(6);
    expect(EXCEPTION_COLUMNS.map((column) => column.key)).toEqual([
      'code',
      'severity',
      'materialCode',
      'planLabel',
      'qty',
      'basis',
    ]);
  });

  it('页签在场且真的挂上例外取数（本仓 vitest 是 node 环境、无 DOM：断言挂载与静态骨架 + 取数调用）', () => {
    const api = plansApiWithExceptions(exceptions({ previousRun: { runId: 'RUN-0', snapshotDate: '2026-12-01' } }));
    const html = renderToStaticMarkup(
      createElement(MRP04Plans, {
        runId: 'run-1',
        plansApi: api as never,
        isApprover: true,
        permissions: ['read', 'confirm-plan', 'trigger-run', 'export'],
        hasPlanExecution: true,
        tab: 'exceptions',
      }),
    );
    expect(html).toContain('例外工作台');
    expect(html).toContain('按例外码筛选这次运算的待处置行');
    expect(html).toContain('例外码');
    expect(html).toContain('全部级别');
    // 取数在挂载时发起（node 环境不跑 effect，故只机检接线；真实点击与渲染属浏览器验收）
    expect(SCREEN_SRC).toContain('plansApi.listExceptions(runId)');
  });

  it('诚实空态：数据源未挂时立即给明确说明（不伪装成「没有例外」）', () => {
    const html = renderToStaticMarkup(
      createElement(MRP04Plans, {
        runId: 'run-1',
        plansApi: plansApiWithExceptions(null) as never,
        isApprover: true,
        permissions: ['read', 'confirm-plan'],
        tab: 'exceptions',
      }),
    );
    expect(html).toContain('例外数据暂不可用');
    expect(html).toContain('「问题诊断」页签不受影响');
    expect(html).not.toContain('这次运算没有命中例外码');
  });

  it('机检：空态与说明文案齐备（渲染分支在场，浏览器验收另计）', () => {
    const code = stripComments(SCREEN_SRC);
    expect(code).toContain('这次运算没有命中例外码');
    expect(code).toContain('暂时给不出结果');
    expect(code).toContain('是预留码');
    expect(code).toContain('不可处置：');
  });

  it('机检 + 反向探针：换筛选清空勾选、执行前后各重载一次、判定不在屏侧重写', () => {
    const code = stripComments(SCREEN_SRC);
    // ① 筛选变更清空勾选（否则「已选 3 行」里藏着看不见的行 = 静默处置）
    expect(code.split('setExceptionSelected([])').length - 1).toBeGreaterThanOrEqual(2);
    // ② 批量执行后计划清单与例外队列都重载（队列不重载会继续显示已处置的行）
    const at = code.indexOf('async function handleBatchException(');
    const body = code.slice(at, code.indexOf('const canExport', at));
    expect(body).toContain('plans.reload();');
    expect(body).toContain('exceptions.reload();');
    // ③ 判定口径不在屏侧：例外码判定条件、状态机进入边都不许出现在本屏
    expect(code).not.toContain('EXCEPTION_CODE_TABLE');
    expect(code).not.toContain('assertPlanOrderTransition');
    // ④ 反向探针：抹掉「先判功能位再不发请求」的双保险 → 判红
    /**
     * doc 42 · O4b：批量入口的第二道前端拦截**逐动作**判定
     * （上一批写的是整排共用一个 `planExecutionGated` 布尔）。
     * 反向探针同样钉两处：删掉守卫 → 判红；把判定退回整排布尔 → 判红（处置又被误关）。
     */
    expect(body).toContain('if (planActionGated(action, hasPlanExecution)) return;');
    expect(body.replace('if (planActionGated(action, hasPlanExecution)) return;', '')).not.toContain(
      'planActionGated(action, hasPlanExecution)',
    );
    expect(body).not.toContain('if (planExecutionGated) return;');
    // ⑤ 反向探针：去掉行选择接线 → 批量就没有选择来源，机检必须能抓到
    expect(code).toContain('onSelectionChange={(ids) => setExceptionSelected(ids)}');
    // ⑥ 例外工作台接上视图导出（doc 41 折入②）
    expect(code).toContain("exportBar('exceptions')");
    // ⑦ 锁定入口刻意不套功能位门禁（gated={false} 是有意的，不是漏挂）
    expect(code).toContain('gated={false}');
    expect(code).toContain("includes('trigger-run')");
  });
});
