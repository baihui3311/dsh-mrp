/**
 * B5（2026-12-16 · 壳缺口修复批）缺口 ② 与 ③ 的修复断言。
 * 出处 `30-output/plan/mrp-dual-edition/21-S02统一壳迁移方案.md` §B4.6 ②③（v1.3 登记为 🟡 变通）。
 *
 * ## ② `ShellSessionView`：壳的 `session` prop 与 MRP 的 `SessionInfo` 解耦
 *
 * 改动前 `session: SessionInfo | null`，非 MRP 线**无法真值填入**（KPT 的 `PortalSession` 没有
 * `orgId`/`roles`/`permissions`，硬填只能编造假值）→ B4 的处置是 `session={null}` + `slots.account`
 * 接走，该 prop 对 KPT 成了死位，B3 滚动线还要再绕一次。本批开中立视图类型（全字段可选）。
 * **向后兼容是硬要求**：`SessionInfo` 结构上可赋值给 `ShellSessionView` → MRP 调用点一行不改、
 * 输出逐字不变，下面第 1 条就是钉这件事的。
 *
 * ## ③ `gated`：中立的「能力门禁」字段，替代「借 `locked` 表达能力门禁」的语义错位
 *
 * `locked` / `enterpriseOnly` 字面意思是「这个**版本**用不了」；KPT 缺的是**能力位**。
 * 本批开 `gated: { capability }`，标签文案 `需 <capability>` 由壳的 `gateTagOf()` 派生（一份规则两线共用）。
 * `isNavLocked`（只看版本门禁）原样保留 → 既有断言不动；渲染点与搜索池改用 `isNavGated`（两者并集）。
 *
 * **必须修 #2 追加（评审 `02-壳三批独立评审.md` §1，2026-12-16）**：title 措辞改成**按门禁种类分档**
 * （`gateTitleOf()`，四格表在其头注）—— 能力门禁在两档都不借版本话术。本文件原本有一条断言把
 * `仅 需 issue 可用` 钉成缺省档的期望值（评审 §6 警告的「naive 修复会被绿灯挡住」），已同批改掉：
 * 先改断言拿到判红证据，再改源码转绿，两步的退出码都登记在 doc 21 §B6。
 *
 * ## 证据层级（与 `mrpShellSlots.test.ts` 同惯例）
 *
 * vitest 是 `environment: 'node'`（无 jsdom）→ 用 `react-dom/server` 静态渲染取**渲染产物**，
 * 弹层内部（账号信息弹窗要点开才有）改用**源码机检**钉住分支，不拿「源码里有这个词」冒充「用户看得到」。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AccountMenu } from '../src/AccountMenu';
import { gateTagOf, gateTitleOf, isNavGated, isNavLocked, navGateOf, searchableNavItems, type ShellNavItem } from '../src/navGroups';
import { MrpShell } from '../src/MrpShell';

const REPO = join(import.meta.dirname, '../../..');
const SHELL_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
void SHELL_SRC; /* 批37b：退役断言改写后无引用（常量保留） */
const ACCOUNT_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/AccountMenu.tsx'), 'utf8');

const noop = () => undefined;

/** 三档门禁样本：普通 / 版本门禁（历史别名 `locked`）/ 中立能力门禁（`gated`） */
const PLAIN: ShellNavItem = { key: 'p', label: '普通屏', to: '/p', group: '甲组' };
const EDITION_LOCKED: ShellNavItem = { key: 'e', label: '企业版屏', to: '/e', group: '甲组', locked: true, tag: '企业版' };
const CAP_GATED: ShellNavItem = { key: 'g', label: 'key 发放', to: '/issue', group: '乙组', gated: { capability: 'issue' } };
const NAV: readonly ShellNavItem[] = [PLAIN, EDITION_LOCKED, CAP_GATED];

/**
 * 壳的回调**全传**：不传 `onToggleTheme` 会让顶栏主题按钮渲染 `aria-disabled="true"`
 * （缺省档的禁用语义），那会污染「可点档里没有 aria-disabled」这类断言 —— 测的是门禁，不是回调缺省。
 */
function shellHtml(overrides: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: NAV,
      session: { accountId: 'admin', displayName: '管理员', orgId: 'default', roles: ['admin'], permissions: ['read'], locale: 'zh-CN' },
      verify: null,
      currentPath: '/p',
      defaultRailExpanded: true,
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

/* ───────────────── ② 中立会话视图 ───────────────── */
describe('② `ShellSessionView`：会话类型解耦', () => {
  it('MRP 形状（`SessionInfo` 全字段）渲染：显示名 / 中文角色 / 组织都在（不裸出原始角色键）', () => {
    const html = shellHtml();
    expect(html).toContain('管理员');
    expect(html).toContain('default'); // 批37：组织短名（去前缀）
    expect(html).not.toContain('未登录');
    // 角色以中文业务名显示（触发器副行），不再把 role key `admin` 直接拼上屏
    expect(html).toMatch(/>管理员</);
  });

  it('**非 MRP 形状**也能真值填入：只有账号 / 显示名 / 角色 / 权限位，不编造组织与语言', () => {
    const html = shellHtml({
      session: { accountId: 'vendor-01', displayName: '厂商管理员', roles: ['portal-admin'], permissions: ['issue', 'read'] },
      slots: { license: null, org: null, preferences: null },
    });
    expect(html).toContain('厂商管理员');
    expect(html).toContain('portal-admin'); // 非 MRP 会话未知角色按原值上屏（不臆造映射）
    expect(html).not.toContain('未登录'); // 会话是真的，不显示未登录
    // **不伪造**：没给组织 / 语言 / 主题，就不许凭空长出「zh-CN」「浅色」这类值
    expect(html).not.toContain('zh-CN');
    expect(html).not.toContain('浅色');
    expect(html).not.toContain('暗色');
  });

  it('稀疏会话（只有显示名）不渲染出「账号 undefined」这类上屏假话', () => {
    /*
     * 反向探针：中立视图的 `roles` / `accountId` 是可选的，旧写法 `账号 ${session.accountId}`
     * 在字段缺失时会把 `undefined` 拼进界面。本条钉住「取不到就不拼」。
     */
    const html = renderToStaticMarkup(
      createElement(AccountMenu, { session: { displayName: '张三' }, onLogout: noop }),
    );
    expect(html).toContain('张三');
    expect(html).not.toContain('undefined');
    const bare = renderToStaticMarkup(createElement(AccountMenu, { session: {}, onLogout: noop }));
    expect(bare).not.toContain('undefined');
    expect(bare).toContain('未登录'); // 没有任何身份字段 → 诚实的「未登录」，不编名字
  });

  it('`null` 的既有语义一字未改：未到达 → 「未登录」且**不挂菜单**', () => {
    const html = renderToStaticMarkup(createElement(AccountMenu, { session: null, onLogout: noop }));
    expect(html).toContain('未登录');
    expect(html).not.toContain('账号信息');
    expect(html).not.toContain('退出登录');
  });

  it('源码机检：账号信息弹窗对「主题缺失」显「—」，不因为「不是 dark 就是 light」而显「浅色」', () => {
    // 弹窗是点开才渲染的（SSR 拿不到）→ 这一层只能机检分支，并在此登记「交互证据待补」
    expect(ACCOUNT_SRC).toMatch(/session\.theme === undefined \? '—' : session\.theme === 'dark' \? '暗色' : '浅色'/);
    expect(ACCOUNT_SRC).not.toMatch(/\{ label: '主题', value: session\.theme === 'dark'/);
    // 角色 / 权限位也跟着可选化（`?.length`），缺失走既有「—」/「无（按无权限处理…）」文案
    expect(ACCOUNT_SRC).toContain('session.roles?.length');
    expect(ACCOUNT_SRC).toContain('session.permissions?.length');
  });

  it('壳只消费会话的两个位（组织徽标 + 账号菜单），不在界面层自算权限', () => {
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
});

/* ───────────────── ③ 中立能力门禁 `gated` ───────────────── */
describe('③ `gated`：能力门禁与版本门禁分开表达', () => {
  it('判定：普通项不门禁；版本门禁与能力门禁**都**门禁（`isNavGated` 是两者并集）', () => {
    expect(isNavGated(PLAIN)).toBe(false);
    expect(isNavGated(EDITION_LOCKED)).toBe(true);
    expect(isNavGated(CAP_GATED)).toBe(true);
    expect(isNavGated({ key: 'x', label: '空门禁', to: '/x', gated: {} })).toBe(true); // 挂了就算，不靠有没有 capability
    // `isNavLocked` 只看版本门禁（既有语义与既有断言都不动）
    expect(isNavLocked(CAP_GATED), '能力门禁被误算成版本门禁 = 错位复活').toBe(false);
    expect(isNavLocked(EDITION_LOCKED)).toBe(true);
    expect(navGateOf(CAP_GATED)).toEqual({ capability: 'issue' });
    expect(navGateOf(PLAIN)).toBeUndefined();
  });

  it('标签派生：`tag` 优先，其次 `需 <capability>`；两者都无则不挂标签（不编文案）', () => {
    expect(gateTagOf(EDITION_LOCKED)).toBe('企业版');
    expect(gateTagOf(CAP_GATED)).toBe('需 issue');
    expect(gateTagOf({ key: 'y', label: '自定义', to: '/y', gated: { capability: 'revoke', tag: '需风控员' } })).toBe('需风控员');
    expect(gateTagOf(PLAIN)).toBeUndefined();
    expect(gateTagOf({ key: 'z', label: '无标签', to: '/z', gated: {} })).toBeUndefined();
  });

  it('搜索池按**同一个谓词**排除（KPT 切字段后不会突然把能力门禁项放进来）', () => {
    const pool = searchableNavItems(NAV);
    expect(pool.map((i) => i.key)).toEqual(['p']);
    // 与「只按版本门禁」的旧口径在 MRP 形状上等价（MRP 项从不挂 gated）
    expect(searchableNavItems([PLAIN, EDITION_LOCKED]).map((i) => i.key)).toEqual(['p']);
  });

  it('渲染（可点档 `lockedStillNavigable`）：能力门禁项是**真链接** + 标签，且 title 不说「不可用」', () => {
    const html = shellHtml({ lockedStillNavigable: true });
    expect(html).toContain('href="/issue"');
    expect(html).toContain('需 issue');
    expect(html).not.toContain('aria-disabled');
    // 能力门禁的 title 不得是版本门禁措辞（KPT 缺的是能力位，不是版本）
    expect(html).not.toContain('仅 需 issue 可用');
    expect(html).not.toContain('当前版本不可用');
  });

  it('渲染（缺省档）：同一项回到「非链接 + `aria-disabled` + 没有 href」，title 是**能力门禁**措辞、不借版本话术', () => {
    const html = shellHtml(); // 不传 → 缺省 false
    expect(html).not.toContain('href="/issue"');
    expect(html).toContain('需 issue'); // 标签（badge）照旧由 `gateTagOf` 派生
    expect(html).toContain('aria-disabled="true"');
    /*
     * 必须修 #2（评审 `02-壳三批独立评审.md` §1）：**这一行改动前钉的是 `仅 需 issue 可用`** ——
     * 把「语法破裂 + 版本档位话术」写成了期望行为（`gateTagOf` 派生的 `需 issue` 被塞进
     * 「仅 X 可用」模板）。评审 §6 明说 naive 修复会被这条绿灯挡住 → 先改这条让它判红，再改源码转绿。
     * 能力门禁缺的是**权限位**，说「仅 … 可用」会把用户引向「去买企业版」而不是「去申请权限」。
     */
    expect(html).toContain('title="需申请 issue 权限"');
    expect(html).not.toContain('仅 需 issue 可用');
    expect(html).not.toContain('当前版本不可用');
  });

  it('**反向探针**：`gated: {}`（无 capability、无 tag）在缺省档**不得**产出「当前版本不可用」', () => {
    /*
     * 必须修 #2 的第二半。这一支改动前**完全没有覆盖**：下面那例只在 `lockedStillNavigable: true`
     * 档测 `gated: {}`，缺省档会产出 `当前版本不可用` —— 缺的是权限位却上屏「版本」，是直白的假话，
     * 还会把用户引向「去买企业版」。B3 滚动线按 doc 21 §B5.7 的契约挂 `gated` 时踩的就是这一格。
     */
    const html = shellHtml({ navItems: [...NAV, { key: 'w0', label: '空门禁屏', to: '/w0', gated: {} }] });
    expect(html).toContain('title="需向管理员申请操作权限"');
    expect(html).not.toContain('当前版本不可用');
    expect(html).not.toContain('undefined');
  });

  it('措辞分档表（纯函数直测）：能力门禁在**两档**都不借版本话术，版本门禁的话术逐字未改', () => {
    /*
     * 渲染级断言只能证明「这一格产出什么」，纯函数直测能把**整张四格表 + 三个边界**一次钉住，
     * 且不需要 SSR（评审 §5.3 的 node 环境限制）。表的本体在 `navGroups.ts` 的 `gateTitleOf` 头注。
     */
    // 能力门禁 × 缺省档（改动前 = `仅 需 issue 可用` / `当前版本不可用`）
    expect(gateTitleOf(CAP_GATED, false)).toBe('需申请 issue 权限');
    expect(gateTitleOf({ key: 'g2', label: '自定义', to: '/g2', gated: { capability: 'revoke', tag: '需风控员' } }, false)).toBe('需风控员');
    expect(gateTitleOf({ key: 'g3', label: '空门禁', to: '/g3', gated: {} }, false)).toBe('需向管理员申请操作权限');
    // 能力门禁 × 可点档（KPT 既有文案，逐字未改）
    expect(gateTitleOf(CAP_GATED, true)).toBe('需 issue');
    expect(gateTitleOf({ key: 'g3', label: '空门禁', to: '/g3', gated: {} }, true)).toBe('空门禁');
    // 版本门禁 × 两档（MRP 既有文案，逐字未改 —— 这一格**不许**被上面三行带跑）
    expect(gateTitleOf(EDITION_LOCKED, false)).toBe('仅 企业版 可用');
    expect(gateTitleOf(EDITION_LOCKED, true)).toBe('企业版');
    expect(gateTitleOf({ key: 'v', label: '无标签版本门禁', to: '/v', locked: true }, false)).toBe('当前版本不可用');
    // 两种门禁同时挂 → 走更硬的那道闸（版本话术）：光申请权限位解决不了版本问题
    expect(gateTitleOf({ key: 'b', label: '双门禁', to: '/b', locked: true, tag: '企业版', gated: { capability: 'issue' } }, false)).toBe('仅 企业版 可用');
    // 没被门禁 → 就回页面名，不产出任何「不可用」话术（误用也不撒谎）
    expect(gateTitleOf(PLAIN, false)).toBe('普通屏');
    // 能力门禁项的 title 里不许出现「版本」字样 —— `item.tag` 是版本词时也不借（必须修 #2 的根因之一）
    const noVersionWords: readonly ShellNavItem[] = [
      CAP_GATED,
      { key: 'g4', label: '带版本词的', to: '/g4', tag: '企业版', gated: {} },
    ];
    for (const item of noVersionWords) {
      expect(gateTitleOf(item, false), `${item.label} 的能力门禁 title 借了版本话术`).not.toContain('版本');
      expect(gateTitleOf(item, true), `${item.label} 的能力门禁 title 借了版本话术`).not.toContain('版本');
    }
  });

  it('**反向探针**：两档必须可区分，且版本门禁项在两档下的行为未被 `gated` 波及', () => {
    const on = shellHtml({ lockedStillNavigable: true });
    const off = shellHtml();
    expect(on).toContain('href="/issue"');
    expect(off).not.toContain('href="/issue"');
    // 版本门禁项（mrp 口径）在**可点档**下也变成真链接 —— 这是 `lockedStillNavigable` 的既有契约，
    // 本批没有把它限制成「只对 gated 生效」（那样就是第二套门禁渲染路径）
    expect(on).toContain('href="/e"');
    expect(off).not.toContain('href="/e"');
    expect(on).not.toBe(off);
  });

  it('无 `capability` 的门禁项 title 回落页面名，不渲染「undefined」', () => {
    const html = shellHtml({ navItems: [...NAV, { key: 'w', label: '无能力名', to: '/w', gated: {} }], lockedStillNavigable: true });
    expect(html).not.toContain('undefined');
    expect(html).toContain('无能力名');
  });
});