/**
 * docs/88 · MRP 默认导航形态切回左侧栏（2026-12-10 用户撤销胶囊顶栏）的防回归断言。
 *
 * 决策来源：`30-output/plan/mrp-dual-edition/11-顶栏导航IA规范.md` 顶部「决策撤销」声明 ——
 * 「你有这么多二级菜单的情况下不能改成胶囊诶」→ MRP 线默认 `layout="side"`（264 常驻 +
 * PRD 分组标题 + 全部二级项直接可见，无下拉）；**顶栏模式保留为非默认回退路径**（不删）。
 *
 * 断言分四层（本仓无 DOM/fireEvent，沿用 `react-dom/server` 静态渲染 + 纯函数 + 源码机检的分层惯例）：
 *  ① `toSideGroups` 纯函数：同名分组合并（旧「连续相同 group」分段会把 5.6 拆两段 —— 必修项）、
 *     PRD 5.1–5.10 章节序、组内条目沿用现顺序；
 *  ② 静态渲染（`layout="side"` + 真实 `buildMrpNavItems`）：10 个分组标题逐字各出现一次、
 *     23 项全集（label + 路由；doc 68 加入助手入口 mrp-agent）、当前态 `aria-current="page"` 唯一、企业版两条置灰 +
 *     「企业版」标签 + `aria-disabled`（个人版）/可点（企业版）、planner 隐 mrp-21 / admin 有；
 *  ③ `layout` prop 语义：side 强制侧栏（即使条目带 module）、top 模式保留、缺省行为不变；
 *  ④ 侧栏基线级联（共享求解器 `./layoutCascade`）：主区内容左缘 24、卡内 40、竖线 {24, 40}
 *     （264 为栏界不考核，只断 grid 列声明在场）。
 *
 * 反向探针：①抹掉 mrp-21 权限过滤（数据层，另在 mrpCreateForms ⑥ 有源码探针）；
 * ②抹掉企业版 locked 置灰（源码层合成版判红）；③旧分组算法在真实导航上确实拆出两段 5.6。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AppShell, toSideGroups, type NavItem } from '../src/components/AppShell';
import { buildMrpNavItems, MRP_GROUPS } from '@mrp/screens/mrp/MRP05AppShell';
import { loadRules, parseRules, resolveLength, resolver } from './layoutCascade';

const SRC = readFileSync(join(import.meta.dirname, '../src/components/AppShell.tsx'), 'utf8');
const CSS = readFileSync(join(import.meta.dirname, '../src/styles/layout.css'), 'utf8');

const ADMIN_PERMS = ['read', 'export', 'manage-orgs', 'manage-users'];
const PLANNER_PERMS = ['read', 'trigger-run'];

/** 用真实 buildMrpNavItems 输出渲染侧栏（layout="side" 即 MRP 默认装配的形态）。
 *  回调全部传入（MRP 装配就是这样），避免「未传回调 → 按钮禁用」的 aria-disabled 混进计数。 */
function sideHtml(options: {
  edition: 'personal' | 'enterprise' | null;
  currentPath?: string;
  permissions?: readonly string[];
}): string {
  const navItems = buildMrpNavItems({
    edition: options.edition,
    currentPath: options.currentPath ?? '/runs',
    permissions: options.permissions,
  });
  const noop = () => undefined;
  return renderToStaticMarkup(
    createElement(AppShell as never, {
      navItems,
      session: { orgId: 'default', locale: 'zh-CN' } as never,
      verify: null,
      layout: 'side',
      onNavigate: noop,
      onToggleTheme: noop,
      onLogout: noop,
      onOpenLicense: noop,
      onOpenSetup: noop,
      onPurgeSample: noop,
      onRequestTransfer: noop,
      children: null,
    } as never),
  );
}

/** 侧栏条目总数（含置灰块）：class 恰为 `mrp-shell__nav-item` 或 `mrp-shell__nav-item is-locked` */
function navItemCount(html: string): number {
  return (html.match(/class="mrp-shell__nav-item( is-locked)?"/g) ?? []).length;
}

/* ───────────── ① toSideGroups：合并 + PRD 章节序 + 组内顺序 ───────────── */

describe('docs/88 ① · 侧栏分组：同名合并 + PRD 5.1–5.10 章节序', () => {
  const nav = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
  const groups = toSideGroups(nav);

  it('恰好 5 个分组：概览独立（无组头，批10 置顶不入类）+ 四大类（doc 100 · 菜单四大类）', () => {
    const labels = groups.map((g) => g.group);
    expect(new Set(labels).size).toBe(5);
    const vocabulary = Object.values(MRP_GROUPS);
    for (const label of labels) {
      if (label === undefined || label === '' || label === null) continue; // 概览组：无组头（toSideGroups 用 null 承载）
      expect(vocabulary, `分组「${label}」不在四大类词表里`).toContain(label);
    }
    expect(groups.find((g) => g.group === undefined || g.group === null)!.items.map((i) => i.key)).toEqual(['mrp-03-overview']);
  });

  it('同名分组合并：计划管理只有一段（含运算任务与计划结果），概览独立不入类（批10）', () => {
    const plan = groups.filter((g) => g.group === MRP_GROUPS.plan);
    expect(plan).toHaveLength(1);
    const keys = plan[0]!.items.map((i) => i.key);
    // 运算任务（mrp-03）与计划结果（mrp-04）同类；概览（mrp-03-overview）置顶不入类
    expect(keys).toEqual(['mrp-03', 'mrp-04']);
    expect(groups.find((g) => g.group === MRP_GROUPS.ai)!.items.map((i) => i.key)).toEqual([
      'mrp-agent',
      'mrp-15',
      'mrp-16',
    ]);
  });

  it('分组集合齐全：四大类全在（旧壳 toSideGroups 无显示排序，rail 序由新壳 shellGroups 决定；批10）', () => {
    const labels = groups.map((g) => g.group);
    expect(labels[0] ?? '').toBe(''); // 首组 = 概览（数组首条目，无组头）
    expect(labels).toEqual(expect.arrayContaining(Object.values(MRP_GROUPS)));
  });

  it('组内条目沿用 buildMrpNavItems 的现顺序（全集 25 项不重不漏、组内相对顺序不变）', () => {
    const flattened = groups.flatMap((g) => g.items.map((i) => i.key));
    // 不重不漏（flatten 后是分组序，不再是导航传入序，所以按集合比对）
    expect(new Set(flattened)).toEqual(new Set(nav.map((i) => i.key)));
    expect(flattened).toHaveLength(25);
    // 每组内部：条目在原导航里的相对顺序保持不变
    for (const group of groups) {
      const indices = group.items.map((i) => nav.findIndex((n) => n.key === i.key));
      expect(indices, `${String(group.group)} 组内顺序被打乱`).toEqual([...indices].sort((a, b) => a - b));
    }
  });

  it('无组条目（历史形态）不渲染组标题且排最前（旧调用方行为不变）', () => {
    const bare: NavItem[] = [
      { key: 'a', label: '甲', to: '/a' },
      { key: 'b', label: '乙', to: '/b', group: '9.9 杂项' },
    ];
    const grouped = toSideGroups(bare);
    expect(grouped[0]).toEqual({ group: null, items: [bare[0]] });
    expect(grouped[1]!.group).toBe('9.9 杂项');
  });

  it('反向探针③：旧「连续相同 group」算法在真实导航上确实把 5.6 拆成两段（缺陷本体）', () => {
    const legacy: { group: string | null; items: NavItem[] }[] = [];
    for (const item of nav) {
      const last = legacy[legacy.length - 1];
      if (last && last.group === (item.group ?? null)) last.items.push(item);
      else legacy.push({ group: item.group ?? null, items: [item] });
    }
    expect(legacy.length).toBeGreaterThanOrEqual(8); // 批10：数组序下 plan 被中断拆两段、foundation 多段（合并由新壳 shellGroups 兜）
    expect(legacy.filter((g) => g.group === MRP_GROUPS.plan)).toHaveLength(2);
    // 新实现在同一份输入上恰好 5 组（概览独立 + 四大类）
    expect(toSideGroups(nav)).toHaveLength(5);
  });
});

/* ───────────── ② 静态渲染：分组标题 / 23 项全集 / 当前态 / 门禁 / 权限过滤 ───────────── */

describe('docs/88 ② · 侧栏渲染（layout="side" + 真实导航）', () => {
  it('侧栏外壳成立：mrp-shell--side + 主导航，且没有任何顶栏胶囊痕迹', () => {
    const html = sideHtml({ edition: 'enterprise' });
    expect(html).toContain('mrp-shell--side');
    expect(html).toContain('aria-label="主导航"');
    expect(html).not.toContain('mrp-pillbar');
    expect(html).not.toContain('mrp-topbar__module');
  });

  it('12 个分组标题逐字渲染（doc 85b：旧壳拆段如实；合并由新壳 shellGroups 兜底——mrpShell.test 已钉）', () => {
    const html = sideHtml({ edition: 'enterprise' });
    for (const title of Object.values(MRP_GROUPS)) {
      const count = html.split(`>${title}<`).length - 1;
      expect(count, `分组「${title}」应至少渲染一次`).toBeGreaterThanOrEqual(1);
    }
  });

  it('23 项全集逐项在场：个人版 21 条可点链接 + 企业版 2 条置灰块，label 与路由一一对应（批8：供应两入口已撤）', () => {
    const nav = buildMrpNavItems({ edition: 'personal', currentPath: '/runs' });
    expect(nav).toHaveLength(23);
    const html = sideHtml({ edition: 'personal' });
    expect(navItemCount(html)).toBe(23);
    for (const item of nav) {
      expect(html).toContain(item.label);
      if (item.locked) {
        // 门禁项是非链接块：不产生 href，不给点击入口
        expect(html).not.toContain(`href="${item.to}"`);
      } else {
        expect(html).toContain(`href="${item.to}"`);
      }
    }
  });

  it('当前态唯一：aria-current="page" 恰好一次，落在当前路由的条目上', () => {
    const html = sideHtml({ edition: 'enterprise', currentPath: '/runs' });
    expect(html.split('aria-current="page"').length - 1).toBe(1);
    // /runs 的唯一胜出是 mrp-03-overview（navMatch 唯一胜出规则未动）
    const nav = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
    expect(nav.filter((n) => n.current).map((n) => n.key)).toEqual(['mrp-03-overview']);
  });

  it('个人版：企业版两条置灰（is-locked + aria-disabled + 「企业版」标签，不触发导航）；供应两入口不渲染（批8）', () => {
    const html = sideHtml({ edition: 'personal' });
    expect(html.split('class="mrp-shell__nav-item is-locked"').length - 1).toBe(2);
    expect(html.split('aria-disabled="true"').length - 1).toBe(2);
    expect(html.split('mrp-shell__nav-tag').length - 1).toBe(2);
    expect(html).toContain('>企业版</em>');
    // 置灰块没有 href（锁定项不触发导航），可点链接只剩 21 条（批8 后全集 23 = 21 可点 + 2 置灰）
    expect(html).not.toContain('href="/integration/erp"');
    expect(html).not.toContain('href="/integration/api"');
    expect(html.split('href="/').length - 1).toBe(21);
    // 批8（doc 98）：供应与库存两入口个人版撤除（路由保留、直链可达，屏头口径提示兜底）
    expect(html).not.toContain('href="/supply/inventory"');
    expect(html).not.toContain('href="/supply/batches"');
    expect(html).not.toContain('库存快照');
    expect(html).not.toContain('供应批次');
  });

  it('企业版权限下：同两条目是可点链接（不被 locked 卡住，docs/58 口径）', () => {
    const html = sideHtml({ edition: 'enterprise' });
    expect(html).toContain('href="/integration/erp"');
    expect(html).toContain('href="/integration/api"');
    expect(html).not.toContain('is-locked');
    expect(html).not.toContain('aria-disabled="true"');
  });

  it('planner 无「用户与权限」（mrp-21），admin 有；其余 20 项不受影响（渲染层复核；批8 后全集 23）', () => {
    const planner = sideHtml({ edition: 'personal', permissions: PLANNER_PERMS });
    expect(planner).not.toContain('href="/settings/users"');
    expect(planner).not.toContain('用户与权限');
    expect(navItemCount(planner)).toBe(22);
    const admin = sideHtml({ edition: 'personal', permissions: ADMIN_PERMS });
    expect(admin).toContain('href="/settings/users"');
    expect(admin).toContain('用户与权限');
    expect(navItemCount(admin)).toBe(23);
  });
});

/* ───────────── ③ layout prop 语义：side 强制 / top 保留 / 缺省不变 ───────────── */

/** 带 module 的真实形态导航（顶栏模式的输入） */
const MODULE_NAV: readonly NavItem[] = buildMrpNavItems({ edition: 'enterprise', currentPath: '/runs' });
/** 无 module 的历史形态导航（LegacySideShell 回退的输入） */
const BARE_NAV: readonly NavItem[] = [
  { key: 'k1', label: '钥匙列表', to: '/keys' },
  { key: 'k2', label: '发放', to: '/keys/issue' },
];

function shellWith(props: { layout?: 'side' | 'top'; navItems: readonly NavItem[] }): string {
  return renderToStaticMarkup(
    createElement(AppShell as never, {
      session: null,
      verify: null,
      children: null,
      ...props,
    } as never),
  );
}

describe('docs/88 ③ · layout prop：side 强制侧栏；top 模式保留；缺省行为不变', () => {
  it('layout="side" + 带 module 条目 → 走侧栏（MRP 默认装配；顶栏分支被跳过）', () => {
    const html = shellWith({ layout: 'side', navItems: MODULE_NAV });
    expect(html).toContain('mrp-shell--side');
    expect(html).not.toContain('mrp-pillbar');
  });

  it('layout="top" + 带 module 条目 → 顶栏胶囊仍在（非默认回退路径保留，代码未删）', () => {
    const html = shellWith({ layout: 'top', navItems: MODULE_NAV });
    expect(html).toContain('mrp-shell--top');
    expect(html).toContain('mrp-pillbar');
    expect(html.split('class="mrp-topbar__module').length - 1).toBeGreaterThan(0);
  });

  it('缺省 + 带 module 条目 → 顶栏（与改造前行为一致，模块层判定未动）', () => {
    const html = shellWith({ navItems: MODULE_NAV });
    expect(html).toContain('mrp-pillbar');
  });

  it('缺省 + 无 module 条目 → 旧侧栏回退（KPT 式输入的行为不变）', () => {
    const html = shellWith({ navItems: BARE_NAV });
    expect(html).toContain('mrp-shell--side');
    expect(html).toContain('href="/keys"');
    expect(html).not.toContain('mrp-pillbar');
  });

  it('机检：AppShell 源码同时保留两条路径（side 强制分支 + module 探测），回退条件未放宽', () => {
    expect(SRC).toContain("layout = 'top'");
    expect(SRC).toContain("if (layout === 'side' || !topBar)");
    expect(SRC).toContain('const topBar = navItems.some((i) => i.module !== undefined && i.module !== \'\');');
    // 顶栏分支本体仍在（模式保留）
    expect(SRC).toContain('className="mrp-pillbar"');
  });

  it('反向探针：把强制分支改成恒 false（side 失效、带 module 恒走顶栏）→ 机检判红', () => {
    const corrupted = SRC.replace("if (layout === 'side' || !topBar)", "if (false || !topBar)");
    expect(corrupted).not.toBe(SRC);
    expect(corrupted).not.toContain("if (layout === 'side' || !topBar)");
  });
});

/* ───────────── ② 补：企业版置灰的源码机检 + 反向探针② ───────────── */

describe('docs/88 ②补 · 侧栏门禁项源码机检（抹掉置灰必须判红）', () => {
  /** LegacySideShell 函数体（源码尾部起） */
  const SIDE_FN = SRC.slice(SRC.indexOf('function LegacySideShell'));

  function sideLockedOk(source: string): boolean {
    const fn = source.slice(source.indexOf('function LegacySideShell'));
    // 分组走共享实现（同名合并 + 章节序），不是屏内第二套
    if (!fn.includes('const groups = toSideGroups(navItems);')) return false;
    // 门禁项：is-locked + aria-disabled + 版本标签，且是非链接块（span）
    if (!fn.includes('className="mrp-shell__nav-item is-locked"')) return false;
    if (!fn.includes('aria-disabled="true"')) return false;
    if (!fn.includes('mrp-shell__nav-tag')) return false;
    if (!fn.includes('key={item.key}\n        className="mrp-shell__nav-item is-locked"')) return false;
    return true;
  }

  it('正向：LegacySideShell 用 toSideGroups 分组，门禁项为置灰非链接块', () => {
    expect(sideLockedOk(SRC)).toBe(true);
    expect(SIDE_FN).not.toContain('last.group ==='); // 屏内第二套「连续分组」已移除
    expect(SIDE_FN).not.toContain('mrp-topbar__sub'); // 不借顶栏类名（侧栏用自己的样式族）
  });

  it('反向探针②：把门禁项改回普通可点链接（置灰消失）→ 机检判红', () => {
    const corrupted = SRC.replace(
      `      <span
        key={item.key}
        className="mrp-shell__nav-item is-locked"
        aria-disabled="true"
        title={item.tag ? \`仅 \${item.tag} 可用\` : '当前版本不可用'}
      >`,
      `      <a
        key={item.key}
        className="mrp-shell__nav-item"
        href={item.to}
        aria-current={item.current ? 'page' : undefined}
      >`,
    );
    expect(corrupted).not.toBe(SRC);
    expect(sideLockedOk(corrupted)).toBe(false);
  });
});

/* ───────────── ④ 侧栏基线级联：内容左缘 24 / 卡内 40 / 竖线 {24,40} / 264 栏界 ───────────── */

describe('docs/88 ④ · 侧栏基线级联（主区内容左缘 24、卡内 40、竖线 {24, 40}）', () => {
  const rules = loadRules();
  const resolve = resolver(rules);

  it('侧栏内容区生效的内边距是 24（与顶栏模式同一令牌，不是旧的 16）', () => {
    const padding = resolve('padding', ['mrp-shell__content'], ['mrp-shell', 'mrp-shell--side']);
    expect(padding).toBe('var(--mrp-content-top) var(--mrp-gutter)');
    // padding 的两个值都解析到 24（上下 24 + 左右 24；resolveLength 只吃单值，逐个解析）
    const parts = (padding ?? '').split(/\s+/);
    expect(resolveLength(parts[0], rules)).toBe(24);
    expect(resolveLength(parts[1], rules)).toBe(24);
    // 旧的 16px 基础规则仍在（未删），但被侧栏作用域规则按特异性胜出
    expect(resolve('padding', ['mrp-shell__content'], ['mrp-shell'])).toBeDefined();
  });

  it('竖线集合恰为 {24, 40}：托盘内缩 0 + 卡内 16；264 栏界在场但不计入竖线', () => {
    const trayPad = resolveLength(resolve('padding', ['ui-crd'], ['mrp-shell']), rules) ?? -1;
    const cardPad = resolveLength(resolve('padding', ['ui-crd__card'], ['ui-crd', 'mrp-shell']), rules) ?? -1;
    const gutter = resolveLength('var(--mrp-gutter)', rules) ?? -1;
    expect(trayPad).toBe(0);
    expect(cardPad).toBe(16);
    expect(gutter).toBe(24);
    const lines = [...new Set([gutter, gutter + trayPad, gutter + trayPad + cardPad])].sort((a, b) => a - b);
    expect(lines, `侧栏竖线集合不是两条：${String(lines)}`).toEqual([24, 40]);
    // 264 是栏界（grid 列声明在场），按撤销声明不参与竖线考核
    expect(resolve('grid-template-columns', ['mrp-shell', 'mrp-shell--side'])).toContain('264px');
  });

  it('常驻标记条与许可横幅对齐到同一 24 左缘（不产生第二条竖线）', () => {
    expect(CSS).toMatch(/\.mrp-shell--side \.mrp-shell__notice\s*\{[^}]*margin:\s*10px var\(--mrp-gutter\) 0/);
    expect(CSS).toMatch(/\.mrp-shell--side \.mrp-shell__main \.mrp-license-banner\s*\{[^}]*margin-left:\s*var\(--mrp-gutter\)/);
  });

  it('侧栏门禁置灰样式在场且收窄作用域（不外溢到顶栏/其它模式）', () => {
    expect(CSS).toMatch(/\.mrp-shell__nav-item\.is-locked\s*\{[^}]*color:\s*var\(--aui-placeholder\)/);
    expect(CSS).toMatch(/\.mrp-shell__nav-item\.is-locked\s*\{[^}]*cursor:\s*not-allowed/);
    expect(CSS).toMatch(/\.mrp-shell__nav-tag\s*\{[^}]*border-radius:\s*999px/);
  });

  it('反向探针：撤掉侧栏 content 的 24 内边距 → 级联判定必须翻红（退回 16）', () => {
    const stripped = CSS.replace(/\.mrp-shell--side \.mrp-shell__content\s*\{[^}]*\}/, '');
    expect(stripped).not.toBe(CSS);
    // 用被剥离后的 layout.css 重新构造 sheet 4，其余样式表不变（模拟「规则丢失」）
    const layoutRules = rules.filter((r) => r.sheet !== 4);
    const poisoned = [...layoutRules, ...parseRules(stripped, 4)];
    const probe = resolver(poisoned);
    const padding = probe('padding', ['mrp-shell__content'], ['mrp-shell', 'mrp-shell--side']);
    expect(resolveLength(padding, poisoned)).toBe(16);
    expect(resolveLength(padding, poisoned)).not.toBe(24);
  });
});
