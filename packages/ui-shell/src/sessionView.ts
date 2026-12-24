/**
 * 壳消费的**中立会话视图**（B5 · 2026-12-16 · 缺口 ②；正解出处 = 调研 §3.2 的 `ShellSessionView`）。
 *
 * 单独成文件（不塞进 `MrpShell.tsx`）是为了让 `AccountMenu.tsx` 也能吃这个类型而不与壳主体形成
 * **循环 import**（`MrpShell` → `AccountMenu` → `MrpShell`）。本文件零 import、纯类型 → 无运行时代价。
 *
 * ## 为什么必须解耦（`SessionInfo` 是 MRP 线的契约，不是壳的）
 *
 * 本壳第 1/2 批的 `session` prop 直接写死 MRP 的 `SessionInfo`
 * （`packages/api-client/src/mrp.ts:11-31`：`accountId` / `displayName` / `orgId` / `roles` /
 * `permissions` / `setupCompleted` / `locale` / `theme`）。三条线的会话形状**各不相同**：
 *  - MRP：`SessionInfo`（上列全字段）；
 *  - key-portal：`PortalSession`（`account` / `role` / `capabilities`）—— 无组织、无许可、无 locale/theme；
 *  - 滚动线（B3）：第三种形状。
 *
 * 硬套 `SessionInfo` 只能**编造假值**（`orgId: ''`、`roles: []`、`permissions: []`），
 * 而假值上屏就是 docs/80 那类「界面说假话」缺陷。B4 的处置是 `session={null}` + `slots.account` 接走
 * （该 prop 对 KPT 成了死位），代价已登记（doc 21 v1.3 §B4.6 ②）：壳的账号位对非 MRP 线**不可用**，
 * 且 B3 还要再绕一次。本批把类型解耦 → 各线**可以真值填入**自己会话里真实存在的字段。
 *
 * ## 口径
 *
 * ① **除「会话未到达」外一律可选**：三条线各自只填真有的字段，填不了的不要编。
 *    `session === null` 的既有语义（未登录 / 服务不可达 → `AccountMenu` 渲染「未登录」且**不挂菜单**）
 *    一字未改；本类型只解决「有会话但不是 MRP 形状」这一档。
 * ② **取不到的一律显「—」，不补默认值**：`AccountMenu` 的账号信息弹窗按此口径渲染
 *    （主题缺失显「—」而**不是**「浅色」—— 把没取到的说成浅色就是说假话）。
 * ③ **壳不猜字段名**：各线字段名不同时（如 KPT 的 `account` vs 壳的 `accountId`），
 *    映射在**装配层**做（B3 的活）。在壳里猜等于替调用方编造身份。
 *
 * ## 向后兼容（MRP 线一行不改）
 *
 * `SessionInfo` 结构上可赋值给本视图 —— 字段名与可空性逐项对齐：`orgId: string | null`、
 * `locale: string | null`、`theme: 'light' | 'dark'`、`roles` / `permissions` 都是 `readonly string[]`；
 * 多出来的 `setupCompleted` / `orgIds` / `token` 壳不消费（非字面量赋值不触发 excess property check）。
 * → MRP 现有调用点与渲染输出**逐字不变**，由 `test/mrpShellSlots.test.ts` 的「MRP 缺省渲染不变」
 * 与「中立会话视图」两组用例钉住，不是靠肉眼。
 */
export interface ShellSessionView {
  readonly accountId?: string | null;
  readonly displayName?: string | null;
  readonly orgId?: string | null;
  readonly roles?: readonly string[];
  readonly permissions?: readonly string[];
  /** 语言（账号信息弹窗展示；没有就不展示，不补默认值） */
  readonly locale?: string | null;
  /** 主题；**缺失时弹窗显「—」而不是「浅色」** */
  readonly theme?: 'light' | 'dark';
}