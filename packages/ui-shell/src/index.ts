/**
 * `@mrp/ui-shell` 出口 —— S02 统一壳骨架在 BHMRP 的落位（方案文档
 * `30-output/plan/mrp-dual-edition/21-S02统一壳迁移方案.md`）。
 *
 * ## 这个包是什么
 *
 * 把 S02 定稿壳（`/tmp/s02-review/code/frontend/src/App.tsx` + `AppShell.module.css` + 四个组件）
 * 的**形态**迁进 BHMRP，数据与契约一律吃 MRP 既有的：`NavItem[]`（`buildMrpNavItems`）、
 * `SessionInfo`、`OrgContextView`、`ShellState` 三态、`useLocale`、版本门禁字段。
 *
 * ## 与旧壳 `@mrp/ui` 的 `AppShell` 的关系（并存，不替换）
 *
 * 旧壳保留为**非默认回退路径**（docs/88：顶栏模式代码与样式不删，且被 4+ 个壳测试钉住）。
 * 新壳只有侧栏一档，**不导出 `layout`**，因此结构上不可能漏传成顶栏。
 *
 * ## 样式装载
 *
 * `MrpShell` 内部已 `import './shell-tokens.css'`（补齐 BHMRP 未定义的 17 个 `--fde-*`），
 * 消费方**不需要**再引样式文件；`shell.module.css` 由 CSS Module 机制自动装载。
 * 前置条件：宿主已加载 MRP 的 `tokens.css` / `kevinui.css`（`--aui-*` 与 23 个 `--fde-*` 的来源），
 * `apps/preview/src/main.tsx` 已满足。
 *
 * ## 零新增第三方依赖
 *
 * 本包只 import `react` 与 `@mrp/ui` / `@mrp/api-client`（类型），无 `dependencies` 字段
 * —— 与 `packages/ui`、`screens` 同形态（源码直引、无构建）。图标是内联 SVG 常量（`Icon.tsx`），
 * **不引图标库**。
 */
export {
  MrpShell,
  type MrpShellProps,
  /**
   * B4（2026-12-16 · key-portal 壳收敛）追加的两个插槽类型 + `lockedStillNavigable`：
   * 第 1 批落包时壳是**MRP 单线形状**（品牌 / 页脚 / 许可 / 组织 / 会话全硬编码），
   * KPT 接入要么说假话要么改壳 → 按调研 §3.2 的 `ShellSlots` 设计**只增不改**地开插槽。
   * 缺省值逐项等于改动前的字面量，MRP 线输出不变（`test/mrpShellSlots.test.ts` 钉住）。
   */
  type MrpShellIdentity,
  type MrpShellSlots,
} from './MrpShell';
export { SearchDialog, type SearchDialogProps } from './SearchDialog';
export { AccountMenu, type AccountMenuProps } from './AccountMenu';
export { RouteErrorBoundary, routeErrorId, type RouteErrorBoundaryProps } from './RouteErrorBoundary';
export { Icon, type IconName } from './Icon';
/**
 * B5（2026-12-16 · 壳缺口修复批）追加的三组出口，全部**只增不改**：
 *  - `ShellSessionView`：中立会话视图（缺口 ②，`session` prop 已与 MRP 的 `SessionInfo` 解耦）；
 *  - `NavGate` / `ShellNavItem` / `isNavGated` / `gateTagOf` / `navGateOf`：中立能力门禁（缺口 ③，
 *    替代「借 `locked` 这个**版本门禁**历史别名表达能力门禁」的语义错位）；
 *    `isNavLocked`（只看版本门禁）原样保留，既有断言不动。
 */
export type { ShellSessionView } from './sessionView';
export {
  NAV_ICON_BY_KEY,
  fallbackGlyph,
  gateTagOf,
  /**
   * 必须修 #2（评审 02 §1）追加：门禁项 title 的**分档措辞规则**（版本门禁 / 能力门禁 × 可点 / 不可点）。
   * 出口开在这里的理由与 `gateTagOf` 相同 —— 措辞规则**只能有一份**，各线自写一遍就会重新分叉。
   */
  gateTitleOf,
  groupLabelOf,
  iconForNav,
  isNavGated,
  isNavLocked,
  matchesQuery,
  navGateOf,
  searchableNavItems,
  shellGroups,
  type NavGate,
  type ShellNavGroup,
  type ShellNavItem,
} from './navGroups';