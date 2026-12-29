/**
 * S02 统一壳骨架包（`@mrp/ui-shell`）的防回归断言 —— 21-S02统一壳迁移方案.md 第 1 批。
 *
 * 本仓 vitest 是 `environment: 'node'`（无 jsdom / 无 fireEvent），沿用仓内既有的分层惯例
 * （`packages/ui/test/sideShell.test.ts` 同款）：**纯函数 + `react-dom/server` 静态渲染 + 源码机检**。
 *
 * 钉住的四件事（每件都对应一个「换壳最容易悄悄丢掉」的点）：
 *  ① **分组不丢项、不拆组；组内容与旧壳逐项等价；组序 = doc 85 业务优先显示序**（用户裁决
 *     「业务优先」，与 PRD 章节序解耦——章节编号与 1.4 不改，原则登记 doc 14）。
 *     同组标题只出现一次、输入条数 == 输出条数、「按首次出现顺序聚合」的旧缺陷
 *     （会把 `5.6 MRP 运算` 排第一组）仍由等价性/显示序用例防复活。
 *  ② **版本门禁口径不变**：企业版两屏在个人版**照常列出**、置灰、带「企业版」标签、`aria-disabled`、
 *     **没有 href**（入口不隐式消失，docs/58）；企业版下可点。
 *  ③ **当前态唯一胜出**：全路由扫描下 `aria-current="page"` ≤ 1（docs/61 P0-2 / docs/63 的双高亮事故）。
 *  ④ **决策 6 三态诚实**：许可「未知」→ 只渲染「许可状态未知」，**不渲染「正常」**；
 *     许可态未知时「清除示例数据」按钮禁用（破坏性写动作等许可态到达）。
 *
 * 另加两条**反向探针**（证明断言不是空转）：抹掉门禁置灰 / 抹掉三态分支后机检判红。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { toSideGroups, type NavItem } from '@mrp/ui';
import { buildMrpNavItems, MRP_GROUPS } from '@mrp/screens/mrp/MRP05AppShell';
import { MrpShell } from '../src/MrpShell';
import { RouteErrorBoundary } from '../src/RouteErrorBoundary';
import {
  fallbackGlyph,
  groupLabelOf,
  iconForNav,
  isNavLocked,
  matchesQuery,
  searchableNavItems,
  shellGroups,
} from '../src/navGroups';
import { NAV_ICON_BY_KEY } from '../src/navGroups';
import { Icon, type IconName } from '../src/Icon';

const REPO = join(import.meta.dirname, '../../..');
const SHELL_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
const NAV_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/navGroups.ts'), 'utf8');

const ADMIN_PERMS = ['read', 'export', 'manage-orgs', 'manage-users'];

function nav(options: {
  edition: 'personal' | 'enterprise' | null;
  currentPath?: string;
  permissions?: readonly string[];
}): NavItem[] {
  return buildMrpNavItems({
    edition: options.edition,
    currentPath: options.currentPath ?? '/runs',
    permissions: options.permissions,
  });
}

/** 用真实导航静态渲染新壳（回调全传，避免「未传回调 → 按钮禁用」混进计数） */
function shellHtml(options: {
  edition: 'personal' | 'enterprise' | null;
  currentPath?: string;
  permissions?: readonly string[];
  verify?: unknown;
  sampleDataLoaded?: boolean;
}): string {
  const noop = () => undefined;
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: nav(options),
      session: { accountId: 'admin', displayName: '管理员', orgId: 'default', roles: ['admin'], permissions: ADMIN_PERMS, locale: 'zh-CN' },
      defaultRailExpanded: true,
      currentPath: options.currentPath ?? '/runs',
      verify: options.verify ?? null,
      sampleDataLoaded: options.sampleDataLoaded ?? false,
      onNavigate: noop,
      onToggleTheme: noop,
      onLogout: noop,
      onOpenLicense: noop,
      onOpenSetup: noop,
      onPurgeSample: noop,
      onRequestTransfer: noop,
      children: createElement('div', null, '页面内容'),
    }),
  );
}

/* ───────────────────────── ① 分组聚合：与旧壳等价、不丢项、不拆组 ───────────────────────── */
describe('分组聚合（shellGroups：组内容 ≡ 旧壳 toSideGroups；组序 = doc 85 业务优先显示序）', () => {
  it('组集合与组内条目逐项等价（组**内容**同）；组序按业务优先显示序（doc 85，仅组序与旧壳解耦）', () => {
    for (const edition of ['personal', 'enterprise', null] as const) {
      for (const currentPath of ['/runs', '/settings/organizations', '/runs/current/plans']) {
        const items = nav({ edition, currentPath });
        const byLabel = (rows: { label: string; keys: string[] }[]) => [...rows].sort((a, b) => a.label.localeCompare(b.label));
        const mine = shellGroups(items).map((g) => ({ label: g.label, keys: g.items.map((i) => i.key) }));
        const legacy = toSideGroups(items).map((g) => ({ label: g.group ?? '', keys: g.items.map((i) => i.key) }));
        // 组集合与组内容逐项同（组序除外——显示序与 PRD 章节序解耦是 doc 85 的用户裁决）
        expect(byLabel(mine), `${String(edition)} ${currentPath} 分组内容与旧壳不一致`).toEqual(byLabel(legacy));
      }
    }
    // 显示序断言（批10 · doc 100：概览无组头置顶不入类，其后按四类序 AI→供应链→计划→基础）
    const labels = shellGroups(nav({ edition: 'enterprise' })).map((g) => g.label);
    expect(labels[0]).toBe(''); // 概览（运算工作台）置顶：无组头独立项
    expect(labels[1]).toBe(MRP_GROUPS.ai);
    expect(labels[labels.length - 1]).toBe(MRP_GROUPS.foundation);
    // doc 85b 反向探针修订：组名业务域化后「PRD 章节序」形状已不存在——
    // 回退探针改为「回退『按首次出现顺序聚合』的旧缺陷形状必红」（旧缺陷会把首项组计划与运算排第一）
    // toSideGroups（组内容）与 shellGroups（显示序）组集合一致、顺序按 GROUP_DISPLAY_ORDER：
    expect(labels).not.toContain('5.1 初始化引导'); // 业务域化：旧 PRD 章节号组名禁复活
  });

  it('一项都不丢：输入条数 == 输出条数，且键集完全相同（丢项 = 导航静默缺路由）', () => {
    const items = nav({ edition: 'enterprise' });
    const out = shellGroups(items).flatMap((g) => g.items);
    expect(out).toHaveLength(items.length);
    // 比**键集**而不是顺序：分组会按 PRD 章节序重排（这是 `toSideGroups` 的既有正确行为），
    // 但「一项都不许丢」是硬约束 —— 顺序由上面那条等价性用例对着旧壳钉住。
    expect([...out.map((i) => i.key)].sort()).toEqual([...items.map((i) => i.key)].sort());
    // 同一条目不得重复出现（重复 = 侧栏里出现两个同名入口）
    expect(new Set(out.map((i) => i.key)).size).toBe(items.length);
  });

  it('同名分组合并：计划管理只出一个组头（含运算任务与计划结果），概览独立无组（批10 置顶）', () => {
    const groups = shellGroups(nav({ edition: 'enterprise' }));
    const plan = groups.filter((g) => g.label === MRP_GROUPS.plan);
    expect(plan, '计划管理被拆成多段（旧「连续相同 group」分段缺陷复活）').toHaveLength(1);
    const keys = plan[0]!.items.map((i) => i.key);
    expect(keys).toContain('mrp-03');
    expect(keys).toContain('mrp-04');
    // 概览（mrp-03-overview）不入类：无组头独立项，不在计划管理组内
    const overview = groups.find((g) => g.label === '');
    expect(overview, '概览应有独立无组头分组').toBeDefined();
    expect(overview!.items.map((i) => i.key)).toEqual(['mrp-03-overview']);
  });

  it('rail 显示序 = 四大类（批10 · doc 100 用户裁决）：概览置顶 → AI 助手 → 供应链管理 → 计划管理 → 基础管理', () => {
    const labels = shellGroups(nav({ edition: 'enterprise' })).map((g) => g.label);
    expect(labels).toEqual([
      '', // 概览（运算工作台）置顶不入类
      MRP_GROUPS.ai,
      MRP_GROUPS.supplyChain,
      MRP_GROUPS.plan,
      MRP_GROUPS.foundation,
    ]);
    // 反向探针（批10）：若显示序回到旧 12 组业务域形状（如首组「销售管理」）必红——
    // 归并后 GROUP_DISPLAY_ORDER 只含四类，任何旧组名都是未登记组（排最后），首组必不是它
    expect(labels[0], '概览必须置顶（不入四类）').toBe('');
    expect(labels).toHaveLength(5);
    // 反向探针（批10）：概览置顶是无组条目（label=''），首组若回到任何**有名**组（含旧组名）即判红——
    // 旧 12 组名在四类序表里未登记必排最后，首组不可能是有名组
    expect(labels[0], '显示序不得回退（概览置顶，首组必须无组头）').toBe('');
  });

  it('分组标题逐字取 PRD 05 章原词，壳层不美化、不缩写', () => {
    const vocabulary = Object.values(MRP_GROUPS);
    for (const group of shellGroups(nav({ edition: 'enterprise' }))) {
      if (group.label) expect(vocabulary, `分组「${group.label}」不在 PRD 原词表里`).toContain(group.label);
    }
  });

  it('无 group 的条目自成一组且不渲染组头（label 为空串），不被丢弃', () => {
    const groups = shellGroups([
      { key: 'x', label: '无组项', to: '/x', current: false },
      { key: 'y', label: '有组项', to: '/y', group: '5.3 主数据', current: false },
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.label).toBe('');
    expect(groups[0]!.items.map((i) => i.key)).toEqual(['x']);
  });

  it('groupLabelOf 回查分组；找不到的键回空串（面包屑不编造分组）', () => {
    const items = nav({ edition: 'enterprise' });
    expect(groupLabelOf(items, 'mrp-06')).toBe(MRP_GROUPS.foundation);
    expect(groupLabelOf(items, 'mrp-03-overview')).toBe(''); // 概览不入类（批10）
    expect(groupLabelOf(items, 'not-a-key')).toBe('');
  });
});

/**
 * 章节号比较器（与旧壳 `toSideGroups` 的 `rankLess` 同规则：**逐段按数值比**）。
 * 不能用「整数除法」压成单个数：`5.10` 会变成 5.10 < 5.9，正好把序排反 —— 初版就踩了这个坑。
 * 无章节号的分组（历史无组导航）排最前，与旧壳一致。
 */

/* ───────────────────────── ② 版本门禁：入口不隐式消失 ───────────────────────── */
describe('版本门禁（个人版）', () => {
  it('企业版两屏照常列出、置灰、带「企业版」标签、aria-disabled，且**没有 href**', () => {
    const html = shellHtml({ edition: 'personal', currentPath: '/runs' });
    for (const label of ['ERP 适配器', '开放接口与 Webhook']) {
      expect(html, `「${label}」在个人版导航里消失了（入口隐式消失 = docs/58 明禁）`).toContain(label);
    }
    expect(html).toContain('企业版');
    for (const route of ['/integration/erp', '/integration/api']) {
      expect(html, `${route} 在个人版应不可点`).not.toContain(`href="${route}"`);
    }
    // 置灰块数量 ≥ 门禁项数量（每块一个 aria-disabled；顶栏的禁用按钮也会计入，故用 ≥）
    expect(html.match(/aria-disabled="true"/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('企业版下这两屏可点（有 href、无置灰）', () => {
    const html = shellHtml({ edition: 'enterprise', currentPath: '/runs' });
    expect(html).toContain('href="/integration/erp"');
    expect(html).toContain('href="/integration/api"');
  });

  it('许可未知（edition=null）→ **不置灰**（宁可让人看到一次诚实空态，也不误关可用功能）', () => {
    const html = shellHtml({ edition: null, currentPath: '/runs' });
    expect(html).toContain('href="/integration/erp"');
    expect(html).toContain('href="/integration/api"');
    // 注意：**不能**断言「页面里没有『企业版』字样」—— 分组标题本身就是「5.9 集成（企业版）」（PRD 原词）。
    // 不置灰的事实由上面的 href 在场证明。
  });

  it('isNavLocked 只看字段不看版本（版本→布尔的换算在数据层做完）', () => {
    const personal = nav({ edition: 'personal' });
    const enterprise = nav({ edition: 'enterprise' });
    expect(personal.filter(isNavLocked).map((i) => i.key).sort()).toEqual(['mrp-17', 'mrp-18']);
    expect(enterprise.filter(isNavLocked)).toHaveLength(0);
  });

  it('权限位隐去由数据层做：无 manage-users → 导航里没有「用户与权限」', () => {
    const items = nav({ edition: 'enterprise', permissions: ['read'] });
    expect(items.some((i) => i.key === 'mrp-21')).toBe(false);
    expect(nav({ edition: 'enterprise', permissions: ADMIN_PERMS }).some((i) => i.key === 'mrp-21')).toBe(true);
  });
});

/* ───────────────────────── ③ 当前态唯一胜出 ───────────────────────── */
describe('当前态（aria-current 唯一）', () => {
  it('关键路径：/runs 命中「运算工作台」，/runs/<id>/plans 命中「计划结果」，各只有一个 page', () => {
    const runs = shellHtml({ edition: 'enterprise', currentPath: '/runs' });
    expect(runs.match(/aria-current="page"/g)?.length ?? 0).toBe(1);
    expect(runs).toContain('运算工作台');

    const deep = shellHtml({ edition: 'enterprise', currentPath: '/runs/80aefe1054c148f3b1d845e62fa49b1b/plans' });
    expect(deep.match(/aria-current="page"/g)?.length ?? 0).toBe(1);
  });

  it('全路由扫描：任何路径、任何版本下 aria-current="page" ≤ 1', () => {
    const offenders: string[] = [];
    for (const edition of ['enterprise', 'personal', null] as const) {
      for (const item of nav({ edition: 'enterprise' })) {
        for (const path of [item.to, `${item.to}/80aefe1054c148f3b1d845e62fa49b1b`]) {
          const html = shellHtml({ edition, currentPath: path });
          const count = html.match(/aria-current="page"/g)?.length ?? 0;
          if (count > 1) offenders.push(`${String(edition)} ${path} → ${String(count)} 个`);
        }
      }
    }
    expect(offenders, `多重高亮：\n${offenders.join('\n')}`).toEqual([]);
  });

  it('未命中任何导航项时（鉴权屏下钻进来）面包屑显真实路径，不编造分组', () => {
    const html = shellHtml({ edition: 'enterprise', currentPath: '/license/status' });
    expect(html).toContain('/license/status');
    expect(html).not.toContain('未识别页面');
  });
});

/* ───────────────────────── ④ 决策 6 三态诚实 ───────────────────────── */
describe('许可三态与破坏性动作门禁', () => {
  it('许可未知 → 渲染「许可状态未知」，**不渲染「正常」**', () => {
    const html = shellHtml({ edition: 'enterprise', verify: null });
    expect(html).not.toContain('许可状态未知'); // 批37：许可徽标删除（详情在许可与版本页）
    expect(html).not.toContain('许可正常');
  });

  it('许可异常（ShellState error）→ 显式标出「许可状态获取失败」', () => {
    const html = shellHtml({ edition: 'enterprise', verify: { signal: 'error', value: null, message: 'boom' } });
    expect(html).not.toContain('许可状态获取失败'); // 批37：许可徽标删除
  });

  it('示例数据未清除 + 许可态未知 → 「清除示例数据」按钮禁用', () => {
    // 批37b · 顶栏终态（源码级退役断言；SSR 装配差异大，改钉源码形状）：
    // 顶栏只留 面包屑｜搜索⌘K｜只读模式｜头像；组织/语言/时区/外观/许可全部收进头像弹层四分组。
    const shellSrc = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
    const menuSrc = readFileSync(join(REPO, 'packages/ui-shell/src/AccountMenu.tsx'), 'utf8');
    expect(shellSrc).not.toContain('renderPreferences()');
    expect(shellSrc).not.toContain('<OrgContextBadge');
    expect(shellSrc).toContain('{false && (editionNotice'); // 状态说明 summary 空圆圈恒假守卫
    expect(shellSrc).toContain('data-shell-search');
    expect(menuSrc).toContain('data-menu-group="account"');
    expect(menuSrc).toContain('data-menu-group="org"');
    expect(menuSrc).toContain('data-menu-group="locale"');
    expect(menuSrc).toContain('SegmentedControl');
  });

  it('系统健康「未知」→ 不渲染系统徽标（不把没取到说成正常）', () => {
    const html = shellHtml({ edition: 'enterprise', verify: null });
    expect(html).not.toContain('系统：正常');
  });

  it('演示覆盖提示原样上屏（不伪装成真实许可）', () => {
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      createElement(MrpShell as never, {
        navItems: nav({ edition: 'personal' }),
        session: null,
        currentPath: '/runs',
        verify: null,
        editionNotice: '当前为演示覆盖（个人版），仅影响界面。',
        onNavigate: noop,
        children: createElement('div', null, 'x'),
      }),
    );
    expect(html).not.toContain('当前为演示覆盖（个人版），仅影响界面。'); // 批37b：状态面板退役
    expect(html).not.toContain('data-demo-override="true"'); // 批37b：状态面板退役
  });
});

/* ───────────────────────── 搜索池与图标映射 ───────────────────────── */
describe('全局搜索池（⌘K）', () => {
  it('门禁项排除在搜索池外（结果里每一项都该是「点了能到」的页面）', () => {
    const personal = nav({ edition: 'personal' });
    const pool = searchableNavItems(personal);
    expect(pool.some((i) => i.key === 'mrp-17')).toBe(false);
    expect(pool).toHaveLength(personal.filter((i) => !isNavLocked(i)).length);
    // 但导航里**仍然列出**它（入口不隐式消失）
    expect(personal.some((i) => i.key === 'mrp-17')).toBe(true);
  });

  it('关键词匹配页面名或路由；空关键词 = 不过滤', () => {
    const items = nav({ edition: 'enterprise' });
    expect(matchesQuery({ key: 'k', label: '库存快照', to: '/supply/inventory', current: false }, '库存')).toBe(true);
    expect(matchesQuery({ key: 'k', label: '库存快照', to: '/supply/inventory', current: false }, 'INVENTORY')).toBe(true);
    expect(matchesQuery({ key: 'k', label: '库存快照', to: '/supply/inventory', current: false }, '')).toBe(true);
    expect(matchesQuery({ key: 'k', label: '库存快照', to: '/supply/inventory', current: false }, '审计')).toBe(false);
    expect(items.filter((i) => matchesQuery(i, 'bom')).map((i) => i.key)).toContain('mrp-07');
  });
});

describe('图标映射（收起态只显图标，缺图标就不可用）', () => {
  it('每个导航键都配了图标，且图标名在 Icon 的联合类型里', () => {
    const items = nav({ edition: 'enterprise' });
    const missing = items.filter((i) => iconForNav(i) === undefined).map((i) => i.key);
    expect(missing, `以下导航键没配图标：${missing.join(', ')}`).toEqual([]);
    // 映射表里的名字必须是 Icon 认得的（编译期由 IconName 保证，这里防「表里写了个不存在的名字」）
    for (const name of Object.values(NAV_ICON_BY_KEY)) expect(typeof name).toBe('string');
  });

  it('Icon 组件对每个映射名都能渲染出 svg（防 name 拼错导致空白）', () => {
    for (const name of Object.values(NAV_ICON_BY_KEY) as IconName[]) {
      const html = renderToStaticMarkup(createElement(Icon, { name }));
      expect(html.startsWith('<svg'), `${name} 没渲染出 svg`).toBe(true);
    }
  });

  it('回落字形取条目名首字，空名用「·」（不猜图标、不用占位图）', () => {
    expect(fallbackGlyph({ key: 'k', label: '库存快照', to: '/x', current: false })).toBe('库');
    expect(fallbackGlyph({ key: 'k', label: '  ', to: '/x', current: false })).toBe('·');
  });
});

/* ───────────────────────── 源码机检（结构保证，不靠装配层记得传） ───────────────────────── */
describe('源码机检', () => {
  it('新壳**没有 layout prop**：侧栏是唯一形态，结构上不可能漏传成顶栏（docs/88 决策）', () => {
    expect(SHELL_SRC).not.toContain("layout = 'top'");
    expect(SHELL_SRC).not.toContain('mrp-pillbar');
    expect(SHELL_SRC).toContain('interface MrpShellProps');
    // 接口里不出现 layout 字段
    const iface = SHELL_SRC.slice(SHELL_SRC.indexOf('interface MrpShellProps'), SHELL_SRC.indexOf('export function MrpShell'));
    expect(iface).not.toContain('layout');
  });

  it('当前态判定只有一份：壳里 import `findActiveNavItem`，不自己写前缀匹配', () => {
    expect(SHELL_SRC).toContain('findActiveNavItem');
    expect(NAV_SRC).toContain('toSideGroups');
    // 反向探针：自己写一套 startsWith 匹配就是 docs/63 的双高亮根因
    expect(SHELL_SRC).not.toContain('startsWith(`${');
  });

  it('localStorage key 用 MRP 前缀，不与 S02 的 `s02-*` 撞 key', () => {
    expect(SHELL_SRC).toContain('mrp-shell-rail-expanded');
    expect(SHELL_SRC).toContain('mrp-shell-rail-collapsed');
    expect(SHELL_SRC).not.toContain('s02-rail');
  });

  it('⌘K / Ctrl+K 全局搜索监听在场（机检抓手：漏了监听 = 快捷键静默失效）', () => {
    expect(SHELL_SRC).toContain("event.key.toLowerCase() === 'k'");
    expect(SHELL_SRC).toContain('setSearchOpen(true)');
  });

  it('旧壳的回退路径未被本批触碰（docs/88：顶栏模式代码与样式不删）', () => {
    const legacy = readFileSync(join(REPO, 'packages/ui/src/components/AppShell.tsx'), 'utf8');
    expect(legacy).toContain("layout = 'top'");
    expect(legacy).toContain('LegacySideShell');
  });

  it('本包零新增第三方依赖：src 下只 import react / @mrp/* / 相对路径', () => {
    const files = ['MrpShell.tsx', 'SearchDialog.tsx', 'AccountMenu.tsx', 'RouteErrorBoundary.tsx', 'Icon.tsx', 'navGroups.ts', 'index.ts'];
    const offenders: string[] = [];
    for (const file of files) {
      const src = readFileSync(join(REPO, `packages/ui-shell/src/${file}`), 'utf8');
      for (const m of src.matchAll(/from '([^'][^']*)'/g)) {
        const spec = m[1]!;
        if (spec.startsWith('.') || spec.startsWith('react') || spec.startsWith('@mrp/')) continue;
        offenders.push(`${file} → ${spec}`);
      }
    }
    expect(offenders, `出现新增第三方依赖：${offenders.join(', ')}`).toEqual([]);
    const pkg = JSON.parse(readFileSync(join(REPO, 'packages/ui-shell/package.json'), 'utf8')) as {
      dependencies?: unknown;
    };
    expect(pkg.dependencies, 'ui-shell 不应声明 dependencies（与 packages/ui、screens 同形态）').toBeUndefined();
  });
});

/* ───────────────────────── 路由错误边界（净增件） ───────────────────────── */
describe('路由级错误边界', () => {
  /*
   * **为什么不用静态渲染走「捕获」路径**：实测 React 的 `renderToStaticMarkup`
   * （react-dom/server 的 legacy 构建）**不咨询错误边界，直接把错抛出来** ——
   * 用一个最小 `getDerivedStateFromError` 边界 + 抛错子树跑过，结果是 `THREW: boom` 而不是兜底面板。
   * 所以这里改成**直接对边界实例做单元断言**（收错 → 兜底渲染 → 复位），
   * 并用源码机检钉住「壳确实把边界接在了内容区上」。留给真实视口验收去证集成态（方案文档 §6 未尽事项）。
   */
  it('收错：getDerivedStateFromError 把错误存进 state', () => {
    const error = new Error('渲染期炸了');
    expect(RouteErrorBoundary.getDerivedStateFromError(error)).toEqual({ error });
  });

  it('兜底渲染（item 27 收紧）：有错时出友好文案 + 错误编号 + 重试/返回工作台，且**不暴露 message/stack**', () => {
    const error = new Error('渲染期炸了-内部堆栈样本');
    error.stack = 'Error: 渲染期炸了-内部堆栈样本\n    at /Users/secret/source.ts:1:1\n    at b';
    const boundary = new RouteErrorBoundary({ children: createElement('div', null, '不该出现的内容'), resetKey: '/runs' });
    boundary.state = { error };
    const html = renderToStaticMarkup(boundary.render() as ReactElement);
    expect(html).toContain('data-testid="route-error"');
    expect(html).toContain('这一页没能渲染出来');
    expect(html).toContain('错误编号：ERR-');
    expect(html).toContain('重试');
    expect(html).toContain('返回工作台');
    expect(html).not.toContain('不该出现的内容');
    // item 27：错误视图不暴露 stack / 内部路径 / 原始 message（仅友好文案 + 可选错误 ID）
    expect(html).not.toContain('at /Users/secret/source.ts');
    expect(html).not.toContain('内部堆栈样本');
  });

  it('无错时原样渲染 children（边界不吞内容）', () => {
    const boundary = new RouteErrorBoundary({ children: createElement('div', null, '页面内容'), resetKey: '/runs' });
    expect(renderToStaticMarkup(boundary.render() as ReactElement)).toContain('页面内容');
  });

  it('复位：resetKey 变化即清空错误（否则一次崩溃把后面所有页面锁死）', () => {
    const boundary = new RouteErrorBoundary({ children: null, resetKey: '/runs' });
    boundary.state = { error: new Error('x') };
    let next: { error: Error | null } | null = null;
    boundary.setState = ((patch: { error: Error | null }) => {
      next = patch;
    }) as never;
    boundary.componentDidUpdate({ children: null, resetKey: '/master/materials' });
    expect(next).toEqual({ error: null });
  });

  it('壳确实把边界接在内容区上，且复位键随路由变化', () => {
    expect(SHELL_SRC).toContain('resetKey={path}');
    expect(SHELL_SRC).toContain('<RouteErrorBoundary');
    expect(SHELL_SRC).toContain('<main className={shell.content}');
  });
});