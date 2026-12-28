/**
 * MRP 线两个服务入口**共用**的守卫声明（docs/49）。
 *
 * 为什么要单独成文件：个人版与企业版必须同一份口径。
 * 上一轮就是因为在 `apps/enterprise/server/main.ts` 里**根本没接 roleGuard**，
 * 权限位在服务端形同虚设（任何已登录低权账号都能调管理写接口）；
 * 把规则抽到一处后，两版想漏接都会被抓（见 `packages/server/test/publicPathPolicy.test.ts`）。
 *
 * 两条硬规矩，由机检长期钉住：
 * 1. **每条免登录声明都必须带 method**（`roleGuard` 已 method-aware）；
 *    旧写法 `/api/v1/auth/*`、`/api/v1/license/*` 这类前缀通配等于
 *    「该路径下任何方法的写接口都匿名可达」——将来加一个
 *    `POST /api/v1/license/import` 就会静默变成未登录可调。
 * 2. 每条免登录声明都必须**命中至少一个已注册路由**（防过期条目继续开口子）。
 */
import type { Permission } from '@mrp/core';

/**
 * 免登录条目类型（与 `roleGuard` 的 `PublicPathDecl` 结构一致）。
 * 这里就地声明而不去改 `@mrp/server` 的桶导出：本文件只描述**数据形状**，
 * 语义（字符串=方法不限、对象带 method 才精确）由 `roleGuard` 唯一实现，
 * 并由 `publicPathPolicy.test.ts` 的行为断言锁住，不会两套漂移。
 */
export type PublicPathDecl = string | { readonly path: string; readonly method?: string };

export interface RoleRule {
  readonly path: string;
  readonly method?: string;
  readonly permission: Permission;
  /**
   * 任一即可的替代权限位（doc 45 · O4c；语义与 `roleGuard.ts` 的同名字段一致）。
   * **只允许给处置两条路由用**，且候选位必须是写权限位——机检见
   * `packages/server/test/roleGuardCoverage.test.ts` 的「alsoAccepted 不许放宽成读位」断言。
   */
  readonly alsoAccepted?: readonly Permission[];
}

/**
 * 匿名可达（引导类）—— 登录流程本身必须能在没有会话时调用。
 * 逐条带 method，`auth/setup` 是一次性初始化（`accountStore.setup` 在已有账号时抛 CONFLICT）。
 */
export const BOOTSTRAP_PUBLIC_PATHS: readonly PublicPathDecl[] = [
  { path: '/api/v1/auth/status', method: 'GET' },
  { path: '/api/v1/auth/login', method: 'POST' },
  { path: '/api/v1/auth/setup', method: 'POST' },
  { path: '/api/v1/auth/logout', method: 'POST' },
  // 批12（doc 103）：DSH SSO 握手——匿名可达但**自带共享密钥 HMAC 验签**（密钥未配时路由不注册=404，
  // 公开声明无副作用）；与 login/setup 同为「自持认证」的引导端点
  { path: '/api/v1/auth/sso', method: 'POST' },
];

/**
 * 仅个人版追加的匿名条目 —— 未激活时也要能自助激活（§1.3「未激活：只能访问激活页」，
 * `licenseGuard` 对这三条也恒放行）。
 *
 * ⚠️ **本轮收紧时查到的实情**：收紧前 guard 的白名单里还写着
 * `/api/v1/license`、`/api/v1/license/*`、`/api/v1/session` 三条，
 * 但装配层 `resolveSession` 用的是**另一份精确 Set**（不含这三条），
 * 所以它们一直是**空转条目**：运行时这三个接口仍然要求登录（实测 401）。
 * 也就是说：① 收紧前不存在「匿名可调的写接口」这个 P0；
 * ② 但两份清单不一致，任何人都可能误以为 license 是匿名可读的 ——
 * 现在把两份清单合成一处（Set 由本文件派生），并删掉这三条空转声明。
 */
export const PERSONAL_ACTIVATION_PUBLIC_PATHS: readonly PublicPathDecl[] = [
  { path: '/api/v1/activation/activate', method: 'POST' },
  { path: '/api/v1/activation/renew', method: 'POST' },
  { path: '/api/v1/activation/transfer', method: 'POST' },
];

/** 个人版免登录集合（引导四条 + 激活三条） */
export const PERSONAL_PUBLIC_PATHS: readonly PublicPathDecl[] = [
  ...BOOTSTRAP_PUBLIC_PATHS,
  ...PERSONAL_ACTIVATION_PUBLIC_PATHS,
];

/** 企业版免登录集合（只有引导类，激活面在本机不做） */
export const ENTERPRISE_PUBLIC_PATHS: readonly PublicPathDecl[] = [...BOOTSTRAP_PUBLIC_PATHS];

/** 只按路径名取集合（会话解析阶段拿不到方法） */
export function publicPathNames(rules: readonly PublicPathDecl[]): string[] {
  return rules.map((r) => (typeof r === 'string' ? r : r.path));
}

/**
 * 权限位规则表（两版共用）。
 * 口径依据：PRD 6.3 主要单据表 + 各功能点；`read` 规则一律显式带 method
 * （上一轮机检禁止「无 method 的只读兜底」，否则新写路由会静默降级）。
 */
export const MRP_ROLE_RULES: readonly RoleRule[] = [
  { path: '/api/v1/runs', method: 'POST', permission: 'trigger-run' },
  { path: '/api/v1/plans/*:confirm', method: 'POST', permission: 'confirm-plan' },
  // PRD 6.1 支线：已投放 → 已关闭（归审批人，依据见 core/roles.ts 的 6.3 注释）
  { path: '/api/v1/plans/*:force-close', method: 'POST', permission: 'force-close-plan' },
  /*
   * docs/91 · M2 · A-4：PRD 6.1 状态机其余动作的写路由。
   * 权限位归属的唯一一份在 `core/domain/plan/planOrderStatus.ts` 的 `PLAN_ORDER_TRANSITIONS[].permission`，
   * 此处按它登记（**不自创权限位**，词表仍是 roles.ts 的**十三位** ——
   * O-2 订正：原文写「十二位」，那是 docs/78 加 `manage-integration` 之前的计数；
   * 实盘 13 位由 `packages/core/test/p04Roles.test.ts` 的「词表共十三位」断言钉住）：
   *  - 提交确认 → `trigger-run`：PRD 6.3 逐字把「提交确认」列为计划员关键权限；
   *  - 变更 / 投放 → `confirm-plan`：计划订单是审批人的主要单据（6.3）；
   *  - **驳回 / 作废 → `trigger-run`（任一即可再接受 `confirm-plan`）**：doc 45 · O4c 用户裁决
   *    「处置 ≠ 执行」的角色层落地，依据同上表的 `alsoAcceptedPermissions`。
   * fail-closed 守卫要求显式声明：漏登记的新写路由一律 403 ROUTE_RULE_MISSING，不会静默放行。
   */
  { path: '/api/v1/plans/*:submit', method: 'POST', permission: 'trigger-run' },
  /*
   * doc 45 · O4c（用户裁决「处置 ≠ 执行」的角色层）：驳回 / 作废的主位换成计划员持有的
   * `trigger-run`（与 `:submit` / `:lock` 同族），并用 `alsoAccepted` 保住审批人的
   * `confirm-plan`——PRD 6.3 把「驳回」逐字列在审批人关键权限里，只换一个位会静默丢掉审批人能力。
   * 归属的唯一一份仍在 `core/domain/plan/planOrderStatus.ts`（`permission` +
   * `alsoAcceptedPermissions`），此处按它登记；两侧一致性由
   * `packages/server/test/m2PlanLifecycle.test.ts` 与 `apps/personal/test/exceptionWorkbenchHttp.test.ts` ⑧ 钉住。
   * ⚠️ 已登记的推论：管理员也持 `trigger-run`，因此可处置（能撤回建议，仍不能确认 / 投放 / 变更）。
   */
  { path: '/api/v1/plans/*:reject', method: 'POST', permission: 'trigger-run', alsoAccepted: ['confirm-plan'] },
  { path: '/api/v1/plans/*:void', method: 'POST', permission: 'trigger-run', alsoAccepted: ['confirm-plan'] },
  { path: '/api/v1/plans/*:release', method: 'POST', permission: 'confirm-plan' },
  { path: '/api/v1/plans/*:change', method: 'POST', permission: 'confirm-plan' },
  /*
   * doc 41 · A-5：建议锁定 / 解锁（PRD 6.4 / 5.7.1）。
   * 权限位取 `trigger-run`（计划员），依据与「提交确认」同一条：PRD 6.3 把「提交确认」逐字
   * 列为计划员关键权限而词表无专用位，遂取计划员的运算链路位（`core/roles.ts` 已登记该先例）；
   * 锁定同样是计划员对本轮建议的自助动作，**不是审批**（不进 `confirm-plan`），
   * 也**不进 `MRP_LICENSE_RULES`**——`plan-execution` 只 gate 会触发执行后果的七条状态迁移动作，
   * 而锁定不改状态、不下推、不回写 ERP，按裁决 C-1「两版都可锁定」实现为不登记功能位。
   */
  { path: '/api/v1/plans/*:lock', method: 'POST', permission: 'trigger-run' },
  { path: '/api/v1/plans/*:unlock', method: 'POST', permission: 'trigger-run' },
  { path: '/api/v1/runs/parameters', method: 'PUT', permission: 'save-parameters' },
  { path: '/api/v1/users', permission: 'manage-users' },
  { path: '/api/v1/users/*', permission: 'manage-users' },
  { path: '/api/v1/orgs', method: 'POST', permission: 'manage-orgs' },
  { path: '/api/v1/orgs/*', method: 'PUT', permission: 'manage-orgs' },
  // 只读兜底一律显式 GET
  { path: '/api/v1/audit', method: 'GET', permission: 'read' },
  { path: '/api/v1/backups', method: 'GET', permission: 'read' },
  { path: '/api/v1/backups/*', method: 'GET', permission: 'read' },
  { path: '/api/v1/master/*', method: 'GET', permission: 'read' },
  { path: '/api/v1/demand/*', method: 'GET', permission: 'read' },
  { path: '/api/v1/supply/*', method: 'GET', permission: 'read' },
  { path: '/api/v1/ai/*', method: 'GET', permission: 'read' },
  { path: '/api/v1/mcp/*', method: 'GET', permission: 'read' },
  { path: '/api/v1/integration/*', method: 'GET', permission: 'read' },
  /*
   * docs/91 · M2 · A-15：主数据 / 需求 / 供应的**录入·编辑·删除**通道（14 号清单
   * 「`/master/*`、`/demand/*`、`/supply/*` 不能录入/编辑/删除」）。
   *
   * 为什么用**三条前缀规则**而不是逐条登记九个域 × 三个方法 = 二十七条：
   *  - fail-closed 守卫按 `routes.find()` 首命中，前缀规则对**今后新增**的
   *    `/master|demand|supply` 写路由同样生效 —— 逐条登记则会漏，漏了就是 403；
   *  - 权限位按「数据域」归属，与 PRD 6.3 的三位写权限一一对应，不新造权限位；
   *  - 规则表短，评审能一眼看完（逐条登记会把这张表撑到看不见重点）。
   *
   * 权限位归属（`core/domain/platform/roles.ts` 的**十三位**词表；O-2 订正，原写「十二位」）：
   *  - `write-masterdata` → 物料 / BOM / 伙伴 / 工作日历（MRP-06..09，管理员与计划员的档案面）；
   *  - `write-demand`     → 预测批次与行 / 销售订单行（MRP-10..11，计划员的关键权限）；
   *  - `write-supply`     → 供应批次（MRP-13/14，计划员的关键权限）。
   * 注意：上面 `/api/v1/master/*` 等三条 GET 规则仍带 `method: 'GET'`，
   * **不会被这里的写规则顶掉**（`matchRoleRule` 按 method 过滤），只读面不受影响。
   * 库存快照行与需求池冲销明细**不在本轮写通道内**（快照不可修改 / 冲销只追加，
   * 理由见 `core/application/ports/repositories.ts` 的 `SupplyRepo` 注释与 docs/91 未尽项）。
   */
  { path: '/api/v1/master/*', method: 'POST', permission: 'write-masterdata' },
  { path: '/api/v1/master/*', method: 'PUT', permission: 'write-masterdata' },
  { path: '/api/v1/master/*', method: 'DELETE', permission: 'write-masterdata' },
  { path: '/api/v1/demand/*', method: 'POST', permission: 'write-demand' },
  { path: '/api/v1/demand/*', method: 'PUT', permission: 'write-demand' },
  { path: '/api/v1/demand/*', method: 'PATCH', permission: 'write-demand' }, // doc 76：销售订单部分更新（缺省回落原值）
  // doc 91-⑤：`demand/*:unapprove` 死规则已删——单段通配 `*` 后带后缀 `:unapprove` 匹配不到多段真实路径
  // `/orders/lines/L1:unapprove`，首命中永远被 :164 `demand/* POST` 拿走（同权限位）⇒ 该规则恒不生效，删除（实证见 doc 93 §MF-5）。
  { path: '/api/v1/demand/*:close', method: 'POST', permission: 'write-demand' }, // doc 88 · UX 快赢：关单专用动作（仅 approved 可关，写审计）
  { path: '/api/v1/production-orders/*', method: 'POST', permission: 'write-demand' }, // doc 88 · 投放生成链：生产订单四态动作（:confirm/:close/:cancel）
  { path: '/api/v1/demand/*', method: 'DELETE', permission: 'write-demand' },
  { path: '/api/v1/supply/*', method: 'POST', permission: 'write-supply' },
  { path: '/api/v1/supply/*', method: 'PUT', permission: 'write-supply' },
  { path: '/api/v1/supply/*', method: 'DELETE', permission: 'write-supply' },
  // docs/78：ERP 适配器配置的写路由（fail-closed 守卫要求显式声明；缺 manage-integration → 403）
  { path: '/api/v1/integration/erp/config', method: 'PUT', permission: 'manage-integration' },
  { path: '/api/v1/integration/erp/config', method: 'DELETE', permission: 'manage-integration' },
  // docs/81（I-2）：开放接口令牌管理（同一管理面权限位，不另造第二个）
  { path: '/api/v1/integration/api/tokens', method: 'POST', permission: 'manage-integration' },
  { path: '/api/v1/integration/api/tokens/{id}', method: 'DELETE', permission: 'manage-integration' },
  { path: '/api/v1/integration/api/tokens', method: 'GET', permission: 'manage-integration' },
  /*
   * docs/96 · M3：AI 建议与 MCP 六工具路由（fail-closed：新增写路由必须显式登记）。
   * 归属口径（docs/96 最新口径；AI 建议由运算完成路径自动生成，无手动生成端点）：
   *  - 驳回 → `write-demand`（计划员维护需求的关键权限；管理员与 solo 亦有）；
   *  - 采纳 / 进入确认流程 → 外层只登记基础 `read`，handler 内按建议类型与功能位细判：
   *    参数调整类采纳 = 写入运算参数，要求 `save-parameters`（approver / solo 有，planner/admin/readonly/api-caller 无 → 403）；
   *    下单/催交浅采纳要求 `write-demand`；进入确认流程要求 `plan-execution` 功能位
   *    （标准版 403 FEATURE_NOT_ENTITLED）+ `trigger-run`（与计划提交确认同权限位）；
   *  - MCP invoke → 外层基础 `read`，handler 内按工具要求 `read` / `trigger-run` / `export`
   *    判权限并写日志（无权限结果 no-permission，保证无权限调用也能留日志）；
   *  - MCP 日志清理 → 仅 `manage-orgs` 可调（按 retentionDays 清理过期日志并写审计）。
   */
  { path: '/api/v1/ai/suggestions/{id}:adopt', method: 'POST', permission: 'read' },
  { path: '/api/v1/ai/suggestions/{id}:reject', method: 'POST', permission: 'write-demand' },
  { path: '/api/v1/ai/suggestions/{id}:enter-confirm', method: 'POST', permission: 'read' },
  { path: '/api/v1/mcp/tools/{toolName}:invoke', method: 'POST', permission: 'read' },
  { path: '/api/v1/mcp/logs:purge', method: 'POST', permission: 'manage-orgs' },
  /*
   * item 46 · AI 原生 R1：Agent 会话 / 消息 / 审批 / 能力目录（两版共用）。
   * 外层只登记基础 `read`（让无权限/未订阅调用进入 handler 返回**业务语言**事件或 403 业务提示，
   * 不暴露功能位/权限码）：工具执行按工具权限 read / trigger-run / export 在 handler 与审批执行器内二次判定；
   * 审批批准后的真实写操作复用既有运算/导出审计与事务；只读态由 licenseGuard 统一拦截。
   */
  { path: '/api/v1/agent/sessions', method: 'POST', permission: 'read' },
  { path: '/api/v1/agent/sessions/{id}/messages', method: 'POST', permission: 'read' },
  { path: '/api/v1/agent/sessions/{sessionId}/approvals/{approvalId}', method: 'POST', permission: 'read' },
  { path: '/api/v1/agent/*', method: 'GET', permission: 'read' },
  // 备份/导出产物：属数据可携出能力，挂 export（D-AUTH-01）
  { path: '/api/v1/backup', method: 'POST', permission: 'export' },
  /*
   * item 10 · M4 · A-8：按视图 / 期间导出 xlsx（GET + JSON base64）。
   * 显式挂 `export` 权限（PRD 5.7 / 3.4：只读也可导出，但 `api-caller` 无 export → 403）；
   * GET 未被任何既有规则命中时会按「读方法默认放行」处理，因此必须显式登记这一条。
   */
  { path: '/api/v1/export/view', method: 'GET', permission: 'export' },
  { path: '/api/v1/setup/steps/*:complete', method: 'POST', permission: 'write-masterdata' },
  { path: '/api/v1/setup/steps/*:reopen', method: 'POST', permission: 'write-masterdata' },
  { path: '/api/v1/setup/sample-data:load', method: 'POST', permission: 'write-masterdata' },
  // 清除示例数据会删业务行，门槛高于录入
  { path: '/api/v1/setup/sample-data:purge', method: 'POST', permission: 'manage-orgs' },
  // 批32 · 跨端契约：引导个人进度写入（用户 × 组织；组织就绪状态仍在组织级端点）
  { path: '/api/v1/setup/progress/user', method: 'POST', permission: 'write-masterdata' },
  { path: '/api/v1/runs/*:retry', method: 'POST', permission: 'trigger-run' },
  { path: '/api/v1/runs/*:replay', method: 'POST', permission: 'trigger-run' },
  /*
   * doc 48 · P1-1（A-6）：what-if 试算——**写方法、只读语义**，权限位沿用 `trigger-run`
   * （与「触发运算 / 重放」同族：能发起推演的人就能发起运算）。
   * 它**不进** `MRP_LICENSE_RULES`（档位在 `apps/personal/server/licenseRules.ts`）：
   * PRD 1.4 把试算划成两版都有（只读推演，不产生任何计划态），
   * 标准版靠 `plan-execution` 缺位天然不可下推，不需要为它新增功能位。
   */
  { path: '/api/v1/runs/what-if', method: 'POST', permission: 'trigger-run' },
  // 切换当前组织是会话级动作：真正的闸门是路由内的 canAccessOrg（可见组织范围）
  { path: '/api/v1/session/org', method: 'POST', permission: 'read' },
];
