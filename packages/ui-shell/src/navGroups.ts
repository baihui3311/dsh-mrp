/**
 * 导航分组与条目形态（纯函数，无 DOM 依赖 → 可在 node 环境 vitest 里直接断言）。
 *
 * ## 为什么不迁 S02 的 `NAV_GROUPS` 常量
 *
 * S02 的导航是**壳内硬编码** 5 组 27 项（`App.tsx:34-90`）；MRP 的导航是
 * `buildMrpNavItems()` 产出 25 项**扁平数组**，每项自带 `group`（PRD 05 章原词，如「5.3 主数据」）
 * 与 `module`（6 主模块）。MRP 的结构更强：导航数据与壳解耦、版本与权限过滤已在数据层做完、
 * 且有测试钉住。→ **只迁渲染形态，不迁数据**：新壳吃 `NavItem[]`，由本文件聚合出分组，
 * 交给 Rail 渲染成 S02 的「组头可折叠 + 组内条目」形态。
 *
 * ## 分组规则**复用**旧壳的 `toSideGroups`，不重写第二份
 *
 * 旧壳 `packages/ui/src/components/AppShell.tsx:224` 的 `toSideGroups` 已经修掉两个真实缺陷，
 * 并被 `packages/ui/test/sideShell.test.ts` 钉住：
 *  ① **同名分组合并**（旧「连续相同 group」分段会把 `5.6 MRP 运算` 拆成两段 —— 侧栏里同组标题出现两次）；
 *  ② **组按 PRD 章节号数值序排列**（`5.10` 排在 `5.2` 之后，而不是字典序的 `5.1x`）。
 *
 * 本文件初版曾自己写一份「按首次出现顺序聚合」，实测与 `toSideGroups` **不等价**：
 * `buildMrpNavItems()` 的首项 `mrp-03-overview` 属 `5.6 MRP 运算`，于是首次出现序会排成
 * `5.6 → 5.2 → 5.3 → …→ 5.10 → 5.9`，与 PRD 章节序（也是旧侧栏的实际序）不符。
 * → 改成**薄适配**：分组与排序一律走 `toSideGroups`，本文件只做类型转换 + 图标 / 门禁 / 搜索的派生。
 * 这样「同一条导航在旧壳与新壳里分组一致」是可断言的事实（见 `test/mrpShell.test.ts` 的等价性用例），
 * 而不是靠两份实现各自正确。
 *
 * ## 仍然必须守住的既有约束
 *
 * ① **一项都不许丢**：丢项 = 导航静默缺路由，正是 `11-顶栏导航IA规范.md` §1.2 批评过的缺陷
 *    （改造前只给 7 项、21 条业务路由里 14 条只能手敲 URL）。→ 有测试钉住「输入条数 == 输出条数」。
 * ② **分组标题逐字透传**，不在壳层美化、缩写或加后缀（`MRP05AppShell.tsx:100`：
 *    「**逐字取 PRD 05 章原词**，不自创、不改字」）。
 * ③ **当前态唯一胜出**：由 `@mrp/ui` 的 `findActiveNavItem()` 判定，本壳不再写第二套前缀匹配
 *    （`MRP05AppShell.tsx:207-216` 记录过两侧各写一套导致双高亮的真实事故）。
 */
import { isEditionGatedNavItem, toSideGroups, type NavItem } from '@mrp/ui';
import type { IconName } from './Icon';

/**
 * 壳内渲染用的分组（`label` 为空串 = 无分组标题，Rail 不渲染组头）
 */
export interface ShellNavGroup {
  readonly label: string;
  readonly items: readonly ShellNavItem[];
}

/* ──────────────────────────────────────────────────────────────────────────
 * B5（2026-12-16 · 壳缺口修复批）缺口 ③：中立的「能力门禁」字段 `gated`
 * ──────────────────────────────────────────────────────────────────────────
 *
 * ## 为什么需要它（语义错位是真实存在的，不是洁癖）
 *
 * `@mrp/ui` 的 `NavItem` 只有**版本门禁**字段：`enterpriseOnly`（规范）/ `locked`（历史别名），
 * 语义是「这个**版本**就是用不了」。key-portal 缺的不是版本，是**能力位**
 * （厂商侧会话的 `capabilities`，如 `issue` / `approve-request` / `revoke`）。
 * B4 接入时 KPT 只能**借 `locked` 这个历史别名**表达能力门禁（`nav.ts` 的翻译规则②），
 * 代价已当场登记（doc 21 v1.3 §B4.6 ③）：字段名说假话，且日后没人分得清两种门禁。
 *
 * ## 处置：开中立字段，**不动 `@mrp/ui` 的 `NavItem`**
 *
 * 落位选在壳包而不是 `packages/ui`，三条理由（逐个登记，不是随手选）：
 *  ① 能力门禁只在新壳成立 —— 旧壳 `AppShell` 是 docs/88 的**回退路径**，它只认版本门禁；
 *     把 `gated` 塞进 `NavItem` 会让旧壳静默忽略它（同一字段两套语义 = 新的分叉源）。
 *  ② 滚动线按**深路径** `@mrp/ui/components/*` 直接引用 `NavItem` / `navEdition`，改那个接口
 *     的波及面比改壳包大得多（本批硬边界不含 `packages/ui` 的既有契约）。
 *  ③ 标签文案已有 `NavItem.tag` 承载，`gated` 只需承载「缺哪个能力位」这一件中立事实。
 *
 * `ShellNavItem` 是 `NavItem` 的**超集**（只多一个可选字段）→ 既有 `NavItem[]` 实参照常可传，
 * MRP 线一行不改；`isNavLocked`（版本门禁）**原样保留**，新增 `isNavGated` 是两者的并集。
 */

/**
 * 中立门禁标记：表达「当前会话缺某个能力位」，与版本门禁（`enterpriseOnly`）互不冒充。
 * 两个字段都可选 —— 只给 `capability` 时标签由壳派生成 `需 <capability>`（KPT 的既有文案）。
 */
export interface NavGate {
  /** 缺的能力位（如 `issue`）；有值即视为被门禁 */
  readonly capability?: string;
  /** 覆写标签文案；缺省 = `需 <capability>`，两者都无则不挂标签 */
  readonly tag?: string;
}

/** `NavItem` + 中立能力门禁字段（超集关系 → 既有调用点零改动） */
export interface ShellNavItem extends NavItem {
  readonly gated?: NavGate;
}

/** 取中立门禁标记；没挂 = `undefined`（不拿 `locked` 兜底，那正是本批要拆开的错位） */
export function navGateOf(item: ShellNavItem): NavGate | undefined {
  return (item as ShellNavItem).gated;
}

/**
 * 是否被门禁（**两种门禁的并集**）：版本门禁（`enterpriseOnly` / 历史别名 `locked`）
 * 或中立能力门禁（`gated`）。壳的渲染点一律用这个，不再单用 `isNavLocked`。
 *
 * 对 MRP 线与滚动线**恒等于** `isNavLocked`（它们的导航项从不挂 `gated`）→ 输出逐字不变。
 */
export function isNavGated(item: ShellNavItem): boolean {
  return isEditionGatedNavItem(item) || navGateOf(item) !== undefined;
}

/**
 * 门禁标签文案：`item.tag` 优先，其次由 `gated.capability` 派生 `需 <capability>`。
 * 派生规则放在壳里一份（不在各线翻译层各写一遍），两条线的标签文案都逐字不变：
 *  - MRP 版本门禁项自带 `tag='企业版'` → 走第一支；
 *  - KPT 能力门禁项不挂 `tag` → 派生出 `需 issue`（与 B4 改造前的字面量一致）。
 */
export function gateTagOf(item: ShellNavItem): string | undefined {
  const gate = navGateOf(item);
  // 优先级：门禁自带的覆写 > 条目通用标签（版本门禁的「企业版」走这条）> 由能力位派生
  if (gate?.tag !== undefined) return gate.tag;
  if (item.tag !== undefined) return item.tag;
  const capability = gate?.capability;
  return capability === undefined ? undefined : `需 ${capability}`;
}

/**
 * 能力门禁项的 title（缺省档 = 置灰不可点）。
 *
 * **只认 `gated` 自带的覆写，不认 `item.tag`**：后者可能是「企业版」这类**版本档位**词，
 * 借它上屏就等于把版本话术又塞回能力门禁项 —— 那正是必须修 #2 要拆开的错位。
 */
function capabilityGateTitle(gate: NavGate): string {
  if (gate.tag !== undefined) return gate.tag;
  const capability = gate.capability;
  // 有权限位就说缺哪个权限位（引导「去申请」）；一个都没有时只说「缺权限」，**不猜**是哪一种门禁
  return capability === undefined ? '需向管理员申请操作权限' : `需申请 ${capability} 权限`;
}

/**
 * 门禁项的 title 措辞 —— **按门禁种类分档，不按「可不可点」分档**。
 *
 * ## 为什么（必须修 #2 · 评审 `02-壳三批独立评审.md` §1，2026-12-16）
 *
 * 改动前壳里只有一行 `if (!lockedStillNavigable) return tag ? \`仅 ${tag} 可用\` : '当前版本不可用'`，
 * 两档共用一套**版本门禁**模板。于是「能力门禁 + 缺省档」这个组合产出：
 *  - `gateTagOf` 派生出 `需 issue` → 上屏 **`仅 需 issue 可用`**（语法破裂，且「仅 X 可用」在 MRP
 *    语境里是版本档位说法，会把用户引向「去买企业版」而不是「去申请权限位」）；
 *  - `gated: {}`（无 capability、无 tag）→ `tag` 为 `undefined` → 上屏 **`当前版本不可用`**
 *    （** outright 假话**：缺的是能力位，与版本无关）。
 * 该组合今天不可达（KPT 传了 `lockedStillNavigable`、MRP 从不挂 `gated`），但 doc 21 §B5.7 指定的
 * 下一个 `gated` 消费方是 B3 滚动线，按契约接入即踩，且当时**没有任何测试判红**
 * （`shellSessionGate.test.ts` 反而把 `仅 需 issue 可用` 钉成了期望值 → 已同批改正）。
 *
 * ## 四格措辞表（**能力门禁在两档都不许出现「版本」字样、不许用「仅 … 可用」模板**）
 *
 * | 门禁种类 | 缺省档（置灰不可点） | 可点档（`lockedStillNavigable`） |
 * |---|---|---|
 * | 版本门禁（`enterpriseOnly` / 历史别名 `locked`） | `仅 <tag> 可用`／无 tag 时 `当前版本不可用`（**逐字未改**） | `<tag>`／无 tag 时页面名（**逐字未改**） |
 * | 能力门禁（中立 `gated`） | `需申请 <capability> 权限`／`gated.tag` 覆写／无两者时 `需向管理员申请操作权限`（**新**） | `<tag>`／无 tag 时页面名（**逐字未改**） |
 *
 * 版本门禁与能力门禁**同时**挂着时走版本话术：版本是更硬的那道闸，光申请权限位解决不了，
 * 此时说「需申请 X 权限」反而是把用户引向一条走不通的路。
 *
 * 措辞规则放在壳包一份（与 `gateTagOf` 同处），各线翻译层**不各写一遍** —— 否则「同一件事
 * 三条线三种说法」又会回来（`gateTagOf` 头注的同一条理由）。
 */
export function gateTitleOf(item: ShellNavItem, lockedStillNavigable: boolean): string {
  // 没被门禁就没有门禁话术（调用点本就不会走到这里；兜住「误用不撒谎」，不产出「当前版本不可用」）
  if (!isNavGated(item)) return item.label;
  const tag = gateTagOf(item);
  if (lockedStillNavigable) return tag ?? item.label;
  const gate = navGateOf(item);
  if (gate !== undefined && !isNavLocked(item)) return capabilityGateTitle(gate);
  return tag ? `仅 ${tag} 可用` : '当前版本不可用';
}

/**
 * rail 显示序（doc 85 · 用户裁决「业务优先」）：**组与条目内容一字不动，仅组顺序**。
 *
 * ## 原则：rail 显示序与 PRD 章节序**解耦**
 *
 * 旧序 = `toSideGroups` 的 PRD 5.1→5.10 章节序（初始化/组织/主数据在前），是「文档结构」序；
 * 用户裁决（行业 ERP 惯例：金蝶/用友/S02 均如此）改为**业务优先**——运算/计划结果等业务组在前，
 * 主数据/组织账套/初始化引导殿后，系统管理最后。**PRD 05 章节编号与 1.4 均不改**
 * （文档结构与 UI 顺序解耦，原则登记于 doc 14）。分组标题仍逐字取 PRD 05 章原词（约束 ② 不变）。
 *
 * ## 三态一致
 *
 * flyout / 折叠展开 / 窄屏抽屉三档渲染吃同一份 `shellGroups()` 输出 ⇒ 排序只改这一处，三档一致。
 */
const GROUP_DISPLAY_ORDER: readonly string[] = [
  '销售管理', // 业务首组（紧跟概览：销售订单/预测/需求池）
  '采购管理', // doc 88 投放生成链
  '生产管理', // doc 88 投放生成链
  '计划与运算', // 5.6
  '计划结果', // 5.7
  '供应与库存', // 5.5
  'AI 与 MCP', // 5.8
  '集成（企业版）', // 5.9
  '基础资料', // 5.3（基础资料殿后区起）
  '组织与账套', // 5.2
  '初始化引导', // 5.1
  '系统设置', // 5.10（最后）
];

const groupDisplayRank = (label: string): number => {
  // doc 85b · 菜单业务域化：GROUP_DISPLAY_ORDER 现在按**组全名**匹配（组名已去 PRD 章节号）
  const index = GROUP_DISPLAY_ORDER.indexOf(label.trim());
  return index === -1 ? GROUP_DISPLAY_ORDER.length : index; // 未登记组排最后，不遮已登记业务组
};

/**
 * 扁平 `NavItem[]` → 有序分组（旧壳规则的薄适配 + doc 85 业务优先显示序）。
 *
 * 组**集合**与组内条目（含条目顺序）由 `toSideGroups` 决定，本函数只重排**组顺序**；
 * 无 `group` 的条目自成一组且 `label=''`（Rail 不渲染组头），**不丢弃**（约束 ①）。
 */
export function shellGroups(items: readonly ShellNavItem[]): readonly ShellNavGroup[] {
  const groups = toSideGroups(items).map((group) => ({ label: group.group ?? '', items: group.items }));
  return [...groups].sort(
    (a, b) =>
      groupDisplayRank(a.label) - groupDisplayRank(b.label) ||
      groupChapterOf(a.label).localeCompare(groupChapterOf(b.label)) ||
      a.label.localeCompare(b.label),
  );
}

/** 条目所属分组标题（找不到返回空串 → 面包屑只渲染页面名，不编造分组） */
export function groupLabelOf(items: readonly ShellNavItem[], key: string): string {
  for (const group of shellGroups(items)) {
    if (group.items.some((item) => item.key === key)) return group.label;
  }
  return '';
}

/**
 * 是否处于版本门禁（置灰不可点）。
 *
 * 判定**直接复用** `@mrp/ui` 的 `isEditionGatedNavItem`（规范字段 `enterpriseOnly` 优先、
 * 历史别名 `locked` 兜底，两者由同一布尔派生且有断言钉住不得分叉）。
 * 注意这里**不看许可版本**：版本→布尔的换算已在数据层 `buildMrpNavItems:195-205` 用
 * `isEnterpriseOnlyRoute(route, edition)` 做完，壳层再判一次就会有两套口径。
 *
 * **B5（2026-12-16）追加**：本函数只管**版本**门禁。中立的能力门禁（`gated`，缺口 ③）
 * 一律走 `isNavGated()`（两者的并集）—— 壳的渲染点与搜索池都已改用它，
 * 保留本函数是为了不动既有断言（`mrpShell.test.ts` 直接 import 它钉「mrp-17/18 被门禁」）。
 */
export function isNavLocked(item: NavItem): boolean {
  return isEditionGatedNavItem(item);
}

/**
 * 可搜索 / 可跳转的条目：门禁项**排除**。
 *
 * 口径与 S02 的 `ENABLED_ITEMS = ALL_ITEMS.filter(i => !i.disabled)` 一致 ——
 * 搜索结果的每一项都应该是「点了能到」的页面；把置灰项混进结果，用户点下去什么也不会发生。
 * 注意这**不违反**「入口不隐式消失」：那条口径管的是**导航里**照常列出并置灰（Rail 仍然渲染它），
 * 不是把不可点的条目塞进跳转列表。
 *
 * ## B5（2026-12-16）：谓词从 `isNavLocked` 换成 `isNavGated`（**行为等价，不是缺口 ④ 的修复**）
 *
 * KPT 的能力门禁本批从借用的 `locked` 切到中立的 `gated`（缺口 ③）。若这里仍只查
 * `isNavLocked`（版本门禁），KPT 切字段后它的 3 个能力门禁项会**突然掉进搜索池** ——
 * 那是没人要求、也没人验过的行为变化。换成与渲染点同一个谓词，两线搜索池逐字不变。
 * 缺口 ④（`lockedStillNavigable` 档下置灰可点项应否进搜索池）**本批仍不做**，登记见 doc 21 §B5。
 */
export function searchableNavItems(items: readonly ShellNavItem[]): readonly ShellNavItem[] {
  return items.filter((item) => !isNavGated(item));
}

/** 关键词命中判定（大小写不敏感的子串；空关键词 = 不过滤，与 S02 同口径） */
export function matchesQuery(item: NavItem, query: string): boolean {
  const keyword = query.trim().toLowerCase();
  if (!keyword) return true;
  return item.label.toLowerCase().includes(keyword) || item.to.toLowerCase().includes(keyword);
}

/**
 * 导航条目 → 图标名。
 *
 * S02 的 Rail 每项都带图标，而 MRP 的 `buildMrpNavItems()` **从不设 `icon`**
 * （侧栏现状是纯文字）。MRP 侧栏**收起态只显示图标**，没有图标映射收起态就不可用
 * → 这里给 MRP 导航键各配一个图标名，全部取自 `Icon.tsx` 既有图标集
 * （另加仓内增补的 `calendar` / `box`，见 `Icon.tsx` 头注）。
 */
export const NAV_ICON_BY_KEY: Readonly<Record<string, IconName>> = {
  /* 概览 */
  'mrp-03-overview': 'intel',
  /* doc 88 投放生成链：采购申请 / 生产订单 */
  'mrp-24': 'box',
  'mrp-25': 'tasks',
  /* 数据准备：5.2 组织与账套 + 5.3 主数据 */
  'mrp-19': 'org',
  'mrp-06': 'layers',
  'mrp-07': 'merge',
  'mrp-08': 'org',
  'mrp-09': 'calendar',
  /* 需求：5.4 */
  'mrp-10': 'intel',
  'mrp-11': 'tasks',
  'mrp-12': 'layers',
  /* 供应：5.5 */
  'mrp-13': 'box',
  'mrp-14': 'box',
  /* 运算与计划：5.1 引导 + 5.6 运算 + 5.7 计划结果 */
  'mrp-03': 'spark',
  'mrp-02': 'guide',
  'mrp-04': 'intel',
  /* 系统与集成：5.8 AI 与 MCP / 5.9 集成 / 5.10 系统管理 */
  // doc 68：助手入口进 rail（与 AI 建议 / MCP 调用同组不同键，图标独立便于收起态辨认）
  'mrp-agent': 'assistant',
  'mrp-15': 'advice',
  'mrp-16': 'scan',
  'mrp-20': 'globe',
  'mrp-21': 'org',
  'mrp-22': 'review',
  'mrp-23': 'lock',
  /* 企业版集成两屏（MRP_ENTERPRISE_ONLY_ENTRIES） */
  'mrp-17': 'merge',
  'mrp-18': 'sliders',
  /* 滚动线（B3 · item 27）：20 条导航项各配一个既有图标名（只增不改，MRP 键不变） */
  'rol-plans': 'tasks',
  'rol-setup': 'guide',
  'rol-rhythm': 'calendar',
  'rol-snapshots': 'layers',
  'rol-replay': 'scan',
  'rol-archive': 'box',
  'rol-grid': 'models',
  'rol-forecasts': 'intel',
  'rol-changes': 'review',
  'rol-impact': 'gap',
  'rol-windows': 'merge',
  'rol-releases': 'spark',
  'rol-gantt': 'tasks',
  'rol-confirm': 'quality',
  'rol-attribution': 'intel',
  'rol-ai': 'advice',
  'rol-scheduled': 'calendar',
  'rol-mcp': 'scan',
  'rol-integration-erp': 'merge',
  'rol-integration-open': 'globe',
};

/**
 * 取条目图标；未配则 `undefined`（Rail 回落首字，见下）。
 *
 * 注意**不看 `NavItem.icon`**：那个字段是 `ReactNode`，专供旧壳的顶栏主模块模式
 * （`layout="top"`）用，而 `buildMrpNavItems()` 从不设它；本壳是侧栏形态，
 * 图标一律走上面的键映射，避免两套图标来源打架。
 */
/**
 * 收起态分组图标（doc 71 · rail 收窄批）：按 **PRD 05 章节号**取图标，不按分组全名匹配
 * （全名逐字来自 PRD，改一个字就会让映射静默失效——章节号是稳定键）。
 * 取不到时回落**组内第一项的图标**（数据层已保证每个导航键都有图标，有断言钉住），
 * 再取不到才回落首字 —— 三段都有实例，不留「空白格子」。
 */
const NAV_GROUP_ICON_BY_CHAPTER: Readonly<Record<string, IconName>> = {
  '5.1': 'guide',
  '5.2': 'org',
  '5.3': 'layers',
  '5.4': 'intel',
  '5.5': 'box',
  '5.6': 'spark',
  '5.7': 'tasks',
  '5.8': 'assistant',
  '5.9': 'models',
  '5.10': 'sliders',
};

export function groupChapterOf(label: string): string {
  const match = /^(\d+(?:\.\d+)?)/.exec(label.trim());
  return match?.[1] ?? '';
}

export function groupIconOf(label: string, items: readonly NavItem[]): IconName | undefined {
  const byChapter = NAV_GROUP_ICON_BY_CHAPTER[groupChapterOf(label)];
  if (byChapter !== undefined) return byChapter;
  for (const item of items) {
    const icon = iconForNav(item);
    if (icon !== undefined) return icon;
  }
  return undefined;
}

export const NAV_GROUP_ICON_KEYS = NAV_GROUP_ICON_BY_CHAPTER;

export function iconForNav(item: NavItem): IconName | undefined {
  return NAV_ICON_BY_KEY[item.key];
}

/**
 * 收起态的回落字形：取条目名首字。
 * 只在 `iconForNav` 返回 `undefined` 时用（正常 25 项都已配图，走不到这里），
 * **不猜图标、不用占位图**。
 */
export function fallbackGlyph(item: NavItem): string {
  return item.label.trim().charAt(0) || '·';
}