/**
 * 用户角色与权限模型 —— P-04（PRD 6.3「审批与权限矩阵」）。
 *
 * 5 个**单一职责**角色 + 1 个**复合**角色（与 key-portal 的 4 个角色**无关**，不共用）：
 * | 角色 | 关键权限 |
 * |---|---|
 * | 管理员 admin | 管理账号与组织、维护许可；**不能代替审批人确认** |
 * | 审批人 approver | 确认计划、保存运算参数、驳回 |
 * | 计划员 planner | 导入与维护需求、触发运算、提交确认；**参数只读** |
 * | 只读 readonly | 只读查看与导出，不能提交或确认 |
 * | 接口调用方 api-caller | 按组织范围只读；触发运算需单独授权 |
 * | 单人账号 solo | 管理员十项全集 + 确认计划 + 强制关闭 + 保存参数 = **十三项**（PRD 6.3 第六行） |
 *
 * ## `solo` 是什么、不是什么（17 号决策 17，用户已采纳）
 *
 * - **是什么**：个人版「一个人干所有活」的**显式**表达。个人版首次初始化创建的唯一账号
 *   就是 `solo`（`packages/server/src/account/accountStore.ts` 的 `setup()`），
 *   否则 solo 用户装完即点不动「确认 / 驳回 / 作废 / 投放 / 变更 / 强制关闭」——
 *   因为 `admin` **刻意不含** `confirm-plan`（PRD 6.3 的反向约束），主链路会断在最后一环。
 * - **不是什么**：不是第六种职责分工。**不进角色下拉**（`ASSIGNABLE_ROLES` 排除它），
 *   避免用户把自己降级成 `readonly` 后锁死自己（个人版只有一个账号时没有别人能改回来）。
 *   与第一批决策 3（`api-caller` 不建 UI、角色留服务端）同构。
 * - **不受三条反向约束**：PRD 6.3 的适用边界注记写明「管理员不能代替审批人确认、
 *   计划员只读参数、接口调用方触发运算需单独授权」三条**只适用于上述五个单一职责角色**；
 *   `solo` 是复合角色，三条约束对它不适用。
 * - **不随版本档位增减**：PRD 6.3 注记「角色是权限组合，不随版本档位增减；
 *   某个权限位在某个版本是否可用，由 1.4 能力矩阵与许可功能位决定」。
 *   ⚠️ 过渡态：承载「确认 / 下达 / 下推闭环」的 `plan-execution` 功能位**属版本档位重构批次，
 *   本批不建**，因此标准版当前也能用计划确认（能力建全、后续接闸），见 `docs/92`。
 *
 * 硬约束（PRD 2.6）：**鉴权不信任前端传入的组织标识** ——
 * 数据范围一律取自服务端会话。
 */

export const ROLES = ['admin', 'approver', 'planner', 'readonly', 'api-caller', 'solo'] as const;
export type Role = (typeof ROLES)[number];

/**
 * **复合角色**清单（PRD 6.3 第六行）。它们不在角色下拉里出现，
 * 也不受三条反向约束；判定一律走 `permissionsOf()`，不要在这里另抄权限位。
 */
export const COMPOSITE_ROLES = ['solo'] as const;

/**
 * **可指派**角色清单 = `ROLES` 去掉复合角色 —— 角色下拉、用户管理界面与
 * 「角色必须是 … 之一」的报错文案都以这份为准（`packages/server/src/routes/accounts.ts`）。
 *
 * ⚠️ 服务端**仍接受** `solo` 作为 `role` 取值（`setup()` 与存量升级都要写进同一列），
 * 这里排除的只是「给用户挑」的那一份清单；不要把它当成白名单校验用。
 */
export const ASSIGNABLE_ROLES: readonly Role[] = ROLES.filter((role) => role !== 'solo');

export const ROLE_LABEL: Readonly<Record<Role, string>> = {
  admin: '管理员',
  approver: '审批人',
  planner: '计划员',
  readonly: '只读',
  'api-caller': '接口调用方',
  solo: '单人账号',
};

/** 权限位 */
export type Permission =
  | 'read' // 查看全部单据
  | 'export' // 导出
  | 'write-masterdata' // 维护主数据
  | 'write-demand' // 导入与维护需求（预测 / 销售订单）
  | 'write-supply' // 维护供应（库存 / 在途 / 在制）
  | 'trigger-run' // 触发运算
  | 'confirm-plan' // 确认计划（审批人）
  | 'force-close-plan' // 强制关闭已投放的计划订单（审批人；PRD 6.1 支线）
  | 'save-parameters' // 保存运算参数（审批人）
  | 'manage-users' // 账号与角色
  | 'manage-orgs' // 组织
  | 'manage-license' // 许可
  | 'manage-integration'; // ERP 适配器等集成配置（docs/78，PRD 5.9.1「管理员配置连接器」）

/**
 * 管理员的十项权限 —— **单独抽出来是为了让 `solo` 结构上等于「admin 十项 + 计划处置三项」**，
 * 而不是把十三项再抄一遍（抄两份就会漂移，而漂移的表现是「solo 比 admin 少一位」这种
 * 只有实机才看得出来的缺口）。PRD 6.3 第六行逐字：「管理员的全部权限，加上确认计划、
 * 强制关闭计划与保存运算参数，共十三项权限」。
 */
const ADMIN_PERMISSIONS: readonly Permission[] = [
  'read',
  'export',
  'write-masterdata',
  'write-demand',
  'write-supply',
  'trigger-run',
  'manage-users',
  'manage-orgs',
  'manage-license',
  'manage-integration', // docs/78：ERP 适配器配置（PRD 5.9.1「管理员配置连接器」）
  // 刻意不含 confirm-plan / force-close-plan / save-parameters：管理员不能代替审批人确认（PRD 6.3）
];

/**
 * `solo` 在 admin 十项之外补的三项计划处置权（PRD 6.3 第六行）。
 * 注意 `write-masterdata` / `write-demand` / `write-supply` **admin 已有**，
 * 所以 17 号决策 11 的写端点不需要为 `solo` 另加权限位。
 */
const SOLO_EXTRA_PERMISSIONS: readonly Permission[] = [
  'confirm-plan',
  'force-close-plan',
  'save-parameters',
];

/**
 * 角色 → 权限矩阵。
 *
 * 注意 PRD 6.3 的三条**反向约束**（只适用于五个单一职责角色，`solo` 不受约束）：
 *  - 管理员**不能**代替审批人确认（无 `confirm-plan`）
 *  - 计划员**只读**参数（无 `save-parameters`）
 *  - 接口调用方触发运算需**单独授权**（默认无 `trigger-run`）
 *
 * `force-close-plan` 的归属依据（PRD 未逐字点名，取 6.3 的「主要单据」表为准）：
 *  - 6.3 里 **计划订单是审批人的主要单据**（管理员的主要单据是账号/角色/组织/许可/定时任务）；
 *  - 6.1 的强制关闭作用对象正是计划订单（已投放 → 已关闭），且 6.4 要求留痕原因，
 *    属计划处置而非系统配置；
 *  - 因此授予 `approver`，**不授予 admin**——否则与「管理员不能代替审批人处置计划」同源冲突。
 */
const MATRIX: Readonly<Record<Role, readonly Permission[]>> = {
  admin: ADMIN_PERMISSIONS,
  approver: ['read', 'export', 'confirm-plan', 'force-close-plan', 'save-parameters'],
  planner: [
    'read',
    'export',
    'write-demand',
    'write-supply',
    'trigger-run',
    // 刻意不含 save-parameters：计划员参数只读（PRD 6.3）
  ],
  readonly: ['read', 'export'],
  'api-caller': ['read'], // 触发运算需单独授权，见 `grantedPermissions`
  // 复合角色：admin 十项全集 + 三项计划处置权 = 十三项（PRD 6.3 第六行；17 号决策 17）
  solo: [...ADMIN_PERMISSIONS, ...SOLO_EXTRA_PERMISSIONS],
};

export function permissionsOf(role: Role): readonly Permission[] {
  return MATRIX[role];
}

export function hasPermission(role: Role, permission: Permission): boolean {
  return MATRIX[role].includes(permission);
}

/** 用户账号 */
export interface User {
  readonly userId: string;
  readonly account: string;
  readonly displayName: string;
  readonly role: Role;
  /** 可见组织范围；空数组表示仅当前组织 */
  readonly orgIds: readonly string[];
  /** 单独授权的额外权限（PRD 6.3「接口调用方触发运算需单独授权」） */
  readonly grantedPermissions: readonly Permission[];
  readonly status: 'enabled' | 'disabled';
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 有效权限 = 角色权限 ∪ 单独授权 */
export function effectivePermissions(user: User): readonly Permission[] {
  const set = new Set<Permission>([...permissionsOf(user.role), ...user.grantedPermissions]);
  return [...set];
}

export function userCan(user: User, permission: Permission): boolean {
  if (user.status !== 'enabled') return false;
  return effectivePermissions(user).includes(permission);
}

/**
 * 数据范围裁剪（PRD 2.6 硬约束）。
 *
 * **不信任前端传入的组织标识** —— 可见组织一律取自用户档案；
 * 请求里的 `orgId` 只能落在可见范围内，否则拒绝。
 */
export function canAccessOrg(user: User, orgId: string): boolean {
  if (user.status !== 'enabled') return false;
  // 空数组 = 仅当前组织（由会话决定），不额外放行其它组织
  return user.orgIds.length === 0 ? false : user.orgIds.includes(orgId);
}

/** 断言权限；越权抛 `FORBIDDEN`（PRD 2.6「越权返回明确错误而不是空数据」） */
export class PermissionError extends Error {
  override readonly name = 'PermissionError';
  constructor(
    readonly code: 'FORBIDDEN',
    override readonly message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function assertPermission(user: User, permission: Permission): void {
  if (!userCan(user, permission)) {
    throw new PermissionError('FORBIDDEN', `当前角色 ${ROLE_LABEL[user.role]} 无 ${permission} 权限。`, {
      role: user.role,
      requiredPermission: permission,
    });
  }
}

/**
 * 「任一即可」的权限断言（doc 45 · O4c）。
 *
 * 只为一件事存在：**一条写路由由两个角色共同持有，而词表里没有任何一位恰好只属于这两方**。
 * 计划订单的处置动作（驳回 / 作废）按用户裁决要交给计划员（`trigger-run`），
 * 但 PRD 6.3 又把「驳回」逐字写在审批人的关键权限里（`confirm-plan`）——
 * 换成单一位必然**静默丢掉另一方**。任一即可是唯一同时保住两侧的写法。
 *
 * ⚠️ 使用边界（别把它当成「宽松开关」）：
 *  - 只在 `guardRules` 里对**显式登记了 `alsoAccepted` 的条目**生效，其余条目仍走 `assertPermission` 单位判定；
 *  - 候选位必须都是**写权限位**（不得把 `read` / `export` 塞进来当兜底，那等于写路由只需登录）；
 *    机检见 `packages/server/test/roleGuardCoverage.test.ts`；
 *  - 错误信息把**全部**候选位列出来，界面文案要能让用户知道该找谁开通哪一位。
 */
export function assertAnyPermission(user: User, permissions: readonly Permission[]): void {
  const list = [...new Set(permissions)];
  if (list.length === 0) {
    throw new PermissionError('FORBIDDEN', '权限规则未声明任何权限位，按 fail-closed 拒绝。', { role: user.role });
  }
  if (list.some((permission) => userCan(user, permission))) return;
  throw new PermissionError('FORBIDDEN', `当前角色 ${ROLE_LABEL[user.role]} 无 ${list.join(' / ')} 中的任何一项权限。`, {
    role: user.role,
    requiredPermission: list[0]!,
    requiredPermissions: list,
  });
}

export function assertOrgAccess(user: User, orgId: string): void {
  if (!canAccessOrg(user, orgId)) {
    throw new PermissionError('FORBIDDEN', `无权访问组织 ${orgId}。`, {
      role: user.role,
      orgId,
      visibleOrgs: user.orgIds,
    });
  }
}

/** 密码策略：最少 8 位（本地账号体系；key-portal 管理侧是另一套） */
export const PASSWORD_MIN_LENGTH = 8;

export function validatePassword(password: string): { ok: boolean; reason: string | null } {
  if (password.length < PASSWORD_MIN_LENGTH) {
    return { ok: false, reason: `密码至少需要 ${PASSWORD_MIN_LENGTH} 个字符` };
  }
  return { ok: true, reason: null };
}
