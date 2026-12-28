/**
 * MRP 统一壳主体 —— 源自 S02 `src/App.tsx:261-462` 的 `AppShell`，**结构照搬、契约换成 MRP 的**。
 *
 * ## 与 S02 原件的分工（一句话）
 *
 * S02 的壳自己拥有一切（导航常量、会话栈、i18n、时区、Tour、玻璃表面）；
 * MRP 的壳**只拥有形态**：导航数据来自 `buildMrpNavItems()`，会话来自 `GET /api/v1/session`，
 * 许可三态来自 `shellStateOf()`，组织切换来自 `OrgContextView`，语言来自 `useLocale()`。
 * → 本组件的 props 与旧壳 `AppShellProps`（`packages/ui/src/components/AppShell.tsx:106-145`）
 *   **逐字段同构**（只去掉 `layout`，见下），装配层换壳不需要改任何取数逻辑。
 *
 * ## 为什么没有 `layout` prop（旧壳有 `'side' | 'top'`）
 *
 * 旧壳的 `layout` 是「顶栏胶囊 / 左侧栏」两档切换，`apps/preview` 传 `'side'`
 * （`apps/preview/test/sideWiring.test.ts` 钉住「漏传判红」）。本包**只有侧栏一档**：
 * 顶栏胶囊模式在 2026-12-10 被用户撤销（`11-顶栏导航IA规范.md` 顶部决策撤销声明），
 * 保留它只为「未改造批次回退」，而回退路径在旧壳里（代码与样式不删，docs/88 口径）。
 * → 新壳不提供 `layout`，**结构上不可能**漏传成顶栏；「MRP 默认侧栏」由类型保证，
 *   不再依赖装配层记得传一个字符串（那正是 sideWiring 机检在防的缺陷类）。
 *
 * ## 照搬的 S02 交互（逐条可核）
 *
 * ① Rail 可折叠：展开态显分组 + 条目，收起态只显图标条（`App.tsx:111-212`）；
 *    持久化 key 换成 `mrp-shell-rail-expanded` / `mrp-shell-rail-collapsed`（不与 S02 撞 key，
 *    循 MRP `mrp.theme` / `bhmrp.locale` 的前缀惯例）。**默认展开** —— MRP IA 基线是
 *    「264px 左侧栏常驻」（S02 默认收起，因为它的展开宽只有 208px）。
 * ② 组头可折叠 + **当前分组自动展开**（`App.tsx:127-131`）：导航到某项时若它所在组是收起的，
 *    自动展开，否则当前项在侧栏里不可见。
 * ③ ⌘K / Ctrl+K 全局搜索（`App.tsx:302-311` + `SearchDialog`）。
 * ④ 面包屑「分组 / 页面」（`App.tsx:360-364`）。
 * ⑤ `<RouteErrorBoundary resetKey>` 包内容区（`App.tsx:441-443`）：路由变化即复位。
 *
 * ## MRP 侧必须保留的能力（旧壳有、S02 没有 → 不能因为「照搬 S02」而丢）
 *
 * 许可三态徽标（决策 6：未知**不渲染「正常」**）、许可横幅 `LicenseBanner`、示例数据标记与
 * 清除入口（破坏性动作在许可态未知时禁用）、引导未完成入口、演示覆盖提示 `editionNotice`、
 * 运算上下文徽标、系统健康徽标（未知不渲染）、页脚本地部署说明。逐项见方案文档 §3.2 对照表。
 *
 * S02 原件是冻结只读定稿（`FREEZE-20261214.md`），本文件是仓内副本，改动不回写 S02。
 *
 * ## B4（2026-12-16 · key-portal 壳收敛）追加：三个**只增不改**的插槽 props
 *
 * 第 1/2 批落包时本壳是 **MRP 单线形状**：品牌字「MRP」、页脚「本地部署 · 数据保存在本机」、
 * 许可三态徽标、组织徽标、语言/主题两颗按钮、`AccountMenu(SessionInfo)` 全是硬编码。
 * key-portal 接入时**照搬这六处会同时说假话**（KPT 不是 MRP、是我方服务器部署、无组织概念、
 * 无许可三态、会话是 `PortalSession` 而非 `SessionInfo`），且壳的门禁项渲染成「非链接 `<span>`」
 * 与 KPT 的核心契约「职责分离置灰**仍可点**」直接冲突（调研 §3.2 早就点名要 `lockedStillNavigable`）。
 * → 按调研 §3.2 的 `ShellSlots` 设计开三个可选 props：`identity` / `slots` / `lockedStillNavigable`。
 * **全部缺省值逐项等于改动前的字面量**，MRP 线（27 屏已验收）不传这三个 props → 输出逐字不变，
 * 由 `test/mrpShellSlots.test.ts` 的「MRP 缺省渲染不变」+ 反向探针钉住，不是靠肉眼。
 * 完整裁定与壳缺口清单见 `30-output/plan/mrp-dual-edition/21-S02统一壳迁移方案.md` §B4（v1.3）。
 */
import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import {
  Badge,
  Button,
  IconButton,
  LicenseBanner,
  OrgContextBadge,
  StatusBadge,
  findActiveNavItem,
  shellStateOf,
  useLocale,
  valueOf,
  type NavItem,
  type OrgContextView,
  type RunContext,
  type ShellState,
} from '@mrp/ui';
import type { VerifyResult } from '@mrp/api-client';
import { AccountMenu } from './AccountMenu';
import { Icon } from './Icon';
import { RouteErrorBoundary } from './RouteErrorBoundary';
import { SearchDialog } from './SearchDialog';
import type { ShellSessionView } from './sessionView';
import {
  backgroundInertProps,
  canFocusTarget,
  lockPageScroll,
  resolveTabTrap,
  restoreFocus,
  type FocusableLike,
} from './drawerA11y';
import { fallbackGlyph, gateTagOf, gateTitleOf, groupIconOf, iconForNav, isNavGated, shellGroups, type ShellNavGroup, type ShellNavItem } from './navGroups';
import shell from './shell.module.css';
import './shell-tokens.css';

/*
 * B5（2026-12-16 · 缺口 ②）：`session` prop 的类型从 MRP 的 `SessionInfo` 解耦成中立的
 * `ShellSessionView`（定义与裁定理由见 `./sessionView.ts`；出口在 `./index.ts` 再导出，
 * 消费方只需认 `@mrp/ui-shell` 一个出口）。
 */

export interface MrpShellProps {
  readonly navItems: readonly ShellNavItem[];
  /**
   * 会话：MRP 传 `SessionInfo`，其余线传自己映射后的 `ShellSessionView`（缺口 ②）；
   * `null` = 会话未到达（**不是「壳内不持有会话语义」的占位**，那种情况请连 `slots.account` 一起接走）。
   */
  readonly session: ShellSessionView | null;
  /**
   * 组织上下文（决策 4）：外壳「组织」位置 = 会话派生的组织 + 切换下拉。
   * **不传 = 只渲染 `session.orgId` 徽标**（与旧壳同口径，KPT / 滚动线不受影响）。
   * 语义与闸门都在 `@mrp/ui` 的 `OrgContextView` 与服务端 `POST /api/v1/session/org` 一处，
   * 本壳只透传，**不在界面层自算权限**。
   */
  readonly orgContext?: OrgContextView | null;
  /** 许可状态（决策 6 三态）：`null` = **未知**，不当正常；归一在 `shellStateOf` 一处完成 */
  readonly verify: VerifyResult | ShellState<VerifyResult> | null;
  /**
   * 当前路径（面包屑 / 当前态 / 错误边界复位键的来源）。
   * 不传时回落到导航项自带的 `current` 标记（装配层 `buildMrpNavItems` 已按真实路径算好），
   * **本壳不再写第二套前缀匹配**（docs/63 的双高亮事故口径）。
   */
  readonly currentPath?: string;
  /**
   * 非主导航路由（如 AUTH 四屏下钻页）的面包屑静态标题映射（docs/95 增量 · 可选，向后兼容）。
   * 仅在未命中任何导航项时按精确 `path` 查表；**不传 = 保持改动前行为**（显示真实路径，不编造分组）。
   */
  readonly routeTitles?: Readonly<Record<string, string>>;
  readonly runContext?: RunContext | ShellState<RunContext> | null;
  readonly health?: 'ok' | 'degraded' | 'down' | ShellState<'ok' | 'degraded' | 'down'> | null;
  /** 阶段一（数据就绪）未完成 → 常驻引导入口 */
  readonly setupIncomplete?: boolean;
  /** 示例数据未清除 → 常驻示例标记与清除入口 */
  readonly sampleDataLoaded?: boolean;
  readonly theme?: 'light' | 'dark';
  /**
   * Rail 初值覆盖（doc 71）：**缺省 = 收起（56px 图标 rail）**，即用户 2026-12-23 裁决的形态。
   * 传 `true` 只用于「必须看到展开态 DOM」的既有测试与非浏览器宿主，
   * **生产装配层不得传**（`apps/preview/test/railNarrowWiring.test.ts` 机检这条，防止裁决被静默回退）。
   * localStorage 有记录时仍以记录为准（用户的手动选择优先于代码缺省）。
   */
  readonly defaultRailExpanded?: boolean;
  /**
   * 顶栏「时区」位（doc 68 · Agent 页 S02 对齐批：S02 顶栏有语言/时区/主题/账号，MRP 侧此前只有语言+主题）。
   * 三态与 `slots` 同口径：**不传（undefined）= 完全不渲染**（业务屏输出逐字不变），
   * 传字符串 = 渲染只读徽标（值由装配层从会话/组织取，壳不自己判定）。
   */
  readonly timezoneLabel?: string | null;
  /** 时区位点击落点（如「语言与区域」屏）；不传则渲染成**只读徽标而非哑按钮**（docs/80「可选 prop → 静默哑按钮」缺陷类） */
  readonly onOpenLocale?: () => void;
  /** 演示覆盖提示（docs/60 `?demoEdition=`）：界面上必须写明，不伪装成真实许可 */
  readonly editionNotice?: string | null;
  readonly onNavigate?: (to: string) => void;
  readonly onToggleTheme?: () => void;
  readonly onLogout?: () => void;
  readonly onOpenLicense?: () => void;
  readonly onOpenSetup?: () => void;
  readonly onPurgeSample?: () => void;
  readonly onRequestTransfer?: () => void;
  /** 身份位（品牌 / 落点 / Rail 无障碍名 / 页脚）；不传 = MRP 缺省值，输出逐字不变 */
  readonly identity?: MrpShellIdentity;
  /** 顶栏右侧与全局横幅插槽；不传 = 保持改动前行为，传 `null` = 该位不渲染 */
  readonly slots?: MrpShellSlots;
  /**
   * 门禁项「置灰但**仍可点**」（B4 · KPT 职责分离契约，调研 §3.2 的 `lockedStillNavigable`）。
   *
   * 缺省 `false` = 改动前行为：门禁项是**非链接的 `<span>`**（`aria-disabled`、无 `href`、不触发导航），
   * 语义是「版本门禁 → 这个版本就是不能用」。MRP 的企业版两屏走这一档，`mrpShell.test.ts` 钉住「没有 href」。
   *
   * `true` = KPT 的口径：入口照常列出、置灰、带标签，但**仍是 `<a href>`、点得进去**，
   * 由屏内说明职责分离（IA 规范 §2.3「无权限不隐藏入口」的加强版：连「点不动」都不给）。
   * 此时**不加 `aria-disabled`** —— 它确实是可用的链接，加了就是骗读屏用户；
   * 也不套「仅 X 可用 / 当前版本不可用」这类 title（KPT 缺的是能力位，不是版本）。
   *
   * **title 措辞不按这个开关分档，按门禁种类分档**（必须修 #2 · 评审 02 §1）：能力门禁项在
   * **两档**都不借版本话术（缺省档说「需申请 <capability> 权限」而不是「仅 需 issue 可用」），
   * 版本门禁的话术逐字未改。四格表与理由在 `navGroups.ts` 的 `gateTitleOf()` 头注。
   */
  readonly lockedStillNavigable?: boolean;
  readonly children: ReactNode;
}

/**
 * 壳的「身份」位（B4 · 2026-12-16 追加，**只增不改**）。
 *
 * ## 为什么必须开这一组（不是可选美化）
 *
 * 本壳最初只服务 MRP 线，品牌字 / 品牌说明 / Rail 无障碍名 / 品牌落点 / 页脚五处是**硬编码字面量**。
 * key-portal（厂商侧 key 发放门户）接入时，照搬这五处会**同时说三句假话**：
 *  ① 品牌显示「MRP / BHMRP 制造资源计划」—— KPT 不是 MRP；
 *  ② 品牌点击落 `/runs` —— KPT 无此路由（只会靠 `*` 兜底弹回，属「按钮看着能用其实是错的」）；
 *  ③ 页脚「本地部署 · 数据保存在本机，可随时导出与备份」—— KPT 是**我方服务器部署**，语义相反。
 * 调研方案 §3.2 早就把 `brand` / `footer` 列为插槽（「三线现有三条**语义不同**，不可统一」），
 * 第 1 批落包时未开 → 本批补开。
 *
 * ## 缺省值 = 改动前的字面量（逐字一致）
 *
 * 全部字段可选，缺省逐项等于 `DEFAULT_IDENTITY`，而 `DEFAULT_IDENTITY` 就是改动前写死在
 * JSX 里的那几串。**MRP 线不传 `identity` → 渲染输出与改动前逐字相同**
 * （由 `test/mrpShellSlots.test.ts` 的「MRP 缺省渲染不变」用例钉住，不是靠肉眼）。
 */
export interface MrpShellIdentity {
  /** 收起态品牌格里的字（36×36 的格子，只能放短字）；缺省 `'MRP'` */
  readonly brand?: string;
  /** 品牌格的 `title` / 无障碍名；缺省 `'BHMRP 运算工作台'` */
  readonly brandTitle?: string;
  /** 展开态品牌说明第一行（粗体）；缺省 `'BHMRP'`。**与 `brand` 分开**：MRP 收起态显「MRP」、展开态显「BHMRP」，合并会改 MRP 输出 */
  readonly brandMark?: string;
  /** 展开态品牌说明第二行；缺省 `'制造资源计划'` */
  readonly brandNote?: string;
  /** Rail 的 `aria-label`（读屏念出来的名字）；缺省 `'MRP 主菜单'` */
  readonly railLabel?: string;
  /** 点品牌回哪条路由；缺省 `'/runs'`（MRP 运算工作台） */
  readonly homePath?: string;
  /** 页脚；缺省为 MRP 的本地部署说明。**各线语义不同，不可统一** */
  readonly footer?: ReactNode;
}

/**
 * 壳的「顶栏右侧 / 全局横幅」插槽（B4 · 2026-12-16 追加，**只增不改**）。
 *
 * 三态语义统一（消费点一律 `=== undefined` 判定，与壳内既有的 `onToggleTheme === undefined` 同口径）：
 *  - `undefined`（不传）= **保持改动前行为**（MRP 线就是这样，输出逐字不变）；
 *  - `null` = **该位不渲染任何东西**（KPT 无组织概念 / 无许可三态 → 不能摆一个空组织或「许可状态未知」）；
 *  - 节点 = 渲染调用方给的节点。
 *
 * 为什么是插槽而不是布尔开关：调研 §3.2 的 `ShellSlots` 设计就是「壳只渲染，不判定」，
 * 布尔开关会把「KPT 没有组织」这种线别事实写成壳里的 if。
 */
export interface MrpShellSlots {
  /** 账号区；缺省 = `AccountMenu(session)`。KPT 传自己的「账号 / 角色 / 能力 N 项 / 登出」三徽标簇 */
  readonly account?: ReactNode | null;
  /** 许可徽标 + `LicenseBanner`；缺省 = 三态徽标（未知显「许可状态未知」，**不显「正常」**）。`null` = 两者都不渲染 */
  readonly license?: ReactNode | null;
  /** 组织位（`OrgContextBadge`）；缺省 = 渲染组织徽标。`null` = 不渲染（**无组织不伪造**，B4 验收口径 5） */
  readonly org?: ReactNode | null;
  /** 语言循环 + 主题切换两颗图标按钮；缺省 = 渲染。`null` = 不渲染（KPT 无 i18n / 无主题态，留着就是 docs/80 的哑控件与哑按钮） */
  readonly preferences?: ReactNode | null;
}

/** 缺省身份 = 改动前写死在 JSX 里的字面量（逐项一致，有测试钉住） */
const DEFAULT_IDENTITY: Required<Omit<MrpShellIdentity, 'footer'>> & { readonly footer: ReactNode } = {
  brand: 'MRP',
  brandTitle: 'BHMRP 运算工作台',
  brandMark: 'BHMRP',
  brandNote: '制造资源计划',
  railLabel: 'MRP 主菜单',
  homePath: '/runs',
  // 批16（doc 108 · 批11 漏网收口）：页脚「本地部署」说明按用户裁决删除——缺省空串，footer 插槽对空值不渲染容器
  footer: '',
};

/** Rail 展开态 / 分组收起态的持久化 key（S02 用 `s02-*`，这里换 MRP 前缀避免撞 key） */
const RAIL_FLYOUT_ID = 'mrp-shell-rail-flyout';
const RAIL_EXPANDED_KEY = 'mrp-shell-rail-expanded';
const RAIL_COLLAPSED_KEY = 'mrp-shell-rail-collapsed';

/**
 * 窄屏导航抽屉的 DOM id（B5 · 缺口 ⑥）：顶栏触发器用 `aria-controls` 指向它。
 * 只在抽屉开着时才挂这个 id（关着时整棵不渲染），故触发器的 `aria-controls` 也只在开着时给 ——
 * 指着一个不存在的 id 就是骗读屏用户。
 */
const NAV_DRAWER_ID = 'mrp-shell-nav-drawer';

/**
 * 窄屏抽屉的「桌面档」媒体查询（必须修 #1 · 评审 `02-壳三批独立评审.md` §1，2026-12-16）。
 *
 * 与 `shell.module.css` 的 `@media (max-width: 900px)`（触发器显形 / rail 藏起来的那一档）**互补**：
 * 900 与 901 之间没有缝也没有重叠 → 「抽屉有意义」与「触发器可见」是同一个视口区间。
 * 数字对齐有断言钉住（`shellNarrowNav.test.ts` 的「查询串与 CSS 档位互补」那例），不靠肉眼。
 */
export const NAV_DRAWER_WIDE_QUERY = '(min-width: 901px)';

/**
 * 媒体查询监听的**最小依赖面** —— 不直接用 `MediaQueryList` 类型，两条理由：
 *  ① vitest 是 `environment: 'node'`（无 jsdom / 无 `window`），自造对象就能直测订阅与退订行为
 *    （评审 §5.3：抽屉开合是壳内 state，从测试外部打不开 → 状态机必须能在 node 环境单独验）；
 *  ② 旧 Safari（<14）的 `MediaQueryList` **没有** `addEventListener`，只有 `addListener` /
 *    `removeListener`（评审 §5.4 点名本仓壳包零 `matchMedia` 先例、兼容性未验证）→ 两档都声明成可选，
 *    由 `subscribeWideViewport()` 在运行时分辨，**不写死任何一档**。
 */
export interface MediaQueryListLike {
  readonly matches: boolean;
  addEventListener?: (type: 'change', listener: (event: { matches: boolean }) => void) => void;
  removeEventListener?: (type: 'change', listener: (event: { matches: boolean }) => void) => void;
  /** 旧 Safari 兜底档（标准档存在时**不会**走到这里） */
  addListener?: (listener: (event: { matches: boolean }) => void) => void;
  removeListener?: (listener: (event: { matches: boolean }) => void) => void;
}

/**
 * 订阅「视口跨过桌面档」这一件事，返回退订函数。**纯订阅逻辑，不碰 React** → 可直测。
 *
 * ## 为什么必须订阅它（必须修 #1 的根因）
 *
 * 抽屉只在 ≤900px 有意义，但「开着抽屉把窗口拉宽到 >900px」这条路上**没有任何一方去关它**：
 * 压暗层 `position: fixed; inset: 0; z-index: 60` 会盖住整个桌面布局，rail 与抽屉**两套**
 * `renderGroupNav()` 产物同时留在 DOM 与无障碍树里（两套 `aria-current="page"`），
 * 而关闭时的焦点归还目标是已变 `display: none` 的触发器 → `.focus()` 是 no-op，焦点掉回 `<body>`。
 *
 * ## 为什么不是 CSS 一行（修法 A 被否的理由，登记在 doc 21 §B6）
 *
 * `@media (min-width: 901px) { .drawerScrim { display: none } }` 只藏像素：`navOpen` 仍为真 →
 * 抽屉整棵还在无障碍树里（判据「`aria-current` 全 DOM 唯一」不成立），焦点归还仍落在隐藏元素上。
 * 只有把**状态**收回去，三条验收判据才同时成立；且「抽屉显隐」从此只有一个真相来源（`navOpen`），
 * 不会出现「CSS 说隐、JS 说开」的两套口径。
 *
 * @param matchMedia `window.matchMedia` 的**注入点**（用箭头函数包一层，保住 `this`  receiver）；
 *   传 `null` / 非函数 = 环境不支持 → 返回空操作退订函数，**不抛错**（与壳内既有
 *   `typeof window === 'undefined'` 守卫同口径：媒体查询是增强，不是壳的生存前提）。
 * @param onWide 事件报「当前处于桌面档」（`matches === true`）时回调（壳里就是 `() => setNavOpen(false)`）。
 *   报 `false`（回到窄屏）**不**回调 —— 抽屉本来就该在窄屏能用。按规范 `change` 只在状态真变化时派发，
 *   故不存在「宽→宽」的重复派发；即便宿主重复派发，`setNavOpen(false)` 是同值 setState，React 直接 bail out。
 */
export function subscribeWideViewport(
  matchMedia: ((query: string) => MediaQueryListLike) | null | undefined,
  onWide: () => void,
): () => void {
  if (typeof matchMedia !== 'function') return () => undefined;
  const list = matchMedia(NAV_DRAWER_WIDE_QUERY);
  const onChange = (event: { matches: boolean }): void => {
    if (event.matches) onWide();
  };
  if (typeof list.addEventListener === 'function') {
    list.addEventListener('change', onChange);
    return () => {
      if (typeof list.removeEventListener === 'function') list.removeEventListener('change', onChange);
    };
  }
  // 旧 Safari：<14 的 `MediaQueryList` 只有 `addListener` / `removeListener`
  if (typeof list.addListener === 'function') {
    list.addListener(onChange);
    return () => {
      if (typeof list.removeListener === 'function') list.removeListener(onChange);
    };
  }
  // 两档都没有 = 环境给不出监听能力 → 静默不订阅（退化到改动前行为，不抛错炸整页）
  return () => undefined;
}

/**
 * Rail 初值（doc 71 · 用户裁决二「菜单栏太宽 → 默认收起 56px 图标 rail，S02 同形」）：
 *  - localStorage 有记录 ⇒ **以用户的手动选择为准**（展开切换保留，跨会话记忆）；
 *  - 没记录 / localStorage 不可用 / SSR ⇒ 回落 `defaultExpanded`（**缺省 false = 收起**）。
 * 改造前这里的缺省是 `true`（264px 常驻），那是 2026-12-10 的旧基线，已被本轮裁决覆盖。
 */
function readRailExpanded(defaultExpanded: boolean): boolean {
  if (typeof window === 'undefined') return defaultExpanded;
  try {
    const raw = window.localStorage.getItem(RAIL_EXPANDED_KEY);
    if (raw === '1') return true;
    if (raw === '0') return false;
    return defaultExpanded;
  } catch {
    // 隐私模式 / 配额异常都不能改变形态判定，更不能抛错炸整页
    return defaultExpanded;
  }
}

function readCollapsedGroups(): Record<string, boolean> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(RAIL_COLLAPSED_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

export function MrpShell({
  navItems,
  session,
  orgContext = null,
  verify,
  currentPath,
  routeTitles,
  runContext = null,
  health = null,
  setupIncomplete = false,
  sampleDataLoaded = false,
  theme = 'light',
  editionNotice = null,
  defaultRailExpanded = false,
  timezoneLabel = null,
  onOpenLocale,
  onNavigate,
  onToggleTheme,
  onLogout,
  onOpenLicense,
  onOpenSetup,
  onPurgeSample,
  onRequestTransfer,
  identity,
  slots = {},
  lockedStillNavigable = false,
  children,
}: MrpShellProps) {
  const path = currentPath ?? navItems.find((item) => item.current)?.to ?? '';
  /*
   * 身份位逐字段回落缺省（**不用对象展开**：`{...DEFAULT, ...identity}` 在调用方显式传
   * `undefined` 时会把缺省值冲掉，而 `exactOptionalPropertyTypes: false` 允许这种写法）。
   */
  const brand = identity?.brand ?? DEFAULT_IDENTITY.brand;
  const brandTitle = identity?.brandTitle ?? DEFAULT_IDENTITY.brandTitle;
  const brandMark = identity?.brandMark ?? DEFAULT_IDENTITY.brandMark;
  const brandNote = identity?.brandNote ?? DEFAULT_IDENTITY.brandNote;
  const railLabel = identity?.railLabel ?? DEFAULT_IDENTITY.railLabel;
  const homePath = identity?.homePath ?? DEFAULT_IDENTITY.homePath;
  const footer = identity?.footer ?? DEFAULT_IDENTITY.footer;
  // 当前态唯一胜出：规则本体在 `@mrp/ui` 的 navMatch.ts，本壳只消费结果
  const active = findActiveNavItem(navItems, path);
  const groups = useMemo(() => shellGroups(navItems), [navItems]);

  // docs/89 决策 6：三态归一在**一处**完成（消费点不再各写 `??`）
  const license = shellStateOf(verify);
  const run = shellStateOf(runContext);
  const healthState = shellStateOf(health);

  const { locale, setLocale, options: localeOptions } = useLocale();
  const [searchOpen, setSearchOpen] = useState(false);
  const [expanded, setExpanded] = useState(() => readRailExpanded(defaultRailExpanded));
  /**
   * 收起态的**分组 flyout**（doc 71）：rail 只剩分组图标，完整标签（PRD 05 原词）与组内条目
   * 由这块浮层承载。值 = 打开的分组标题；`null` = 关闭。
   * 同一份条目渲染函数 `renderGroupedItem` 供展开态 / flyout / 窄屏抽屉三处复用（不做第二套导航）。
   */
  const [flyoutGroup, setFlyoutGroup] = useState<string | null>(null);
  const flyoutRef = useRef<HTMLDivElement | null>(null);
  const groupOpenerRef = useRef<Record<string, HTMLElement | null>>({});
  const [collapsed, setCollapsed] = useState(readCollapsedGroups);
  /*
   * B5（2026-12-16 · 缺口 ⑥）：窄屏导航抽屉的开合态。
   *
   * **为什么需要它**：`shell.module.css` 的 ≤900px 档把 `.rail` 整条 `display: none`，
   * 而顶栏没有替代导航 → 窄屏下 26 条 MRP 路由 / 6 条 KPT 路由**全部只能手敲 URL**，
   * 这正是 `11-顶栏导航IA规范.md` §1.2 批评过的「入口静默消失」缺陷类，且 KPT 改造前
   * 是有「菜单」按钮 + 抽屉的（B4 换壳时随内联壳一起消失 = 能力回退，doc 21 v1.3 §B4.6 ⑥）。
   *
   * **缺省关**：关着时抽屉**整棵不渲染**（不是 `hidden` 藏起来）—— 否则同一批导航项会在 DOM 里
   * 出现两份，`aria-current="page"` 也就有了两份（`mrpShell.test.ts` 的「当前态唯一」用例判红），
   * 读屏用户还会听到两套重复菜单。
   */
  const [navOpen, setNavOpen] = useState(false);
  /** 抽屉开合的两端：打开时焦点进抽屉，关闭时还给触发器（键盘用户不丢失位置） */
  const navToggleRef = useRef<HTMLButtonElement>(null);
  const drawerRef = useRef<HTMLDivElement>(null);
  /** 打开抽屉前的焦点元素：触发器不可见/不存在时的安全降级归还目标 */
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(RAIL_EXPANDED_KEY, expanded ? '1' : '0');
    } catch {
      /* 隐私模式等写不进去：不影响本次会话的展开态，不抛错 */
    }
  }, [expanded]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(RAIL_COLLAPSED_KEY, JSON.stringify(collapsed));
    } catch {
      /* 同上 */
    }
  }, [collapsed]);

  // ⌘K / Ctrl+K 打开全局搜索（S02 `App.tsx:302-311` 同款）
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onKeydown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKeydown);
    return () => window.removeEventListener('keydown', onKeydown);
  }, []);

  /*
   * B5 · 窄屏抽屉的四条收尾规则（缺一条就是「开了关不上 / 关上了焦点还在里面」）：
   *  ① `Esc` 关闭 —— 弹层的既有口径（`AccountMenu` 的菜单、`SearchDialog` 都是 Esc 收起）；
   *  ② 路由变化即关闭 —— 抽屉是**导航**手段，点完某项就该让位给内容（点当前项时 `path` 不变，
   *     由 `onItemActivate` 里那次 `setNavOpen(false)` 兜住，两处缺一不可）；
   *  ③ **视口跨过桌面档即关闭**（必须修 #1 · 评审 02 §1 追加，B5 漏掉的第四条）—— 详见下面那个 effect；
   *  ④ 焦点随开合走：打开时移进抽屉的关闭按钮（否则键盘用户停在触发器上，不知道菜单开了），
   *     关闭时还给触发器（抽屉整棵移除后焦点会掉回 `<body>`，键盘用户得从文档头重新 Tab）。
   */
  useEffect(() => {
    if (!navOpen) return undefined;
    const onKeydown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setNavOpen(false);
      // item 27 · 评审建议 ⑥：抽屉是 role="dialog" aria-modal="true" → Tab / Shift+Tab 必须被
      // 约束在抽屉内首尾环回（不能逃到背景）。判定本体是纯 helper `resolveTabTrap`（node 可测），
      // 这里只把 DOM 参考注入并阻止默认 Tab 行为。
      if (event.key === 'Tab') {
        const active = typeof document === 'undefined' ? null : (document.activeElement as FocusableLike | null);
        const result = resolveTabTrap(drawerRef.current, active, event.shiftKey);
        if (!result.handled) return;
        event.preventDefault();
        result.target?.focus?.();
      }
    };
    window.addEventListener('keydown', onKeydown);
    return () => window.removeEventListener('keydown', onKeydown);
  }, [navOpen]);

  useEffect(() => {
    setNavOpen(false);
  }, [path]);

  /*
   * 必须修 #1（评审 02 §1）：**视口跨过桌面档就收起抽屉** —— B5 落缺口 ⑥ 时漏掉的第四条收尾路。
   *
   * 监听面抽成本文件导出的 `subscribeWideViewport()`（含旧 Safari `addListener` 兜底），
   * 这里只做两件壳内的事：把 `window.matchMedia` 注进去（箭头包一层保住 receiver）、
   * 把回调接到 `setNavOpen(false)`。effect 依赖为空 → 整个生命周期只订阅一次，卸载时退订。
   *
   * 为什么不用 CSS 藏（修法 A）而必须动状态：见 `subscribeWideViewport()` 头注与 doc 21 §B6。
   */
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    return subscribeWideViewport((query) => window.matchMedia(query), () => setNavOpen(false));
  }, []);

  const prevNavOpen = useRef(false);
  useEffect(() => {
    if (navOpen) {
      // 记住打开前的焦点，供触发器被隐藏/移除时降级归还（见下方 else 分支）
      if (!prevNavOpen.current && typeof document !== 'undefined') {
        const active = document.activeElement;
        openerRef.current =
          active && typeof (active as HTMLElement).focus === 'function' ? (active as HTMLElement) : null;
      }
      drawerRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    } else if (prevNavOpen.current) {
      // 关抽屉时把焦点还给触发器：抽屉整棵从 DOM 移除后焦点会掉回 `<body>`，
      // 键盘用户得从文档头重新 Tab。只在「刚才还开着」时还，挂载那次不抢焦点。
      // 若触发器不可见/不存在（例如跨断点后触发器已 `display:none`），安全降级到打开前的焦点，
      // 不把焦点硬塞进隐藏元素；两者都不可用时 `restoreFocus` 静默放弃。
      if (canFocusTarget(navToggleRef.current)) {
        navToggleRef.current?.focus();
      } else {
        restoreFocus(null, openerRef.current);
      }
    }
    prevNavOpen.current = navOpen;
  }, [navOpen]);

  /*
   * item 27 · 评审建议 ⑥：抽屉打开时锁定背景滚动，关闭/卸载恢复。
   * `lockPageScroll` 同时保存并恢复 `documentElement` 与 `body` 的 overflow；
   * node/SSR 环境没有 `document` 时安全跳过（与壳内既有 `typeof window === 'undefined'` 守卫同口径）。
   */
  useEffect(() => {
    if (!navOpen) return undefined;
    if (typeof document === 'undefined') return undefined;
    return lockPageScroll(document);
  }, [navOpen]);

  /*
   * 当前分组自动展开（S02 `App.tsx:127-131`）：导航到某项时，若它所在的组是收起的，
   * 就地展开 —— 否则「当前项」在侧栏里根本看不见，折叠功能变成藏东西。
   * 用函数式 setState 且只在真需要时改引用，避免每次路由变化都触发一次无谓重渲染。
   */
  const activeGroupLabel = active?.group ?? '';
  useEffect(() => {
    setCollapsed((prev) => (prev[activeGroupLabel] ? { ...prev, [activeGroupLabel]: false } : prev));
  }, [activeGroupLabel]);

  /* ── 收起态分组 flyout（doc 71）：标准 disclosure 模式，键盘与鼠标走同一条路径 ── */
  const closeFlyout = (): void => {
    const label = flyoutGroup;
    setFlyoutGroup(null);
    // 焦点还给触发按钮：flyout 整棵移出 DOM 后焦点会掉回 `<body>`，键盘用户得从文档头重新 Tab
    if (label !== null) restoreFocus(null, groupOpenerRef.current[label] ?? null);
  };

  useEffect(() => {
    // rail 展开后 flyout 失去意义（完整标签已在 rail 里）⇒ 关掉，不留两层同内容
    if (expanded && flyoutGroup !== null) setFlyoutGroup(null);
  }, [expanded, flyoutGroup]);

  useEffect(() => {
    if (flyoutGroup === null || typeof document === 'undefined') return undefined;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeFlyout();
    };
    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null;
      if (target === null) return;
      if (flyoutRef.current?.contains(target)) return;
      if (Object.values(groupOpenerRef.current).some((node) => node !== null && node.contains(target))) return;
      closeFlyout();
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointerDown);
    };
  });

  /** 跳转：有 `onNavigate` 走装配层（SPA 路由），没有才退化成整页跳转（与旧壳 `onModuleClick` 同口径） */
  const go = (to: string): void => {
    if (onNavigate) onNavigate(to);
    else window.location.assign(to);
  };

  /**
   * 条目点击：传了 `onNavigate` 就拦掉默认跳转（保持 SPA 路由与历史栈一致）。
   * B5 追加 `setNavOpen(false)`：窄屏抽屉里点完一项就收起（点**当前项**时 `path` 不变，
   * 单靠 `[path]` 那条 effect 收不起来）。抽屉关着时这是一次同值 setState，React 直接 bail out。
   */
  const onItemActivate = (to: string) => (event: MouseEvent<HTMLAnchorElement>): void => {
    if (!onNavigate) return;
    event.preventDefault();
    // flyout 先收（无 DOM 副作用），再走抽屉关闭 + 跳转 —— 「关闭四条路」机检钉的是
    // `setNavOpen(false)` 紧邻 `go(to)` 这条接线形状，别在中间插别的语句
    setFlyoutGroup(null);
    setNavOpen(false);
    go(to);
  };

  /** 语言循环切换（MRP 三语：简/繁/英）。S02 是中英二元 toggle，这里是**循环**，口径见方案文档 §3.3 */
  const cycleLocale = (): void => {
    const codes = localeOptions.map((option) => option.value);
    if (codes.length < 2) return;
    const next = codes[(codes.indexOf(locale) + 1) % codes.length];
    if (next) setLocale(next);
  };
  const localeLabel = localeOptions.find((option) => option.value === locale)?.label ?? locale;

  /* ── 条目渲染 ── */

  /**
   * 展开态条目：门禁项是**非链接的置灰块**（带版本标签、`aria-disabled`、不触发导航），
   * 其余是可点链接（带 `href`，中键/右键新开页仍可用）。
   * 口径与旧壳 `LegacySideShell.renderNavItem` 一致（docs/58「入口不隐式消失」+ docs/89 C-5 统一字段）。
   */
  /**
   * 门禁项的 title。措辞规则**整份在 `navGroups.ts` 的 `gateTitleOf()`**（四格表 + 为什么那样分档
   * 都写在那里的头注），本壳只负责把「哪一档」传进去。
   *
   * 必须修 #2（评审 02 §1）修的就是这里：改动前本函数**两档共用一套版本门禁模板**，
   * 「能力门禁 + 缺省档」会产出 `仅 需 issue 可用`（语法破裂）与 `当前版本不可用`（假话）。
   * 现在按**门禁种类**分档：版本门禁的话术逐字未改，能力门禁在两档都不借版本话术。
   */
  const lockedTitle = (item: NavItem): string => gateTitleOf(item, lockedStillNavigable);

  const renderGroupedItem = (item: NavItem): ReactNode => {
    // B5：判定换成**两种门禁的并集**（版本门禁 + 中立能力门禁 `gated`，缺口 ③）。
    // MRP / 滚动线的导航项从不挂 `gated` → 对本函数恒等于改动前的 `isNavLocked`。
    const locked = isNavGated(item);
    /** 置灰但仍可点（KPT 职责分离契约）：缺省 false → 保持「非链接 span」的改动前行为 */
    const grayNavigable = locked && lockedStillNavigable;
    const tag = gateTagOf(item);
    const icon = iconForNav(item);
    const glyph = (
      <>
        {icon ? (
          <Icon name={icon} size={17} />
        ) : (
          // 没配图标时回落首字（`11-顶栏导航IA规范.md` §3 的既有口径），不猜图标、不用占位图
          <span className={shell.railGlyph} aria-hidden="true">
            {fallbackGlyph(item)}
          </span>
        )}
        <span>{item.label}</span>
        {locked && tag ? <em className={shell.railItemDisabledTag}>{tag}</em> : null}
      </>
    );
    const title = locked ? lockedTitle(item) : item.label;
    if (locked && !lockedStillNavigable) {
      return (
        <span
          key={item.key}
          className={`${shell.railItem} ${shell.railItemDisabled}`}
          aria-disabled="true"
          title={title}
        >
          {glyph}
        </span>
      );
    }
    return (
      <a
        key={item.key}
        className={`${shell.railItem} ${
          grayNavigable ? shell.railItemLocked : item.current ? shell.railItemActive : ''
        }`}
        href={item.to}
        title={title}
        aria-current={item.current ? 'page' : undefined}
        onClick={onItemActivate(item.to)}
      >
        {glyph}
      </a>
    );
  };

  /** 收起态条目：只显图标（缺图标回落首字），语义靠 `title` + `aria-label` 保住 */
  const renderIconItem = (item: NavItem): ReactNode => {
    const locked = isNavGated(item);
    const grayNavigable = locked && lockedStillNavigable;
    const icon = iconForNav(item);
    const title = locked ? lockedTitle(item) : item.label;
    const glyph = icon ? <Icon name={icon} /> : <span aria-hidden="true">{fallbackGlyph(item)}</span>;
    if (locked && !lockedStillNavigable) {
      return (
        <span
          key={item.key}
          className={`${shell.railBtn} ${shell.railBtnDisabled}`}
          aria-disabled="true"
          title={title}
          aria-label={title}
        >
          {glyph}
        </span>
      );
    }
    return (
      <a
        key={item.key}
        className={`${shell.railBtn} ${
          grayNavigable ? shell.railBtnLocked : item.current ? shell.railBtnActive : ''
        }`}
        href={item.to}
        title={title}
        aria-label={title}
        aria-current={item.current ? 'page' : undefined}
        onClick={onItemActivate(item.to)}
      >
        {glyph}
      </a>
    );
  };

  /**
   * 收起态的分组图标按钮（doc 71）：图标按 **PRD 05 章节号**取稳定键（`groupIconOf`），
   * `title` / `aria-label` 带**完整分组标签**（PRD 原词）⇒ hover 有 tooltip、读屏有声名；
   * 当前项所在分组额外带激活态并在标签里写「当前：X」，于是 56px 档里当前页仍可辨。
   */
  const renderGroupButton = (group: ShellNavGroup): ReactNode => {
    const label = group.label;
    const open = flyoutGroup === label;
    const isCurrentGroup = active !== null && active.group === label;
    const icon = groupIconOf(label, group.items);
    const tip = isCurrentGroup && active !== null ? `${label} · 当前：${active.label}` : label;
    return (
      <button
        key={`group:${label}`}
        type="button"
        ref={(node) => {
          groupOpenerRef.current[label] = node;
        }}
        className={`${shell.railGroupBtn} ${isCurrentGroup ? shell.railGroupBtnActive : ''}`}
        data-testid="rail-group-btn"
        data-group-label={label}
        title={tip}
        aria-label={tip}
        aria-expanded={open}
        aria-controls={open ? RAIL_FLYOUT_ID : undefined}
        onClick={() => (open ? closeFlyout() : setFlyoutGroup(label))}
      >
        {icon ? (
          <Icon name={icon} size={18} />
        ) : (
          // 章节号与组内图标都取不到时回落分组首字，不留空白格子
          <span aria-hidden="true">{label.slice(0, 1) || '?'}</span>
        )}
      </button>
    );
  };

  /**
   * 分组导航体（B5 从 rail 的 JSX 里**原样抽出**，rail 展开态与窄屏抽屉**共用一份**）。
   *
   * 为什么必须共用而不是抽屉里再写一遍：两份实现必然漂移（组头折叠态、当前分组自动展开、
   * 门禁标签、`aria-current` 唯一性都是「同一件事」），而漂移的表现是「窄屏里点不动 / 高亮错」。
   * 抽出是**移动代码不是改写代码**：元素、key、类名、回调逐字未动 → rail 的输出与改动前相同。
   *
   * 抽屉**恒定走展开形态**（不看 `expanded`）：窄屏下 rail 整条被藏，用户没有别的办法把它展开，
   * 抽屉若跟着 `expanded=false` 就只剩一列图标 = 回到「看不懂的窄屏」。
   * 分组折叠态（`collapsed`）仍共用，且当前分组由既有 effect 强制展开。
   */
  /**
   * 分组导航体（B5 抽出 + doc 71 双档化）：**全壳唯一的 `groups.map`**。
   *  - 展开态 / 窄屏抽屉：既有分组体（组头可折叠 + 条目），逐字未动；
   *  - 收起态（56px 图标 rail）：每组一个图标按钮（`renderGroupButton`），完整标签进
   *    `title` / `aria-label`，组内条目由分组 flyout 承载 —— 不在这里内联第二份条目渲染。
   * 「导航体只有一份实现」由 `shellNarrowNav.test.ts` 的导航体计数机检钉住（注释里不写那个字面量，免得计数被自己污染）。
   */
  const renderGroupNav = (): ReactNode =>
    groups.map((group) => {
      if (!expanded) {
        return group.label ? renderGroupButton(group) : group.items.map(renderIconItem);
      }
      const isCollapsed = collapsed[group.label] === true;
      return (
        <div className={shell.railGroup} key={group.label || 'ungrouped'}>
          {group.label ? (
            <button
              type="button"
              className={shell.railGroupHeader}
              aria-expanded={!isCollapsed}
              title={isCollapsed ? '展开分组' : '收起分组'}
              onClick={() =>
                setCollapsed((prev) => ({ ...prev, [group.label]: !prev[group.label] }))
              }
            >
              {/* 分组标题逐字取 PRD 05 章原词，不在壳层美化或缩写 */}
              <span className={shell.railGroupLabel}>{group.label}</span>
              <span
                className={`${shell.railGroupChevron} ${isCollapsed ? '' : shell.railGroupChevronOpen}`}
              >
                <Icon name="chevron-right" size={13} />
              </span>
            </button>
          ) : null}
          {!isCollapsed ? group.items.map(renderGroupedItem) : null}
        </div>
      );
    });

  /* ── 顶栏右侧四个位（B4 追加插槽；三态语义见 `MrpShellSlots` 头注） ──
   * 抽成函数而不是在 JSX 里嵌三元：许可徽标原本是三层三元，再套一层插槽判定会没人读得懂。
   * 每个函数的**缺省分支就是改动前的原样代码**（逐字未动），插槽只决定「要不要走缺省分支」。 */

  /** 许可徽标：决策 6 三态，未知**不渲染「正常」** */
  const renderLicenseBadge = (): ReactNode => {
    if (license.signal === 'ok' && license.value !== null) {
      return (
        <Button variant="ghost" size="sm" onClick={onOpenLicense} title="查看许可状态与下钻入口">
          <StatusBadge status={license.value.status} />
        </Button>
      );
    }
    if (license.signal === 'error') return <Badge tone="danger">许可状态获取失败</Badge>;
    return <Badge tone="neutral">许可状态未知</Badge>;
  };

  /** 语言循环 + 主题切换：KPT 无 i18n / 无主题态 → `slots.preferences = null` 整对不渲染（不留哑控件/哑按钮） */
  const renderPreferences = (): ReactNode => (
    <>
      <IconButton
        className={shell.iconBtn}
        icon={<Icon name="globe" size={16} />}
        label={`语言：${localeLabel}（点击切换）`}
        title={`语言：${localeLabel}（点击切换）`}
        variant="ghost"
        size="sm"
        onClick={cycleLocale}
      />
      <IconButton
        className={shell.iconBtn}
        icon={<Icon name={theme === 'dark' ? 'sun' : 'moon'} size={16} />}
        label={theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题'}
        variant="ghost"
        size="sm"
        onClick={onToggleTheme}
        disabled={onToggleTheme === undefined}
        aria-disabled={onToggleTheme === undefined || undefined}
      />
    </>
  );

  return (
    <div className={`${shell.shell} ${expanded ? shell.shellExpanded : ''}`} data-testid="mrp-shell">
      <aside className={shell.rail} aria-label={railLabel} {...backgroundInertProps(navOpen)}>
        <div className={shell.railBrandRow}>
          <button
            type="button"
            className={shell.railBrand}
            title={brandTitle}
            onClick={() => go(homePath)}
          >
            {brand}
          </button>
          {expanded ? (
            <div className={shell.railBrandText}>
              <b>{brandMark}</b>
              <em>{brandNote}</em>
            </div>
          ) : null}
          <button
            type="button"
            className={shell.railToggle}
            title={expanded ? '收起菜单' : '展开菜单'}
            aria-label={expanded ? '收起菜单' : '展开菜单'}
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            <Icon name={expanded ? 'chevron-left' : 'chevron-right'} size={16} />
          </button>
        </div>

        <nav className={shell.railNav} aria-label="页面菜单">
          {renderGroupNav()}
        </nav>

        {!expanded && flyoutGroup !== null ? (
          /*
           * 分组 flyout：完整标签 + 组内条目（复用 `renderGroupedItem` 那一份实现，
           * 门禁置灰 / 「企业版」标签 / `aria-current="page"` 口径与展开态逐字相同）。
           * 触发按钮已带 `aria-expanded` / `aria-controls`，这里只是浮层容器：
           * **不是模态框**（不锁背景滚动、不抢焦点环），与窄屏抽屉的模态语义刻意区分。
           */
          <div className={shell.railFlyout} id={RAIL_FLYOUT_ID} ref={flyoutRef} data-testid="rail-flyout">
            <p className={shell.railFlyoutHead}>{flyoutGroup}</p>
            <nav className={shell.railFlyoutNav} aria-label={`${flyoutGroup} 分组条目`}>
              {(groups.find((group) => group.label === flyoutGroup)?.items ?? []).map(renderGroupedItem)}
            </nav>
          </div>
        ) : null}
      </aside>

      <div className={shell.main} {...backgroundInertProps(navOpen)}>
        <header className={shell.topbar}>
          {/*
           * B5 · 缺口 ⑥：窄屏（≤900px）的导航入口。**桌面档由 CSS 藏起来**
           * （`.navToggle { display: none }` 是缺省，只有 `@media (max-width: 900px)` 里才显形）——
           * `display: none` 的格子不占栅格位 → ≥901px 的顶栏布局与改动前逐字相同，MRP 桌面输出不变。
           * 放第一位：窄屏下它是唯一的导航入口，不能排在账号簇后面让人找不到。
           * 图标随开合切换（开 → 叉号），与 `aria-expanded` 同进同退，不留「图标说反话」的档。
           */}
          <button
            ref={navToggleRef}
            type="button"
            className={shell.navToggle}
            data-shell-nav-toggle="true"
            aria-label={navOpen ? '收起导航菜单' : '打开导航菜单'}
            title={navOpen ? '收起导航菜单' : '打开导航菜单'}
            aria-expanded={navOpen}
            aria-controls={navOpen ? NAV_DRAWER_ID : undefined}
            onClick={() => setNavOpen((value) => !value)}
          >
            <Icon name={navOpen ? 'close' : 'menu'} size={18} />
          </button>

          <nav className={shell.crumb} aria-label="当前位置">
            {active?.group ? (
              <>
                <span>{active.group}</span>
                <i>/</i>
              </>
            ) : null}
            {/* 未命中导航项时优先取装配层传入的 routeTitles（如鉴权四屏），未传则显示真实路径，不编造分组 */}
            <b>{active?.label ?? routeTitles?.[path] ?? (path || '未识别页面')}</b>
          </nav>

          <button
            type="button"
            className={shell.search}
            data-shell-search="true"
            onClick={() => setSearchOpen(true)}
            title="搜索页面与功能（⌘K）"
          >
            <Icon name="search" size={16} />
            <span>搜索页面与功能…</span>
            <kbd>⌘K</kbd>
          </button>

          <div className={shell.actions}>
            {/* 运算上下文 / 系统健康：决策 6「未知不渲染徽标」，异常显式标出 */}
            {run.signal === 'ok' && run.value !== null ? (
              <Badge tone="info">当前运算 · 快照日 {run.value.snapshotDate}</Badge>
            ) : null}
            {healthState.signal === 'ok' && healthState.value !== null ? (
              <Badge tone={healthState.value === 'ok' ? 'success' : healthState.value === 'degraded' ? 'warning' : 'danger'}>
                系统：{healthState.value === 'ok' ? '正常' : healthState.value === 'degraded' ? '降级' : '不可用'}
              </Badge>
            ) : healthState.signal === 'error' ? (
              <Badge tone="danger">系统状态获取失败</Badge>
            ) : null}

        {/*
         * UX S0：演示覆盖 / 引导未完成 / 示例数据统一收成一条**轻量可展开**的状态说明，
         * 不挤占首屏、不与页面内提示叠条；必须知道的诚实事实仍保留在 DOM 中可展开查看。
         */}
        {editionNotice || setupIncomplete || sampleDataLoaded ? (
          <details className={shell.statusDetails} data-shell-status-details="true">
            <summary className={shell.statusSummary}>
              {editionNotice ? <Badge tone="info">演示覆盖</Badge> : null}
              {setupIncomplete ? <Badge tone="info">引导未完成</Badge> : null}
              {sampleDataLoaded ? <Badge tone="warning">含示例数据</Badge> : null}
              <span className={shell.statusSummaryText}>查看状态说明</span>
            </summary>
            <div className={shell.statusPanel}>
              {editionNotice ? (
                <div className={shell.statusRow} role="status" data-demo-override="true">
                  <span className={shell.noticeText}>{editionNotice}</span>
                </div>
              ) : null}
              {setupIncomplete ? (
                <div className={shell.statusRow}>
                  <span className={shell.noticeText}>
                    初始化引导尚未完成（阶段一：数据就绪）。
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onOpenSetup}
                    disabled={onOpenSetup === undefined}
                    aria-disabled={onOpenSetup === undefined || undefined}
                  >
                    继续引导
                  </Button>
                </div>
              ) : null}
              {sampleDataLoaded ? (
                <div className={shell.statusRow}>
                  <span className={shell.noticeText}>
                    当前库中仍含示例数据，运算结果会标注「输入含示例数据」。
                  </span>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={onPurgeSample}
                    disabled={onPurgeSample === undefined || license.signal !== 'ok'}
                    aria-disabled={onPurgeSample === undefined || license.signal !== 'ok' || undefined}
                  >
                    清除示例数据
                  </Button>
                </div>
              ) : null}
            </div>
          </details>
        ) : null}

            {/* 组织切换位（决策 4）：形态照搬 S02 的 OrgSwitcher 位置，逻辑仍是 MRP 的 OrgContextBadge。
                `slots.org === null` → **整位不渲染**（KPT 无组织概念，摆一个「组织：未选择」就是伪造，B4 口径 5） */}
            {slots.org === null ? null : (
              <span className={shell.orgControl}>
                {slots.org ?? <OrgContextBadge orgContext={orgContext} sessionOrgId={session?.orgId} />}
              </span>
            )}

            {/*
             * 许可徽标（§2.1 鉴权四屏不进主导航 → 由这里下钻 /license/status）。
             * 决策 6：未知**不渲染「正常」徽标**（只给中性说明），异常显式标出。
             * `slots.license === null` → 徽标与下方 `LicenseBanner` **一起**不渲染
             * （KPT 没有 MRP 那套许可三态，挂一个「许可状态未知」等于暗示存在许可闸门）。
             */}
            {slots.license === null ? null : slots.license ?? renderLicenseBadge()}

            {/* 时区位（doc 68）：装配层给了值才渲染；有落点才是按钮，否则是只读徽标，不留哑按钮 */}
            {timezoneLabel ? (
              <span className={shell.tzChip} data-shell-timezone="true">
                <Icon name="clock" size={16} />
                {onOpenLocale ? (
                  <button type="button" onClick={onOpenLocale} title="组织时区与区域设置">
                    时区 {timezoneLabel}
                  </button>
                ) : (
                  <span title="组织时区（在「语言与区域」屏设置）">时区 {timezoneLabel}</span>
                )}
              </span>
            ) : null}

            {slots.preferences === null ? null : slots.preferences ?? renderPreferences()}

            {slots.account === null ? null : slots.account ?? (
              <AccountMenu session={session} onLogout={onLogout} className={shell.profile} />
            )}
          </div>
        </header>

        {/* 全局挂载 AUTH-02 许可状态横幅（宽限期黄 / 过期吊销红 + 只读口径）。
            与许可徽标同进同退：`slots.license === null` 时一并消失，不留「半截许可 UI」 */}
        {slots.license === null ? null : (
          <LicenseBanner
            verify={valueOf(license)}
            onOpenDetail={onOpenLicense}
            onRequestTransfer={onRequestTransfer}
          />
        )}

        <main className={shell.content} data-testid="shell-content">
          <RouteErrorBoundary resetKey={path} homePath={homePath} onNavigate={onNavigate}>
            {children}
          </RouteErrorBoundary>
        </main>

        {/* 页脚走身份位：三条线的页脚**语义不同**（MRP 本地部署 / KPT 我方服务器 + 职责分离声明），
            统一成一句就是假话，故各线自持文案、壳只给位置（调研 §3.2 `footer` 插槽） */}
        {footer ? <footer className={shell.footer}>{footer}</footer> : null}
      </div>

      {/*
       * B5 · 缺口 ⑥：窄屏导航抽屉。**`navOpen` 为真才渲染**（关着时整棵不在 DOM 里，
       * 否则同一批导航项在 DOM 里出现两份 → `aria-current="page"` 翻倍、读屏听到两套菜单）。
       * 导航体与 rail **共用 `renderGroupNav()`**：分组标题、组头折叠、门禁标签、当前态高亮同一份实现。
       * 用户手动关闭三条路：点 scrim、点叉号、按 `Esc`；自动关闭两条路在 effect 里：路由变化、
       * **视口跨过 901px**（必须修 #1 —— 没有这条，开着抽屉拉宽窗口会留下盖住桌面布局的压暗层
       * 与两套 `aria-current="page"`）。
       */}
      {navOpen ? (
        <div className={shell.drawerScrim} data-shell-nav-drawer="scrim" onClick={() => setNavOpen(false)}>
          <div
            ref={drawerRef}
            id={NAV_DRAWER_ID}
            className={shell.drawer}
            role="dialog"
            aria-modal="true"
            aria-label="导航菜单"
            onClick={(event) => event.stopPropagation()}
          >
            <div className={shell.drawerHead}>
              {/* 抽屉里的品牌走身份位：KPT 显「key-portal」，MRP 显「BHMRP」—— 不在壳层写死 */}
              <span className={shell.drawerBrand}>{brandMark}</span>
              <button
                type="button"
                className={shell.drawerClose}
                aria-label="关闭导航菜单"
                title="关闭导航菜单"
                onClick={() => setNavOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <nav className={shell.drawerNav} aria-label="页面菜单（窄屏抽屉）">
              {renderGroupNav()}
            </nav>
          </div>
        </div>
      ) : null}

      <SearchDialog
        open={searchOpen}
        navItems={navItems}
        onClose={() => setSearchOpen(false)}
        onNavigate={(to) => {
          setSearchOpen(false);
          go(to);
        }}
      />
    </div>
  );
}