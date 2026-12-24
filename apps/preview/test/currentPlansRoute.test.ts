/**
 * item 34：侧栏「计划结果」`/runs/current/plans` 解析当前运算并重定向的回归测试。
 *
 * 覆盖：
 *  ① 纯函数 `selectLatestCompletedRun`：多条已完成按 `startedAt` 取最新（与 GET /api/v1/runs
 *     的 `ORDER BY started_at DESC` 同口径）、失败/运行中/排队被忽略、无已完成返回 null、
 *     时间相同保留输入（服务端）顺序不抖动、不修改输入数组；
 *  ② `resolveCurrentPlans`：有已完成 → redirect 到 `/runs/<runId>/plans`（保留 `?tab=`）；
 *     无已完成 → 诚实空态；加载中不提前重定向；接口不可用/错误如实呈现（401 由 X-01 统一处理）；
 *  ③ `CurrentPlansStateView`（React SSR，无 jsdom）：加载/空态/不可用/错误四态文案与动作；
 *  ④ 侧栏高亮：`/runs/<runId>/plans` 重定向后仍由 `mrp-04` 唯一高亮；
 *  ⑤ 装配机检：`/runs/current/plans` 先解析再 replace，真实 runId 深链仍直达 `MRP04Plans`，
 *     且 current 分支不调用任何计划接口；反向探针证明断言非空转。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, type RunTask } from '@mrp/api-client';
import { buildMrpNavItems } from '../../../screens/src/mrp/MRP05AppShell';
import {
  plansRedirectTarget,
  resolveCurrentPlans,
  selectLatestCompletedRun,
} from '../src/currentPlans';
import { CurrentPlansStateView } from '../src/CurrentPlansRoute';

const REPO = resolve(import.meta.dirname, '../../..');
const APP_SRC = readFileSync(join(REPO, 'apps/preview/src/App.tsx'), 'utf8');
const CURRENT_PLANS_SRC = readFileSync(join(REPO, 'apps/preview/src/currentPlans.ts'), 'utf8');
const CURRENT_ROUTE_SRC = readFileSync(join(REPO, 'apps/preview/src/CurrentPlansRoute.tsx'), 'utf8');

function stripComments(source: string): string {
  const blockRemoved = source.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, ' ');
  return blockRemoved
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return '';
      const at = line.indexOf('//');
      if (at > 0 && line[at - 1] !== ':') return line.slice(0, at);
      return line;
    })
    .join('\n');
}

function run(
  overrides: Partial<RunTask> & { readonly runId: string; readonly stage: RunTask['stage'] },
): RunTask {
  return {
    orgId: 'ORG-HZ',
    snapshotNo: 1,
    snapshotDate: '2026-12-01',
    inputHash: 'hash',
    algorithmVersion: 'mrp-core-0.1.0',
    parameterVersion: 'PV-1',
    progress: 0,
    errorMessage: null,
    inputContainsSampleData: false,
    startedAt: '2026-12-01T00:00:00.000Z',
    endedAt: null,
    ...overrides,
  };
}

interface ButtonEl extends ReactElement<{ children?: ReactNode; onClick?: () => void }> {}

function findButton(node: ReactNode, label: string): ButtonEl | null {
  if (!isValidElement(node)) return null;
  const props = node.props as {
    children?: ReactNode;
    action?: ReactNode;
    onClick?: () => void;
  };
  const ownText =
    typeof props.children === 'string'
      ? props.children.trim()
      : Children.toArray(props.children).join('').trim();
  if (ownText === label && typeof props.onClick === 'function') {
    return node as ButtonEl;
  }
  let found: ButtonEl | null = null;
  for (const child of [props.children, props.action]) {
    if (found !== null) break;
    if (Array.isArray(child)) {
      Children.forEach(child, (item) => {
        if (found === null) found = findButton(item, label);
      });
    } else {
      found = findButton(child, label);
    }
  }
  return found;
}

const COMPLETED_OLD = run({
  runId: 'RUN-0123456789abcdef0123456789abcdef',
  stage: 'completed',
  startedAt: '2026-12-04T01:00:00.000Z',
  endedAt: '2026-12-04T01:05:00.000Z',
});
const COMPLETED_NEW = run({
  runId: 'RUN-fedcba9876543210fedcba9876543210',
  stage: 'completed',
  startedAt: '2026-12-10T01:00:00.000Z',
  endedAt: '2026-12-10T01:05:00.000Z',
});
const FAILED_NEWER = run({
  runId: 'RUN-failed000000000000000000000000',
  stage: 'failed',
  startedAt: '2026-12-12T01:00:00.000Z',
  endedAt: '2026-12-12T01:01:00.000Z',
  errorMessage: 'boom',
});
const RUNNING_NEWER = run({
  runId: 'RUN-running00000000000000000000000',
  stage: 'kitting',
  startedAt: '2026-12-11T01:00:00.000Z',
});
const QUEUED_NEWEST = run({
  runId: 'RUN-queued000000000000000000000000',
  stage: 'queued',
  startedAt: '2026-12-13T01:00:00.000Z',
});

describe('① selectLatestCompletedRun：最新一次已完成运算（实盘列表语义）', () => {
  it('多条已完成按 startedAt 取最新（即使输入乱序也取最新）；与 started_at DESC 同口径', () => {
    expect(selectLatestCompletedRun([COMPLETED_OLD, COMPLETED_NEW])?.runId).toBe(COMPLETED_NEW.runId);
    expect(selectLatestCompletedRun([COMPLETED_NEW, COMPLETED_OLD])?.runId).toBe(COMPLETED_NEW.runId);
  });

  it('失败 / 运行中 / 排队任务即使更晚也被忽略：仍取最新已完成（运行中时取上一已完成）', () => {
    const apiOrder = [QUEUED_NEWEST, FAILED_NEWER, RUNNING_NEWER, COMPLETED_NEW, COMPLETED_OLD];
    expect(selectLatestCompletedRun(apiOrder)?.runId).toBe(COMPLETED_NEW.runId);
  });

  it('所有非 completed 阶段都被忽略；没有任何已完成返回 null（不编造 runId）', () => {
    const nonCompletedStages: RunTask['stage'][] = [
      'queued',
      'snapshot',
      'offset',
      'explode',
      'net-requirement',
      'kitting',
      'failed',
    ];
    const onlyUnfinished = nonCompletedStages.map((stage, i) =>
      run({
        runId: `RUN-unfinished-${String(i)}`,
        stage,
        startedAt: `2026-12-${String(10 + i).padStart(2, '0')}T00:00:00.000Z`,
      }),
    );
    expect(selectLatestCompletedRun(onlyUnfinished)).toBeNull();
    expect(selectLatestCompletedRun([])).toBeNull();
    expect(selectLatestCompletedRun(null)).toBeNull();
    expect(selectLatestCompletedRun(undefined)).toBeNull();
  });

  it('排序稳定性：startedAt 相同保留输入（服务端返回）顺序；不抖到相邻项', () => {
    const firstTie = run({
      runId: 'RUN-tie-first',
      stage: 'completed',
      startedAt: '2026-12-10T00:00:00.000Z',
    });
    const secondTie = run({
      runId: 'RUN-tie-second',
      stage: 'completed',
      startedAt: '2026-12-10T00:00:00.000Z',
    });
    expect(selectLatestCompletedRun([firstTie, secondTie])?.runId).toBe('RUN-tie-first');
    expect(selectLatestCompletedRun([secondTie, firstTie])?.runId).toBe('RUN-tie-second');
  });

  it('不引入服务端没有的排序键：endedAt / runId 不压过 startedAt', () => {
    const laterStarted = run({
      runId: 'RUN-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
      stage: 'completed',
      startedAt: '2026-12-05T00:00:00.000Z',
      endedAt: '2026-12-05T00:01:00.000Z',
    });
    const earlierStartedLongerEnded = run({
      runId: 'RUN-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      stage: 'completed',
      startedAt: '2026-12-04T00:00:00.000Z',
      endedAt: '2026-12-20T00:00:00.000Z',
    });
    expect(selectLatestCompletedRun([earlierStartedLongerEnded, laterStarted])?.runId).toBe(
      laterStarted.runId,
    );
  });

  it('不修改传入数组（纯函数）', () => {
    const input = [COMPLETED_NEW, COMPLETED_OLD, FAILED_NEWER];
    const snapshot = input.map((item) => item.runId);
    selectLatestCompletedRun(input);
    expect(input.map((item) => item.runId)).toEqual(snapshot);
  });
});

describe('② resolveCurrentPlans：重定向 / 保留查询串 / 空态 / 错误 / 加载', () => {
  it('有已完成运算 → redirect 到真实 runId 深链；忽略更晚的失败/运行中/排队', () => {
    const res = resolveCurrentPlans({
      loading: false,
      runs: [QUEUED_NEWEST, FAILED_NEWER, RUNNING_NEWER, COMPLETED_NEW, COMPLETED_OLD],
    });
    expect(res).toEqual({
      kind: 'redirect',
      runId: COMPLETED_NEW.runId,
      to: `/runs/${COMPLETED_NEW.runId}/plans`,
    });
  });

  it('保留查询串：`?tab=grid` → `/runs/<runId>/plans?tab=grid`（多参数原样）', () => {
    const res = resolveCurrentPlans(
      { loading: false, runs: [COMPLETED_NEW] },
      '?tab=grid&planType=mps',
    );
    expect(res.kind).toBe('redirect');
    if (res.kind === 'redirect') {
      expect(res.to).toBe(`/runs/${COMPLETED_NEW.runId}/plans?tab=grid&planType=mps`);
    }
    expect(plansRedirectTarget(COMPLETED_NEW.runId, '')).toBe(`/runs/${COMPLETED_NEW.runId}/plans`);
    // 无前导 `?` 也归一成合法查询串
    expect(plansRedirectTarget(COMPLETED_NEW.runId, 'tab=grid')).toBe(
      `/runs/${COMPLETED_NEW.runId}/plans?tab=grid`,
    );
    // 编码避免拼接出第二条路径
    expect(plansRedirectTarget('RUN/a b', '?tab=grid')).toBe('/runs/RUN%2Fa%20b/plans?tab=grid');
  });

  it('无任何已完成运算 → empty（不编造 runId、不跳转）', () => {
    expect(resolveCurrentPlans({ loading: false, runs: [] })).toEqual({ kind: 'empty' });
    expect(resolveCurrentPlans({ loading: false, runs: [FAILED_NEWER, RUNNING_NEWER] })).toEqual({
      kind: 'empty',
    });
    expect(resolveCurrentPlans({ loading: false, runs: [FAILED_NEWER, RUNNING_NEWER] }, '?tab=grid')).toEqual({
      kind: 'empty',
    });
  });

  it('加载中（列表尚未返回）→ loading，即使有旧数据也不提前重定向（不闪烁）', () => {
    expect(resolveCurrentPlans({ loading: true, runs: null })).toEqual({ kind: 'loading' });
    expect(resolveCurrentPlans({ loading: true, runs: [COMPLETED_NEW] })).toEqual({ kind: 'loading' });
    // runs 缺失且无错误/不可用：按加载中处理，不误判成空态
    expect(resolveCurrentPlans({ loading: false, runs: null })).toEqual({ kind: 'loading' });
    expect(resolveCurrentPlans({ loading: false, runs: undefined })).toEqual({ kind: 'loading' });
  });

  it('接口不可用 → unavailable（诚实呈现，不伪造完成态）', () => {
    expect(resolveCurrentPlans({ loading: false, unavailable: true, runs: null })).toEqual({
      kind: 'unavailable',
    });
  });

  it('其它接口错误（如 500 / 403）→ error 带真实 ApiError；不降级成空态或假重定向', () => {
    const error = new ApiError('/api/v1/runs', 500, 'INTERNAL', '服务异常');
    expect(resolveCurrentPlans({ loading: false, error, runs: null })).toEqual({
      kind: 'error',
      error,
    });
    const forbidden = new ApiError('/api/v1/runs', 403, 'FORBIDDEN', '无权限', {
      requiredPermission: 'trigger-run',
    });
    expect(resolveCurrentPlans({ loading: false, error: forbidden, runs: [] })).toEqual({
      kind: 'error',
      error: forbidden,
    });
  });

  it('401 也不降级成空态/假重定向：错误原样交回（跳 /login 由 api-client 的 X-01 唯一钩子负责）', () => {
    const unauthorized = new ApiError('/api/v1/runs', 401, 'UNAUTHORIZED', '尚未登录，请先登录。');
    expect(resolveCurrentPlans({ loading: false, error: unauthorized, runs: null })).toEqual({
      kind: 'error',
      error: unauthorized,
    });
  });
});

describe('③ CurrentPlansStateView（SSR / 元素树）：诚实加载、空态、不可用与错误态', () => {
  it('加载态：aria-busy + 明确说明正在解析；不出现空态或伪造 runId 文案', () => {
    const html = renderToStaticMarkup(
      createElement(CurrentPlansStateView, {
        resolution: { kind: 'loading' },
        onGoRuns: () => undefined,
      }),
    );
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('data-testid="current-plans-loading"');
    expect(html).toContain('正在解析当前运算');
    expect(html).not.toContain('暂无已完成的运算');
    expect(html).not.toContain('/runs/RUN-');
  });

  it('空态：诚实说明无已完成运算 + 引导去运算工作台 / 运算任务（/runs）', () => {
    const html = renderToStaticMarkup(
      createElement(CurrentPlansStateView, {
        resolution: { kind: 'empty' },
        onGoRuns: () => undefined,
      }),
    );
    expect(html).toContain('暂无已完成的运算');
    expect(html).toContain('运算工作台');
    expect(html).toContain('运算任务');
    expect(html).toContain('前往运算工作台');
    expect(html).not.toContain('RUN-');
  });

  it('空态动作：点击「前往运算工作台」调用 onGoRuns（App 里 navigate(\'/runs\')）', () => {
    const onGoRuns = vi.fn();
    const tree = CurrentPlansStateView({ resolution: { kind: 'empty' }, onGoRuns });
    const button = findButton(tree, '前往运算工作台');
    expect(button).not.toBeNull();
    button!.props.onClick?.();
    expect(onGoRuns).toHaveBeenCalledTimes(1);
  });

  it('接口不可用：显示真实原因，不显示「暂无已完成的运算」假空态；可重试/去工作台', () => {
    const onRetry = vi.fn();
    const html = renderToStaticMarkup(
      createElement(CurrentPlansStateView, {
        resolution: { kind: 'unavailable' },
        onGoRuns: () => undefined,
        onRetry,
      }),
    );
    expect(html).toContain('本机服务尚未启动或接口不可用');
    expect(html).toContain('前往运算工作台');
    expect(html).toContain('重试');
    expect(html).not.toContain('暂无已完成的运算');
  });

  it('接口错误：role="alert" 显示业务文案与下一步，不裸出错误码，不降级为空态，不编造 runId', () => {
    const error = new ApiError('/api/v1/runs', 500, 'INTERNAL', '服务异常：读取运算列表失败');
    const html = renderToStaticMarkup(
      createElement(CurrentPlansStateView, {
        resolution: { kind: 'error', error },
        onGoRuns: () => undefined,
      }),
    );
    expect(html).toContain('无法解析当前运算');
    expect(html).toContain('role="alert"');
    expect(html).toContain('操作未完成');
    expect(html).toContain('请稍后重试');
    expect(html).not.toContain('INTERNAL');
    expect(html).toContain('前往运算工作台');
    expect(html).not.toContain('暂无已完成的运算');
    expect(html).not.toContain('/runs/RUN-');
  });
});

describe('④ 侧栏高亮：重定向到 /runs/<runId>/plans 后 mrp-04 仍唯一命中', () => {
  it('侧栏「计划结果」入口仍指向 /runs/current/plans，经解析进入真实 runId', () => {
    const nav = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    const plans = nav.find((n) => n.key === 'mrp-04');
    expect(plans?.label).toBe('计划结果');
    expect(plans?.to).toBe('/runs/current/plans');
  });

  it('重定向后的真实 runId 路径（RUN-<hex> 与普通 id）由 mrp-04 高亮，且只有这一项', () => {
    for (const runId of [COMPLETED_NEW.runId, 'RUN-demo-1', '80aefe1054c148f3b1d845e62fa49b1b']) {
      const nav = buildMrpNavItems({
        edition: 'enterprise',
        currentPath: `/runs/${runId}/plans`,
      });
      const active = nav.filter((n) => n.current);
      expect(active.map((n) => n.key), `/runs/${runId}/plans`).toEqual(['mrp-04']);
    }
  });

  it('解析前字面 /runs/current/plans 同样由 mrp-04 高亮；/runs 不会与计划结果双高', () => {
    const literal = buildMrpNavItems({
      edition: 'enterprise',
      currentPath: '/runs/current/plans',
    });
    expect(literal.filter((n) => n.current).map((n) => n.key)).toEqual(['mrp-04']);
    const runs = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    expect(runs.filter((n) => n.current).map((n) => n.key)).toEqual(['mrp-03-overview']);
  });
});

describe('⑤ 装配机检：/runs/current/plans 解析重定向，真实深链不变；含反向探针', () => {
  const code = stripComments(APP_SRC);

  function plansWired(appSrc: string): boolean {
    const clean = stripComments(appSrc);
    if (!clean.includes("import { CurrentPlansRoute, PlansOrgIdContext } from './CurrentPlansRoute'")) return false;
    if (!clean.includes("if (runId === 'current')")) return false;
    if (!clean.includes('<CurrentPlansRoute runsApi={runsApi} />')) return false;
    if (!clean.includes('<RunPlansRoute editionState={editionState} runId={runId} />')) return false;
    if (!clean.includes('<MRP04Plans')) return false;
    if (!clean.includes('runId={runId}')) return false;
    // 既有路由形状/计数不变：仍只有一条 /runs/:runId/plans（不新增路由破坏 21 条覆盖断言）
    if (!clean.includes('path="/runs/:runId/plans"')) return false;
    if (!clean.includes('<PlansRoute editionState={editionState} />')) return false;
    // X-01 统一 401 跳转仍由 api-client 钩子统一安装
    if (!clean.includes('installUnauthorizedRedirect();')) return false;
    // orgId 通过 context 传入（不改既有 Routes key 形状）
    if (!clean.includes('<PlansOrgIdContext.Provider value={orgId ?? \'\'}>')) return false;
    return true;
  }

  it('正向：PlansRoute 先按 runId === current 分流到解析组件；非 current 走 MRP04Plans 且不调 runsApi.list', () => {
    expect(plansWired(APP_SRC)).toBe(true);
    const plansRouteStart = code.indexOf('function PlansRoute(');
    const plansRouteEnd = code.indexOf('function Shell(', plansRouteStart);
    expect(plansRouteStart).toBeGreaterThan(-1);
    expect(plansRouteEnd).toBeGreaterThan(plansRouteStart);
    const plansRoute = code.slice(plansRouteStart, plansRouteEnd);
    expect(plansRoute).toContain("if (runId === 'current')");
    expect(plansRoute).toContain('<CurrentPlansRoute runsApi={runsApi} />');
    expect(plansRoute).not.toContain('<MRP04Plans');
    expect(plansRoute).not.toContain('runsApi.list');
    // 真实深链分支：RunPlansRoute 渲染 MRP04Plans 原样 props（runId 为真实参数，非 current 字面量）
    const runPlansStart = code.indexOf('function RunPlansRoute(');
    const runPlansEnd = code.indexOf('function PlansRoute(');
    const runPlans = code.slice(runPlansStart, runPlansEnd);
    expect(runPlans).toContain('<MRP04Plans');
    expect(runPlans).toContain('runId={runId}');
    expect(runPlans).not.toContain('CurrentPlansRoute');
    expect(runPlans).not.toContain('runsApi');
  });

  it('解析组件只读取 runsApi.list 并 replace 重定向；不调用计划接口、不出现假 runId', () => {
    const routeCode = stripComments(CURRENT_ROUTE_SRC);
    const helperCode = stripComments(CURRENT_PLANS_SRC);
    expect(routeCode).toContain('runsApi.list(orgId)');
    expect(routeCode).toContain('<Navigate to={resolution.to} replace />');
    expect(routeCode).toContain("navigate('/runs')");
    expect(routeCode).not.toContain('plansApi');
    expect(routeCode).not.toContain('MRP04Plans');
    // 401 跳转仍由 api-client 的 X-01 钩子统一处理，不在本组件重复实现
    expect(routeCode).not.toContain('window.location.assign');
    expect(routeCode).not.toContain('installUnauthorizedRedirect');
    expect(routeCode).not.toMatch(/RUN-[0-9a-zA-Z]/);
    expect(helperCode).not.toMatch(/RUN-[0-9a-zA-Z]/);
    // 加载/空态分支明确不跳转（Navigate 只在 redirect 分支）
    const redirectAt = routeCode.indexOf('resolution.kind === \'redirect\'');
    const navigateAt = routeCode.indexOf('<Navigate to={resolution.to} replace />');
    expect(redirectAt).toBeGreaterThan(-1);
    expect(navigateAt).toBeGreaterThan(redirectAt);
    expect(routeCode.slice(0, redirectAt)).not.toContain('<Navigate');
  });

  it('反向探针①：抹掉 current 分流（current 直接落 RunPlansRoute）→ 装配机检判红', () => {
    const corrupted = APP_SRC.replace(
      "if (runId === 'current') {\n    return <CurrentPlansRoute runsApi={runsApi} />;\n  }\n",
      '',
    );
    expect(corrupted).not.toBe(APP_SRC);
    expect(plansWired(corrupted)).toBe(false);
  });

  it('反向探针②：重定向去掉 replace → 解析组件机检判红', () => {
    const corrupted = CURRENT_ROUTE_SRC.replace(
      '<Navigate to={resolution.to} replace />',
      '<Navigate to={resolution.to} />',
    );
    expect(corrupted).not.toBe(CURRENT_ROUTE_SRC);
    expect(stripComments(corrupted)).not.toContain('<Navigate to={resolution.to} replace />');
  });
});
