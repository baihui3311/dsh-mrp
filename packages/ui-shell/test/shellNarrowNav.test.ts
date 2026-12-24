/**
 * B5（2026-12-16 · 壳缺口修复批）缺口 ⑥：**≤900px 窄屏的导航能力回退**修复断言。
 * 出处 `30-output/plan/mrp-dual-edition/21-S02统一壳迁移方案.md` §B4.6 ⑥（v1.3 登记为 🔴 能力回退）。
 *
 * ## 钉的是什么缺陷
 *
 * `shell.module.css` 的 ≤900px 档把 `.rail` 整条 `display: none`（第 1/2 批**原样照搬 S02** 的响应式），
 * 而顶栏没有替代导航 → 窄屏下 MRP 26 条路由 / KPT 6 条路由**全部只能手敲 URL**。
 * 这正是 `11-顶栏导航IA规范.md` §1.2 批评过的「入口静默消失」缺陷类；KPT 改造前本来有
 * 「菜单」按钮 + 抽屉（B4 换壳时随内联壳一起消失）。修在**壳包内一份**，三线同时受益，
 * 不造第四份壳实现、不为 KPT 单开抽屉。
 *
 * ## 三层证据（像素层拿不到时的降级判据，同 doc 21 §8.0 口径）
 *
 * 本仓 vitest 是 `environment: 'node'`（**无 jsdom / 无 fireEvent / 无 testing-library**，
 * 且本批硬边界禁止 npm install）→ 拿不到「点击后抽屉真的出现」的交互证据。改用三层：
 *  ① **SSR 渲染产物层**：触发器在场、语义正确（`aria-label` / `aria-expanded` / `aria-controls`），
 *     关着时抽屉**整棵不在 DOM 里**，且导航只有一套（当前态唯一）；
 *  ② **媒体查询层**：把 CSS 按 `@media` 块切开逐块断言 —— 「只有 ≤900px 那一档显形触发器」
 *     是**解析出来的事实**，不是「源码里出现过这个词」（后者会被注释绊绿，B4 吃过这个假绿灯）；
 *  ③ **源码机检层**：开抽屉的三条收尾规则（Esc / 路由变化 / 点条目）与「导航体只有一份实现」
 *     （`groups.map(` 全文仅 1 处 = rail 与抽屉共用 `renderGroupNav()`）。
 * ## 必须修 #1 追加（2026-12-16 · 评审 `02-壳三批独立评审.md` §1）：第 ④ 层证据
 *
 * 前三层都跑在「抽屉**关着**」或「CSS 源码」上，盖不住「开着抽屉跨断点」这个状态
 * （评审 §5.3：vitest 是 node 环境，`navOpen` 是壳内 state、从测试外部打不开）。
 * 修法把监听逻辑抽成导出的 `subscribeWideViewport()`（纯订阅、不碰 React）→ 本文件新增 describe ④，
 * 用**自造媒体查询对象**在 node 环境直测「订阅 / 派发 / 退订 / 旧 Safari 兜底 / 环境不支持」五种情形。
 * 与 describe ③ 的「关闭四条路」分工不同：**helper 坏了 ④ 判红，helper 好但没接进壳里 ③ 判红**
 * （只留 ④ 会留下「写了个没人调用的 helper」这种假绿）。
 *
 * **补拍登记**：真实 ≤900px 视口下的 PNG 与「点汉堡 → 抽屉出现 6/26 条链接」的交互证据，
 * 需 in-app Browser 面板可见（`visible=true`）后补，条件见方案文档 §B5。
 * 同理，「拉宽窗口 → 压暗层消失」的像素证据也在这一批补拍清单里（本批只有源码层与纯函数层证据）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildMrpNavItems } from '@mrp/screens/mrp/MRP05AppShell';
import { MrpShell, NAV_DRAWER_WIDE_QUERY, subscribeWideViewport, type MediaQueryListLike } from '../src/MrpShell';

const REPO = join(import.meta.dirname, '../../..');
const SHELL_RAW = readFileSync(join(REPO, 'packages/ui-shell/src/MrpShell.tsx'), 'utf8');
/**
 * `MrpShell.tsx` 的**去注释版**。所有「计数型」源码机检都读这一份。
 *
 * 理由是同一条已踩过的坑（doc 21 §B4.4 反向探针②）：本文件的断言目标字符串
 * （`renderGroupNav()`）在**函数头注释里也出现一次**，拿原文计数会得到 3 而不是 2 ——
 * 那种红灯是假的，而更危险的是反方向：注释里提到某段代码，就会让「代码里有它」的断言假绿。
 * 剥注释的做法与 `apps/key-portal/test/kpt-shell.test.ts` 的 `APP` 同一套（块注释 + 行注释）。
 */
const SHELL_SRC = SHELL_RAW.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*(\/\/|\*).*$/gm, '');
const SHELL_CSS = readFileSync(join(REPO, 'packages/ui-shell/src/shell.module.css'), 'utf8');
const ICON_SRC = readFileSync(join(REPO, 'packages/ui-shell/src/Icon.tsx'), 'utf8');

const ADMIN_PERMS = ['read', 'export', 'manage-orgs', 'manage-users'];
const noop = () => undefined;

/** MRP 线形态（一个插槽都不传 = 改动前的调用形态） */
function mrpHtml(currentPath = '/runs'): string {
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: buildMrpNavItems({ edition: 'personal', currentPath, permissions: ADMIN_PERMS }),
      session: { accountId: 'admin', displayName: '管理员', orgId: 'default', roles: ['admin'], permissions: ADMIN_PERMS, locale: 'zh-CN' },
      currentPath,
      defaultRailExpanded: true,
      verify: null,
      onNavigate: noop,
      onToggleTheme: noop,
      onLogout: noop,
      children: createElement('div', null, '页面内容'),
    }),
  );
}

/**
 * **非 MRP 导航形态**（本文件自造，不跨 app import `apps/key-portal/web/src/nav`）：
 * 证「触发器不绑 MRP 的导航形状 / identity / slots」。
 * 与 `mrpShellSlots.test.ts` 同一分层惯例：壳包测试只量壳，KPT 的导航事实由
 * `apps/key-portal/test/kpt-shell.test.ts` 对着真 `nav.ts` 钉（那边另有一条「KPT 也拿到触发器」）。
 */
const NEUTRAL_NAV = [
  { key: 'n-1', label: '甲屏', to: '/a', group: '甲组', current: true },
  { key: 'n-2', label: '乙屏', to: '/b', group: '甲组' },
  { key: 'n-3', label: '丙屏', to: '/c', group: '乙组' },
];

function neutralHtml(): string {
  return renderToStaticMarkup(
    createElement(MrpShell as never, {
      navItems: NEUTRAL_NAV,
      session: null,
      verify: null,
      currentPath: '/a',
      defaultRailExpanded: true,
      onNavigate: noop,
      children: createElement('div', null, '页面内容'),
    }),
  );
}

/* ─────────── CSS 解析工具：按大括号配平切块（不靠正则猜嵌套） ─────────── */

/** 取出所有 `@media (max-width: Npx) { … }` 块的内容（不含 `@media` 头），按 N 归档 */
function mediaBlocks(css: string): Map<number, string> {
  const blocks = new Map<number, string>();
  let index = 0;
  for (;;) {
    const at = css.indexOf('@media', index);
    if (at === -1) break;
    const width = /max-width:\s*(\d+)px/.exec(css.slice(at, at + 80));
    const open = css.indexOf('{', at);
    let depth = 0;
    let end = open;
    for (; end < css.length; end += 1) {
      if (css[end] === '{') depth += 1;
      else if (css[end] === '}') {
        depth -= 1;
        if (depth === 0) {
          end += 1;
          break;
        }
      }
    }
    if (width !== null) blocks.set(Number(width[1]), css.slice(open + 1, end - 1));
    index = end;
  }
  return blocks;
}

/** 去掉所有 `@media` 块 → 只剩「缺省档（最宽视口）也生效」的规则 */
function stripMedia(css: string): string {
  let out = '';
  let index = 0;
  for (;;) {
    const at = css.indexOf('@media', index);
    if (at === -1) {
      out += css.slice(index);
      break;
    }
    out += css.slice(index, at);
    const open = css.indexOf('{', at);
    let depth = 0;
    let end = open;
    for (; end < css.length; end += 1) {
      if (css[end] === '{') depth += 1;
      else if (css[end] === '}') {
        depth -= 1;
        if (depth === 0) {
          end += 1;
          break;
        }
      }
    }
    index = end;
  }
  return out;
}

/** 取出某个类名在一段 CSS 里的所有规则体 */
function ruleBodies(css: string, className: string): string[] {
  const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...css.matchAll(new RegExp(`\\.${escaped}\\s*([^{}]*)\\{([^}]*)\\}`, 'g'))].map((m) => m[2]!);
}

/* ───────────────── ① 触发器：在场、语义正确、关着时抽屉不在 DOM 里 ───────────────── */
describe('窄屏导航触发器（顶栏第一位）', () => {
  const html = mrpHtml();

  it('MRP 线渲染出触发器，且排在面包屑之前（窄屏下它是唯一导航入口，不能排在账号簇后面）', () => {
    expect(html).toContain('data-shell-nav-toggle="true"');
    expect(html).toContain('aria-label="打开导航菜单"');
    expect(html).toContain('aria-expanded="false"');
    const toggleAt = html.indexOf('data-shell-nav-toggle="true"');
    const crumbAt = html.indexOf('aria-label="当前位置"');
    expect(toggleAt, '没找到触发器或面包屑').toBeGreaterThan(-1);
    expect(crumbAt).toBeGreaterThan(-1);
    expect(toggleAt).toBeLessThan(crumbAt);
  });

  it('关着时**不**用 `aria-controls` 指向一个不存在的 id（指空就是骗读屏用户）', () => {
    expect(html).not.toContain('aria-controls="mrp-shell-nav-drawer"');
    expect(html).not.toContain('mrp-shell-nav-drawer');
    expect(html).not.toContain('页面菜单（窄屏抽屉）');
    // 账号菜单自己的 `aria-controls` 是既有行为，别误伤（这条是上面的**反例对照**）
    expect(html).toContain('aria-controls="mrp-account-menu"');
  });

  it('**反向探针**：抽屉关着 → DOM 里只有一套导航 → 当前态仍然唯一', () => {
    /*
     * 这是本文件最硬的一支：谁把抽屉改成「无条件渲染 + CSS 藏起来」（常见偷懒写法），
     * 同一批导航项就会在 DOM 里出现两份，`aria-current="page"` 跟着翻倍。
     * 本条判红 = 有人这么改了。`mrpShell.test.ts` 的「全路由扫描 ≤1」是另一道闸，
     * 但它跑在**缺省调用**上，这里额外钉「触发器在场的前提下」仍然唯一。
     */
    expect(html.match(/aria-current="page"/g)?.length ?? 0).toBe(1);
    // 抽屉里的两条独有文案一处都不许出现（出现 = 抽屉被无条件渲染了）
    expect(html).not.toContain('收起导航菜单');
  });

  it('触发器不绑 MRP 的导航形状：自造导航（无门禁、无 identity / slots）照样拿到', () => {
    const html = neutralHtml();
    expect(html).toContain('data-shell-nav-toggle="true"');
    expect(html).toContain('aria-label="打开导航菜单"');
    expect(html.match(/aria-current="page"/g)?.length ?? 0).toBe(1);
    // KPT 线的同款断言在 `apps/key-portal/test/kpt-shell.test.ts`（对着真 `nav.ts` 钉，不跨 app 抄）
  });

  it('触发器图标是汉堡 / 叉号两颗新增图标（Icon 集里原本没有，改造前 KPT 内联壳自带）', () => {
    expect(ICON_SRC).toMatch(/\|\s*'menu'/);
    expect(ICON_SRC).toMatch(/\|\s*'close'/);
    expect(ICON_SRC).toMatch(/menu:\s*\['M4 7h16', 'M4 12h16', 'M4 17h16'\]/);
    // 只增不改：S02 原有图标名一个没少（抽查三个既有的）
    for (const name of ['search', 'chevron-left', 'globe']) expect(ICON_SRC).toContain(`| '${name}'`);
  });
});

/* ───────────────── ② 媒体查询层：只有 ≤900px 那一档显形 ───────────────── */
describe('媒体查询层（解析 CSS 块，不靠源码字符串机检）', () => {
  const blocks = mediaBlocks(SHELL_CSS);

  it('缺省档（>900px）触发器是 `display: none`，且**任何**缺省规则都不显形它', () => {
    /*
     * 反向探针②：把 `.navToggle { display: grid }` 写到缺省档（或写到 >900px 的块里），
     * 桌面端就会多出一颗没用的汉堡按钮 → 本条判红。
     * 做法是**剥掉所有 @media 块**后检查剩下的 `.navToggle` 规则，而不是查「源码里有 display: none」。
     */
    const base = stripMedia(SHELL_CSS);
    const bodies = ruleBodies(base, 'navToggle');
    expect(bodies.length, '缺省档里没有 .navToggle 规则').toBeGreaterThan(0);
    // 只看**声明了 display 的**规则（`.navToggle:hover` 那条只管背景色，不该被要求写 display）
    const displayBodies = bodies.filter((body) => /display:/.test(body));
    expect(displayBodies.length, '缺省档没有一条声明 display 的 .navToggle 规则').toBeGreaterThan(0);
    for (const body of displayBodies) {
      expect(body, `缺省档的 .navToggle 规则显形了它：${body.trim()}`).toMatch(/display:\s*none/);
    }
    // 1100px 档也不许显形（那一档只收窄搜索框）
    const wide = blocks.get(1100) ?? '';
    expect(ruleBodies(wide, 'navToggle')).toEqual([]);
  });

  it('≤900px 档：触发器显形 + 顶栏改成三列（汉堡 / 面包屑 / 账号簇）', () => {
    const narrow = blocks.get(900);
    expect(narrow, '没有 ≤900px 的媒体查询块').toBeDefined();
    expect(ruleBodies(narrow!, 'navToggle').join('')).toMatch(/display:\s*grid/);
    expect(narrow).toMatch(/\.topbar\s*\{[^}]*grid-template-columns:\s*auto minmax\(0, 1fr\) auto/);
    // rail 仍然被藏（本批不是「把 rail 放回去」，是「藏了之后还给你导航」）
    expect(narrow).toMatch(/\.rail\s*\{[^}]*display:\s*none/);
  });

  it('≤640px 档：两列 + 账号簇横跨，避免汉堡/面包屑/账号簇竖着堆三行', () => {
    const phone = blocks.get(640);
    expect(phone, '没有 ≤640px 的媒体查询块').toBeDefined();
    expect(phone).toMatch(/\.topbar\s*\{[^}]*grid-template-columns:\s*auto minmax\(0, 1fr\)/);
    expect(phone).toMatch(/\.actions\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
  });

  it('抽屉的三层几何：模态压暗层盖过 rail(50)/顶栏(40)，宽度受视口约束', () => {
    expect(SHELL_CSS).toMatch(/\.drawerScrim\s*\{[^}]*position:\s*fixed/);
    expect(SHELL_CSS).toMatch(/\.drawerScrim\s*\{[^}]*z-index:\s*60/);
    expect(SHELL_CSS).toMatch(/\.drawer\s*\{[^}]*width:\s*min\(320px,\s*86vw\)/);
    // 只增不改：既有两类门禁视觉（不可点档）一字未动
    expect(SHELL_CSS).toMatch(/\.railItemDisabled,\s*\.railItemDisabled:hover\s*\{[^}]*cursor:\s*not-allowed/);
    expect(SHELL_CSS).toMatch(/\.railBtnDisabled,\s*\.railBtnDisabled:hover\s*\{[^}]*cursor:\s*not-allowed/);
  });

  it('**修法裁定**：抽屉显隐只有 `navOpen` 一个真相来源 —— CSS 里不许有 `min-width` 档去藏它', () => {
    /*
     * 必须修 #1 有两条修法（评审 §1 给了 A=CSS 3 行 / B=JS 断点监听）。团长裁定走 B，理由记在 doc 21 §B6。
     * 本条钉住这个裁定**不被偷偷回退成 A**：A 只藏像素，`navOpen` 仍为真 → 抽屉整棵留在 DOM 与
     * 无障碍树里（>900px 时 rail 与抽屉两套 `aria-current="page"`），焦点归还仍落进 `display: none`
     * 的触发器（`.focus()` 是 no-op）→ 评审的验收判据 b / c 都不成立。
     * 反向探针：把 A 的三行加回 CSS（哪怕同时也留着 B）→ 本条判红，逼着「两个真相来源」当场暴露。
     */
    expect(SHELL_CSS).not.toMatch(/@media[^{]*min-width/);
    // 抽屉的显隐在源码里只由 `navOpen` 决定（条件渲染那一处），没有第二套「视觉隐藏」开关
    expect(SHELL_SRC).toContain('{navOpen ? (');
  });
});

/* ───────────────── ③ 源码机检：开抽屉的收尾规则与「导航体只有一份」 ───────────────── */
describe('源码机检（开合路径与实现唯一性）', () => {
  it('抽屉**只在 `navOpen` 为真时渲染**（关着时整棵不在 DOM 里）', () => {
    expect(SHELL_SRC).toContain('const [navOpen, setNavOpen] = useState(false);');
    expect(SHELL_SRC).toContain('{navOpen ? (');
    expect(SHELL_SRC).toContain('id={NAV_DRAWER_ID}');
    expect(SHELL_SRC).toContain('role="dialog"');
    expect(SHELL_SRC).toContain('aria-modal="true"');
  });

  it('**导航体只有一份实现**：rail 与抽屉共用 `renderGroupNav()`（`groups.map(` 全文仅 1 处）', () => {
    /*
     * 反向探针③：谁在抽屉里另写一遍分组渲染（「先能跑再说」），组头折叠态、门禁标签、
     * 当前态高亮就会各走一套 → 窄屏里出现「点不动 / 高亮错 / 标签丢」的分叉。
     * 本条数的是 `groups.map(` 的出现次数，不是「有没有某个字符串」。
     */
    expect(SHELL_SRC.match(/groups\.map\(/g)).toHaveLength(1);
    expect(SHELL_SRC.match(/renderGroupNav\(\)/g)).toHaveLength(2); // rail 展开态 + 抽屉
    expect(SHELL_SRC).toContain('<nav className={shell.drawerNav}');
    expect(SHELL_SRC).toContain('<nav className={shell.railNav}');
  });

  it('关闭**四**条路都在：Esc、路由变化、点条目、**跨断点**（点当前项时 path 不变，少了第三条就关不上）', () => {
    expect(SHELL_SRC).toMatch(/if \(event\.key === 'Escape'\) setNavOpen\(false\);/);
    expect(SHELL_SRC).toMatch(/useEffect\(\(\) => \{\s*setNavOpen\(false\);\s*\}, \[path\]\);/);
    expect(SHELL_SRC).toMatch(/setNavOpen\(false\);\s*go\(to\);/);
    expect(SHELL_SRC).toContain('onClick={() => setNavOpen(false)}'); // scrim 与叉号
    /*
     * 第四条 = 必须修 #1（评审 02 §1）：**视口跨过 901px 自动收起**。B5 落缺口 ⑥ 时只写了前三条，
     * 于是「开着抽屉把窗口拉宽」这条路上没人关它 → 压暗层盖住桌面布局 + 两套 `aria-current="page"`。
     * 这两条断言钉的是**接线**（订阅点与回调都落在壳里），不是「helper 存在」——
     * helper 存在却没被调用等于没修，而 describe ④ 的直测照样全绿（两种假绿，分工见文件头注）。
     */
    expect(SHELL_SRC).toMatch(
      /subscribeWideViewport\(\s*\(query\)\s*=>\s*window\.matchMedia\(query\),\s*\(\)\s*=>\s*setNavOpen\(false\),?\s*\)/,
    );
    expect(SHELL_SRC).toContain('export const NAV_DRAWER_WIDE_QUERY');
  });

  it('焦点随开合走：打开进抽屉的关闭按钮，关闭还给触发器（挂载那次不抢焦点）', () => {
    expect(SHELL_SRC).toContain("drawerRef.current?.querySelector<HTMLButtonElement>('button')?.focus();");
    expect(SHELL_SRC).toContain('navToggleRef.current?.focus();');
    expect(SHELL_SRC).toContain('prevNavOpen.current = navOpen;');
  });

  it('触发器图标随开合切换（开 → 叉号），与 `aria-expanded` 同进同退', () => {
    expect(SHELL_SRC).toContain(`<Icon name={navOpen ? 'close' : 'menu'} size={18} />`);
    expect(SHELL_SRC).toContain("aria-label={navOpen ? '收起导航菜单' : '打开导航菜单'}");
  });
});

/* ───────── ④ 断点订阅 helper（必须修 #1 · 评审 02 §1：node 环境直测，不需要 jsdom） ───────── */
describe('跨断点收起抽屉的订阅 helper（`subscribeWideViewport`）', () => {
  /**
   * 自造 `MediaQueryList`。`standard=false` 模拟旧 Safari（<14）：只有 `addListener` /
   * `removeListener`、**没有** `addEventListener` —— 评审 §5.4 点名壳包零 `matchMedia` 先例、
   * 兼容性未验证，故兜底档必须在没有浏览器的环境里也验得到（否则那条分支永远没人走过）。
   */
  function fakeMatchMedia(standard: boolean): {
    factory: (query: string) => MediaQueryListLike;
    queries: string[];
    channels: string[];
    fire: (matches: boolean) => void;
    listenerCount: () => number;
  } {
    const queries: string[] = [];
    const channels: string[] = [];
    const listeners: Array<(event: { matches: boolean }) => void> = [];
    const factory = (query: string): MediaQueryListLike => {
      queries.push(query);
      const list: MediaQueryListLike = { matches: false };
      if (standard) {
        list.addEventListener = (type, listener) => {
          channels.push(type);
          listeners.push(listener);
        };
        list.removeEventListener = (_type, listener) => {
          const at = listeners.indexOf(listener);
          if (at >= 0) listeners.splice(at, 1);
        };
      } else {
        list.addListener = (listener) => {
          channels.push('addListener');
          listeners.push(listener);
        };
        list.removeListener = (listener) => {
          const at = listeners.indexOf(listener);
          if (at >= 0) listeners.splice(at, 1);
        };
      }
      return list;
    };
    return {
      factory,
      queries,
      channels,
      fire: (matches) => {
        for (const listener of [...listeners]) listener({ matches });
      },
      listenerCount: () => listeners.length,
    };
  }

  it('订阅的查询串就是桌面档常量，且与 CSS 的触发器档**互补无缝**（901 = 900 + 1）', () => {
    const fake = fakeMatchMedia(true);
    const stop = subscribeWideViewport(fake.factory, () => undefined);
    expect(fake.queries).toEqual([NAV_DRAWER_WIDE_QUERY]);
    expect(NAV_DRAWER_WIDE_QUERY).toBe('(min-width: 901px)');
    // 抽屉唯一有意义的视口区间 = 触发器显形的那一档；900 从 CSS **解析**出来，不手抄数字
    const narrow = mediaBlocks(SHELL_CSS).get(900) ?? '';
    expect(ruleBodies(narrow, 'navToggle').join('')).toMatch(/display:\s*grid/);
    expect(Number(/min-width:\s*(\d+)px/.exec(NAV_DRAWER_WIDE_QUERY)?.[1]), '两档之间留了缝或重叠').toBe(900 + 1);
    stop();
  });

  it('只有报「当前处于桌面档」（`matches=true`）才关抽屉；报 `false`（回到窄屏）不关', () => {
    const fake = fakeMatchMedia(true);
    let closed = 0;
    const stop = subscribeWideViewport(fake.factory, () => {
      closed += 1;
    });
    // 标准路径注册在 `change` 上，**不是 `resize`**：后者逐像素派发，会把 setState 打成风暴
    expect(fake.channels).toEqual(['change']);
    fake.fire(false);
    expect(closed, '回到窄屏不该关抽屉（窄屏正是它唯一的用武之地）').toBe(0);
    fake.fire(true);
    expect(closed).toBe(1);
    stop();
  });

  it('退订后不再回调（卸载不泄漏监听）', () => {
    const fake = fakeMatchMedia(true);
    let closed = 0;
    const stop = subscribeWideViewport(fake.factory, () => {
      closed += 1;
    });
    stop();
    expect(fake.listenerCount()).toBe(0);
    fake.fire(true);
    expect(closed).toBe(0);
  });

  it('旧 Safari 兜底：没有 `addEventListener` 时走 `addListener` / `removeListener`，行为与标准档一致', () => {
    const fake = fakeMatchMedia(false);
    let closed = 0;
    const stop = subscribeWideViewport(fake.factory, () => {
      closed += 1;
    });
    expect(fake.channels).toEqual(['addListener']);
    fake.fire(true);
    expect(closed).toBe(1);
    stop();
    expect(fake.listenerCount()).toBe(0);
    fake.fire(true);
    expect(closed, '退订后还在回调 = 泄漏').toBe(1);
  });

  it('环境给不出 `matchMedia`（`null` / `undefined` / 非函数）→ 返回空操作退订函数，**不抛错**', () => {
    // 媒体查询是增强不是生存前提：与壳内既有 `typeof window === 'undefined'` 守卫同口径，
    // 抛错会炸整页（本仓有过「整页卸载而控制台 0 错误」的事故，见记忆里的 rootLen=0 那一类）
    for (const factory of [null, undefined, {}]) {
      const stop = subscribeWideViewport(factory as never, () => undefined);
      expect(typeof stop).toBe('function');
      expect(() => stop()).not.toThrow();
    }
  });

  it('媒体查询对象两档监听能力都没有 → 静默不订阅（退化到改动前行为，不炸整页）', () => {
    const stop = subscribeWideViewport(() => ({ matches: false }), () => undefined);
    expect(typeof stop).toBe('function');
    expect(() => stop()).not.toThrow();
  });
});