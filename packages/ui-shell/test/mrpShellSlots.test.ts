/**
 * B4（2026-12-16 · key-portal 壳收敛）：壳的三个**只增不改** props 的防回归断言。
 * 出处 `30-output/plan/mrp-dual-edition/21-S02统一壳迁移方案.md` v1.3 §B4。
 *
 * 本文件要钉的是两件相反的事，缺一半就是假绿灯：
 *  ① **MRP 线输出逐字不变**：不传 `identity` / `slots` / `lockedStillNavigable` 时，
 *     品牌五处字面量、rail 无障碍名、页脚、许可三态、组织徽标、语言+主题两颗按钮、
 *     `AccountMenu`、以及「版本门禁项 = 非链接 + `aria-disabled` + **没有 href**」全部照旧
 *     （第 1 批的 `mrpShell.test.ts` 已钉住后半句，这里再钉一遍前半句的**字面量**）。
 *  ② **KPT 形态下六处硬编码确实被接掉**：品牌 / 落点 / 页脚换成 KPT 事实，
 *     许可 / 组织 / 语言主题整位**不渲染**（不是渲染成「未知」「未选择」「禁用」），
 *     账号位换成调用方节点；且 `lockedStillNavigable` 让置灰项变成**可点链接**。
 *
 * 为什么用 `react-dom/server` 静态渲染而不是源码字符串：本仓 vitest 是 `environment: 'node'`
 * （无 jsdom），沿用 `mrpShell.test.ts` 的分层惯例。**渲染产物断言**（href / aria-disabled / 文案）
 * 优先于源码机检 —— 源码机检只能证明「代码长这样」，渲染产物才能证明「用户看到这样」。
 * CSS Module 的类名**不进断言**（vitest 对 `.module.css` 是桩实现，类名不是稳定抓手），
 * 新增的两个样式类改用源码机检钉住（见下方「样式只增不改」）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { NavItem } from '@mrp/ui';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';
import { MrpShell } from '../src/MrpShell';
import { isNavLocked, type ShellNavItem } from '../src/navGroups';

const REPO = join(import.meta.dirname, '../../..');
const SHELL_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
const SHELL_CSS = readFileSync(join(REPO, 'packages/ui-shell/src/shell.module.css'), 'utf8');
const INDEX_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/index.ts'), 'utf8');

const ADMIN_PERMS = ['read', 'export', 'manage-orgs', 'manage-users'];
const MRP_SESSION = {
  accountId: 'admin',
  displayName: '管理员',
  orgId: 'default',
  roles: ['admin'],
  permissions: ADMIN_PERMS,
  locale: 'zh-CN',
};

/** MRP 线缺省渲染（**一个插槽都不传** = 改动前的调用形态） */
function mrpHtml(overrides: Record<string, unknown> = {}): string {
  const noop = () => undefined;
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: buildMrpNavItems({ edition: 'personal', currentPath: '/runs', permissions: ADMIN_PERMS }),
      session: MRP_SESSION,
      defaultRailExpanded: true,
      currentPath: '/runs',
      verify: null,
      sampleDataLoaded: false,
      onNavigate: noop,
      onToggleTheme: noop,
      onLogout: noop,
      onOpenLicense: noop,
      onOpenSetup: noop,
      onPurgeSample: noop,
      onRequestTransfer: noop,
      children: createElement('div', null, '页面内容'),
      ...overrides,
    }),
  );
}

/**
 * KPT 形态的导航子集（**本文件自造**，不跨 app import `apps/key-portal/web/src/nav`）：
 * 壳包测试的职责是「壳在两档门禁语义下各渲染成什么」，KPT 的导航事实由
 * `apps/key-portal/test/kpt-shell.test.ts` 对着 `nav.ts` 钉。两边各钉各的一侧，不互相抄。
 */
const KPT_NAV: readonly NavItem[] = [
  { key: 'kpt-04', label: 'key 列表与详情', to: '/keys', group: 'key 管理', current: true },
  { key: 'kpt-03', label: 'key 发放', to: '/keys/issue', group: 'key 管理', locked: true, tag: '需 issue' },
  {
    key: 'kpt-02',
    label: 'key 申请与审批',
    to: '/requests',
    group: '申请与审批',
    locked: true,
    tag: '需 approve-request',
  },
];

/**
 * item 27 · 评审建议 ⑤：KPT **实盘形态**的导航子集（B5 起 `nav.ts` 产出的是中立
 * `gated: { capability }`，不再是 B4 借用的 `locked` + `tag`）。
 * 旧 `KPT_NAV`（版本门禁 × lockedStillNavigable 路径）**保留**，本组另加，不替换。
 */
const KPT_GATED_NAV: readonly ShellNavItem[] = [
  { key: 'kpt-04', label: 'key 列表与详情', to: '/keys', group: 'key 管理', current: true },
  { key: 'kpt-03', label: 'key 发放', to: '/keys/issue', group: 'key 管理', gated: { capability: 'issue' } },
  {
    key: 'kpt-02',
    label: 'key 申请与审批',
    to: '/requests',
    group: '申请与审批',
    gated: { capability: 'approve-request' },
  },
];

const KPT_IDENTITY = {
  brand: 'KP',
  brandTitle: 'key-portal · 我方服务器部署',
  brandMark: 'key-portal',
  brandNote: '发放与吊销职责分离',
  railLabel: 'key-portal 主菜单',
  homePath: '/keys',
  footer: 'key-portal · 我方服务器部署 · 发放与吊销职责分离，所有操作留审计',
};

function kptHtml(options: { lockedStillNavigable?: boolean } = {}): string {
  const noop = () => undefined;
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: KPT_NAV,
      /* KPT 的真实会话是 `PortalSession`，与壳的 `SessionInfo` 不同构 → 传 `null`（死位）。
       * 账号位由 `slots.account` 接走，所以这个 `null` **不会**变成「未登录」菜单。 */
      session: null,
      verify: null,
      currentPath: '/keys',
      defaultRailExpanded: true,
      onNavigate: noop,
      identity: KPT_IDENTITY,
      slots: { account: createElement('span', null, 'kpt-admin · 超级管理员 · 能力 8 项 · 登出'), license: null, org: null, preferences: null },
      ...options,
      children: createElement('div', null, '页面内容'),
    }),
  );
}

function kptGatedHtml(options: { lockedStillNavigable?: boolean } = {}): string {
  const noop = () => undefined;
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: KPT_GATED_NAV,
      session: null,
      verify: null,
      currentPath: '/keys',
      defaultRailExpanded: true,
      onNavigate: noop,
      identity: KPT_IDENTITY,
      slots: { account: createElement('span', null, 'kpt-admin · 超级管理员 · 能力 8 项 · 登出'), license: null, org: null, preferences: null },
      ...options,
      children: createElement('div', null, '页面内容'),
    }),
  );
}

/** 取出所有指向某路由的锚点（置灰可点档的硬证据：`href` 在 = 点得进去） */
function anchorsTo(html: string, to: string): string[] {
  return [...html.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]).filter((tag) => tag.includes(`href="${to}"`));
}

/* ───────────────── ① MRP 缺省渲染逐字不变（只增不改的硬证据） ───────────────── */
describe('MRP 缺省渲染不变（不传三个新 props）', () => {
  const html = mrpHtml();

  it('品牌五处字面量与改动前一致', () => {
    expect(html).toContain('>MRP<'); // 品牌格（收起态 36×36 里的短字）
    expect(html).toContain('title="BHMRP 运算工作台"'); // 品牌 title
    expect(html).toContain('>BHMRP<'); // 展开态粗体第一行
    expect(html).toContain('制造资源计划'); // 展开态第二行
  });

  it('批37b · 顶栏终态源码级：偏好按钮/组织条撤除、状态面板恒假守卫、头像弹层四分组在场', () => {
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
    expect(menuSrc).toContain('许可与版本');
  });

  it('rail 无障碍名与品牌落点仍是 MRP 的', () => {
    expect(html).toContain('aria-label="MRP 主菜单"');
    // 落点由 `go(homePath)` 驱动，静态产物里没有 href（品牌是 button）→ 用源码钉住缺省常量
    expect(SHELL_SRC).toContain("homePath: '/runs'");
  });

  it('批16（doc 108 · 批11 漏网收口）：页脚本地部署说明已删（插槽对空值不渲染；KPT 文案不得渗入）', () => {
    expect(html).not.toContain('BHMRP · 本地部署 · 数据保存在本机，可随时导出与备份');
    expect(html).not.toContain('我方服务器部署');
    expect(html).not.toContain('mrp-shell__footer'); // 容器也不渲染（footer 空值分支）
  });

  it('许可三态/组织条/语言主题按钮退役（批37b 顶栏终态），AccountMenu 仍在', () => {
    expect(html).not.toContain('许可状态未知'); // 批37：许可徽标删除
    expect(html).not.toContain('许可状态正常');
    // 批37b：组织条撤除（组织进头像弹层「组织」分组）——顶栏不再渲染组织名
    expect(html).not.toMatch(/>default</); // 组织名不再作为顶栏元素渲染（data-precedence=default 不受影响）
    // 批37b：语言与主题两颗按钮撤除（进头像弹层「区域设置」分组）
    expect(html).not.toContain('语言：');
    expect(html).not.toContain('切换到暗色主题');
    expect(html).toContain('管理员'); // AccountMenu 的 displayName（头像仍在）
  });

  it('版本门禁项仍是「非链接 + aria-disabled + 没有 href」（缺省档语义未被插槽改动波及）', () => {
    const gated = buildMrpNavItems({ edition: 'personal', currentPath: '/runs', permissions: ADMIN_PERMS })
      .filter((item) => isNavLocked(item));
    expect(gated.length).toBeGreaterThan(0); // 前提：个人版确实有门禁项，否则本条是空转
    for (const item of gated) {
      expect(anchorsTo(html, item.to), `${item.to} 在缺省档不该有锚点`).toEqual([]);
    }
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('企业版');
  });
});

/* ───────────────── ② KPT 形态：六处硬编码被接掉 ───────────────── */
describe('KPT 形态（identity + slots）', () => {
  const html = kptHtml();

  it('品牌与 rail 无障碍名换成 KPT 事实，MRP 品牌字面量一处都不剩', () => {
    expect(html).toContain('>KP<');
    expect(html).toContain('title="key-portal · 我方服务器部署"');
    expect(html).toContain('>key-portal<');
    expect(html).toContain('发放与吊销职责分离');
    expect(html).toContain('aria-label="key-portal 主菜单"');
    expect(html).not.toContain('制造资源计划');
    expect(html).not.toContain('aria-label="MRP 主菜单"');
    expect(html).not.toContain('>MRP<');
  });

  it('页脚是 KPT 原文案（与 MRP 的「本地部署」语义相反，不可统一）', () => {
    expect(html).toContain('key-portal · 我方服务器部署 · 发放与吊销职责分离，所有操作留审计');
    expect(html).not.toContain('数据保存在本机');
  });

  it('许可 / 组织 / 语言主题三位**整位不渲染**（不是渲染成「未知」「未选择」「禁用」）', () => {
    expect(html).not.toContain('许可状态未知');
    expect(html).not.toContain('许可状态获取失败');
    expect(html).not.toContain('组织：');
    expect(html).not.toContain('语言：');
    expect(html).not.toContain('切换到暗色主题');
    expect(html).not.toContain('切换到亮色主题');
  });

  it('账号位是调用方节点，且 `session={null}` 没有变成「未登录」菜单', () => {
    expect(html).toContain('kpt-admin · 超级管理员 · 能力 8 项 · 登出');
    expect(html).not.toContain('未登录');
  });

  it('KPT 导航分组标题逐字透传（4 组里本例的 2 组都在），一项都不丢', () => {
    expect(html).toContain('key 管理');
    expect(html).toContain('申请与审批');
    for (const item of KPT_NAV) expect(html).toContain(item.label);
  });
});

/* ───────────────── ③ 置灰仍可点：两档语义各自钉住 ───────────────── */
describe('lockedStillNavigable（KPT 职责分离契约）', () => {
  it('开启时：置灰项是**可点链接**，带标签，且**没有 aria-disabled**', () => {
    const html = kptHtml({ lockedStillNavigable: true });
    for (const item of KPT_NAV.filter((i) => i.locked)) {
      const anchors = anchorsTo(html, item.to);
      expect(anchors, `${item.to} 置灰后必须仍是锚点`).toHaveLength(1);
      expect(anchors[0]).not.toContain('aria-disabled');
      // title 不得说「不可用 / 仅 X 可用」—— KPT 缺的是能力位，不是版本，说了就是假话
      expect(anchors[0]).not.toContain('不可用');
      expect(anchors[0]).not.toContain('仅 ');
      expect(html).toContain(item.tag ?? '');
    }
    // 有主动作能力之外的入口照常列出（不隐藏）
    expect(html).toContain('key 发放');
    expect(html).toContain('key 申请与审批');
  });

  it('关闭时（缺省）：同一批置灰项回到「非链接 + aria-disabled + 没有 href」', () => {
    const html = kptHtml(); // 不传 → 缺省 false
    for (const item of KPT_NAV.filter((i) => i.locked)) {
      expect(anchorsTo(html, item.to), `${item.to} 在缺省档不该有锚点`).toEqual([]);
    }
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('需 issue');
    // 缺省档的 title 是版本门禁措辞（两档语义不同，不共用）
    expect(html).toContain('仅 需 issue 可用');
  });

  it('**反向探针**：两档必须可区分（若壳把缺省档也改成可点，本条判红）', () => {
    const on = kptHtml({ lockedStillNavigable: true });
    const off = kptHtml();
    expect(anchorsTo(on, '/keys/issue')).toHaveLength(1);
    expect(anchorsTo(off, '/keys/issue')).toHaveLength(0);
    expect(on).not.toBe(off);
  });

  it('源码机检：可点档走独立分支，缺省档分支未被改写', () => {
    expect(SHELL_SRC).toContain('if (locked && !lockedStillNavigable)');
    expect(SHELL_SRC).toContain('const grayNavigable = locked && lockedStillNavigable;');
    expect(SHELL_SRC).toContain('grayNavigable ? shell.railItemLocked');
    expect(SHELL_SRC).toContain('grayNavigable ? shell.railBtnLocked');
  });

  it('样式只增不改：新增两类是 `cursor: pointer`，旧两类仍是 `not-allowed`', () => {
    // 「看着不能点、其实能点」是反向假话 → 可点档必须给 pointer + 保留 hover
    expect(SHELL_CSS).toMatch(/\.railItemLocked,\s*\.railItemLocked:hover\s*\{[^}]*cursor:\s*pointer/);
    expect(SHELL_CSS).toMatch(/\.railBtnLocked,\s*\.railBtnLocked:hover\s*\{[^}]*cursor:\s*pointer/);
    expect(SHELL_CSS).toMatch(/\.railItemDisabled,\s*\.railItemDisabled:hover\s*\{[^}]*cursor:\s*not-allowed/);
    expect(SHELL_CSS).toMatch(/\.railBtnDisabled,\s*\.railBtnDisabled:hover\s*\{[^}]*cursor:\s*not-allowed/);
  });

  it('出口只增不改：两个新类型已导出，MRP 既有导出一个没少', () => {
    expect(INDEX_SRC).toContain('type MrpShellIdentity');
    expect(INDEX_SRC).toContain('type MrpShellSlots');
    for (const name of ['MrpShell', 'SearchDialog', 'AccountMenu', 'RouteErrorBoundary', 'Icon']) {
      expect(INDEX_SRC).toContain(name);
    }
    // 新壳只有侧栏一档：结构性地不可能漏传成顶栏（第 1 批口径，本批未改）。
    // 钉的是 props 声明本身，不是出口文件里的「不导出 layout」那句注释（注释里含该词，机检会误红）。
    expect(SHELL_SRC).not.toMatch(/readonly layout\??:/);
  });
});
/* ───────────────── ④ item 27 · 评审建议 ⑤：中立 gated 的 KPT 实盘形态 ───────────────── */
describe('gated（KPT 实盘形态）× lockedStillNavigable（item 27 · 建议 ⑤）', () => {
  it('开启 lockedStillNavigable：能力门禁项是**可点链接**、标「需 <capability>」、无 aria-disabled、无版本话术', () => {
    const html = kptGatedHtml({ lockedStillNavigable: true });
    for (const item of KPT_GATED_NAV.filter((i) => i.gated !== undefined)) {
      const anchors = anchorsTo(html, item.to);
      expect(anchors, `${item.to} 能力门禁项必须仍是锚点`).toHaveLength(1);
      expect(anchors[0]).not.toContain('aria-disabled');
      expect(anchors[0]).not.toContain('不可用');
      expect(anchors[0]).not.toContain('当前版本');
    }
    expect(html).toContain('需 issue');
    expect(html).toContain('需 approve-request');
    expect(html).not.toContain('仅 需 issue 可用');
    expect(html).not.toContain('当前版本不可用');
  });

  it('缺省关闭：能力门禁项回到「非链接 + aria-disabled + 没有 href」，title 是能力门禁措辞（不借版本话术）', () => {
    const html = kptGatedHtml();
    for (const item of KPT_GATED_NAV.filter((i) => i.gated !== undefined)) {
      expect(anchorsTo(html, item.to), `${item.to} 缺省档不该有锚点`).toEqual([]);
    }
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('需 issue');
    expect(html).toContain('需 approve-request');
    expect(html).toContain('title="需申请 issue 权限"');
    expect(html).toContain('title="需申请 approve-request 权限"');
    // 能力门禁在两档都不借版本门禁话术（必须修 #2 / B3 契约前提）
    expect(html).not.toContain('仅 需 issue 可用');
    expect(html).not.toContain('当前版本不可用');
  });

  it('**反向探针**：两档必须可区分（同一条能力门禁项，开档有 href、关档无 href）', () => {
    const on = kptGatedHtml({ lockedStillNavigable: true });
    const off = kptGatedHtml();
    expect(anchorsTo(on, '/keys/issue')).toHaveLength(1);
    expect(anchorsTo(off, '/keys/issue')).toHaveLength(0);
    expect(on).not.toBe(off);
  });

  it('旧 KPT fixture（locked+tag）仍保留在文件里 → 版本门禁 × 可点档的渲染级覆盖不丢', () => {
    // 本文件上半部分 `KPT_NAV` 与旧 describe 一字未删（测试只增不删）；这里显式钉住
    expect(KPT_NAV.some((i) => i.locked === true && i.tag !== undefined)).toBe(true);
    expect(INDEX_SRC).toContain('type MrpShellIdentity');
  });
});
