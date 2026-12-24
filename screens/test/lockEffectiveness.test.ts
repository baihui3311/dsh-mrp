/**
 * doc 44 · O5 必须修 #2 —— 界面对「不会生效的锁定」必须给条件提示。
 *
 * 评审实盘：`MRP04Plans.tsx` 此前对 `voided` / `supersededBy` **零命中**，
 * 于是对一条已作废的行点「锁定建议」会得到 200 + 界面「建议 · 已锁定」，
 * 而下一轮重算根本不读它作基准（也不产 EX-09）——界面对用户撒了一个不会生效的谎。
 *
 * 本文件钉三件事（无 DOM：静态渲染 + 元素树 + 源码机检）：
 *  ① 作废行 / 被取代行的锁定入口下方出现 `role="note"` 条件提示，且**按钮仍可点**
 *     （要的是说明，不是禁用——标记本身还得能解掉）；
 *  ② 活行不出现该提示（不是无条件吓人），详情条目文案也随之切换；
 *  ③ 屏侧三条判定与 `@mrp/core` 的 `lockBaselineRejection()` **同源对账** + 反向探针。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { PlanOrder, PlanStatus } from '@mrp/api-client';
import { PlanLifecycleActions, type PlanLifecycleActionsProps } from '@mrp/screens/mrp/MRP04Plans';

const REPO = resolve(import.meta.dirname, '../..');
const SCREEN_SRC = readFileSync(resolve(REPO, 'screens/src/mrp/MRP04Plans.tsx'), 'utf8');
const CORE_SRC = readFileSync(resolve(REPO, 'packages/core/src/domain/plan/planLock.ts'), 'utf8');

function plan(over: Partial<PlanOrder> = {}): PlanOrder {
  return {
    planId: 'PL-1',
    runId: 'RUN-1',
    orgId: 'ORG-1',
    materialId: 'M-1',
    materialCode: 'RM-001',
    materialName: '原料一',
    planType: 'purchase',
    planLevel: 1,
    grossRequirement: 100,
    onHand: 0,
    inTransit: 0,
    allocated: 0,
    netRequirement: 100,
    safetyStock: 0,
    suggestedQty: 120,
    roundingBasis: '按需批量',
    demandDate: '2026-12-20',
    latestOrderDate: '2026-12-10',
    suggestedSupplierId: null,
    riskCode: null,
    status: 'suggested' as PlanStatus,
    version: 1,
    ...over,
  };
}

function props(over: Partial<PlanLifecycleActionsProps> = {}): PlanLifecycleActionsProps {
  return {
    detailPlan: plan(),
    isApprover: true,
    permissions: ['read', 'trigger-run', 'confirm-plan', 'force-close-plan'],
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
    onLock: () => undefined,
    ...over,
  };
}

describe('① 不会生效的锁定：提示在场且按钮仍可点', () => {
  for (const [name, row] of [
    ['已作废', plan({ voided: true })],
    ['已被取代', plan({ supersededBy: 'PL-2' })],
  ] as const) {
    it(`${name}行的锁定入口给 role="note" 条件提示（${name}）`, () => {
      const onLock = vi.fn();
      const html = renderToStaticMarkup(createElement(PlanLifecycleActions, props({ detailPlan: row, onLock })));
      expect(html).toContain('role="note"');
      expect(html).toContain('重算不再读取它作为锁定基准');
      expect(html).toContain('不会约束下一轮运算');
      expect(html).toContain('请对最近一轮的当前版计划行操作');
      if (name === '已被取代') expect(html).toContain('PL-2');
      // **不是把按钮禁掉**：标记还得能留痕 / 能解掉，禁用等于替用户做决定
      expect(html).toContain('锁定建议');
      expect(html.match(/mrp-plan-action is-locked/g)?.length ?? 0).toBe(0);
    });
  }

  it('已锁定的作废行：提示改用「当前显示的已锁定不会约束」，不误导成还能生效', () => {
    const html = renderToStaticMarkup(
      createElement(PlanLifecycleActions, props({ detailPlan: plan({ voided: true, locked: true }) })),
    );
    expect(html).toContain('当前显示的「已锁定」不会约束下一轮运算');
    expect(html).toContain('解除锁定');
  });
});

describe('② 活行不吓人', () => {
  it('普通建议态活行：无该提示，锁定按钮照常', () => {
    const html = renderToStaticMarkup(createElement(PlanLifecycleActions, props()));
    expect(html).not.toContain('重算不再读取它作为锁定基准');
    expect(html).toContain('锁定建议');
  });
});

describe('③ 源码机检与反向探针：屏侧三条与领域判定同源', () => {
  /** 抠一个函数体（从声明处到第一个单独成行的右花括号） */
  function bodyOf(src: string, declaration: string): string {
    const at = src.indexOf(declaration);
    expect(at, `源码里找不到 ${declaration}`).toBeGreaterThan(-1);
    return src.slice(at, src.indexOf('\n}', at));
  }

  /**
   * core 的 `lockBaselineRejection` 体里**实际读了哪几个字段** —— 用 `row.xxx` 抓，
   * 而不是拿一份写死的字段清单去 `includes`（那样 core 加第三种失效条件时探针根本看不见，
   * 正是本批要防的「镜像漂移」）。
   */
  function coreFields(src: string): string[] {
    return [...new Set([...bodyOf(src, 'export function lockBaselineRejection').matchAll(/row\.([A-Za-z]+)/g)].map((m) => m[1]!))].sort();
  }

  function screenBody(src: string): string {
    return bodyOf(src, 'function lockIneffectiveReason');
  }

  it('正向：屏侧判定字段与 core **逐字段相等**，且两处渲染都走它', () => {
    const fields = coreFields(CORE_SRC);
    // 防空转：core 侧确实抠出了这两个字段（正则失效会让两侧都变空数组而假绿）
    expect(fields).toEqual(['supersededBy', 'voided']);
    const body = screenBody(SCREEN_SRC);
    for (const field of fields) expect(body, field).toContain(field);
    expect([...new Set([...body.matchAll(/plan\.([A-Za-z]+)/g)].map((m) => m[1]!))].sort()).toEqual(fields);
    // 动作条 + 详情条目两处都用同一函数，不允许第二份判定
    expect((SCREEN_SRC.match(/lockIneffectiveReason\(/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });

  it('反向探针①：屏侧判定被删（回到评审点名的零命中状态）→ 机检判红', () => {
    const corrupted = SCREEN_SRC.replace('function lockIneffectiveReason', 'function removedLockCheck');
    expect(corrupted).not.toBe(SCREEN_SRC);
    expect(() => screenBody(corrupted)).toThrow();
  });

  it('反向探针②：core 增加第三种失效条件而屏侧未跟 → 对账判红', () => {
    const corrupted = CORE_SRC.replace(
      'if (row.voided === true) return',
      'if (row.lockScope === \'stale\') return \'该行不在基准那一轮\';\n  if (row.voided === true) return',
    );
    expect(corrupted).not.toBe(CORE_SRC);
    // 屏侧函数体里没有这个新字段 → 两侧字段集不等，正向机检的逐字段断言即判红
    expect(coreFields(corrupted)).toEqual(['lockScope', 'supersededBy', 'voided']);
    expect(screenBody(SCREEN_SRC)).not.toContain('lockScope');
  });
});
