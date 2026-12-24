/**
 * 计划订单状态机 —— PRD 6.1（单据状态机 · 图 7）/ 6.3（审批与权限矩阵）/ 6.4（变更、版本与审计）。
 *
 * **A-1 缺口**：改造前计划订单状态只有五值枚举与两处**裸写**：
 *  - `POST /api/v1/plans/{id}:confirm` 直接 `updateOrderStatus(id, 'confirmed')`，**不做任何进入边判定**；
 *  - `POST /api/v1/plans/{id}:force-close` 把进入边判定抄在路由里（只认「已投放」）。
 * 于是「哪些动作从哪些状态出发、到哪里、要不要原因」没有唯一一份实现，
 * 新增动作（提交确认 / 驳回 / 作废 / 变更 / 投放）只能各写各的。
 *
 * 本模块把 6.1 的状态表与 6.4 的四条支线收成**唯一一份状态机**：
 *
 * | 状态 | 允许动作 | 进入条件 | 退出条件 |
 * |---|---|---|---|
 * | 建议 | 提交确认、作废 | 运算产出 | 提交确认或被下一轮重算覆盖 |
 * | 待审核 | 审批通过、驳回 | 建议态提交 | 审批通过或驳回 |
 * | 已确认 | 投放、变更 | 审批通过 | 投放或变更生成新版本 |
 * | 已投放 | 强制关闭 | 投放成功 | 执行完毕或强制关闭 |
 * | 已关闭 | 无 | 执行完毕或强制关闭 | 终态 |
 *
 * 四条支线（6.4）：
 *  - **驳回**：待审核 → 建议（退回计划员修改后重新提交）。
 *    口径说明：6.1 的「已关闭」进入条件只写了「执行完毕或强制关闭」，
 *    故驳回**不**落到已关闭；落回建议是唯一不与状态表冲突的解释，
 *    已在 `docs/90` 登记为待产品确认项。
 *  - **作废**：仅建议与待审核可作废，**不可恢复**（6.4）。领域侧用独立生命周期态
 *    `voided` 表达「终态且不可恢复」；持久化在 M2 落地（迁移 0013 给 `plan_order` 补
 *    `voided` / `void_reason` / `voided_by` / `voided_at` 四列，**不改 6.1 的五值枚举**），
 *    落库口是 `PlanRepo.voidOrder()`，编排在 `application/usecases/planLifecycle.ts`。
 *  - **变更**：已确认 → 生成**新版本**并保留旧版本，记录变更字段、原因与操作人（6.4）。
 *    纯函数 `createPlanOrderRevision()` 产出「旧版留痕 + 新版草稿 + 变更记录」；
 *    落库在 M2 落地：新版**新增一行**，旧版行打 `superseded_by` 标记（迁移 0013），
 *    编排在 `application/usecases/planLifecycle.ts` 的 `changePlanOrder()`。
 *  - **强制关闭**：已投放 → 已关闭，原因必填（6.1 / 6.4）。
 *
 * 「执行完毕」在 6.1 里是**退出条件**而不是允许动作，故不建动作（不自创 PRD 没有的动作）。
 */
import { DomainError } from '../errors/codes';

/** PRD 6.1 五态（与落库 `plan_order.status` 枚举同集合，原词不改字） */
export const PLAN_ORDER_STATES = ['suggested', 'pending-review', 'confirmed', 'released', 'closed'] as const;
export type PlanOrderState = (typeof PLAN_ORDER_STATES)[number];

/** 中文标签（PRD 原词） */
export const PLAN_ORDER_STATE_LABELS: Readonly<Record<PlanOrderState, string>> = {
  suggested: '建议',
  'pending-review': '待审核',
  confirmed: '已确认',
  released: '已投放',
  closed: '已关闭',
};

/**
 * 作废后的生命周期态（6.4「仅建议与待审核可作废，不可恢复」）。
 * **不是**落库枚举值：`plan_order.status` 只有五值（PRD 6.1 原词，不得改字），
 * 作废由 0013 补的 `voided` 标记列表达（1 = 已作废）。
 * 领域侧用它表达「终态且不可恢复」；读取侧的换算见 `planLifecycle` 的 `lifecycleOf()`。
 */
export const PLAN_ORDER_VOIDED = 'voided';
export type PlanOrderLifecycle = PlanOrderState | typeof PLAN_ORDER_VOIDED;
export const PLAN_ORDER_VOIDED_LABEL = '已作废';

/** 允许动作（PRD 6.1「允许动作」列 + 6.4 四条支线） */
export const PLAN_ORDER_ACTIONS = [
  'submit',
  'approve',
  'reject',
  'void',
  'release',
  'change',
  'force-close',
] as const;
export type PlanOrderAction = (typeof PLAN_ORDER_ACTIONS)[number];

/** 动作中文标签（PRD 原词） */
export const PLAN_ORDER_ACTION_LABELS: Readonly<Record<PlanOrderAction, string>> = {
  submit: '提交确认',
  approve: '审批通过',
  reject: '驳回',
  void: '作废',
  release: '投放',
  change: '变更',
  'force-close': '强制关闭',
};

/** 一条状态迁移规则 */
export interface PlanOrderTransition {
  readonly action: PlanOrderAction;
  readonly label: string;
  /** 允许的进入状态 */
  readonly from: readonly PlanOrderLifecycle[];
  readonly to: PlanOrderLifecycle;
  /** 是否必须填写原因（6.4：作废 / 变更 / 强制关闭要记录原因与操作人） */
  readonly requiresReason: boolean;
  /**
   * 权限位（PRD 6.3）。**M2 起七条动作全部接入 `guardRules`**，故不再出现 `null`。
   *
   * 归属口径（沿用 `roles.ts` 里 `force-close-plan` 的既有先例：PRD 未逐字点名的动作，
   * 取 6.3「主要单据」表为准 —— 计划订单是审批人的主要单据）：
   *  - 审批通过 / 变更 / 投放 → `confirm-plan`（审批人）；
   *    强制关闭 → `force-close-plan`（审批人，既有）；
   *  - **驳回 / 作废 → `trigger-run`，并任一即可接受 `confirm-plan`**（doc 45 · O4c 用户裁决案 A，
   *    见下面 `alsoAcceptedPermissions` 的注释）；
   *  - 提交确认 → `trigger-run`（计划员）：6.3 逐字把「提交确认」列为计划员关键权限，
   *    但权限词表里没有它的专用位，取计划员的运算链路位，**不自创权限位**
   *    （需要更细的闸门时走 `grantedPermissions` 单独授权补位）。
   */
  readonly permission: string | null;
  /**
   * **任一即可**的替代权限位（doc 45 · O4c，用户裁决案 A）。
   *
   * 只为处置两条（驳回 / 作废）而存在：裁决要求计划员能处置自己算出来的建议
   * （`trigger-run` 是计划员持有的既有位，不新造位、词表仍十三位），
   * 而 PRD 6.3 又把「驳回」逐字写在审批人的关键权限里（`confirm-plan`）。
   * 实读 `platform/roles.ts`：`approver = [read, export, confirm-plan, force-close-plan, save-parameters]`
   * ——**审批人不含 `trigger-run`**；`planner` 也不含 `confirm-plan`；两者交集只有 `read` / `export`
   * 两个读位（用它 gate 写路由等于「写只需登录」，直接违反 fail-closed 纪律）。
   * 因此把单位换成任一位是唯一同时满足「计划员可处置」与「不静默丢审批人能力」的写法。
   *
   * ⚠️ 两条已知且已登记的推论（不是疏漏）：
   *  1. **管理员同样获得处置权**——`planner` 的位集是 `admin` 位集的真子集
   *     （`roles.ts` 的 `ADMIN_PERMISSIONS` 含 `trigger-run`），在不新增位的前提下
   *     「计划员可」与「管理员不可」在数学上不可同时成立；
   *     6.3 的反向约束原文只禁「代替审批人**确认**」，而确认 / 投放 / 变更 / 强制关闭
   *     仍要求 `confirm-plan` / `force-close-plan`（管理员两者皆无）⇒ 管理员能撤回建议、
   *     不能把建议放行，约束仍然成立；
   *  2. 处置仍是**状态机动作**，进入边与原因口径不变（6.1 / 6.4）。
   */
  readonly alsoAcceptedPermissions?: readonly string[];
  /**
   * 该动作是否属**计划执行闭环**（受许可功能位 `plan-execution` 门禁）。
   *
   * 用户裁决（doc 42 · O4b）：**处置 ≠ 执行**。
   *  - `true`：动作会把建议推成对外有效的执行后果（提交进审批链、确认成立、投放 / 下推 /
   *    回写、改期生成新版、强制关闭已投放行）——这些是 PRD 1.4「确认 / 下达 / 下推闭环归企业版」
   *    与 docs/94 门禁所指的「执行」；
   *  - `false`：**驳回**（待审核 → 建议，回到计划员手上）与**作废**（建议 / 待审核 → 已作废）
   *    只是把一条错误建议**撤出流程**，不生成任何下游单据、不投放、不回写 ERP；
   *    标准版连「拒绝自己算错的东西」都做不到，等于强迫用户对错建议走完流程。
   *
   * ⚠️ 这里只是**声明归属**，真正的拦截在两处：服务端 `apps/personal/server/licenseRules.ts`
   * 的路由 → 功能位表（`licenseGuard` 判定），以及界面的置灰逻辑。
   * 两处都必须从本表派生，**不许各写一份动作名单**（分叉的表现是「界面能点但接口 403」或反之）。
   * 判定一律走 `isPlanExecutionGated()`，且**不含任何版本（edition）分支**——
   * 档位差异完全由许可的 `features` 集合自然决定。
   */
  readonly executionGated: boolean;
  /** 说明（界面与错误消息共用） */
  readonly note: string;
}

/** 状态迁移表 —— **唯一一份**，接入层与界面都从这里派生可执行动作 */
export const PLAN_ORDER_TRANSITIONS: readonly PlanOrderTransition[] = [
  {
    action: 'submit',
    label: '提交确认',
    from: ['suggested'],
    to: 'pending-review',
    requiresReason: false,
    permission: 'trigger-run',
    executionGated: true,
    note: '计划员触发运算产出后提交确认（6.1 / 6.3）。',
  },
  {
    action: 'approve',
    label: '审批通过',
    from: ['pending-review'],
    to: 'confirmed',
    requiresReason: false,
    permission: 'confirm-plan',
    executionGated: true,
    note: '审批人审批通过（6.1 / 6.3）。',
  },
  {
    action: 'reject',
    label: '驳回',
    from: ['pending-review'],
    to: 'suggested',
    requiresReason: true,
    // doc 45 · O4c：主位取计划员的运算链路位（与「提交确认」「锁定」同族，6.3 逐字列给计划员），
    // 审批人凭 `confirm-plan` 仍可驳回（6.3 审批人行原文）——任一即可，两侧都不丢。
    permission: 'trigger-run',
    alsoAcceptedPermissions: ['confirm-plan'],
    executionGated: false,
    note: '审批人驳回，退回建议态修改；原因必填（6.4 留痕口径）。',
  },
  {
    action: 'void',
    label: '作废',
    from: ['suggested', 'pending-review'],
    to: PLAN_ORDER_VOIDED,
    requiresReason: true,
    // doc 45 · O4c：同驳回。作废不可恢复，但它是「把错建议撤出流程」而非放行，
    // 故与驳回同组；审批人仍可通过 `confirm-plan` 作废。
    permission: 'trigger-run',
    alsoAcceptedPermissions: ['confirm-plan'],
    executionGated: false,
    note: '仅建议与待审核可作废，不可恢复；原因与操作人留痕（6.4）。',
  },
  {
    action: 'release',
    label: '投放',
    from: ['confirmed'],
    to: 'released',
    requiresReason: false,
    permission: 'confirm-plan',
    executionGated: true,
    note: '已确认计划投放执行（6.1）。',
  },
  {
    action: 'change',
    label: '变更',
    from: ['confirmed'],
    to: 'suggested',
    requiresReason: true,
    permission: 'confirm-plan',
    executionGated: true,
    note: '已确认计划变更：生成新版本并保留旧版本，记录变更字段、原因与操作人（6.4）；新版本回到建议态重新走审批链路。',
  },
  {
    action: 'force-close',
    label: '强制关闭',
    from: ['released'],
    to: 'closed',
    requiresReason: true,
    permission: 'force-close-plan',
    executionGated: true,
    note: '只有已投放可强制关闭；建议 / 待审核走作废支线（6.1 / 6.4）。',
  },
];

/**
 * 受 `plan-execution` 功能位门禁的**执行类**动作（其余两条是处置类，两版都可做）。
 * 唯一来源是本表的 `executionGated` 字段，不在别处另列名单。
 */
export const PLAN_EXECUTION_GATED_ACTIONS: readonly PlanOrderAction[] = PLAN_ORDER_TRANSITIONS.filter(
  (transition) => transition.executionGated,
).map((transition) => transition.action);

/** 不受功能位门禁的**处置类**动作（驳回 / 作废）：仍受 6.3 权限位与 6.1 进入边约束 */
export const PLAN_DISPOSITION_ONLY_ACTIONS: readonly PlanOrderAction[] = PLAN_ORDER_TRANSITIONS.filter(
  (transition) => !transition.executionGated,
).map((transition) => transition.action);

/**
 * 该动作是否属执行闭环（界面与接入层的唯一判定入口）。
 *
 * ⚠️ **不认识的动作一律返回 `true`（受门禁）**：本函数是「放宽」方向的开关，
 * 拼错动作名 / 未来新增动作而忘了标注归属时，fail-open 的表现是
 * 「标准版突然能用一个本该企业版才有的动作」。宁可多拦一次并由测试暴露，
 * 也不静默放行（与 roleGuard 的 `ROUTE_RULE_MISSING` 同一纪律）。
 */
export function isPlanExecutionGated(action: PlanOrderAction | string): boolean {
  if (!(PLAN_ORDER_ACTIONS as readonly string[]).includes(action)) return true;
  return (PLAN_EXECUTION_GATED_ACTIONS as readonly string[]).includes(action);
}

/** 终态：已关闭（6.1「无允许动作」）与已作废（6.4「不可恢复」） */
export const TERMINAL_STATES: readonly PlanOrderLifecycle[] = ['closed', PLAN_ORDER_VOIDED];

export function isTerminalState(state: PlanOrderLifecycle): boolean {
  return TERMINAL_STATES.includes(state);
}

/** 该状态允许的动作（按状态迁移表顺序） */
export function allowedActions(state: PlanOrderLifecycle): readonly PlanOrderAction[] {
  return PLAN_ORDER_TRANSITIONS.filter((t) => t.from.includes(state)).map((t) => t.action);
}

/** 该状态允许动作的中文标签（界面直接渲染） */
export function allowedActionLabels(state: PlanOrderLifecycle): readonly string[] {
  return allowedActions(state).map((action) => PLAN_ORDER_ACTION_LABELS[action]);
}

/** 是否可作废（6.4：仅建议与待审核） */
export function canVoid(state: PlanOrderLifecycle): boolean {
  return state === 'suggested' || state === 'pending-review';
}

/** 取迁移规则；找不到返回 `null`（动作根本不存在于状态表） */
export function findTransition(action: PlanOrderAction): PlanOrderTransition | null {
  return PLAN_ORDER_TRANSITIONS.find((t) => t.action === action) ?? null;
}

/**
 * 某动作**可接受的权限位集合**（主位在前，替代位次之；`null` 权限 = 空数组 = 不设位门槛）。
 *
 * 服务端守卫与界面 `can()` 都必须用它而不是 `transition.permission`，
 * 否则「任一即可」会在某一侧被当成单位判定（表现是审批人或计划员其中一侧看不见入口 / 点了被拒）。
 */
export function allowedPermissions(action: PlanOrderAction | string): readonly string[] {
  const transition = findTransition(action as PlanOrderAction);
  if (transition === null || transition.permission === null) return [];
  return [transition.permission, ...(transition.alsoAcceptedPermissions ?? [])];
}

/** 状态是否合法（含 `voided` 生命周期态） */
export function isPlanOrderState(state: string): state is PlanOrderLifecycle {
  return (PLAN_ORDER_STATES as readonly string[]).includes(state) || state === PLAN_ORDER_VOIDED;
}

export interface PlanOrderTransitionInput {
  readonly planId?: string;
  readonly from: string;
  readonly action: PlanOrderAction;
  /** 原因；`requiresReason` 为真时必填 */
  readonly reason?: string | null;
}

/**
 * 进入边判定 —— **接入层唯一的校验入口**（路由不再各自抄一份判定）。
 *
 * 抛错口径（与既有 `:force-close` 路由完全一致，历史断言不受影响）：
 *  - 状态值不在状态表内 → `VALIDATION_FAILED`；
 *  - 动作不存在 → `VALIDATION_FAILED`；
 *  - 目标是终态且当前已是该终态（重复动作）→ `CONFLICT`（409 语义，不是 500）；
 *  - 进入边不合法 → `VALIDATION_FAILED`，消息点明「只有 X 可 Y」；
 *  - 需要原因而未填 → `VALIDATION_FAILED`，`details.field = 'reason'`。
 *
 * 通过时返回迁移规则与目标状态，调用方据此落库与写审计。
 */
export function assertPlanOrderTransition(input: PlanOrderTransitionInput): PlanOrderTransition {
  const transition = findTransition(input.action);
  if (transition === null) {
    throw new DomainError('VALIDATION_FAILED', `计划订单动作 ${input.action} 不在状态机内（PRD 6.1）。`, {
      planId: input.planId,
      action: input.action,
    });
  }
  if (!isPlanOrderState(input.from)) {
    throw new DomainError('VALIDATION_FAILED', `计划订单状态 ${input.from} 非法（PRD 6.1 五态之一）。`, {
      planId: input.planId,
      from: input.from,
    });
  }

  const fromLabel = stateLabel(input.from);

  // 终态不允许任何动作（6.1 已关闭「无允许动作」/ 6.4 已作废「不可恢复」）→ CONFLICT（409 语义，不是 500）
  if (isTerminalState(input.from)) {
    throw new DomainError(
      'CONFLICT',
      `计划 ${input.planId ?? ''} 已处于${fromLabel}（终态），不能${transition.label}。`,
      { planId: input.planId, status: input.from, action: input.action },
    );
  }

  if (!transition.from.includes(input.from as PlanOrderLifecycle)) {
    const allowed = transition.from.map(stateLabel).join('/');
    throw new DomainError(
      'VALIDATION_FAILED',
      `计划状态 ${fromLabel} 不能${transition.label}（PRD 6.1：只有${allowed}可${transition.label}${forceCloseHint(transition)}）。`,
      { planId: input.planId, from: input.from, to: transition.to, action: input.action },
    );
  }

  if (transition.requiresReason && (input.reason === undefined || input.reason === null || String(input.reason).trim() === '')) {
    throw new DomainError('VALIDATION_FAILED', `${transition.label}必须填写原因。`, {
      planId: input.planId,
      field: 'reason',
      action: input.action,
    });
  }

  return transition;
}

function forceCloseHint(transition: PlanOrderTransition): string {
  return transition.action === 'force-close' ? '，建议/待审核走作废支线' : '';
}

/** 状态中文标签；非法状态原样返回（消息里要能看出是什么值） */
export function stateLabel(state: PlanOrderLifecycle | string): string {
  if ((PLAN_ORDER_STATES as readonly string[]).includes(state)) {
    return PLAN_ORDER_STATE_LABELS[state as PlanOrderState];
  }
  return state === PLAN_ORDER_VOIDED ? PLAN_ORDER_VOIDED_LABEL : String(state);
}

/**
 * 计划订单变更 —— PRD 6.4「生成新版本，保留旧版本；记录变更字段、原因与操作人」。
 *
 * 纯函数：不写库、不改入参。产出三件东西：
 *  ① `previous`：旧版（保留，版本号不变，状态不变）——「保留旧版本」；
 *  ② `revision`：新版草稿（版本号 + 1，状态回到建议态重新走审批链路）；
 *  ③ `change`：变更记录（变更字段逐项前后值、原因、操作人、时间）。
 *
 * 落库口径（M2 已落地）：新版**新增一行**（新计划编号 + 新版本号），旧版行不更新不删除，
 * 只被 `superseded_by` 标记指向新版；编排在 `application/usecases/planLifecycle.ts`
 * 的 `executePlanAction(action: 'change')`，落库顺序是「先标记旧版、再插新版」
 * （0013 的「当前版唯一」过滤索引要求同一运算同一物料只剩一个当前版）。
 */
export interface PlanOrderRevisionChange {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface PlanOrderChangeRecord {
  readonly planId: string;
  readonly runId: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly changes: readonly PlanOrderRevisionChange[];
  readonly reason: string;
  readonly operator: string;
  readonly occurredAt: string;
}

export interface PlanOrderRevisionInput<T extends Record<string, unknown>> {
  readonly previous: T & { readonly planId: string; readonly runId: string; readonly version: number };
  /** 变更后的字段（只给要改的字段即可） */
  readonly changes: Partial<T>;
  readonly reason: string;
  readonly operator: string;
  readonly occurredAt: string;
}

/**
 * 生成新版本。`changes` 里与旧版同值的字段**不进变更记录**
 * （避免「变更字段」里塞一堆没变的项，6.4 要求记录的是**变更**字段）。
 */
export function createPlanOrderRevision<T extends Record<string, unknown>>(
  input: PlanOrderRevisionInput<T>,
): {
  readonly previous: T & { readonly version: number };
  readonly revision: T & { readonly version: number };
  readonly change: PlanOrderChangeRecord;
} {
  if (input.reason.trim() === '') {
    throw new DomainError('VALIDATION_FAILED', '计划订单变更必须填写原因（PRD 6.4）。', { field: 'reason' });
  }
  const changed: PlanOrderRevisionChange[] = [];
  const revision = { ...input.previous } as Record<string, unknown>;
  for (const [field, value] of Object.entries(input.changes)) {
    const before = input.previous[field];
    if (before === value) continue;
    changed.push({ field, before, after: value });
    revision[field] = value;
  }
  if (changed.length === 0) {
    throw new DomainError('VALIDATION_FAILED', '计划订单变更没有实际变更字段（PRD 6.4）。', {
      planId: input.previous.planId,
    });
  }

  const toVersion = input.previous.version + 1;
  revision['version'] = toVersion;
  // 新版本回到建议态：变更后的计划要重新走「提交确认 → 审批通过」链路（6.1）
  revision['status'] = 'suggested';

  return {
    previous: input.previous,
    revision: revision as T & { version: number },
    change: {
      planId: input.previous.planId,
      runId: input.previous.runId,
      fromVersion: input.previous.version,
      toVersion,
      changes: changed,
      reason: input.reason.trim(),
      operator: input.operator,
      occurredAt: input.occurredAt,
    },
  };
}

/**
 * 作废留痕 —— PRD 6.4「记录作废原因与操作人」，不可恢复。
 * 只产出留痕载荷（审计用），状态落库口径见 `PLAN_ORDER_VOIDED` 说明。
 */
export function voidRecord(input: {
  readonly planId: string;
  readonly state: string;
  readonly reason: string;
  readonly operator: string;
  readonly occurredAt: string;
}): { readonly objectType: string; readonly objectId: string; readonly beforeValue: string; readonly afterValue: string; readonly operator: string; readonly occurredAt: string } {
  if (!canVoid(input.state as PlanOrderLifecycle)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `计划状态 ${stateLabel(input.state)} 不能作废（PRD 6.4：仅建议与待审核可作废，不可恢复）。`,
      { planId: input.planId, from: input.state },
    );
  }
  if (input.reason.trim() === '') {
    throw new DomainError('VALIDATION_FAILED', '作废必须填写原因（PRD 6.4）。', { planId: input.planId, field: 'reason' });
  }
  return {
    objectType: 'plan-void',
    objectId: input.planId,
    beforeValue: JSON.stringify({ status: input.state }),
    afterValue: JSON.stringify({ status: PLAN_ORDER_VOIDED, reason: input.reason.trim() }),
    operator: input.operator,
    occurredAt: input.occurredAt,
  };
}