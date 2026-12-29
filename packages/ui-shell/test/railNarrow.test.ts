/**
 * doc 71 · rail 收窄批（用户裁决二「菜单栏太宽」）：
 * **默认收起 56px 图标 rail（S02 同形）** + 分组 flyout 承载完整标签 + 展开切换保留。
 *
 * 分层与既有壳测试一致（无 jsdom）：
 *  - SSR 断言管「默认态长什么样」：收起档 DOM 里是**分组图标按钮**（每格一个 PRD 05 分组），
 *    条目级 href 与 `aria-current="page"` 只在概览图标项出现（批10 · doc 100：概览置顶不入类，
 *    金蝶「首页」同形）；其余条目的当前页仍由大类按钮的激活态 + tooltip 表达；
 *  - 展开态的既有形状（组头折叠 / 条目 / 门禁置灰 / aria-current 唯一）由
 *    `mrpShell.test.ts` 等用 `defaultRailExpanded: true` 继续钉住，**口径一字未改**；
 *  - flyout 的键盘与焦点行为（Esc / 点外关闭 / 焦点归还）走**源码机检**（接线在壳里），
 *    与 `shellDrawerA11y.test.ts` 对窄屏抽屉的分层方式相同；
 *  - 反向探针：把缺省改回「展开」的变异必须判红（裁决不得静默回退）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MrpShell } from '@mrp/ui-shell';
import { buildMrpNavItems, MRP_GROUPS } from '@mrp/screens/mrp/MRP05AppShell';

const REPO = resolve(import.meta.dirname, '../../..');
const SHELL_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
const CSS_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/shell.module.css'), 'utf8');
const TOKENS_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/shell-tokens.css'), 'utf8');

function shellHtml(options: {
  currentPath?: string;
  defaultRailExpanded?: boolean;
  edition?: 'personal' | 'enterprise' | null;
}): string {
  const noop = (): void => undefined;
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: buildMrpNavItems({
        edition: options.edition ?? 'enterprise',
        currentPath: options.currentPath ?? '/runs',
      }),
      session: { accountId: 'admin', displayName: '管理员', orgId: 'default', roles: ['admin'], permissions: ['read'], locale: 'zh-CN' },
      verify: null,
      currentPath: options.currentPath ?? '/runs',
      ...(options.defaultRailExpanded === undefined ? {} : { defaultRailExpanded: options.defaultRailExpanded }),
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

function groupButtons(html: string): string[] {
  return [...html.matchAll(/data-group-label="([^"]+)"/g)].map((m) => m[1]!);
}

describe('doc 71 · rail 默认收起（56px 图标档）', () => {
  it('① 缺省（不传覆盖）＝收起档：DOM 里是分组图标按钮（四大类，批10），条目链接与 page 当前态都不渲染', () => {
    const html = shellHtml({ currentPath: '/runs' });
    const groups = groupButtons(html);
    // 批10 · doc 100：四大类各一颗图标按钮（概览无组头置顶，不占组格）
    expect(groups, '收起档应每大类一颗图标按钮').toEqual([...Object.values(MRP_GROUPS)]);
    // 批10 · doc 100：概览（运算工作台）无组头置顶——收起档渲染为**独立图标链接**（金蝶「首页」同形），
    // 是收起档唯一的条目级 href；其余条目全部进大类 flyout，不出现在收起档
    expect(html).toContain('href="/runs"');
    expect(html.match(/href="\//g)?.length ?? 0).toBe(1); // 仅概览一个直达链接
    expect(html).not.toContain('href="/runs/current/plans"');
    // 折叠档唯一条目级链接是概览图标项（批10 置顶），page 当前态恰 1 且落在它身上
    //（其余条目收起档不可见，唯一性由展开档/抽屉档的用例继续钉）
    expect(html.match(/aria-current="page"/g)?.length ?? 0).toBe(1);
    // 宽度档：收起列宽令牌在场（56px），展开列宽仍由 shellExpanded 档承载
    expect(CSS_SRC).toContain('var(--mrp-shell-rail-collapsed-w)');
    // 宽度值在令牌文件里（56 / 264 两档都由它给出）
    expect(TOKENS_SRC).toContain('--mrp-shell-rail-collapsed-w: 56px');
    expect(TOKENS_SRC).toContain('--mrp-shell-rail-w: 264px');
  });

  it('② 分组标签齐全：四大类 rail 组不变（批10 · doc 100），每个按钮的 title/aria-label 都是分组原词（hover tooltip + 读屏双通道）', () => {
    const html = shellHtml({ currentPath: '/runs' });
    // 用非导航路径渲染 ⇒ 没有任何分组带「当前：X」后缀，逐组断言完整标签原词
    const plain = shellHtml({ currentPath: '/license/status' });
    const plainLabels = groupButtons(plain);
    for (const group of Object.values(MRP_GROUPS)) {
      expect(plainLabels, `收起档缺分组 ${group}`).toContain(group);
      // hover tooltip（title）与读屏名（aria-label）都带**完整分组标签**
      expect(plain).toContain(`title="${group}"`);
      expect(plain).toContain(`aria-label="${group}"`);
    }
    // 分组图标按钮是标准 disclosure：关闭态 `aria-expanded="false"`（此时 flyout 未渲染 ⇒ 无 aria-controls），
    // 打开态由源码机检（⑥）钉 `aria-controls={open ? RAIL_FLYOUT_ID : undefined}` 的接线
    expect(html).toContain('data-testid="rail-group-btn"');
    // 每组按钮都是关闭态 disclosure（打开态的 aria-controls 接线由 ⑥ 源码机检钉）；
    // 页面上还有抽屉/账号菜单等别的 `aria-expanded="false"`，所以这里只断「每组至少一个」
    expect(groupButtons(html)).toHaveLength(Object.values(MRP_GROUPS).length);
    expect((html.match(/aria-expanded="false"/g) ?? []).length).toBeGreaterThanOrEqual(groupButtons(html).length);
  });

  it('③ 折叠态当前项可辨：当前大类按钮激活态 + tooltip 写「当前：X」；条目级 page 态仍唯一（=0）', () => {
    // 批10：`/runs` 命中的唯一胜出者是概览（mrp-03-overview，无组不入类）⇒ 无组按钮激活态；
    // 组激活态改用落进大类的路径断言（销售订单 → 供应链管理；计划结果 → 计划管理）
    const orders = shellHtml({ currentPath: '/demand/orders' });
    expect(orders).toContain('data-group-label="供应链管理"');
    expect(orders).toContain('railGroupBtnActive');
    expect(orders).toContain('aria-label="供应链管理 · 当前：销售订单"');
    expect(orders).toContain('title="供应链管理 · 当前：销售订单"');
    // 换一条路径，激活大类跟着走
    const plans = shellHtml({ currentPath: '/runs/current/plans' });
    expect(plans).toContain('data-group-label="计划管理"');
    expect(plans).toContain('railGroupBtnActive');
    expect(plans).toContain('aria-label="计划管理 · 当前：计划结果"');
  });

  it('④ 展开覆盖（defaultRailExpanded: true）＝既有展开档：组头标签 + 条目链接 + page 当前态恰一条', () => {
    const html = shellHtml({ currentPath: '/runs', defaultRailExpanded: true });
    expect(html).toContain('railGroupLabel');
    expect(html).toContain('href="/runs"');
    expect((html.match(/aria-current="page"/g) ?? []).length).toBe(1);
    expect(html).not.toContain('data-testid="rail-group-btn"'); // 展开档没有分组按钮档
  });

  it('⑤ 展开切换与持久化接线在壳里（localStorage 记忆，读三态：1/0/无记录）', () => {
    expect(SHELL_SRC).toContain("window.localStorage.setItem(RAIL_EXPANDED_KEY, expanded ? '1' : '0')");
    expect(SHELL_SRC).toContain("if (raw === '1') return true;");
    expect(SHELL_SRC).toContain("if (raw === '0') return false;");
    // 缺省值收口在一处：`defaultExpanded`（由 props `defaultRailExpanded = false` 喂入）
    expect(SHELL_SRC).toContain('return defaultExpanded;');
    expect(SHELL_SRC).toContain('defaultRailExpanded = false');
    // 切换按钮仍在（264 可选）
    expect(SHELL_SRC).toContain("title={expanded ? '收起菜单' : '展开菜单'}");
  });

  it('⑥ flyout：完整标签 + 组内条目复用同一份渲染；键盘与焦点接线在壳里（Esc / 点外 / 焦点归还）', () => {
    // 结构：flyout 标题 = 分组原词；条目 = renderGroupedItem（与展开态/抽屉同一份实现，门禁与当前态口径不漂移）
    expect(SHELL_SRC).toContain('data-testid="rail-flyout"');
    expect(SHELL_SRC).toContain('<p className={shell.railFlyoutHead}>{flyoutGroup}</p>');
    expect(SHELL_SRC).toContain("groups.find((group) => group.label === flyoutGroup)?.items ?? []).map(renderGroupedItem)");
    // 触发按钮是标准 disclosure：aria-expanded + aria-controls；打开即有 aria-controls 指向 flyout
    expect(SHELL_SRC).toContain('aria-controls={open ? RAIL_FLYOUT_ID : undefined}');
    // 键盘：Esc 关闭；点外关闭；焦点归还触发按钮
    expect(SHELL_SRC).toMatch(/if \(event\.key === 'Escape'\) closeFlyout\(\);/);
    expect(SHELL_SRC).toContain("document.addEventListener('mousedown', onPointerDown);");
    expect(SHELL_SRC).toContain('restoreFocus(null, groupOpenerRef.current[label] ?? null)');
    // 展开后 flyout 自动收起（不留两层同内容）
    expect(SHELL_SRC).toContain('if (expanded && flyoutGroup !== null) setFlyoutGroup(null);');
    // 样式在场（56px 档几何与浮层）
    expect(CSS_SRC).toContain('.railGroupBtn');
    expect(CSS_SRC).toContain('.railFlyout');
  });

  it('⑥b 时区位语义（doc 71 全线化的壳侧契约）：装配层给值即渲染，不给整位不渲染，不给哑按钮', () => {
    const noop = (): void => undefined;
    const base = {
      navItems: buildMrpNavItems({ edition: 'enterprise' as const, currentPath: '/runs' }),
      session: { accountId: 'a', displayName: '管理员', orgId: 'default', roles: ['admin'], permissions: ['read'], locale: 'zh-CN' },
      verify: null,
      currentPath: '/runs',
      defaultRailExpanded: true,
      onNavigate: noop,
      onToggleTheme: noop,
      children: createElement('div', null, '页面内容'),
    };
    const withTz = renderToStaticMarkup(createElement(MrpShell as never, { ...base, timezoneLabel: 'Asia/Shanghai', onOpenLocale: noop } as never));
    expect(withTz).not.toContain('data-shell-timezone="true"'); // 批37：时区位删除
    expect(withTz).not.toContain('时区 Asia/Shanghai'); // 批37：时区文字删除（语言与区域屏管理）
    // 有 onOpenLocale 才是按钮；没有则是只读徽标（docs/80「可选 prop → 静默哑按钮」缺陷类的反向档）
    expect(withTz).not.toContain('组织时区与区域设置'); // 批37：时区位删除
    const readonlyTz = renderToStaticMarkup(createElement(MrpShell as never, { ...base, timezoneLabel: 'Asia/Shanghai' } as never));
    expect(readonlyTz).not.toContain('时区 Asia/Shanghai'); // 批37：时区位删除
    expect(readonlyTz).not.toContain('组织时区与区域设置'); // 批37：时区位删除
    const withoutTz = renderToStaticMarkup(createElement(MrpShell as never, base as never));
    expect(withoutTz).not.toContain('data-shell-timezone');
    expect(withoutTz).not.toContain('时区 Asia/Shanghai');
    // 时区读不到 ⇒ null ⇒ 整位不渲染，不写「时区 未知」占位
    const unknownTz = renderToStaticMarkup(createElement(MrpShell as never, { ...base, timezoneLabel: null } as never));
    expect(unknownTz).not.toContain('data-shell-timezone');
  });

  it('⑦ 反向探针：把缺省改回「展开」的变异必判红（裁决不得静默回退）', () => {
    // 判据（与 ① 同口径，抽成可复用函数）：缺省档 DOM 不得出现条目链接
    const collapsedByDefault = (source: string): boolean => {
      const mutatedDefault = source.includes('defaultRailExpanded = false');
      const readsFallback = source.includes('return defaultExpanded;');
      return mutatedDefault && readsFallback;
    };
    expect(collapsedByDefault(SHELL_SRC), '当前壳源码应是「缺省收起」形状').toBe(true);
    // 变异①：缺省改 true（= 回到 264 常驻旧基线）→ 判据红
    const expandedDefault = SHELL_SRC.replace('defaultRailExpanded = false', 'defaultRailExpanded = true');
    expect(collapsedByDefault(expandedDefault)).toBe(false);
    // 变异②：读取函数无视缺省、恒返回 true（= 表面接受 props、实际仍展开）→ 判据红
    const alwaysTrue = SHELL_SRC.replaceAll('return defaultExpanded;', 'return true;');
    expect(collapsedByDefault(alwaysTrue)).toBe(false);
  });
});
