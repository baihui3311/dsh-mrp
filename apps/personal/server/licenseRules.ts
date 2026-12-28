/**
 * MRP 线许可功能位路由规则表（docs/56）—— 个人版与企业版**共用同一份**。
 *
 * ## 为什么要有这个文件
 *
 * 两版装配此前都写 `createLicenseGuard({ productLine: 'mrp' })`，**没有传 `routes`**；
 * 而 `licenseGuard.ts:88` 是 `const routes = options.routes ?? []`、`:110` 用 `routes.find(...)`
 * 匹配 → 空数组意味着「按路由声明功能位」那一支在 MRP 线**永不可达**，
 * 许可的 `features` 字段在 MRP 线上完全不参与判定（滚动线传了规则，所以它是生效的）。
 *
 * ## 实盘结论（先盘路由再写规则，避免「规则路径悬空」）
 *
 * `packages/server/test/b07b08b09.test.ts:70` 钉着一条既有不变量：
 * **「读操作永不因功能位被拦」**（`licenseGuard.ts:94` 对 GET / HEAD / OPTIONS 直接放行，
 * 依据是 PRD D-AUTH-01「数据可查看、可导出、可备份」）。
 * 所以本表**只登记写路由**——给 GET 路由配功能位规则是**永远命中不到的死规则**，
 * 正是历史上「规则写了但接口根本不匹配」那一类缺陷。
 *
 * ## docs/75 修正：orgs 的多组织控制属「额度」不是「功能位」
 *
 * PRD 1.4「个人版限 1 个组织」是**额度维度**；把 `POST /api/v1/orgs` 整条 gate 在 `multi-org`
 * 上会让 `orgLimit` 判定成为死代码、409 重复编码不可达（真实点击验收抓到）。该路由现由
 * `orgs.ts` 的 `assertLicenseLimit(verify, 'orgCount', …)` 拦（重复校验之后、落库之前）。
 *
 * MRP 线 8 个功能位的实盘归属（路由取自 `router.get/post/put` 源码，非手抄）：
 *
 * | 功能位 | PRD 出处 | MRP 实际路由 | 本轮处理 |
 * | --- | --- | --- | --- |
 * | `multi-org` | 1.4 矩阵「多组织：个人版限 1 个组织 / 企业版按订阅」；2.6「尝试新增第二个组织时给出明确提示并拒绝」；6.x 组织数上限 | **`POST /api/v1/orgs`**（写） | **额度闸（docs/75，不进下表）** |
 * | `erp-adapter` | 1.4 矩阵「ERP 适配器与开放接口：个人版不提供」；5.9.1 | 只有 `GET /api/v1/integration/erp`（P2 未建表的诚实空态） | **读侧不可 gate** → 冲突项 C-1 |
 * | `open-api` | 同上；5.9.2 | 只有 `GET /api/v1/integration/api` | 同上 → C-1 |
 * | `webhook` | 5.9.2（企业版章节） | **MRP 线无任何路由**（订阅/推送属滚动线集成模块） | 无路由可挂 → 待建表时再登记 |
 * | `scheduled-run` | 1.4 矩阵「定时运算：个人版不提供」但说明列写「属**滚动计划**产品线的节奏能力」 | **MRP 线无任何路由** | 无路由可挂（滚动线已有规则） |
 * | `mcp` | 1.4 矩阵「MCP 服务：**个人版支持 / 企业版支持**」 | `/api/v1/mcp/logs`、`/api/v1/mcp/logs:purge`、`/api/v1/mcp/tools/{toolName}:invoke` | **PRD 明确两版都有 → 不进本表**；handler 内 `requireFeatureForHandler(deps, 'mcp')` 读写都过（docs/96） |
 * | `ai-suggestion` | 5.8.1 在**两线共用**模块里，1.4 矩阵**没有为 AI 建议列版本差异** | MRP-15 真实端点（`/api/v1/ai/suggestions*`（L2 只读/处置，无手动生成）） | **PRD 未定义归属 → 不进本表**；handler 内 `requireFeatureForHandler(deps, 'ai-suggestion')` 读写都过（docs/96） |
 * | `plan-execution` | 预批 A「确认 / 下达 / 下推闭环归企业版」；PRD 6.3 注记「标准版未签入计划执行类功能位时，确认与下达动作返回明确的未授权结果，而不是空数据」；18 号 §3.4 / §5⑦ 案 (c)；**doc 42 O4b 裁决「处置 ≠ 执行」** | 曾登记 **7** 条计划生命周期写路由，本批起 gate **5** 条执行动作（`:submit` / `:confirm` / `:release` / `:change` / `:force-close`）；`:reject` / `:void` 两条**处置**动作移出（仍受权限位门） | **本轮 gate 5 条（下表）** |
 *
 * ## PRD 未定义、本轮不 gate（待决策）
 *
 * 1. `PUT /api/v1/orgs/{orgId}`：PRD 只写「个人版限 1 个组织 / 新增第二个要拒绝」，
 *    **改已有组织的属性（时区、默认日历、ERP 组织码）算不算多组织能力，PRD 没说**。
 *    本轮不 gate（不猜）；若按「个人版只能有 1 个组织但可以改它」解释则维持现状。
 * 2. `ai-suggestion`（MRP-15 AI 建议）：PRD 1.4 矩阵无此行，5.8.1 为两线共用模块，
 *    未写「仅企业版」→ 不进入本表；M3 起读写侧均由 handler 内功能位断言承担（docs/96）。
 * 3. `webhook`：PRD 划归企业版（5.9.2），但 MRP 线还没有任何对应路由 → 现在写规则必然悬空。
 *
 * ## 冲突项（要用户裁决，本轮不动）
 *
 * **C-1 企业版专属功能的 MRP 入口全是 GET，而「读永不拦截」是既有不变量。**
 * 个人版许可下 `GET /api/v1/integration/{erp,api}` 现在返回 200 的诚实空态
 * （`items: [] + notImplementedReason`），并且 `screens/src/mrp/MRP17ErpAdapter.tsx:19`、
 * `MRP18OpenApi.tsx:19` 确实在调它们。两种处理方式：
 * - **方案 A（服务端拦读）**：给 `licenseGuard` 增加「显式声明即拦读」的开关并登记这两条 GET
 *   → 个人版界面从「空态」变成 403，需要同时改 `b07b08b09.test.ts:70` 那条不变量的适用范围，
 *     且与 PRD D-AUTH-01 的「数据可查看」需要重新界定（功能入口 ≠ 数据）。
 * - **方案 B（界面门禁 + 建表时在 handler 里拦）**：服务端保持放行空态，
 *   个人版把这两个入口按既有版本门禁口径**置灰标企业版**（与项目 UI 规范一致），
 *   等 P2 真的建表时再按滚动线 `integration/deps.ts:assertFeature` 的口径在处理器里拦（读写都过）。
 * 本轮只做「写路由的服务端 gate」，两版共用本表，A/B 由用户裁决。
 */
import type { LicenseRouteRule } from '../../../packages/server/src/middleware/licenseGuard';

/**
 * MRP 线（个人版 + 企业版共用）的「路由 → 所需功能位」。
 *
 * 只登记**写路由**：`licenseGuard` 对 GET / HEAD / OPTIONS 直接放行（见文件头注），
 * 给读路由配规则会得到一条永不命中的死规则。
 */
/**
 * docs/75（用户裁决修正）：`POST /api/v1/orgs` **移出功能位表，改由 `orgs.ts` 里的
 * `assertLicenseLimit(verify, 'orgCount', …)` 额度闸拦**。
 *
 * 依据 PRD 原文（prd.src.md:90）「多组织｜**限 1 个组织**｜按订阅｜个人版**超限时明确提示**」与
 * :126「尝试新增第二个组织时给出明确提示并拒绝」——这描述的是**额度维度**（个人版**有**这个能力，
 * 上限 1），不是「个人版没这个能力」。真实点击验收（evidence/新增表单真实点击-20261209/）证实：
 * 功能位整条 gate 会①让 `orgLimit` 判定成为死代码（admin 第 2 个组织拿到 FEATURE_NOT_ENTITLED
 * 而不是额度提示）、②让重复编码的 `409 CONFLICT` 不可达。
 * `multi-org` 功能位本身**保留**（许可模型与签发侧仍用它），只是不再整条 gate 该路由。
 * 因此 `multi-org` **不进本表**（orgs 走额度闸）。
 *
 * ⚠️ **docs/92 · 决策 20 订正**：本文件头原写「因此本表**当前为空**」，与实盘**自相矛盾** ——
 * 表里实际曾有 **4 条**（`erp-adapter` 两条 + `open-api` 两条），由
 * `packages/server/test/licenseLimits.test.ts:478` 的 `toHaveLength(4)` 钉住。
 * 读那句注释的人会以为功能位闸没生效（而它确实生效），属决策 20 点名的典型陈旧注释。
 *
 * **docs/94 · 版本档位落地（item 2）**：追加 7 条计划生命周期写路由 → `plan-execution`
 * （`submit` / `confirm` / `reject` / `void` / `release` / `change` / `force-close`），
 * 表由 4 条扩到 **11 条**（ERP 2 + 开放接口 2 + 计划执行 7）。
 *
 * **doc 42 · O4b（用户裁决「处置 ≠ 执行」）**：上句的「计划执行 7 条」自本批起为 **5 条**，
 * `:reject`（驳回）与 `:void`（作废）两条**处置类**动作移出功能位门禁（当时仍受审批人的
 * `confirm-plan` 权限位与 6.1 进入边约束；doc 45 · O4c 案 A 之后主位改为计划员的运算链路位，
 * 审批人凭替代位任一即可，见 `guardRules.ts`）→ 表由 11 条缩为 **9 条**（ERP 2 + 开放接口 2 + 计划执行 5）。
 * docs/94 的历史登记文字**不回改**，订正注记写在 `20-src/mrp/docs/94-…md` 末尾。
 * 依据：第一批预批 A「确认 / 下达 / 下推闭环归企业版」、PRD 6.3 注记「标准版未签入计划执行类
 * 功能位时，确认与下达动作返回明确的未授权结果，而不是空数据」、18 号 §3.4 / §5⑦ 案 (c)。
 *
 * 本表的**真实覆盖范围**：只登记「PRD 1.4 矩阵 / 已批决策写明某版本**不提供**该能力」的写路由。
 * 其余功能位暂无可挂路由 —— `webhook` / `scheduled-run` 在 MRP 线**无任何路由**；
 * `ai-suggestion` / `mcp` **PRD 明确两版都有 → 永不进本表**，其读写侧由 handler 内
 * `requireFeatureForHandler` 断言（docs/96；门禁在业务层而非 `licenseGuard` 路由表）。
 * 装配仍传同一份（两版共用，表可以为空也不会炸），规则↔路由一致性机检
 * 与「不得把 orgs 加回功能位表」的反向探针见 `licenseFeatureRoutes.test.ts`。
 */
export const MRP_LICENSE_RULES: readonly LicenseRouteRule[] = [
  /**
   * docs/78（功能位清单 I-1 前半）：ERP 适配器配置的写路由 → `erp-adapter` 功能位。
   * 与 orgs 的「额度维度」（docs/75）不同：PRD 1.4 矩阵对 ERP 适配器的原话是
   * 「个人版**不提供** / 企业版**支持**」——真正的「个人版没这个能力」，按功能位整条拦是正确口径。
   * handler 内另有 `assertFeature` 二次判定（读写都过，照滚动线 integration/deps.ts `assertFeature`
   * 先例——已核实存在且行为如此：未签 → 403 FEATURE_NOT_ENTITLED + details.feature）。
   * 双闸并存：licenseGuard 先拦（中间件层），handler 后核（业务层二次判定）。
   */
  { path: '/api/v1/integration/erp/config', method: 'PUT', feature: 'erp-adapter' },
  { path: '/api/v1/integration/erp/config', method: 'DELETE', feature: 'erp-adapter' },
  // docs/81（I-2）：开放接口令牌签发/吊销 → `open-api`（PRD 1.4「开放接口：个人版不提供」——
  // 真正的功能位维度）。**只登记写方法**：GET 是读路由（licenseGuard 对 GET 放行的既有不变量，
  // docs/56 机检「只登记写路由」），GET 的功能位由 handler 内 assertFeature 承担（读写都过）。
  { path: '/api/v1/integration/api/tokens', method: 'POST', feature: 'open-api' },
  { path: '/api/v1/integration/api/tokens/{id}', method: 'DELETE', feature: 'open-api' },
  /**
   * docs/94（item 2 · 版本档位落地）：计划生命周期写路由 → `plan-execution`。
   *
   * ⚠️ **doc 42 · O4b 用户裁决「处置 ≠ 执行」已把本组由 7 条缩为 5 条**：
   *  - 仍门禁（执行闭环：把建议推成对外有效的后果）：`:submit` / `:confirm` / `:release` /
   *    `:change` / `:force-close`；
   *  - **不再门禁（处置：把一条错误建议撤出流程，零下游单据、零投放、零 ERP 回写）**：
   *    `:reject`（待审核 → 建议）、`:void`（建议 / 待审核 → 已作废）。
   *    两条**仍受 6.3 权限位与 6.1 进入边约束**（见 `guardRules.ts`）：**拆的是能力档位、不是鉴权**。
   *    角色层由 **doc 45 · O4c（案 A）**补齐：处置两条的权限位取计划员持有的运算链路位，
   *    并以「任一即可」保留审批人原有的确认计划位 ⇒ **标准版的计划员与审批人都能直接驳回 / 作废**，
   *    不必买企业版；只读与接口调用方仍被 roleGuard 以 `403 FORBIDDEN` 拦下
   *    （守卫顺序 resolveSession → **roleGuard** → rateLimit → licenseGuard，到不了档位判定）。
   *  - 归属的**唯一判定**在 `@mrp/core` 状态机表的 `executionGated` 字段
   *    （`PLAN_EXECUTION_GATED_ACTIONS` / `isPlanExecutionGated()`），本表与界面置灰都从它派生；
   *    一致性由 `licenseFeatureRoutes.test.ts` 与 `licenseLimits.test.ts` 机检钉住，
   *    反向探针钉「把两条加回 gate 必判红」。
   *
   * 口径来源（docs/94 原文，未回改）：
   *  - 第一批预批 A：确认 / 下达 / 下推闭环归企业版；
   *  - PRD 6.3 注记：标准版未签入计划执行类功能位时，确认与下达动作返回明确的未授权结果，
   *    而不是空数据；
   *  - 18 号 §3.4 / §5⑦ 案 (c)：标准版档案不签 `plan-execution` → `hasFeature` 自然为 false →
   *    `403 FEATURE_NOT_ENTITLED`，业务代码一行版本分支都不用写。
   *
   * 路径均以 `{planId}:后缀` 形态登记（`pathMatch.ts` 已验证 `{param}:suffix` 可命中
   * 真实请求路径 `/api/v1/plans/<id>:suffix`）；只登记 POST 写方法，GET 计划查询永不拦。
   * 只读态优先级不变：`licenseGuard` 先判只读（`LICENSE_READ_ONLY`），再判功能位。
   */
  { path: '/api/v1/plans/{planId}:submit', method: 'POST', feature: 'plan-execution' },
  { path: '/api/v1/plans/{planId}:confirm', method: 'POST', feature: 'plan-execution' },
  { path: '/api/v1/plans/{planId}:release', method: 'POST', feature: 'plan-execution' },
  { path: '/api/v1/plans/{planId}:change', method: 'POST', feature: 'plan-execution' },
  { path: '/api/v1/plans/{planId}:force-close', method: 'POST', feature: 'plan-execution' },
];

/** 只读用途：本表的路径清单（机检与「规则↔路由一致性」断言复用，避免两处手抄） */
export function mrpLicenseRulePaths(): string[] {
  return MRP_LICENSE_RULES.map((r) => r.path);
}
