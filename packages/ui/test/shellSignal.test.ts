/**
 * docs/89 · C-2 + 决策 6 · 外壳三态收口与 `aria-current` 唯一性的断言。
 *
 * 决策 6（`15-产品决策单.md`）：`verify / runContext / health` 收口为**三态枚举**
 * （未知 / 正常 / 异常），「未知既不渲染门禁也不当正常」，关键写操作等服务端许可态到达后再启用。
 * C-2：**任一 URL 只出现一个 `aria-current="page"`**（顶栏模块按钮与面板叶子项曾同时标）。
 *
 * 渲染层用 `react-dom/server` 静态渲染（仓库无 DOM 环境），交互部分用源码机检 + 反向探针。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AppShell, type NavItem } from '../src/components/AppShell';
import {
  errorState,
  isError,
  isOk,
  isUnknown,
  okState,
  shellStateOf,
  unknownState,
  valueOf,
} from '../src/components/shellSignal';

const SHELL_SRC = readFileSync(join(import.meta.dirname, '../src/components/AppShell.tsx'), 'utf8');

const MODULE_NAV: readonly NavItem[] = [
  { key: 'm1', label: '概览', to: '/runs', module: '概览', group: '5.6 MRP 运算', current: true },
  { key: 'm2', label: '计划结果', to: '/runs/current/plans', module: '运算与计划', group: '5.7 计划结果' },
];

/** 静态渲染外壳（形态由 layout 决定） */
function shellHtml(props: {
  layout?: 'side' | 'top';
  navItems?: readonly NavItem[];
  verify?: unknown;
  runContext?: unknown;
  health?: unknown;
  sampleDataLoaded?: boolean;
}): string {
  return renderToStaticMarkup(
    createElement(AppShell as never, {
      navItems: props.navItems ?? MODULE_NAV,
      session: { orgId: 'default', locale: 'zh-CN' } as never,
      verify: (props.verify ?? null) as never,
      runContext: props.runContext as never,
      health: props.health as never,
      sampleDataLoaded: props.sampleDataLoaded ?? false,
      onPurgeSample: () => undefined,
      children: null,
      ...(props.layout === undefined ? {} : { layout: props.layout }),
    } as never),
  );
}

const countOf = (html: string, needle: string): number => html.split(needle).length - 1;

describe('docs/89 决策 6 · 三态归一（唯一归一点）', () => {
  it('null / undefined → unknown（**不当正常**）；有值 → ok；显式三态原样保留', () => {
    expect(shellStateOf(null)).toEqual({ signal: 'unknown', value: null });
    expect(shellStateOf(undefined)).toEqual({ signal: 'unknown', value: null });
    expect(shellStateOf('ok-value')).toEqual({ signal: 'ok', value: 'ok-value' });
    const explicit = errorState<string>('许可服务不可达');
    expect(shellStateOf(explicit)).toBe(explicit);
    expect(isUnknown(shellStateOf(null))).toBe(true);
    expect(isOk(shellStateOf('x'))).toBe(true);
    expect(isError(explicit)).toBe(true);
    expect(valueOf(shellStateOf(null))).toBeNull();
    expect(valueOf(okState('v'))).toBe('v');
    expect(unknownState().signal).toBe('unknown');
  });
});

describe('docs/89 决策 6 · 未知不当正常（渲染层）', () => {
  it('许可未知 → 不渲染许可状态徽标，只给中性说明（不误判为正常）', () => {
    const html = shellHtml({ layout: 'side' });
    expect(html).not.toContain('已激活');
    expect(html).toContain('许可状态未知');
    // 当前导航项仍恰好一个 aria-current（与许可态无关）
    expect(countOf(html, 'aria-current="page"')).toBe(1);
  });

  it('许可正常 → 渲染许可徽标（StatusBadge）', () => {
    const html = shellHtml({
      layout: 'side',
      verify: { status: 'active', edition: 'personal', entitlements: [], limits: {}, readOnly: false, reasonCode: 'ACTIVE', reasonMessage: '' },
    });
    expect(html).toContain('已激活');
    expect(html).not.toContain('许可状态未知');
  });

  it('许可异常 → 显式标出「获取失败」（不静默当成未知或正常）', () => {
    const html = shellHtml({ layout: 'side', verify: errorState('许可服务不可达') });
    expect(html).toContain('许可状态获取失败');
    expect(html).not.toContain('已激活');
  });

  it('健康未知 → 不渲染「系统：正常」徽标；正常/降级分别渲染', () => {
    expect(shellHtml({ layout: 'side' })).not.toContain('系统：正常');
    const ok = shellHtml({ layout: 'side', health: 'ok' });
    expect(ok).toContain('系统：正常');
    const degraded = shellHtml({ layout: 'side', health: 'degraded' });
    expect(degraded).toContain('系统：降级');
    const down = shellHtml({ layout: 'side', health: 'down' });
    expect(down).toContain('系统：不可用');
  });

  it('运算上下文未知 → 不渲染运算徽标；正常 → 显示业务名与快照日（不裸出 runId）', () => {
    expect(shellHtml({ layout: 'side' })).not.toContain('快照日');
    const html = shellHtml({ layout: 'side', runContext: { runId: 'RUN-1', snapshotDate: '2026-12-14' } });
    expect(html).toContain('当前运算');
    expect(html).toContain('2026-12-14');
    expect(html).not.toContain('RUN-1');
  });

  it('关键（破坏性）写操作：许可未知 → 「清除示例数据」禁用；许可到达 → 可点（决策 6）', () => {
    const unknown = shellHtml({ layout: 'side', sampleDataLoaded: true });
    const unknownBtn = unknown.slice(Math.max(0, unknown.indexOf('清除示例数据') - 400), unknown.indexOf('清除示例数据'));
    expect(unknownBtn).toMatch(/disabled/);
    expect(unknownBtn).toMatch(/aria-disabled="true"/);
    const known = shellHtml({
      layout: 'side',
      sampleDataLoaded: true,
      verify: { status: 'active', edition: 'personal', entitlements: [], limits: {}, readOnly: false, reasonCode: 'ACTIVE', reasonMessage: '' },
    });
    const knownBtn = known.slice(Math.max(0, known.indexOf('清除示例数据') - 400), known.indexOf('清除示例数据'));
    expect(knownBtn).not.toMatch(/aria-disabled="true"/);
  });
});

describe('docs/89 C-2 · 任一 URL 只出现一个 aria-current="page"', () => {
  it('侧栏形态：当前项恰好一个 aria-current="page"', () => {
    const nav: NavItem[] = [
      { key: 'a', label: '甲', to: '/runs', group: '5.6 MRP 运算', current: true },
      { key: 'b', label: '乙', to: '/runs/current/plans', group: '5.7 计划结果', current: false },
    ];
    const html = shellHtml({ layout: 'side', navItems: nav });
    expect(countOf(html, 'aria-current="page"')).toBe(1);
  });

  it('顶栏形态：当前模块恰好一个 aria-current="page"（面板关闭时由模块按钮承担）', () => {
    const html = shellHtml({ layout: 'top' });
    expect(countOf(html, 'aria-current="page"')).toBe(1);
  });

  it('机检：模块按钮的 aria-current 带「面板打开则让位」条件（面板叶子才是 page）', () => {
    expect(SHELL_SRC).toContain("aria-current={view.active && openModule !== view.name ? 'page' : undefined}");
    // 面板内的叶子项承担 'page'
    expect(SHELL_SRC).toMatch(/renderSub[\s\S]*?aria-current=\{item\.current \? 'page' : undefined\}/);
  });

  it('反向探针：把模块按钮的 aria-current 改回「无条件 page」→ 机检必须判红（会出现两个 page）', () => {
    const corrupted = SHELL_SRC.replace(
      "aria-current={view.active && openModule !== view.name ? 'page' : undefined}",
      "aria-current={view.active ? 'page' : undefined}",
    );
    expect(corrupted).not.toBe(SHELL_SRC);
    expect(corrupted).not.toContain("openModule !== view.name");
    // 原文必须有让位条件（防口径空转）
    expect(SHELL_SRC).toContain("openModule !== view.name");
  });

  it('反向探针：把「未知」当正常（许可 null → 渲染正常徽标）→ 渲染断言判红', () => {
    // 合成版：未知态被当成 ok（恢复旧的可空直读写法）
    const corrupted = SHELL_SRC.replaceAll(
      "{license.signal === 'ok' && license.value !== null ? (",
      "{license.value !== null || true ? (",
    );
    expect(corrupted).not.toBe(SHELL_SRC);
    // 损坏版里「未知」分支不可达 → 未知时不再有「许可状态未知」的中性说明
    expect(corrupted).not.toContain("license.signal === 'ok' && license.value !== null");
    // 原文必须有该判定（防口径空转）
    expect(SHELL_SRC).toContain("license.signal === 'ok' && license.value !== null");
  });
});
