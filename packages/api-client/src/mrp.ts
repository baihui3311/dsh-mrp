/**
 * MRP 线业务契约 —— 字段来自 `10-方案合并与本轮执行口径.md` §3（MRP-02/03/04 核心字段），
 * 对应 PRD 8.4.11–8.4.20。本文件是类型化契约；对应的表**已按迁移建好**
 * （`packages/data/src/migrations/`，只增不改），未建的只有 P2/P3 那几张
 * （AI 建议 / MCP 调用日志 / 接口调用方与 Webhook 订阅 / 同步记录·接口日志·回写结果）。
 * （docs/92 · 决策 20：原头注写「表要到工程骨架阶段才建」，属过时陈述。）
 */

/* ───────────── 会话（MRP-01 / MRP-05） ───────────── */

export interface SessionInfo {
  accountId: string;
  displayName: string;
  orgId: string | null;
  roles: readonly string[];
  /**
   * docs/76：**授权组织清单**——必须与 `GET /api/v1/orgs` 的可见集合一致
   * （PRD 2.3「用户只能访问授权组织的数据」）。历史版本缺失该字段（前端拿到 undefined）。
   */
  orgIds?: readonly string[];
  /**
   * 服务端算出的有效权限位（角色矩阵 ∪ 单独授权，`@mrp/core` 的 `effectivePermissions`）。
   * 界面按它决定动作按钮是否出现；**服务端 roleGuard 才是最终防线**，前端隐藏不是安全边界。
   */
  permissions: readonly string[];
  /** 是否已完成首次初始化 */
  setupCompleted: boolean;
  locale: string | null;
  theme: 'light' | 'dark';
  /**
   * 当前组织时区（IANA，PRD 7.7；`GET /api/v1/session` 返回的 organization.timezone）。
   * 展示层按它解释/展示时间；UTC 存储口径不变。缺省（旧响应）时展示函数按既有回退处理。
   */
  timeZone?: string;
  /**
   * 服务端会话令牌（docs/71）：login / setup 响应携带，客户端此后随每个请求经
   * `x-session` 头出示；登出后服务端删除会话行，令牌即失效。
   */
  token?: string;
}

export interface AuthStatus {
  authenticated: boolean;
  setupCompleted: boolean;
  session: SessionInfo | null;
}

export interface LoginRequest {
  account: string;
  password: string;
  remember: boolean;
}

export interface SetupRequest {
  account: string;
  password: string;
  displayName: string;
}

/* ───────────── 引导（MRP-02） ───────────── */

export type SetupPhase = 'phase-1' | 'phase-2';

export type SetupStepStatus =
  | 'not-started' // 未开始
  | 'in-progress' // 进行中
  | 'completed' // 已完成
  | 'needs-review' // 需复核
  | 'failed'; // 失败

export interface SetupProgress {
  orgId: string;
  setupVersion: string;
  phase: SetupPhase;
  currentStep: string;
  stepStatus: SetupStepStatus;
  /** 完成判据摘要 */
  completionCriteria: string;
  sampleDataLoaded: boolean;
  startedAt: string | null;
  updatedAt: string;
  completedAt: string | null;
  operatorId: string | null;
}

export type SetupTaskStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface SetupTask {
  taskId: string;
  taskType: string;
  relatedStep: string;
  status: SetupTaskStatus;
  progress: number;
  totalCount: number;
  doneCount: number;
  idempotencyKey: string;
  errorCode: string | null;
  errorDetail: string | null;
}

export interface PurgeRecord {
  purgeId: string;
  orgId: string;
  /** 预览条数与实际删除条数必须一致 */
  previewCount: number;
  deletedCount: number;
  purgedAt: string;
  operatorId: string | null;
}

/** 09 章：单次轮询间隔不小于 2 秒 */
export const SETUP_POLL_MIN_INTERVAL_MS = 2000;

/* ───────────── 运算（MRP-03） ───────────── */

/** §3 MRP-03：八阶段 */
export type RunStage =
  | 'queued' // 排队
  | 'snapshot' // 取快照
  | 'offset' // 冲销
  | 'explode' // 展开
  | 'net-requirement' // 净需求
  | 'kitting' // 齐套
  | 'completed' // 完成
  | 'failed'; // 失败

export const RUN_STAGES: readonly RunStage[] = [
  'queued',
  'snapshot',
  'offset',
  'explode',
  'net-requirement',
  'kitting',
  'completed',
  'failed',
];

export interface RunTask {
  runId: string;
  orgId: string;
  snapshotNo: number;
  snapshotDate: string;
  inputHash: string;
  algorithmVersion: string;
  parameterVersion: string;
  stage: RunStage;
  progress: number;
  errorMessage: string | null;
  inputContainsSampleData: boolean;
  startedAt: string | null;
  endedAt: string | null;
}

/*
 * 运算参数的**传输契约**（doc 52 · O7a 必须修 #1）。
 *
 * 字段名以服务端实发为准：`GET /api/v1/runs/parameters` 回的是端口记录
 * `RunParametersRecord`（`packages/core/src/application/ports/repositories.ts:220-241`，
 * 由 `apps/personal/server/adapters.ts:337-338` 把库列 `horizon` / `plan_levels`
 * 映射成 `horizonWeeks` / `planLevel`）。此前这里写的是 `horizon: number` /
 * `planLevels: number` —— **数据库列名，不是传输字段名**：按旧类型构造的字面量
 * 能被 `PUT /api/v1/runs/parameters` 干净接收却**静默不生效**（路由按
 * `RUN_PARAMETER_FIELDS` 解析，多余键忽略，仍返回 200），用户以为存了、实际没存。
 *
 * 词表是领域层的**第二份表达**（屏侧那份见 `screens/src/mrp/whatIfModel.ts`），
 * 由 `packages/api-client/test/runParametersContract.test.ts` 与领域源码逐值对账，
 * 任一侧改动未同步即判红。
 */

/** 计划层级（领域 `PLAN_LEVELS` 的键，PRD 5.6.1：主生产计划 / 物料需求计划） */
export type PlanLevel = 'mps' | 'mrp';

/** 批量规则档位（领域 `LOT_SIZING_RULE_LABELS` 的键，PRD 7.4） */
export type LotSizingRule =
  | 'lot-for-lot'
  | 'min-order'
  | 'pack-multiple'
  | 'fixed-lot'
  | 'all-configured';

/** 替代料策略（领域 `SUBSTITUTE_STRATEGIES` 的键，PRD 5.6.1） */
export type SubstituteStrategy = 'none' | 'when-short';

/** 期间批量基准（领域 `PERIOD_LOT_BASIS_LABELS` 的键，PRD 7.4 第五条；`off` = 关闭） */
export type PeriodLotBasis = 'off' | 'day' | 'week' | 'month';

/** §3 MRP-03 运算参数（5.6.1）—— 冻结期与长短交期阈值属滚动线，MRP 线删除 */
export interface RunParameters {
  /** 展望期（周） */
  horizonWeeks: number;
  /** 计划层级（字符串枚举，不是库里的数值 `plan_levels`） */
  planLevel: PlanLevel;
  /** 批量规则 */
  lotSizingRule: LotSizingRule;
  /** 替代料策略 */
  substituteStrategy: SubstituteStrategy;
  /** 损耗计入 */
  includeScrap: boolean;
  /** 工作日历 */
  calendarId: string;
  /** 冲销窗口·向前（天），0 = 关闭（PRD 7.1 · doc 33 A-4）；旧响应缺省按 0 读 */
  offsetBackwardDays?: number;
  /** 冲销窗口·向后（天），0 = 关闭 */
  offsetForwardDays?: number;
  /** 期间批量基准（PRD 7.4 第五条）：off / day / week / month，默认 off = 关闭 */
  periodLotBasis?: PeriodLotBasis;
  /** 服务端生成（6.4 参数变更升版），**不接受客户端传入** */
  parameterVersion: string;
}

/**
 * 写体（保存参数 / 发起运算）：**只有那九项可提交**。
 * `parameterVersion` 由服务端算（客户端塞旧版本号即可绕过升版，`routes/index.ts:443` 已拒绝），
 * 因此类型层就不给这个口子。
 */
export type RunParametersInput = Partial<Omit<RunParameters, 'parameterVersion'>>;

export interface StageEvent {
  eventId: string;
  runId: string;
  stage: RunStage;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
  progress: number;
  occurredAt: string | null;
  /**
   * 阶段执行明细留痕（PRD 5.6.2 · doc 40 顺带①，迁移 0023）。
   * 本轮唯一用途：`explode` 阶段写「期间批量回灌几轮收敛 / 未收敛」。
   * `null` / 缺省 = 0023 之前的历史运算，界面标「未记录」，不回填推断值。
   */
  detail?: string | null;
}

/* ───────────── 计划结果（MRP-04） ───────────── */

export type PlanType =
  | 'mps' // 主生产计划
  | 'self-made' // 自制件
  | 'purchase' // 采购
  | 'subcontract'; // 委外

/** §3 MRP-04：五态（`bhmrp-screens/05-plan-list` 的「草拟/已确认/阻断」三态必须改） */
export type PlanStatus =
  | 'suggested' // 建议
  | 'pending-review' // 待审核
  | 'confirmed' // 已确认
  | 'released' // 已投放
  | 'closed'; // 已关闭

export interface PlanOrder {
  planId: string;
  runId: string;
  orgId: string;
  materialId: string;
  materialCode: string;
  materialName: string;
  planType: PlanType;
  /**
   * **BOM 层级**（整数，根件 0 逐层加深），与上面运算参数的 `planLevel`（`'mps' | 'mrp'` 计划层级）
   * **不是一个东西**，只是同名。依据：库列 `plan_order.plan_level INTEGER DEFAULT 0`
   * （`packages/data/src/migrations/0001_init_core.ts:312`）、端口 `PlanOrderRecord.planLevel: number`
   * （`packages/core/src/application/ports/repositories.ts:325`）、数据层映射 `toNumber(row.plan_level)`
   * （`packages/data/src/repositories/plan.ts:200`）、导出列 `col('planLevel', 'number', '层级')`
   * （`packages/server/src/routes/viewExport.ts:94`）。
   * 该差异由 `packages/api-client/test/runParametersContract.test.ts` 钉住，防后续误改成语义联合。
   */
  planLevel: number;
  grossRequirement: number;
  onHand: number;
  inTransit: number;
  allocated: number;
  netRequirement: number;
  safetyStock: number;
  suggestedQty: number;
  roundingBasis: string;
  /** 本行提前期依据（PRD 5.7.1 · doc 38 §3）；0022 之前的历史行为 null → 详情标「未记录」 */
  schedulingBasis?: string | null;
  demandDate: string;
  latestOrderDate: string;
  suggestedSupplierId: string | null;
  riskCode: string | null;
  status: PlanStatus;
  version: number;
  /**
   * 建议锁定标记（PRD 6.4 · doc 41 A-5，迁移 0024）。
   * `true` = 后续重算不覆盖本行的建议量与需求日 / 最晚下单日，只在冲突时产 EX-09。
   * **不是状态**（不进 6.1 五值枚举）；0024 之前的历史行按未锁定读（`false`）。
   */
  locked?: boolean;
  /* ── docs/91 · M2（迁移 0013 补列；运算与种子数据不产出它们，故全部可选） ── */
  /** 作废标记（PRD 6.4：仅建议与待审核可作废，**不可恢复**）。
   *  作废不是第六个 `status`：6.1 的五值枚举是 PRD 原词，不得改字，作废由本标记表达。 */
  voided?: boolean;
  voidReason?: string | null;
  voidedBy?: string | null;
  voidedAt?: string | null;
  /** 被哪一行的新版本取代；缺省 / null = 当前版（PRD 6.4：生成新版本，保留旧版本） */
  supersededBy?: string | null;
}

/**
 * 计划订单生命周期动作（PRD 6.1 允许动作列 + 6.4 四条支线）。
 * **唯一一份在 `@mrp/core` 的 `domain/plan/planOrderStatus.ts`**，此处只登记客户端要发的词。
 */
export type PlanLifecycleAction =
  | 'submit' // 提交确认：建议 → 待审核
  | 'approve' // 审批通过：待审核 → 已确认（`:confirm` 路由）
  | 'reject' // 驳回：待审核 → 建议
  | 'void' // 作废：建议 / 待审核 → 已作废（不可恢复）
  | 'release' // 投放：已确认 → 已投放（并生成下推单据与 ERP 待回写记录）
  | 'change' // 变更：已确认 → 生成新版本，保留旧版本
  | 'force-close'; // 强制关闭：已投放 → 已关闭

/** 生命周期动作结果（服务端 `executePlanAction()` 的响应形状） */
export interface PlanActionResult {
  planId: string;
  action: PlanLifecycleAction;
  actionLabel: string;
  /** 进入边判定前的生命周期态；作废行是 `voided`（不在五值枚举里） */
  from: PlanStatus | 'voided';
  to: PlanStatus | 'voided';
  order: PlanOrder;
  /** 换算后的生命周期态（`voided` 优先于 `status`），界面据此渲染 */
  lifecycle: PlanStatus | 'voided';
  /** 变更支线：新版本行（旧版保留，只被打标记） */
  revision?: PlanOrder;
  /** 变更支线：变更记录（变更字段逐项前后值 + 原因 + 操作人 + 时间） */
  change?: PlanOrderChangeRecord;
  /** 投放支线：已落库的下推行（PRD 6.2 一对多） */
  discharges?: readonly PlanDischarge[];
  /** 投放支线：已入队的 ERP 出向回写记录（本轮只有 pending，外呼属 M4） */
  erpOutbound?: readonly ErpOutboundRecord[];
  /** 显式告警（缺件、无下推关系、部分确认等），**不静默** */
  warnings: readonly string[];
}

/** 锁定 / 解锁的结果（A-5）：只回「锁没锁上」，不改状态也不递增版本 */
export interface PlanLockResult {
  planId: string;
  locked: boolean;
  order: PlanOrder;
  /** 重复锁定 / 重复解锁时的如实说明（不假装产生了变化） */
  warnings?: readonly string[];
}

export interface PlanOrderChangeRecord {
  planId: string;
  runId: string;
  fromVersion: number;
  toVersion: number;
  changes: readonly { field: string; before: unknown; after: unknown }[];
  reason: string;
  operator: string;
  occurredAt: string;
}

/** 下推单据类型（PRD 6.2 三条下推关系的下游单据；**没有采购订单**） */
export type DischargeType = 'purchase-requisition' | 'production-plan' | 'subcontract-plan';

export interface PlanDischarge {
  dischargeId: string;
  orgId: string;
  runId: string;
  sourcePlanId: string;
  dischargeType: DischargeType;
  /** 拆单序号，从 1 起（一对多） */
  splitNo: number;
  materialId: string;
  qty: number;
  suggestedQty: number;
  supplierId: string | null;
  demandDate: string;
  latestOrderDate: string;
  splitBasis: string;
  status: 'pending' | 'written-back';
  createdBy: string;
  createdAt: string;
}

/**
 * ERP 出向回写记录（PRD 3.6 出向两行 + 6.2 第五条）。
 * **本轮只是队列行**：`status` 只有 `pending` 是本轮会产生的，
 * `written-back` / `failed` 与 `writtenBackAt` / `errorCode` 留给 M4 适配器，
 * 客户端**不得**把它显示成「已回写 ERP」。
 */
export interface ErpOutboundRecord {
  recordId: string;
  orgId: string;
  runId: string;
  /** PRD 3.6 出向只有两类对象：计划订单、请购建议（**不含采购订单**） */
  sourceType: 'plan-order' | 'purchase-requisition';
  sourceId: string;
  materialId: string;
  qty: number;
  erpObject: string;
  status: 'pending' | 'written-back' | 'failed';
  errorCode: string | null;
  writtenBackAt: string | null;
  createdBy: string;
  createdAt: string;
}

export type PlanSourceType = 'independent-demand' | 'upstream-explosion';

export interface PlanSource {
  sourceId: string;
  planId: string;
  sourceType: PlanSourceType;
  sourceDocNo: string | null;
  parentPlanId: string | null;
  usage: number;
  contribution: number;
}

/**
 * 需求网格按来源类型分列的明细（docs/89 · A-14 ④：纯增量，服务端 grid 响应已带 `sources[]`）。
 * 两类来源不混装：独立需求带 sourceDocNo / parentPlanId=null；上游展开带 parentPlanId / sourceDocNo 可为单据号。
 */
export interface RequirementGridSource {
  date: string;
  grossQty: number;
  sourceType: PlanSourceType;
  sourceDocNo: string | null;
  parentPlanId: string | null;
}

/** 需求计算表的「本期合并量」行（doc 37 · A-2 / PRD 5.7.2） */
export interface PeriodMergeGroup {
  periodStart: string;
  periodEnd: string;
  mergedSources: number;
  grossRequirement: number;
  netRequirement: number;
  beforeRounding: number;
  suggestedQty: number;
  raisedQty: number;
  roundingBasis: string;
  safetyStockApplied: number;
}

export interface RequirementPeriodMerge {
  basis: 'off' | 'day' | 'week' | 'month';
  basisLabel: string;
  enabled: boolean;
  parameterVersion: string;
  /** run-parameter = 按本次运算的参数版本取；current-parameter = 该版本已取不到，回落当前值（如实标出） */
  parameterSource: 'run-parameter' | 'current-parameter';
  /** 与网格 columns 同序同长度：该期间列上的合并建议量（关闭时只有一个全期组，落在最早一列） */
  cells: readonly number[];
  /** 落在本表列宽之外的合并量（> 0 时界面标注，不伪造对齐） */
  unmappedQty: number;
  groups: readonly PeriodMergeGroup[];
  totalSuggestedQty: number;
}

/** 多路径拆回的单条来源贡献（`GET /api/v1/plans/{planId}/contributions` 的 `sources[]`，docs/91 B-8） */
export interface ContributionSource {
  sourceId: string;
  sourceType: PlanSourceType;
  sourceDocNo: string | null;
  parentPlanId: string | null;
  parentMaterialId: string | null;
  parentMaterialCode: string | null;
  usage: number | null;
  scrapRate: number | null;
  contribution: number;
  bomVersionNo: string | null;
  level: number | null;
  pathId: string | null;
}

export interface UnmatchedContributionPath {
  pathId: string;
  parentPlanId: string;
  usage: number;
  contribution: number;
}

/** `GET /api/v1/plans/{planId}/contributions` 响应（拆回结果 + 显式告警，不静默丢弃矛盾数据） */
export interface PlanContributions {
  planId: string;
  runId: string;
  materialId: string;
  materialCode: string;
  materialName: string;
  mergedGrossRequirement: number;
  independentDemand: number;
  upstreamContribution: number;
  total: number;
  sources: readonly ContributionSource[];
  balanced: boolean;
  residual: number;
  unmatchedPaths: readonly UnmatchedContributionPath[];
  warnings: readonly string[];
}

export interface ExplosionPath {
  pathId: string;
  planId: string;
  parentMaterialId: string;
  childMaterialId: string;
  level: number;
  usage: number;
}

export interface KittingResult {
  kittingId: string;
  runId: string;
  materialId: string;
  demandQty: number;
  supplyQty: number;
  shortageQty: number;
  shortageDemandDate: string;
  affectedParentMaterialId: string | null;
}

export type IssueSeverity = 'high' | 'medium' | 'low';

export interface PlanIssue {
  issueId: string;
  runId: string;
  issueCode: string;
  severity: IssueSeverity;
  materialId: string;
  demandQty: number;
  path: string;
  message: string;
}

/**
 * 例外码编号（PRD 5.7.5 例外信息 / 5.7.6 处置队列 · doc 40 A-3）。
 * 词表与判定的**唯一实现**在 `@mrp/core/domain/plan/exceptionCodes.ts`，
 * 这里只描述响应形状（编号一旦发布不得重排或改字）。
 */
export type ExceptionCodeId =
  | 'EX-01'
  | 'EX-02'
  | 'EX-03'
  | 'EX-04'
  | 'EX-05'
  | 'EX-06'
  | 'EX-07'
  | 'EX-08'
  | 'EX-09';

export const EXCEPTION_CODE_IDS: readonly ExceptionCodeId[] = [
  'EX-01',
  'EX-02',
  'EX-03',
  'EX-04',
  'EX-05',
  'EX-06',
  'EX-07',
  'EX-08',
  'EX-09',
];

/**
 * 一条可点处置动作：动作名 + 中文标签 + 6.3 权限位 + 是否必填原因。
 * 三个字段全部由服务端从 `@mrp/core` 的 6.1 状态机表读出（界面不另写一份动作清单），
 * 因此批量按钮的可用性、权限门与原因框启用口径与计划行详情**同源**。
 */
export interface ExceptionDisposition {
  action: string;
  label: string;
  permission: string | null;
  /**
   * 可接受的权限位集合（doc 45 · O4c，服务端直发，屏侧不另写一份）。
   * 驳回 / 作废 是「计划员 `trigger-run` **或** 审批人 `confirm-plan`」任一即可，
   * 因此 `can()` 必须用它；缺省（旧响应）时回落到 `permission` 单位判定。
   */
  permissions?: readonly string[];
  requiresReason?: boolean;
}

/** 例外行（一条计划行可命中多个码，逐码成行） */
export interface RunExceptionRow {
  code: ExceptionCodeId;
  /**
   * 语义键（`shortage` / `planOverdue` / … / `lockedConflict`）。
   * 界面用它挂**非状态机**处置入口（EX-09 的「解除锁定」），不拿中文码名或编号匹配。
   */
  key: string;
  label: string;
  severity: IssueSeverity;
  materialId: string;
  materialCode: string;
  /** `null` = 主数据类例外（如缺 BOM 版本），本来就没有可处置的计划行 */
  planId: string | null;
  status: string | null;
  statusLabel: string;
  qty: number | null;
  /** 依据：判定用到的既有数值原样写出，可在详情逐值核对 */
  basis: string;
  message: string;
  /** 建议动作（业务措辞，来自码表） */
  action: string;
  /** 落点屏 */
  screen: string;
  /** 已与该计划行当前状态求交后的可执行动作 */
  dispositions: readonly ExceptionDisposition[];
  /**
   * 该例外关联的计划行是否已锁定（doc 41 · A-5，取落库值）。
   * 例外工作台的「解除锁定」按钮只在 `key === 'lockedConflict'` 且本字段为真时出现——
   * 不靠界面推断「这条大概是锁着的」。
   */
  locked?: boolean;
}

/**
 * 批量处置取数：把「勾选的例外行」换算成**本动作真正可执行的计划行**与被跳过的原因。
 *
 * 行的 `dispositions` 已由服务端与 6.1 状态机求交（唯一判定在 `@mrp/core`），
 * 这里只做响应形状层面的三件事：① 按 `planId` 去重（一行命中多码只处置一次）、
 * ② 排除没有计划行的行（主数据类例外）、③ 排除当前状态不可执行该动作的行。
 * **跳过必须说得出原因**——界面显示「可执行 2 条 / 跳过 1 条（已投放…）」，
 * 不许出现「点了 3 条只做了 2 条」还没人知道。
 */
export interface ExceptionDispositionTarget {
  planId: string;
  materialCode: string;
}

export interface ExceptionDispositionSkip {
  reason: string;
  count: number;
}

export function exceptionDispositionTargets(
  rows: readonly RunExceptionRow[],
  action: string,
): { targets: readonly ExceptionDispositionTarget[]; skipped: readonly ExceptionDispositionSkip[] } {
  const targets: ExceptionDispositionTarget[] = [];
  const seen = new Set<string>();
  const blockedLabels = new Set<string>();
  let noPlan = 0;
  let blocked = 0;
  for (const row of rows) {
    if (row.planId === null) {
      noPlan += 1;
      continue;
    }
    if (!row.dispositions.some((item) => item.action === action)) {
      blocked += 1;
      blockedLabels.add(row.statusLabel);
      continue;
    }
    if (seen.has(row.planId)) continue;
    seen.add(row.planId);
    targets.push({ planId: row.planId, materialCode: row.materialCode });
  }
  const skipped: ExceptionDispositionSkip[] = [];
  if (noPlan > 0) {
    skipped.push({ reason: `${String(noPlan)} 行没有关联计划订单（主数据类例外，先到落点屏修数据）`, count: noPlan });
  }
  if (blocked > 0) {
    skipped.push({
      reason: `${String(blocked)} 行在当前状态（${[...blockedLabels].join(' / ') || '非可处置状态'}）下不可执行`,
      count: blocked,
    });
  }
  return { targets, skipped };
}

/** 例外码定义（PRD 5.7.5 表格列，服务端直发 `@mrp/core` 的码表，屏侧不抄第二份） */
export interface ExceptionCodeDefinition {
  code: ExceptionCodeId;
  label: string;
  severity: IssueSeverity;
  trigger: string;
  action: string;
  screen: string;
  /** `false` = 保留位（词表已定义、本轮无判定来源，例如 EX-09 待 A-5 激活） */
  active: boolean;
}

export interface RunExceptions {
  runId: string;
  snapshotDate: string;
  /** 每码条数（九条齐全，未命中为 0） */
  counts: Readonly<Record<string, number>>;
  codes: readonly ExceptionCodeId[];
  /** 九条例外码的定义（筛选条上方的说明区读它） */
  codeTable?: readonly ExceptionCodeDefinition[];
  /** 保留位码（界面标「保留位」，不当成 bug） */
  reservedCodes?: readonly ExceptionCodeId[];
  /** 「提前 / 延后」的对比基准；`null` = 本轮无上一轮已完成运算 */
  previousRun: { runId: string; snapshotDate: string } | null;
  notes: readonly string[];
  rows: readonly RunExceptionRow[];
}

/**
 * 供应类型 —— PRD 5.7.4：现存 / 采购在途 / 生产在制 / 内部已确认计划
 */
export type SupplyType =
  | 'on-hand' // 现存
  | 'purchase-in-transit' // 采购在途
  | 'production-wip' // 生产在制
  | 'internal-confirmed-plan'; // 内部已确认计划

export const SUPPLY_TYPE_LABEL: Readonly<Record<SupplyType, string>> = {
  'on-hand': '现存',
  'purchase-in-transit': '采购在途',
  'production-wip': '生产在制',
  'internal-confirmed-plan': '内部已确认计划',
};

export interface SupplyBatch {
  batchId: string;
  runId: string;
  materialId: string;
  batchNo: string;
  supplyType: SupplyType;
  qty: number;
  /** 在途与在制必填 */
  expectedDate: string | null;
  /** 在途与在制必填 */
  sourceDocNo: string | null;
}

/** §3 MRP-04 关键交互 ⑦ / PRD 5.7.4：批次数量之和必须等于该行预计入库 */
export interface SupplyBatchTrace {
  materialId: string;
  inTransit: number;
  batches: readonly SupplyBatch[];
}

/**
 * doc 49 · P1-2（A-7 / 裁决 C-5）：**可满足性视图**（对外不叫 ATP，只做物料承诺）。
 * 形状镜像服务端 `@mrp/core` 的 `PlanAvailabilityResult`（唯一判定在领域层
 * `domain/engine/availability.ts`）；供给合计与缺口与 5.7.3 同一份函数，客户端不复算。
 */
export interface AvailabilityArrivalView {
  batchNo: string;
  supplyType: SupplyType;
  qty: number;
  expectedDate: string | null;
  sourceDocNo: string | null;
}

export interface PlanAvailabilityView {
  /** 与 5.7.3 同源：供给合计（现存 + 在途 + 在制 + 已确认计划） */
  supplyQty: number;
  /** 与 5.7.3 同源：齐套缺口 */
  shortage: number;
  /** 本行可承诺量（供给合计扣掉已分配后与需求取小） */
  promisedQty: number;
  fullyAvailable: boolean;
  /** 最早可满足日；null = 算不出（原因看 `basis.unmetReason`），服务端不编日期 */
  earliestDate: string | null;
  /** 承诺日因非工作日顺延时的原日期 */
  rolledFrom: string | null;
  /** 承诺日晚于需求日的工作日数 */
  lateWorkingDays: number;
  basis: {
    availableToday: number;
    unknownDateQty: number;
    arrivals: readonly AvailabilityArrivalView[];
    unmetReason: string | null;
  };
  notes: readonly string[];
}

export interface PlanAvailability {
  plan: {
    planId: string;
    materialId: string;
    materialCode: string;
    materialName: string;
    planType: string;
    demandQty: number;
    demandDate: string;
    status: string;
  };
  basedOnRun: { runId: string; snapshotNo: string; stage: string; parameterVersion: string };
  today: string;
  calendarId: string;
  availability: PlanAvailabilityView;
  scopeNote: string;
}

/**
 * doc 50 · P1-3（A-8）：**已分配拆来源单据**的响应契约（只读摊分视图，PRD 5.7.3 追加段）。
 * 判定与摊分规则唯一在 `@mrp/core` 的 `domain/engine/allocationSources.ts`；
 * 客户端只回显，**不得**自己按单据重算占用量。
 */
export interface AllocationSourceRowView {
  docType: 'sales-order' | 'forecast' | 'unknown';
  docNo: string;
  lineNo: string | null;
  needDate: string | null;
  demandQty: number;
  remainingQty: number | null;
  occupiedQty: number;
  basis: string;
}

export interface PlanAllocationSources {
  plan: { planId: string; materialId: string; materialCode: string; runId: string };
  allocation: {
    allocated: number;
    rows: readonly AllocationSourceRowView[];
    recordedQty: number;
    unrecordedQty: number;
    balanced: boolean;
    noDocumentEvidence: boolean;
    /**
     * 本表的数从哪来（doc 53 · O7b，判定唯一在 `domain/engine/allocationSources.ts`）：
     *  - `registered` = 本轮运算在分配生效时登记的逐单占用（迁移 0025 之后新跑的运算）；
     *  - `apportioned` = **没有真实登记**，读的是本视图按同一规则的摊分（0025 之前的历史运算）；
     *  - `none` = 既没登记、也没有可摊的需求单据证据，整笔留在未记录余额里。
     * 界面**必须**把它念出来：三种可信度不同，混着显示就是谎报。
     */
    origin?: 'registered' | 'apportioned' | 'none';
    /** 登记合计反超物料级已分配量 ⇒ 两侧口径不一致（界面显式报，不压数） */
    overRegistered?: boolean;
    /** 登记规则号与登记时点（`origin = 'registered'` 时有值） */
    ruleId?: string | null;
    registeredAt?: string | null;
    notes: readonly string[];
  };
  candidateCount: number;
  /** 本轮登记的行数；0 = 走回退摊分（与 `allocation.origin` 同一件事的两个读法） */
  registeredCount?: number;
}

/**
 * doc 50 · P1-3（A-9）：**静态 BOM 反查**（where-used）的响应契约。
 * 判定唯一在 `@mrp/core` 的 `domain/engine/whereUsed.ts`（不触发运算引擎）；
 * 生效版本口径与运算同源，未生效引用与环都如实回传。
 */
export interface WhereUsedReferenceView {
  parentMaterialId: string;
  versionId: string;
  versionNo: string;
  lineId: string;
  usage: number;
  scrapRate: number;
  offsetDays: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  effective: boolean;
  reason: string | null;
}

export interface WhereUsedChainView {
  path: readonly string[];
  depth: number;
  cumulativeUsage: number;
  references: readonly WhereUsedReferenceView[];
  reachedTop: boolean;
}

export interface BomWhereUsed {
  materialId: string;
  materialCode: string;
  materialName: string;
  asOfDate: string | null;
  references: readonly WhereUsedReferenceView[];
  parentCount: number;
  chains: readonly WhereUsedChainView[];
  inactiveReferences: readonly WhereUsedReferenceView[];
  cycles: readonly (readonly string[])[];
  cycleTexts: readonly string[];
  truncated: boolean;
  unused: boolean;
}
/**
 * doc 48 · P1-1（A-6）/ doc 50 · P1-3 界面接线：**what-if 试算**的响应契约。
 * 形状镜像服务端 `@mrp/core` 的 `WhatIfResult`（唯一判定与写闸门在
 * `application/usecases/runWhatIf.ts`）；界面**不复算差异**，只渲染服务端下发的
 * `comparison.rows`，缺侧一律是 `null`（不是 0）——把「没有这行」画成「建议量为 0」是谎报。
 */
export interface WhatIfOverride {
  field: string;
  label: string;
  before: unknown;
  after: unknown;
}

export interface WhatIfDiffRow {
  materialId: string;
  materialCode: string;
  materialName: string;
  /** both = 两侧都有行；base-only = 试算后不再产生；whatif-only = 试算新增 */
  presence: 'both' | 'base-only' | 'whatif-only';
  /**
   * 三个 diff 字段的 `null` 有**三种语义**，读的时候必须分两层（doc 52 · 建议 #3）：
   *  ① 整个字段为 `null` + `presence = 'both'` ⇒ **该判据没变**（服务端只在两侧值不等时填）；
   *  ② 整个字段为 `null` + `presence ≠ 'both'` ⇒ **这一侧压根没有该行**，不是「没变」；
   *     因此「最晚下单日变化数」一类计数必须同时判 `presence === 'both'`，
   *     只判字段非空就会把「行没了」数成「日期变了」；
   *  ③ 字段**非空但对 inside** 是 `null`（如 `{ original: null, replay: 123 }`）⇒
   *     那一侧的值为空（PRD 5.6.6「缺侧不填 0」），界面显示「无此行」而不是 0。
   * 屏侧消费点：`screens/src/mrp/whatIfModel.ts` 的 `summarizeWhatIf`。
   */
  suggestedQty: { original: number | null; replay: number | null } | null;
  demandDate: { original: string | null; replay: string | null } | null;
  latestOrderDate: { original: string | null; replay: string | null } | null;
  netRequirement: { base: number | null; whatIf: number | null };
  planType: { base: string | null; whatIf: string | null };
  roundingBasis: { base: string | null; whatIf: string | null };
  schedulingBasis: { base: string | null; whatIf: string | null };
}

export interface WhatIfResult {
  /** `WI-` 前缀，**不入库**，仅供界面标注 */
  whatIfId: string;
  baseRun: {
    runId: string;
    snapshotNo: string;
    snapshotDate: string;
    parameterVersion: string;
    inputHash: string;
    planRowCount: number;
  };
  overriddenParameters: readonly WhatIfOverride[];
  effectiveParameters: readonly { field: string; value: unknown }[];
  inputHash: string;
  /** 本次被写闸门拦下的写操作（零落库的正面证据） */
  blockedWrites: readonly string[];
  comparison: {
    baseRunId: string;
    baseParameterVersion: string;
    whatIfParameterVersion: string;
    planRowCount: { original: number; replay: number };
    suggestedQtyEqual: boolean;
    demandDateEqual: boolean;
    identical: boolean;
    rows: readonly WhatIfDiffRow[];
    differs: boolean;
    notes: readonly string[];
  };
}

/** 试算请求：基线运算可选（缺省取最近一轮已完成），覆盖参数只接受 PRD 5.6.1 那九项 */
export interface WhatIfInput {
  baseRunId?: string;
  parameterOverrides: Record<string, unknown>;
}

/**
 * 风险码 → 中文标签。
 * PRD 5.7.1：风险字段本身是**中文标签文本**（如「缺少供应商 / 冻结期 / 已逾期」）。
 * 此映射只用于兼容旧口径遗留的英文码；查不到时原样显示，绝不返回空串。
 */
export const RISK_CODE_LABEL: Readonly<Record<string, string>> = {
  NO_SUPPLIER: '缺少供应商',
  FROZEN: '冻结期',
  ORDER_OVERDUE: '已逾期',
};

export function riskLabel(code: string | null): string {
  if (code === null || code === '') return '—';
  return RISK_CODE_LABEL[code] ?? code;
}

/* ───────────── 需求计算表（MRP-04 关键交互 ⑤） ───────────── */

export type GridBucket = 'day' | 'week' | 'month';

/** 六条计算行 */
export type RequirementRowKey =
  | 'gross-requirement' // 毛需求
  | 'minus-on-hand' // 减库存
  | 'minus-in-transit' // 减在途
  | 'plus-expected-receipt' // 加预计入库
  | 'plus-allocated' // 加已分配
  | 'net-requirement'; // 净需求

/**
 * 需求计算表旁的**冲销过程行**（doc 33 · A-4 / PRD 5.7.2）。
 * 与 MRP-12 需求池同源（`offset_detail`），这里只按「本次运算 + 本物料」过滤并标出方向。
 */
export interface RequirementOffsetRow {
  detailId: string;
  orderLineId: string;
  orderNo: string | null;
  deliveryDate: string | null;
  forecastLineId: string;
  forecastBatchId: string | null;
  forecastWeekBucketStart: string | null;
  qty: number;
  /** same-bucket = 改造前的同周桶冲销；backward / forward = 本批窗口促成的跨桶冲销 */
  direction: 'same-bucket' | 'backward' | 'forward' | 'unknown';
  crossBucket: boolean;
}

export interface RequirementGrid {
  materialId: string;
  bucket: GridBucket;
  columns: readonly string[];
  rows: Readonly<Record<RequirementRowKey, readonly number[]>>;
  /** 按来源类型分列的明细（纯增量；旧接口 / 夹具可能缺省 → 消费方按空数组处理） */
  sources?: readonly RequirementGridSource[];
  /** 冲销过程行（纯增量；旧夹具缺省 → 消费方按空数组处理） */
  offsetRows?: readonly RequirementOffsetRow[];
  /** 本期合并量（期间批量过程可见；缺省 = 旧接口 / 旧夹具，不渲染该行） */
  periodMerge?: RequirementPeriodMerge;
}

/* ───────────── MRP-04 页签 ───────────── */

export type PlanTabKey = 'plans' | 'grid' | 'kitting' | 'batches' | 'issues' | 'exceptions';

/**
 * 页签顺序即界面顺序。`exceptions`（例外工作台，PRD 5.7.6 · doc 40）排在
 * 「问题诊断」之后：问题诊断回答「这一轮算出什么毛病」，工作台回答「今天先处置哪一批」。
 */
export const PLAN_TABS: readonly PlanTabKey[] = ['plans', 'grid', 'kitting', 'batches', 'issues', 'exceptions'];

/** §3 MRP-04 关键交互 ②：列表最多 6 个数据列，其余进详情抽屉 */
export const PLAN_LIST_MAX_DATA_COLUMNS = 6;
