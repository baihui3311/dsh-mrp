/**
 * doc 45 · O4c（案 A）—— 处置动作权限位「任一即可」的界面侧证据。
 *
 * 三件事：
 *  ① 屏侧镜像（`editionGate.PLAN_DISPOSITION_*`）与 `@mrp/core` 状态机表**逐字段对账**
 *     （两侧各写一份名单迟早分叉，分叉的表现是「审批人或计划员其中一侧凭空看不到入口」）；
 *  ② 例外工作台的批量按钮按「任一即可」过滤：只有审批位 / 只有计划员位 都得看见「作废」；
 *  ③ 反向探针：把镜像改回单位判定（只认一个位），对账必须判红。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Button } from '@mrp/ui';
import {
  PLAN_DISPOSITION_ACTIONS,
  PLAN_DISPOSITION_PERMISSIONS,
  PLAN_EXECUTION_GATED_ACTION_MIRROR,
  planActionGated,
  planActionPermissions,
} from '@mrp/screens/mrp/editionGate';
import {
  ExceptionWorkbenchActions,
  type ExceptionBatchAction,
} from '@mrp/screens/mrp/MRP04Plans';

const REPO = resolve(import.meta.dirname, '../..');
const CORE_SRC = readFileSync(resolve(REPO, 'packages/core/src/domain/plan/planOrderStatus.ts'), 'utf8');
const GATE_SRC = readFileSync(resolve(REPO, 'screens/src/mrp/editionGate.tsx'), 'utf8');

/** 抠 core 状态机表里每条动作的 (action, permission, alsoAcceptedPermissions) —— 只读源码不 import */
function corePermissionTable(src: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  // 逐条 transition 字面量：action → permission → 可选 alsoAcceptedPermissions
  for (const m of src.matchAll(/action:\s*'([a-z-]+)'[\s\S]{0,420}?permission:\s*'([a-z-]+)'(?:,\s*alsoAcceptedPermissions:\s*\[([^\]]*)\])?/g)) {
    const also = m[3] === undefined ? [] : [...m[3].matchAll(/'([^']+)'/g)].map((x) => x[1]!);
    out[m[1]!] = [m[2]!, ...also];
  }
  return out;
}

describe('① 镜像与状态机对账', () => {
  const table = corePermissionTable(CORE_SRC);

  it('core 里处置两条确实是「主位 + 替代位」，且词表没超出现有十三位', () => {
    // 防空转：解析必须真的抓到七条动作
    expect(Object.keys(table).sort()).toEqual(['approve', 'change', 'force-close', 'reject', 'release', 'submit', 'void']);
    expect(table.reject).toEqual(['trigger-run', 'confirm-plan']);
    expect(table.void).toEqual(['trigger-run', 'confirm-plan']);
    // 执行类仍是单位判定（案 A 只动处置两条）
    expect(table.approve).toEqual(['confirm-plan']);
    expect(table['force-close']).toEqual(['force-close-plan']);
    expect(table.submit).toEqual(['trigger-run']);
  });

  it('屏侧镜像与 core 逐条相等（改一侧不改另一侧必判红）', () => {
    expect([...PLAN_DISPOSITION_ACTIONS]).toEqual(['reject', 'void']);
    for (const action of PLAN_DISPOSITION_ACTIONS) {
      expect([...PLAN_DISPOSITION_PERMISSIONS[action] ?? []], action).toEqual([...table[action]!]);
    }
    // 执行类镜像也核对（档位侧的同名清单，doc 42 起就靠它做 fail-closed）
    const gated = Object.entries(table)
      .filter(([action]) => !['reject', 'void'].includes(action))
      .map(([action]) => action);
    expect([...PLAN_EXECUTION_GATED_ACTION_MIRROR].sort()).toEqual([...gated].sort());
  });

  it('回落入口优先用服务端直发集合，缺省才用镜像；两者都不认识的动作不给出空名单', () => {
    expect(planActionPermissions('void', ['a-bit'], 'primary')).toEqual(['a-bit']);
    expect(planActionPermissions('void', undefined, 'primary')).toEqual(['trigger-run', 'confirm-plan']);
    // 处置之外的动作：主位即答案（服务端没发 permissions 时也不误并成处置名单）
    expect(planActionPermissions('approve', undefined, 'confirm-plan')).toEqual(['confirm-plan']);
    expect(planActionPermissions('approve', null, null)).toEqual([]);
  });
});

describe('② 例外工作台按「任一即可」过滤', () => {
  const voidAction: ExceptionBatchAction = {
    disposition: {
      action: 'void',
      label: '作废',
      permission: 'trigger-run',
      permissions: ['trigger-run', 'confirm-plan'],
      requiresReason: true,
    },
    eligibleCount: 1,
  };
  const approveAction: ExceptionBatchAction = {
    disposition: { action: 'approve', label: '审批通过', permission: 'confirm-plan' },
    eligibleCount: 1,
  };

  function bar(permissions: readonly string[]) {
    const onRun = vi.fn();
    const props = {
      selectedCount: 1,
      actions: [voidAction, approveAction],
      permissions,
      hasPlanExecution: true,
      busyAction: null,
      reason: '处置原因',
      skipped: [],
      unlockCount: 0,
      canLock: false,
      onReasonChange: () => {},
      onRun,
      onUnlock: () => {},
    };
    return { props, onRun, html: renderToStaticMarkup(createElement(ExceptionWorkbenchActions, props)) };
  }

  /** 只读 vendor Button（含 hook）不求值，只取落到原生按钮的 props */
  function collect(node: unknown, out: { label: string; disabled: boolean; hasClick: boolean; fire: () => void }[] = []) {
    const el = node as { type?: unknown; props?: Record<string, unknown>; children?: unknown };
    if (el === null || el === undefined || typeof el !== 'object') return out;
    if (Array.isArray(el)) {
      for (const child of el) collect(child, out);
      return out;
    }
    if (el.type === Button) {
      const onClick = el.props?.onClick as ((e?: unknown) => void) | undefined;
      out.push({
        label: String(el.props?.children ?? ''),
        disabled: el.props?.disabled === true,
        hasClick: typeof onClick === 'function',
        fire: () => onClick?.({ preventDefault: () => undefined }),
      });
      return out;
    }
    if (typeof el.type === 'function' && (el.type as { name?: string }).name === 'PlanActionButton') {
      return collect((el.type as (p: unknown) => unknown)(el.props), out);
    }
    collect(el.children ?? el.props?.children, out);
    return out;
  }

  it('只有审批位的账号仍能看到并点击「作废」（案 A 没把审批人换掉）', () => {
    const { props, onRun, html } = bar(['confirm-plan']);
    const buttons = collect(ExceptionWorkbenchActions(props));
    expect(buttons.map((b) => b.label).sort()).toEqual(['作废（1）', '审批通过（1）']);
    const voidBtn = buttons.find((b) => b.label.includes('作废'))!;
    expect(voidBtn.hasClick).toBe(true);
    voidBtn.fire();
    expect(onRun).toHaveBeenCalledWith('void');
    // 审批通过走的是「只认主位」的回落，不受影响
    expect(html).toContain('审批通过（1）');
  });

  it('只有计划员位的账号也能看到「作废」，但看不到「审批通过」', () => {
    const { html } = bar(['trigger-run']);
    expect(html).toContain('作废（1）');
    expect(html).toContain('当前账号没有确认计划权限；「审批通过」入口不显示。');
    expect(html).not.toContain('「作废」入口不显示');
  });

  it('两个位都没有（只读账号）才隐藏，且说明把两个位都念出来', () => {
    const { html } = bar(['read']);
    expect(html).toContain('当前账号没有发起运算或确认计划权限；「作废」入口不显示。');
    expect(html).toContain('「审批通过」入口不显示。');
    expect(html).not.toContain('作废（1）');
  });
});

describe('③ 反向探针', () => {
  it('探针①：把镜像改成只认一个位（案 A 之前的形态）→ 对账立刻不等', () => {
    const mutated: Record<string, readonly string[]> = { ...PLAN_DISPOSITION_PERMISSIONS, reject: ['confirm-plan'] };
    expect(mutated.reject).not.toEqual(corePermissionTable(CORE_SRC).reject);
    // 反向自我检查：证明比较本身有牙（同值时必须相等，否则上面那条是假红）
    expect({ ...PLAN_DISPOSITION_PERMISSIONS }.reject).toEqual(corePermissionTable(CORE_SRC).reject);
  });

  it('探针②：core 把替代位摘掉（回到案 A 之前）→ 解析结果与屏侧镜像不等', () => {
    const reverted = CORE_SRC.replace(/alsoAcceptedPermissions:\s*\['confirm-plan'\]/g, 'alsoAcceptedPermissions: []');
    expect(reverted).not.toBe(CORE_SRC);
    const table = corePermissionTable(reverted);
    expect(table.reject).toEqual(['trigger-run']);
    expect(table.reject).not.toEqual([...PLAN_DISPOSITION_PERMISSIONS.reject!]);
  });
});
