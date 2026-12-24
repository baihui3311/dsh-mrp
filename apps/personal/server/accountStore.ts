/**
 * 账号 / 会话存储 —— **原落点保留为薄再导出壳**（docs/90 · C-6）。
 *
 * 14 号清单 C-6：「`accountStore` 仍在应用层，未迁入包」；2.6 四层职责
 * 「应用层：用例编排……**不直接写 SQL**」。该文件原先承载 `app_account` / `app_session`
 * 的全部建表、ALTER 兼容路径与读写 SQL，并被企业版**跨 app 直接 import**
 * （`apps/enterprise/server/main.ts:46`）—— 依赖方向倒置。
 *
 * 现在的落位：
 *  - **实现**在 `packages/server/src/account/accountStore.ts`（SQL 只有那一份）；
 *  - **本文件**只做再导出，保证既有 import 路径（`apps/personal/server/main.ts:22`、
 *    `apps/personal/tools/seed-dev.ts:55`）与既有机器检的读文件方式**不必改动即可继续工作**；
 *  - **豁免账本未变**（docs/91 · M1-C-2 订正，本文件此前那句话与事实相反）：
 *    企业版仍从本路径 import（`apps/enterprise/server/main.ts:49` 与
 *    `apps/enterprise/test/enterpriseOrgRoutes.test.ts:38` 两处），
 *    `tools/dependency-gate.ts` 里对应的 app→app 豁免**暂留**，
 *    合计仍是 **20 条**（app→app 19 条 + 包级 1 条），不是「已删除、20 → 18」。
 *    暂留的理由写在账本那条的注释里：改引 `@mrp/server` 会让该条变成陈旧豁免而必须删除，
 *    删除后 `packages/server/test/dependencyGate.test.ts:71` 的棘轮下限（≥19）判红，
 *    与「既有断言只增不弱」冲突 → 与 guardRules / adapters / machineIdentity 三条一起留到后续统一收口。
 *    订正**零行为变化**：只改本注释，不动实现、不动导出、不动账本。
 *
 * **行为零变化**：TTL 缺省 8 小时（`DEFAULT_SESSION_TTL_MS`，docs/89 · C-1）、`expires_at` 列、
 * 过期判定、自建表与 ALTER 兼容路径全部在包内那份实现里逐字保留。
 *
 * 注意：本文件**不再含 SQL**。按路径读本文件做结构性机检的测试
 * （`sessionTtl.test.ts` / `freshDatabase.test.ts` / `forceCloseVisibility.test.ts`）
 * 已把扫描路径改到包内落点 —— 见 `docs/90-M1领域模型补齐.md` 的「断言迁移清单」。
 */
export { createAccountStore, hashPassword, DEFAULT_SESSION_TTL_MS } from '@mrp/server';
export type { AccountStoreExtras, AccountStoreOptions } from '@mrp/server';