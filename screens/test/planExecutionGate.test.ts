/**
 * docs/95 · item 25：MRP-04 计划结果接 `plan-execution` 功能位门禁。
 *
 * 分层判定（本仓 vitest 为 node 环境，无 DOM）：
 *  ① `PlanLifecycleActions`（无 hook 纯展示组件）静态渲染 + **元素树直调 onClick**：
 *     - 缺 `plan-execution`（`hasPlanExecution === false`）+ 有角色权限 → 7 个闭环动作全部
 *       `disabled` + `aria-disabled` + 「企业版」标签 + `is-locked`，`onClick` 为 `undefined`，触发零回调；
 *     - 有 `plan-execution` + 有角色权限 → 按钮可用，`onClick` 真实触发对应回调；
 *     - `hasPlanExecution === undefined`（许可未取到）→ 不误关，按钮可用；
 *     - 有 `plan-execution` 但角色无权限 → **不渲染按钮 + 角色说明**（两类语义不混用）；
 *  ② `MRP04Plans` 静态渲染：缺 `plan-execution` 时页内 `role="note"` 门禁说明在场，只读列表仍挂载取数；
 *  ③ `403 FEATURE_NOT_ENTITLED` 经 `CreateFormError → LicenseErrorState` 显示「当前许可版本不包含此能力」；
 *  ④ 源码机检 + 反向探针：`runAction` / `handleForceClose` 双重 early return 拦截写请求。
 *
 * ⚠️ **doc 42 · O4b（用户裁决「处置 ≠ 执行」）改了本文件的预期集合**：
 * 「驳回 / 作废」两条**处置类**动作移出 `plan-execution` 档位门禁 →
 * 标准版下它们**不置灰、可点、真实回调**，置灰只作用提交 / 确认 / 投放 / 变更 / 强制关闭五条。
 * 本文件的机检因此从「所有动作都挂 `gated={planExecutionGated}`」改为
 * 「逐动作挂 `gated={planActionGated(...)}` / 处置挂 `gated={dispositionGated}`」，
 * 并新增一条**与 `@mrp/core` 状态机表对账**的机检（改状态机归属而不改镜像 → 判红）。
 * 断言一条没删，只是按新语义重新分组（改语义不删断言）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Fragment, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type PlanOrder, type PlanStatus } from '@mrp/api-client';
import { Button } from '@mrp/ui';
import { MRP04Plans, PlanLifecycleActions, type PlanLifecycleActionsProps } from '@mrp/screens/mrp/MRP04Plans';
import { CreateFormError } from '@mrp/screens/mrp/createForms';
import { PLAN_EXECUTION_GATE_HINT } from '@mrp/screens/mrp/editionGate';

const REPO = resolve(import.meta.dirname, '../..');
const SCREEN_SRC = readFileSync(resolve(REPO, 'screens/src/mrp/MRP04Plans.tsx'), 'utf8');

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

function plan(status: PlanStatus): PlanOrder {
  return {
    planId: `plan-${status}`,
    runId: 'run-1',
    orgId: 'org-1',
    materialId: 'mat-1',
    materialCode: 'FG-001',
    materialName: '成品一',
    planType: 'mps',
    planLevel: 0,
    grossRequirement: 100,
    onHand: 10,
    inTransit: 0,
    allocated: 0,
    netRequirement: 90,
    safetyStock: 0,
    suggestedQty: 90,
    roundingBasis: '按需批量',
    demandDate: '2026-12-20',
    latestOrderDate: '2026-12-18',
    suggestedSupplierId: null,
    riskCode: null,
    status,
    version: 1,
  };
}

const ALL_PERMS = ['read', 'trigger-run', 'confirm-plan', 'force-close-plan'];

function actionProps(overrides: Partial<PlanLifecycleActionsProps> = {}): PlanLifecycleActionsProps {
  return {
    detailPlan: plan('suggested'),
    isApprover: true,
    permissions: ALL_PERMS,
    hasPlanExecution: true,
    busyAction: null,
    actionReason: '原因',
    changeQty: '80',
    forceCloseReason: '关闭原因',
    onActionReasonChange: () => undefined,
    onChangeQtyChange: () => undefined,
    onForceCloseReasonChange: () => undefined,
    onSubmit: () => undefined,
    onConfirm: () => undefined,
    onReject: () => undefined,
    onVoid: () => undefined,
    onRelease: () => undefined,
    onChange: () => undefined,
    onForceClose: () => undefined,
    ...overrides,
  };
}

interface FoundButton {
  readonly label: string;
  readonly disabled: boolean;
  readonly ariaDisabled: boolean | undefined;
  readonly hasClick: boolean;
  readonly fire: () => void;
}

/**
 * 无 hook 组件元素树遍历：`PlanLifecycleActions` 与内部 `PlanActionButton` 都不调 hook，可直接求值；
 * vendor `Button` 含 hook，**不求值**，直接读取传给它的 props（`disabled` / `aria-disabled` / `onClick` / `children`）。
 */
function collectButtons(node: ReactNode, out: FoundButton[] = []): FoundButton[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectButtons(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === Fragment) {
    collectButtons(el.props.children, out);
    return out;
  }
  if (typeof el.type === 'function') {
    if (el.type.name === 'PlanActionButton') {
      collectButtons((el.type as (p: unknown) => ReactNode)(el.props), out);
      return out;
    }
    if (el.type === Button) {
      // vendor Button（含 hook，不求值）：props 即最终落到原生 <button> 上的 disabled / aria-disabled / onClick
      const onClick = el.props.onClick as ((e?: unknown) => void) | undefined;
      out.push({
        label: String(el.props.children ?? ''),
        disabled: el.props.disabled === true,
        ariaDisabled: el.props['aria-disabled'] as boolean | undefined,
        hasClick: typeof onClick === 'function',
        fire: () => onClick?.({ preventDefault: () => undefined }),
      });
    }
    return out;
  }
  collectButtons(el.props.children, out);
  return out;
}

function spyActions() {
  return {
    onSubmit: vi.fn(),
    onConfirm: vi.fn(),
    onReject: vi.fn(),
    onVoid: vi.fn(),
    onRelease: vi.fn(),
    onChange: vi.fn(),
    onForceClose: vi.fn(),
    // doc 41 · A-5：锁定 / 解锁回调（权限位 trigger-run，不受 plan-execution 门禁）
    onLock: vi.fn(),
  };
}

interface StatusCase {
  readonly status: PlanStatus;
  /** 该状态下渲染出的全部状态机动作按钮 */
  readonly labels: readonly string[];
  /** 其中受 `plan-execution` 档位门禁的（标准版置灰） */
  readonly gatedLabels: readonly string[];
  /** 其中**不受**门禁的处置动作（doc 42：驳回 / 作废，标准版可点） */
  readonly freeLabels: readonly string[];
  /** 置灰分支里用来验「零回调」的 spy 键 */
  readonly spyKey: string;
  /** 不受门禁动作的 spy 键（标准版下点击应真实触发） */
  readonly freeSpyKey?: string;
}

const STATUS_CASES: readonly StatusCase[] = [
  {
    status: 'suggested',
    labels: ['提交确认', '作废'],
    gatedLabels: ['提交确认'],
    freeLabels: ['作废'],
    spyKey: 'onSubmit',
    freeSpyKey: 'onVoid',
  },
  {
    status: 'pending-review',
    labels: ['人工确认', '驳回', '作废'],
    gatedLabels: ['人工确认'],
    freeLabels: ['驳回', '作废'],
    spyKey: 'onConfirm',
    freeSpyKey: 'onReject',
  },
  {
    status: 'confirmed',
    labels: ['投放', '变更'],
    gatedLabels: ['投放', '变更'],
    freeLabels: [],
    spyKey: 'onRelease',
  },
  {
    status: 'released',
    labels: ['强制关闭'],
    gatedLabels: ['强制关闭'],
    freeLabels: [],
    spyKey: 'onForceClose',
  },
];

/**
 * doc 41 · A-5：动作条末尾还有一颗「锁定建议」按钮，它**不属于** `plan-execution` 门禁集合
 * （锁定只改一个布尔、不触发执行后果，裁决 C-1 要求两版都可锁定）。
 * 因此下面两组用例都按「状态机动作受门禁 / 锁定不受门禁」分别断言，
 * 而不是把锁定也一并置灰——那会让标准版连自我保护都做不到。
 */
const LOCK_LABEL = '锁定建议';

describe('① PlanLifecycleActions：版本门禁与角色权限两类语义分离', () => {
  for (const { status, labels, gatedLabels, freeLabels, spyKey, freeSpyKey } of STATUS_CASES) {
    it(`${status}：缺 plan-execution → 仅 ${gatedLabels.join('/')} 置灰，处置 ${freeLabels.join('/') || '（无）'} 仍可点`, () => {
      const spies = spyActions();
      const props = actionProps({ detailPlan: plan(status), hasPlanExecution: false, ...spies });
      const html = renderToStaticMarkup(createElement(PlanLifecycleActions, props));
      for (const label of labels) expect(html).toContain(label);
      // 置灰数量 == 执行类动作数量（不是整排按钮一起灰）
      expect(html.match(/mrp-plan-action is-locked/g)?.length ?? 0).toBe(gatedLabels.length);
      expect(html.match(/mrp-topbar__sub-tag/g)?.length ?? 0).toBe(gatedLabels.length);
      if (gatedLabels.length > 0) {
        expect(html).toContain('企业版');
        expect(html).toContain('data-feature="plan-execution"');
        expect(html).toContain('disabled=""');
      }

      const buttons = collectButtons(PlanLifecycleActions(props));
      expect(buttons.map((b) => b.label)).toEqual([...labels, LOCK_LABEL]);
      for (const b of buttons.filter((item) => gatedLabels.includes(item.label))) {
        expect(b.disabled, `${b.label} 应 disabled`).toBe(true);
        expect(b.ariaDisabled, `${b.label} 应 aria-disabled`).toBe(true);
        expect(b.hasClick, `${b.label} 门禁下不得挂 onClick`).toBe(false);
        b.fire();
      }
      /**
       * doc 42 · O4b：处置动作在标准版**可点且真实回调**（这才是「处置 ≠ 执行」落到界面）。
       * 反向证据：若屏侧仍按整排 gate，这些按钮会进 `gatedLabels` 分支而被上面的断言吃掉。
       */
      for (const b of buttons.filter((item) => freeLabels.includes(item.label))) {
        expect(b.disabled, `${b.label} 处置动作不该被档位置灰`).toBe(false);
        expect(b.ariaDisabled ?? false, `${b.label} 不该带 aria-disabled`).toBe(false);
        expect(b.hasClick, `${b.label} 应挂 onClick`).toBe(true);
      }
      const freeSpy = freeSpyKey ? spies[freeSpyKey as keyof typeof spies] : undefined;
      if (freeLabels.length > 0 && freeSpy) {
        buttons.find((b) => freeLabels.includes(b.label))!.fire();
        expect(freeSpy, `${freeSpyKey} 标准版处置动作应真实触发`).toHaveBeenCalledTimes(1);
      }
      // 其余执行动作零回调
      for (const [key, fn] of Object.entries(spies)) {
        if (key === 'onLock' || key === freeSpyKey) continue;
        expect(fn, key).not.toHaveBeenCalled();
      }
      // ……而锁定按钮在未签功能位时仍可点（标准版可锁定 = 裁决 C-1 的正面证据）
      const lockButton = buttons.find((b) => b.label === LOCK_LABEL)!;
      expect(lockButton.disabled).toBe(false);
      expect(lockButton.hasClick).toBe(true);
      lockButton.fire();
      expect(spies.onLock).toHaveBeenCalledTimes(1);
    });

    it(`${status}：有 plan-execution + 有角色权限 → 按钮可用且 onClick 触发（${spyKey}）`, () => {
      const spies = spyActions();
      const props = actionProps({ detailPlan: plan(status), hasPlanExecution: true, ...spies });
      const html = renderToStaticMarkup(createElement(PlanLifecycleActions, props));
      expect(html).not.toContain('is-locked');
      expect(html).not.toContain('mrp-topbar__sub-tag');

      const buttons = collectButtons(PlanLifecycleActions(props));
      expect(buttons.map((b) => b.label)).toEqual([...labels, LOCK_LABEL]);
      for (const b of buttons) {
        expect(b.disabled).toBe(false);
        expect(b.hasClick).toBe(true);
      }
      buttons[0]!.fire();
      expect(spies[spyKey as keyof typeof spies]).toHaveBeenCalledTimes(1);
    });
  }

  /**
   * doc 45 · O4c（案 A）的标准版角色层验收——本文件里最关键的一条：
   * 一个**只有计划员权限位**（`trigger-run`）的账号，在**标准版**许可下应当
   *  ① 能点「驳回 / 作废」（处置既不受档位置灰，也不再被角色门挡住）；
   *  ② 看不到「人工确认 / 投放 / 变更」入口（那三位要 `confirm-plan`，计划员没有）；
   *  ③ 「提交确认」可见但**被档位置灰**（执行类，标准版不含 `plan-execution`）。
   * 这就是「例外工作台在标准版对计划员真的可用」的界面证据。
   */
  it('标准版 + 只有计划员权限位：处置可点、审批类不渲染、提交确认置灰标企业版', () => {
    const spies = spyActions();
    const plannerPerms = ['read', 'trigger-run'];
    const pending = actionProps({
      detailPlan: plan('pending-review'),
      isApprover: false,
      permissions: plannerPerms,
      hasPlanExecution: false,
      ...spies,
    });
    const html = renderToStaticMarkup(createElement(PlanLifecycleActions, pending));
    const buttons = collectButtons(PlanLifecycleActions(pending));
    // ① 处置两个按钮在场且可点
    expect(buttons.map((b) => b.label)).toEqual(['驳回', '作废', LOCK_LABEL]);
    // 「人工确认」对计划员**不渲染**并给角色说明（缺的是审批位，不是档位）
    expect(html).toContain('该入口不显示');
    for (const label of ['驳回', '作废']) {
      const b = buttons.find((item) => item.label === label)!;
      expect(b.disabled, `${label} 计划员在标准版不该被挡`).toBe(false);
      expect(b.hasClick).toBe(true);
    }
    // 置灰数量 == 0：驳回 / 作废 既不受档位（处置类）也没有执行按钮在场
    expect(html.match(/mrp-plan-action is-locked/g)?.length ?? 0).toBe(0);
    // ② 人工确认不渲染（计划员无 confirm-plan），并给角色说明
    expect(html).toContain('当前账号没有');
    expect(html).toContain('确认计划');
    buttons.find((b) => b.label === '驳回')!.fire();
    expect(spies.onReject).toHaveBeenCalledTimes(1);
    for (const [key, fn] of Object.entries(spies)) {
      if (key === 'onReject' || key === 'onLock') continue;
      expect(fn, key).not.toHaveBeenCalled();
    }

    // ③ 建议态：提交确认（执行类）可见但置灰，作废（处置类）可点
    const suggested = actionProps({
      detailPlan: plan('suggested'),
      isApprover: false,
      permissions: plannerPerms,
      hasPlanExecution: false,
      ...spyActions(),
    });
    const suggestedButtons = collectButtons(PlanLifecycleActions(suggested));
    expect(suggestedButtons.map((b) => b.label)).toEqual(['提交确认', '作废', LOCK_LABEL]);
    expect(suggestedButtons.find((b) => b.label === '提交确认')!.disabled).toBe(true);
    expect(suggestedButtons.find((b) => b.label === '作废')!.disabled).toBe(false);
    const suggestedHtml = renderToStaticMarkup(createElement(PlanLifecycleActions, suggested));
    expect(suggestedHtml.match(/mrp-plan-action is-locked/g)?.length).toBe(1);

    // ④ 已确认态：计划员一个入口都看不到（投放 / 变更要 confirm-plan）
    const confirmed = actionProps({
      detailPlan: plan('confirmed'),
      isApprover: false,
      permissions: plannerPerms,
      hasPlanExecution: false,
    });
    expect(collectButtons(PlanLifecycleActions(confirmed)).map((b) => b.label)).toEqual([LOCK_LABEL]);
  });

  it('hasPlanExecution 缺省（undefined = 许可未取到）→ 不误关，按钮可用', () => {
    const spies = spyActions();
    const props = actionProps({ detailPlan: plan('suggested'), hasPlanExecution: undefined, ...spies });
    const html = renderToStaticMarkup(createElement(PlanLifecycleActions, props));
    expect(html).not.toContain('is-locked');
    const buttons = collectButtons(PlanLifecycleActions(props));
    expect(buttons.every((b) => !b.disabled && b.hasClick)).toBe(true);
    buttons[0]!.fire();
    expect(spies.onSubmit).toHaveBeenCalledWith('plan-suggested');
  });

  it('已锁定的行 → 入口变「解除锁定」，且状态与版本不在按钮语义里（锁定不是状态迁移）', () => {
    const spies = spyActions();
    const lockedPlan = { ...plan('suggested'), locked: true };
    const props = actionProps({ detailPlan: lockedPlan, hasPlanExecution: true, ...spies });
    const buttons = collectButtons(PlanLifecycleActions(props));
    expect(buttons.map((b) => b.label)).toEqual(['提交确认', '作废', '解除锁定']);
    buttons.find((b) => b.label === '解除锁定')!.fire();
    // 第二参数 = 目标锁定态（false = 解锁）
    expect(spies.onLock).toHaveBeenCalledWith(lockedPlan.planId, false);
  });

  it('有 plan-execution 但角色无权限 → 不渲染按钮 + 角色说明（两类语义不混用）', () => {
    for (const status of ['suggested', 'pending-review', 'confirmed', 'released'] as const) {
      const props = actionProps({ detailPlan: plan(status), isApprover: false, permissions: ['read'], hasPlanExecution: true });
      const html = renderToStaticMarkup(createElement(PlanLifecycleActions, props));
      // 无 trigger-run 时锁定入口同样不渲染，并给角色说明（与七动作同一分法）
      expect(html).toContain('锁定建议」入口不显示');
      expect(collectButtons(PlanLifecycleActions(props)), `${status} 无角色权限不得渲染按钮`).toEqual([]);
      expect(html).not.toContain('<button');
      expect(html).not.toContain('is-locked');
      expect(html).toContain('当前账号没有');
      expect(html).toContain('请联系管理员为你的角色开通');
      expect(html).toContain('入口不显示');
    }
  });

  it('缺 plan-execution 且角色也无权限 → 仍只给角色说明（不用置灰按钮冒充版本门禁）', () => {
    const props = actionProps({ detailPlan: plan('pending-review'), isApprover: false, permissions: ['read'], hasPlanExecution: false });
    const html = renderToStaticMarkup(createElement(PlanLifecycleActions, props));
    expect(collectButtons(PlanLifecycleActions(props))).toEqual([]);
    expect(html).toContain('当前账号没有确认计划权限');
    expect(html).toContain('该入口不显示');
    expect(html).not.toContain('confirm-plan');
    expect(html).not.toContain('is-locked');
  });
});

describe('② MRP-04 页内 role="note" 门禁说明 + 只读列表照常挂载 + 403 漏斗', () => {
  function spyPlansApi() {
    return {
      listPlans: vi.fn(async () => ({ items: [plan('suggested')], page: 1, pageSize: 20, total: 1 })),
      getPlanSources: vi.fn(async () => []),
      getExplosionPath: vi.fn(async () => []),
      getRequirementGrid: vi.fn(async () => ({ columns: [], rows: {} })),
      listKitting: vi.fn(async () => []),
      listIssues: vi.fn(async () => []),
      getSupplyBatchTrace: vi.fn(async () => ({ materialId: 'mat-1', inTransit: 0, batches: [] })),
      submitPlan: vi.fn(),
      confirmPlan: vi.fn(),
      rejectPlan: vi.fn(),
      voidPlan: vi.fn(),
      releasePlan: vi.fn(),
      changePlan: vi.fn(),
      forceClosePlan: vi.fn(),
    };
  }

  it('hasPlanExecution=false → 渲染 role="note"（中文能力名「计划执行」+ 企业版标签），只读接口仍挂载', () => {
    const api = spyPlansApi();
    const html = renderToStaticMarkup(
      createElement(MRP04Plans, { runId: 'run-1', plansApi: api as never, isApprover: true, permissions: ALL_PERMS, hasPlanExecution: false }),
    );
    expect(html).toContain('role="note"');
    expect(html).toContain('data-gated="plan-execution"');
    expect(html).toContain('data-feature="plan-execution"');
    expect(html).toContain('计划确认 / 下达 / 下推闭环属企业版能力（计划执行）');
    expect(html).toContain(PLAN_EXECUTION_GATE_HINT);
    /**
     * doc 42 · O4b：页内说明必须**如实说出处置不受该限制**，
     * 否则标准版用户会以为整页动作都不可用（措辞与屏幕渲染同断言）。
     */
    expect(html).toContain('这几类动作按钮已置灰且不会发起请求');
    expect(html).toContain('驳回与作废只是把不该继续的建议撤出流程');
    expect(html).toContain('不受该限制，仍可正常操作');
    expect(html).toContain('计划列表与详情仍可正常查看');
    expect(html).toContain('计划清单');
    expect(html).not.toContain('个人版');
    expect(html).not.toContain('功能位');
    expect(api.submitPlan).not.toHaveBeenCalled();
    expect(api.confirmPlan).not.toHaveBeenCalled();
    expect(api.forceClosePlan).not.toHaveBeenCalled();
  });

  it('未签 plan-execution 的提示不假定当前许可是标准版，也不裸出功能键/功能位术语（UX S0）', () => {
    expect(PLAN_EXECUTION_GATE_HINT).not.toContain('当前许可是标准版');
    expect(PLAN_EXECUTION_GATE_HINT).not.toContain('个人版');
    expect(PLAN_EXECUTION_GATE_HINT).not.toContain('功能位');
    expect(PLAN_EXECUTION_GATE_HINT).not.toContain('plan-execution');
    expect(PLAN_EXECUTION_GATE_HINT).toContain('当前许可未包含该能力');
    // doc 42：处置不受限的说明句在场（且不得写成「所有动作都不可用」）
    expect(PLAN_EXECUTION_GATE_HINT).toContain('仍可正常操作');
    expect(PLAN_EXECUTION_GATE_HINT).not.toContain('所有动作');
    expect(PLAN_EXECUTION_GATE_HINT).toContain('计划列表与详情仍可正常查看');
    expect(PLAN_EXECUTION_GATE_HINT).toContain('许可与版本');
    const html = renderToStaticMarkup(
      createElement(MRP04Plans, {
        runId: 'run-1',
        plansApi: spyPlansApi() as never,
        isApprover: true,
        permissions: ALL_PERMS,
        hasPlanExecution: false,
      }),
    );
    expect(html).toContain('role="note"');
    expect(html).toContain(PLAN_EXECUTION_GATE_HINT);
    expect(html).not.toContain('当前许可是标准版');
  });

  it('副标题使用业务短句，不把 runId 原始编号拼上屏（UX S0）', () => {
    const currentHtml = renderToStaticMarkup(
      createElement(MRP04Plans, { runId: 'current', plansApi: spyPlansApi() as never, isApprover: true }),
    );
    expect(currentHtml).toContain('四层计划清单、需求计算与齐套追溯');
    expect(currentHtml).not.toContain('运算 current');
    const namedHtml = renderToStaticMarkup(
      createElement(MRP04Plans, { runId: 'run-42', plansApi: spyPlansApi() as never, isApprover: true }),
    );
    expect(namedHtml).toContain('四层计划清单、需求计算与齐套追溯');
    expect(namedHtml).not.toContain('run-42');
    expect(namedHtml).not.toContain('运算 run-42');
  });

  it('hasPlanExecution=true / undefined → 不渲染版本门禁说明', () => {
    for (const hasPlanExecution of [true, undefined]) {
      const api = spyPlansApi();
      const html = renderToStaticMarkup(
        createElement(MRP04Plans, { runId: 'run-1', plansApi: api as never, isApprover: true, permissions: ALL_PERMS, hasPlanExecution }),
      );
      expect(html).not.toContain('mrp-plan-execution-gate');
    }
  });

  it('接口返回 403 FEATURE_NOT_ENTITLED → CreateFormError 漏斗显示「当前许可版本不包含此能力」，非空态', () => {
    const error = new ApiError('/api/v1/plans/plan-suggested:submit', 403, 'FEATURE_NOT_ENTITLED', '未订阅该功能', {
      feature: 'plan-execution',
      productLine: 'mrp',
      status: 'active',
      reasonCode: 'ACTIVE',
      edition: 'personal',
    });
    const html = renderToStaticMarkup(createElement(CreateFormError, { error }));
    expect(html).toContain('role="alert"');
    expect(html).toContain('当前许可版本不包含此能力');
    expect(html).toContain('标准版');
    expect(html).toContain('计划执行');
    expect(html).not.toContain('plan-execution');
    expect(html).not.toContain('personal');
    expect(html).not.toContain('暂无');
  });
});

describe('③ 源码机检与反向探针：写请求双重拦截 + 漏斗唯一 + 与状态机对账', () => {
  /** 与 `@mrp/core` 状态机同源的判定入口（屏侧镜像 `editionGate.tsx` 必须与它一致） */
  const CORE_STATUS_SRC = readFileSync(join(REPO, 'packages/core/src/domain/plan/planOrderStatus.ts'), 'utf8');
  const GATE_SRC = readFileSync(join(REPO, 'screens/src/mrp/editionGate.tsx'), 'utf8');

  /** core 状态机表里标注为「不受执行门禁」的动作（读源码，不 import，避免屏侧引 core） */
  function coreDispositionActions(src: string): string[] {
    const out: string[] = [];
    for (const m of src.matchAll(/action:\s*'([a-z-]+)'[\s\S]{0,400}?executionGated:\s*(true|false)/g)) {
      if (m[2] === 'false') out.push(m[1]!);
    }
    return out;
  }

  /** 屏侧镜像清单 */
  function mirroredDispositionActions(src: string): string[] {
    const m = /export const PLAN_DISPOSITION_ACTIONS = \[([^\]]*)\]/.exec(src);
    if (!m) return [];
    return [...(m[1]!.matchAll(/'([a-z-]+)'/g))].map((x) => x[1]!);
  }

  function planExecutionWired(src: string): boolean {
    const code = stripComments(src);
    // ① runAction：early return 必须先于 await run()，且判定**逐动作**取 planActionGated
    const runAt = code.indexOf('async function runAction(');
    const runEnd = code.indexOf('async function handleSubmit(', runAt);
    if (runAt < 0 || runEnd < 0) return false;
    const runBody = code.slice(runAt, runEnd);
    const guardAt = runBody.indexOf("if (planActionGated(action, hasPlanExecution)) return;");
    const runCallAt = runBody.indexOf('await run();');
    if (guardAt < 0 || runCallAt < 0 || guardAt > runCallAt) return false;
    // ② handleForceClose：逐动作 early return 必须先于 plansApi.forceClosePlan
    const fcAt = code.indexOf('async function handleForceClose(');
    const fcEnd = code.indexOf('const planRows', fcAt);
    if (fcAt < 0 || fcEnd < 0) return false;
    const fcBody = code.slice(fcAt, fcEnd);
    const fcGuardAt = fcBody.indexOf("if (planActionGated('force-close', hasPlanExecution)) return;");
    const fcApiAt = fcBody.indexOf('plansApi.forceClosePlan(');
    if (fcGuardAt < 0 || fcApiAt < 0 || fcGuardAt > fcApiAt) return false;
    // ②b 批量处置同样逐动作判定（doc 42：标准版批量驳回 / 作废要真发请求）
    const batchAt = code.indexOf('async function handleBatchException(');
    const batchEnd = code.indexOf('const canExport', batchAt);
    if (batchAt < 0 || batchEnd < 0) return false;
    if (!code.slice(batchAt, batchEnd).includes("if (planActionGated(action, hasPlanExecution)) return;")) return false;
    // ②c 屏侧**不得**再出现「整排动作共用一个布尔」的写法（那是 docs/94 的旧口径）
    if (/gated=\{planExecutionGated\}/.test(code)) return false;
    if (/disabled=\{planExecutionGated\}/.test(code)) return false;
    // ②d 处置两条共用 `dispositionGated`，且它本身由逐动作判定求或（不是硬编码 false）
    if (!code.includes("planActionGated('reject', hasPlanExecution) || planActionGated('void', hasPlanExecution)")) return false;
    // ②e 屏侧镜像与 core 状态机对账（两侧都是 ['reject','void']）
    const coreFree = coreDispositionActions(CORE_STATUS_SRC);
    if (coreFree.length === 0) return false;
    if (JSON.stringify(coreFree) !== JSON.stringify(mirroredDispositionActions(GATE_SRC))) return false;
    // ③ 七个写方法全部在屏内受守卫入口之后调用，且前 6 个经 runAction 包装
    for (const method of ['submitPlan', 'confirmPlan', 'rejectPlan', 'voidPlan', 'releasePlan', 'changePlan']) {
      if (!code.includes(`plansApi.${method}(`)) return false;
    }
    if ((code.match(/await runAction\(/g) ?? []).length !== 6) return false;
    // ④ 动作按钮**逐动作**挂 gated：详情 8 颗（提交/确认/驳回/作废×2/投放/变更/强关）
    //    + 例外工作台批量 1 处 = 9 处，全部由 planActionGated / dispositionGated 派生
    if ((code.match(/gated=\{planActionGated\(/g) ?? []).length !== 6) return false;
    if ((code.match(/gated=\{dispositionGated\}/g) ?? []).length !== 3) return false;
    // ⑤ 403 经 CreateFormError 漏斗
    if (!code.includes('<CreateFormError error={actionError} />')) return false;
    if (!code.includes('if (error instanceof ApiError)')) return false;
    return true;
  }

  it('正向：MRP04Plans 满足逐动作 early return + 9 处 gated + 403 漏斗 + 与 core 对账', () => {
    expect(planExecutionWired(SCREEN_SRC)).toBe(true);
    // 对账本身防空转：core 侧解析出 2 条处置、屏侧镜像同样 2 条
    expect(coreDispositionActions(CORE_STATUS_SRC)).toEqual(['reject', 'void']);
    expect(mirroredDispositionActions(GATE_SRC)).toEqual(['reject', 'void']);
  });

  it('反向探针①：删掉 runAction / handleForceClose / 批量的 early return → 判红', () => {
    const corrupted = SCREEN_SRC
      .replaceAll('if (planActionGated(action, hasPlanExecution)) return;', '')
      .replaceAll("if (planActionGated('force-close', hasPlanExecution)) return;", '');
    expect(corrupted).not.toBe(SCREEN_SRC);
    expect(planExecutionWired(corrupted)).toBe(false);
  });

  it('反向探针②：把执行动作的 gated 判定写死成 false（标准版可点确认）→ 判红', () => {
    const corrupted = SCREEN_SRC.replace(
      "gated={planActionGated('approve', hasPlanExecution)}",
      'gated={false}',
    );
    expect(corrupted).not.toBe(SCREEN_SRC);
    expect(planExecutionWired(corrupted)).toBe(false);
  });

  it('反向探针③：退回 docs/94 的整排 gate 写法（处置也被置灰）→ 判红', () => {
    const corrupted = SCREEN_SRC.replace(
      'gated={dispositionGated}',
      'gated={planExecutionGated}',
    );
    expect(corrupted).not.toBe(SCREEN_SRC);
    expect(planExecutionWired(corrupted)).toBe(false);
  });

  /**
   * doc 42 · O4b 的**归属漂移探针**：状态机是归属的唯一声明处。
   * 若有人把「作废」重新标成执行动作而不改屏侧镜像，本探针必须判红。
   */
  it('反向探针④：core 状态机把 void 改回执行类而屏侧镜像未跟 → 对账判红', () => {
    // 把 void 那条的 executionGated 翻回 true（docs/94 的旧归属），其余一字不动
    const corrupted = CORE_STATUS_SRC.replace(
      /action: 'void',([\s\S]{0,400}?)executionGated: false/,
      'action: \'void\',$1executionGated: true',
    );
    // 防空转：改动必须真的落到源码上（本批源码里 executionGated: true 有 5 处，被改写后应为 6 处）
    expect((corrupted.match(/executionGated: true/g) ?? []).length).toBe(6);
    expect(coreDispositionActions(corrupted)).toEqual(['reject']);
    // 屏侧镜像仍是 ['reject','void'] → 两侧不等，正向机检的 ②e 对账即判红
    expect(JSON.stringify(coreDispositionActions(corrupted))).not.toBe(
      JSON.stringify(mirroredDispositionActions(GATE_SRC)),
    );
  });

});
