/**
 * **例外码词汇表 + 计划员处置队列** —— PRD 5.7.5「例外信息」/ 5.7.6「计划员处置队列」
 * （doc 40 · 对标报告 33 §3 A-3、差距 G-11）。
 *
 * ## 要补的缺口
 *
 * `issue` 表与 5.7.5 的问题诊断页**只回答「这一轮算出了什么毛病」**，
 * 而计划员每天真正要的是「**按码扫一遍、把能一起处置的行一起处置掉**」。
 * 改造前的三个具体后果：
 *  1. 问题码是散落的中文自由串（`issues.ts` 六个码），没有编号、没有「建议动作」列，
 *     界面只能列消息，计划员看完还得自己想到底点哪个按钮；
 *  2. 计划行的批量/取整抬高、超分配、与上一轮日期的移动**根本没有码**——
 *     它们就躺在 `plan_order` 的既有字段里，但没有任何地方把它们变成待处置项；
 *  3. 跨线分叉风险：滚动线也有「归因残差 → 问题表」，两线各起一套码就对不上话。
 *
 * ## 本模块收成一份的东西
 *
 * - `EXCEPTION_CODE_TABLE`：**九条例外码**（EX-01…EX-09），每码带
 *   触发条件 / 建议动作 / 落点屏 / 级别 / 可复用的处置动作 / 承接的既有问题码；
 * - 既有六个问题码**一个字不改**，通过 `issueCodes` **映射入表**（见下）；
 * - `classifyRunExceptions()`：从**已落库的既有字段**判定本轮例外行（纯读侧，
 *   不新增运算、不改任何数值口径）；
 * - `filterExceptionRows()` / `groupExceptionRowsByCode()` / `countExceptionRowsByCode()`：
 *   工作台的筛选、分组与角标（批量取数按响应形状做在 `@mrp/api-client`，
 *    领域层不描述「接口回传的行」这种形状，否则两层互相牵制）。
 *
 * ## 既有六个问题码的归属（映射入表、不删除）
 *
 * | 既有问题码 | 归属 | 说明 |
 * |---|---|---|
 * | 缺少供应商 | **EX-08 供应商非合作中** | 同一族：默认供应商不可用（未维护 / 状态非合作中） |
 * | 已逾期 | **EX-02 建议已过期** | 同一判定（最晚下单日早于快照日），码名取行业措辞 |
 * | BOM 缺版本 | **EX-07 缺 BOM 版本** | 同一判定（展开终止） |
 * | 循环引用 | **EX-07 缺 BOM 版本** | 同为「BOM 结构缺陷 → 本轮展开不完整」，落点屏相同 |
 * | 冻结期 | **EX-09 锁定建议与重算冲突** | 冻结期与「锁定」同语义族（doc 41 A-5 落地后由本码承接） |
 * | 期间批量未收敛 | **不入例外码表**（仍作 5.7.5 运行诊断行） | 处置是**重算**（MRP-03），不是任何计划动作 |
 * | 锁定建议与重算冲突 | **EX-09**（doc 41 A-5 新增诊断行） | 值不被覆盖，只报差异；处置是解锁或改需求后重算 |
 *
 * ## 落点屏字段为什么写 MRP 屏号
 *
 * PRD 的码表在**共用片段** `src/shared/exception_codes.md` 里，落点屏列写的是线中立的
 * 屏名（「计划结果 · 计划清单」等），两条产品线各自解释到自己的屏；本模块属 MRP 线内核，
 * 因此 `screen` 写 MRP 线的具体屏号（MRP-03 / MRP-04 / MRP-07 / MRP-08），
 * 滚动线接入判定时按同一行语义映射到本线屏号——**码、级别、触发条件、建议动作四列两线必须逐字一致**，
 * 只有落点屏随线不同，这不构成第二套码。
 *
 * ## 三条硬口径（评审最容易改坏的地方）
 *
 * 1. **不新增处置动作**：`dispositions` 的取值只能是 `planOrderStatus.ts`
 *    的 `PLAN_ORDER_ACTIONS`（提交确认 / 审批通过 / 驳回 / 作废 / 投放 / 变更 / 强制关闭）。
 *    本模块再与该行**当前状态**求交（`allowedActions()`），所以队列里的按钮
 *    永远与 6.1 状态机一致，不会出现「能点但服务端拒」。
 * 2. **不新增权限位**：权限位取自同一份 `PLAN_ORDER_TRANSITIONS[].permission`；
 *    版本档位仍由既有 `plan-execution` 功能位决定（判定在接入层，本模块**不含任何
 *    `edition` 分支**）。
 * 3. **不新增判定来源**：每条例外都能追到**已落库的既有字段**
 *    （`issue` / `kitting_result` / `plan_order` 六列 / 上一轮同物料计划行 / 供应商状态），
 *    本模块不重算净需求、不重算批量、不发明阈值。
 *
 * `off` 与数值口径零关系：本文件是**读取侧**词表与判定，运算编排不调用它，
 * 因此既有钉住的运算结果（含演示库 28 行）不受影响。
 */
import { overAllocated } from '../engine/availability';
import { q4 } from '../../shared/decimal';
import { DomainError } from '../errors/codes';
import { ISSUE_CODES, ISSUE_CODE_LIST, ISSUE_SEVERITIES, ISSUE_SEVERITY_RANK } from './issues';
import {
  PLAN_ORDER_ACTIONS,
  PLAN_ORDER_TRANSITIONS,
  allowedActions,
  allowedPermissions,
  stateLabel,
  type PlanOrderAction,
  type PlanOrderLifecycle,
} from './planOrderStatus';

/** 例外码编号（PRD 5.7.5 表的第一列，EX-01…EX-09；编号一旦发布不得改字） */
export const EXCEPTION_CODE_IDS = [
  'EX-01',
  'EX-02',
  'EX-03',
  'EX-04',
  'EX-05',
  'EX-06',
  'EX-07',
  'EX-08',
  'EX-09',
] as const;
export type ExceptionCodeId = (typeof EXCEPTION_CODE_IDS)[number];

/** 例外码语义键（代码里用它而不是中文串，避免界面改词就断链） */
export type ExceptionCodeKey =
  | 'shortage'
  | 'planOverdue'
  | 'advance'
  | 'postpone'
  | 'excess'
  | 'allocationConflict'
  | 'bomVersionMissing'
  | 'supplierUnavailable'
  | 'lockedConflict';

export const EXCEPTION_CODES: Readonly<Record<ExceptionCodeKey, ExceptionCodeId>> = {
  shortage: 'EX-01',
  planOverdue: 'EX-02',
  advance: 'EX-03',
  postpone: 'EX-04',
  excess: 'EX-05',
  allocationConflict: 'EX-06',
  bomVersionMissing: 'EX-07',
  supplierUnavailable: 'EX-08',
  lockedConflict: 'EX-09',
};

/** 一条例外码的完整定义（PRD 5.7.5 表逐列对应） */
export interface ExceptionDefinition {
  readonly code: ExceptionCodeId;
  readonly key: ExceptionCodeKey;
  /** 例外名称（PRD 原词，界面直接渲染） */
  readonly label: string;
  readonly severity: 'high' | 'medium' | 'low';
  /** 触发条件（唯一判定口径，与本模块 `classifyRunExceptions()` 一致） */
  readonly trigger: string;
  /** 建议动作（业务措辞，不是按钮名） */
  readonly action: string;
  /** 落点屏（本码解释与修正在哪一屏做） */
  readonly screen: string;
  /**
   * 可复用的处置动作（只取 6.1 既有动作；实际可点集合再与该行状态求交）。
   * 空数组 = **该码没有计划处置动作**，队列如实显示「无可处置动作」并指向落点屏。
   */
  readonly dispositions: readonly PlanOrderAction[];
  /** 承接的既有问题码（5.7.5 原词，不删除不改字） */
  readonly issueCodes: readonly string[];
  /** `false` = 保留位（词表已定义、本轮无判定来源，不许产出行） */
  readonly active: boolean;
}

export const EXCEPTION_CODE_TABLE: readonly ExceptionDefinition[] = [
  {
    code: 'EX-01',
    key: 'shortage',
    label: '缺料',
    severity: 'high',
    trigger: '本快照该物料的齐套缺口 > 0（`kitting_result.shortage_qty`，与 5.7.3 同源同值）。',
    action: '先核缺口归因，再按缺口量提交确认或变更建议量；缺口为 0 才算处置完。',
    screen: 'MRP-04 齐套与缺口',
    dispositions: ['submit', 'change'],
    issueCodes: [],
    active: true,
  },
  {
    code: 'EX-02',
    key: 'planOverdue',
    label: '建议已过期',
    severity: 'high',
    trigger: `问题码「${ISSUE_CODES.overdue}」：本行最晚下单日早于快照日（7.6 倒排结果）。`,
    action: '立即提交确认或作废重算；过期行的日期与数量都已被快照日甩在后面，拖到下一轮只会更差。',
    screen: 'MRP-04 计划清单',
    dispositions: ['submit', 'void'],
    issueCodes: [ISSUE_CODES.overdue],
    active: true,
  },
  {
    code: 'EX-03',
    key: 'advance',
    label: '提前',
    severity: 'medium',
    trigger: '与**上一轮已完成运算**的同物料计划行相比，本轮最晚下单日**更早**（须提前行动）。',
    action: '把下单排到更早的班次；若本轮日期不合理，用变更回到上一轮口径并留痕。',
    screen: 'MRP-04 例外工作台（详情带两轮对比）',
    dispositions: ['submit', 'change'],
    issueCodes: [],
    active: true,
  },
  {
    code: 'EX-04',
    key: 'postpone',
    label: '延后',
    severity: 'low',
    trigger: '与上一轮同物料计划行相比，本轮最晚下单日**更晚**（可延后，不必占用近期产能与资金）。',
    action: '延后下单或作废本轮行；需求日未变时优先延后而不是取消。',
    screen: 'MRP-04 例外工作台（详情带两轮对比）',
    dispositions: ['change', 'void'],
    issueCodes: [],
    active: true,
  },
  {
    code: 'EX-05',
    key: 'excess',
    label: '超量',
    severity: 'medium',
    trigger: '本行建议量 > 净需求且净需求 > 0（批量规则 / 起订量 / 期间合并把量抬高，7.4）。',
    action: '核对凑整依据（计划行详情的凑整说明）；确属过量就变更建议量，可取消就作废。',
    screen: 'MRP-04 计划清单详情',
    dispositions: ['change', 'void'],
    issueCodes: [],
    active: true,
  },
  {
    code: 'EX-06',
    key: 'allocationConflict',
    label: '已分配冲突',
    severity: 'high',
    trigger: '本行已分配量 > 现存 + 预计入库（可用供应已被别的占用占空，7.3 净需求口径）。',
    action: '先解分配再确认；解不掉就是把同一批库存排给了两个需求，确认后必然缺一块。',
    screen: 'MRP-04 需求计算表（加已分配行）',
    dispositions: ['change', 'void'],
    issueCodes: [],
    active: true,
  },
  {
    code: 'EX-07',
    key: 'bomVersionMissing',
    label: '缺 BOM 版本',
    severity: 'high',
    trigger: `问题码「${ISSUE_CODES.bomVersionMissing}」或「${ISSUE_CODES.cycle}」：快照日无生效版本 / 版本下无行 / 链路成环，该链路展开已终止。`,
    action: '到 MRP-07 补生效版本或拆环后重算（10.3：缺版本不静默跳过，缺口可能漏报）。',
    screen: 'MRP-07 BOM 版本与行',
    // 结构缺陷没有「处置这行计划」的动作可点——如实给空集，界面显示不可处置并指向主数据
    dispositions: [],
    issueCodes: [ISSUE_CODES.bomVersionMissing, ISSUE_CODES.cycle],
    active: true,
  },
  {
    code: 'EX-08',
    key: 'supplierUnavailable',
    label: '供应商非合作中',
    severity: 'high',
    trigger: `问题码「${ISSUE_CODES.noSupplier}」（采购件未维护默认供应商），或默认供应商状态不是「合作中」（暂停 / 黑名单）。`,
    action: '到 MRP-08 恢复合作状态或改默认供应商，再变更本行；换不了就作废并走手工请购。',
    screen: 'MRP-08 供应商与客户',
    dispositions: ['change', 'void'],
    issueCodes: [ISSUE_CODES.noSupplier],
    active: true,
  },
  {
    code: 'EX-09',
    key: 'lockedConflict',
    label: '锁定建议与重算冲突',
    severity: 'medium',
    trigger: `问题码「${ISSUE_CODES.lockedConflict}」：该物料上一轮已锁定（锁定行的量或日期与本轮重算结果不一致）。`,
    action: '接受本轮结果就解除锁定后重算；坚持锁定值就调整需求 / 主数据，让两侧自己收敛。',
    screen: 'MRP-04 例外工作台',
    /**
     * **不给生命周期动作**（doc 41）：锁定 / 解锁不是 6.1 的状态迁移（裁决 C-1），
     * 而是计划行的布尔属性；本码的处置入口是工作台的「解除锁定」，
     * 走 `POST /api/v1/plans/{id}:unlock`，与 7 条状态机动作并列但不属于它们。
     */
    dispositions: [],
    issueCodes: [ISSUE_CODES.freezePeriod, ISSUE_CODES.lockedConflict],
    // A-5 落地（doc 41）：判定来源是「上一轮锁定行 ∩ 本轮重算结果不一致」，
    // 由 `runMrp` / `replayRun` 按 `domain/plan/planLock.ts` 一份口径产出问题行，本码随即生效。
    // 「冻结期」仍由滚动线供数（MRP 线无冻结期配置来源），两线共用本码不冲突。
    active: true,
  },
];

/** 九码按编号索引（界面与接口只传编号，取定义走这里） */
export const EXCEPTION_CODE_BY_ID: Readonly<Record<ExceptionCodeId, ExceptionDefinition>> = Object.fromEntries(
  EXCEPTION_CODE_TABLE.map((definition) => [definition.code, definition]),
) as Record<ExceptionCodeId, ExceptionDefinition>;

export function exceptionByCode(code: string): ExceptionDefinition | null {
  return (EXCEPTION_CODE_TABLE as readonly ExceptionDefinition[]).find((definition) => definition.code === code) ?? null;
}

export function exceptionByKey(key: ExceptionCodeKey): ExceptionDefinition {
  return EXCEPTION_CODE_BY_ID[EXCEPTION_CODES[key]];
}

/**
 * 「期间批量未收敛」的归属：它留在 5.7.5 作**运行诊断行**，不进例外工作台。
 * 理由写在这里而不是只写在 PRD 里——否则后来的人会把码表当成漏加的一行补上。
 */
export const RUNTIME_DIAGNOSTIC_ISSUE_CODES: readonly {
  readonly issueCode: string;
  readonly reason: string;
  readonly screen: string;
}[] = [
  {
    issueCode: ISSUE_CODES.periodLotUnconverged,
    reason: '本轮回灌未收敛属**运算可信度**告警，处置动作是重算（不是确认 / 作废 / 驳回 / 强制关闭）。',
    screen: 'MRP-03 运算任务',
  },
];

/** 既有问题码 → 例外码编号（映射入表；`null` = 不属九码，归属见 `issueCodeOwnership()`） */
export function exceptionCodeForIssue(
  issueCode: string,
  table: readonly ExceptionDefinition[] = EXCEPTION_CODE_TABLE,
): ExceptionCodeId | null {
  return table.find((definition) => definition.issueCodes.includes(issueCode))?.code ?? null;
}

/**
 * 六个既有问题码的**归属清单**（PRD 5.7.5 映射列的唯一来源，也是机检对象）：
 * 每条都必须有归属（映射到某个 EX 码，或明写「运行诊断、不入队列」的理由），
 * 少一条就说明词表与诊断行分叉了。
 */
export interface IssueCodeOwnership {
  readonly issueCode: string;
  readonly code: ExceptionCodeId | null;
  readonly note: string;
}

export function issueCodeOwnership(table: readonly ExceptionDefinition[] = EXCEPTION_CODE_TABLE): readonly IssueCodeOwnership[] {
  return Object.values(ISSUE_CODES).map((issueCode) => {
    const code = exceptionCodeForIssue(issueCode, table);
    if (code !== null) {
      return { issueCode, code, note: `归 ${code}（同一判定，码表承接该问题行）` };
    }
    const runtime = RUNTIME_DIAGNOSTIC_ISSUE_CODES.find((item) => item.issueCode === issueCode);
    return {
      issueCode,
      code: null,
      note: runtime ? `运行诊断行，不入例外队列：${runtime.reason}（落点 ${runtime.screen}）` : '未归属',
    };
  });
}

/** 未归属的既有问题码（正常应为空；不为空就是词表漏了码，界面与 PRD 会各自解释） */
export function unownedIssueCodes(table: readonly ExceptionDefinition[] = EXCEPTION_CODE_TABLE): readonly string[] {
  return issueCodeOwnership(table)
    .filter((item) => item.code === null && !item.note.startsWith('运行诊断行'))
    .map((item) => item.issueCode);
}

/** 该例外码是否允许产出行（保留位 = false） */
export function isExceptionCodeActive(code: ExceptionCodeId): boolean {
  return EXCEPTION_CODE_BY_ID[code].active;
}

/** 处置动作的权限位（唯一来源仍是状态机表，本模块不抄第二份） */
export function dispositionPermission(action: PlanOrderAction): string | null {
  return PLAN_ORDER_TRANSITIONS.find((transition) => transition.action === action)?.permission ?? null;
}

/**
 * 处置动作**可接受的权限位集合**（主位在前；doc 45 · O4c）。
 *
 * 驳回 / 作废 按裁决交给计划员（`trigger-run`），同时保留审批人原有一条（`confirm-plan`）
 * ⇒ 界面必须按「任一即可」判定，只读 `dispositionPermission()` 会让审批人那一侧凭空消失。
 * 派生自 `planOrderStatus.allowedPermissions()`，本模块不抄第二份名单。
 */
export function dispositionPermissions(action: PlanOrderAction): readonly string[] {
  return allowedPermissions(action);
}

/* ───────────── 判定输入（全部取自已落库字段） ───────────── */

export interface ExceptionPlanFact {
  readonly planId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly planType: 'mps' | 'self-made' | 'purchase' | 'subcontract';
  readonly grossRequirement: number;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
  readonly netRequirement: number;
  readonly suggestedQty: number;
  readonly demandDate: string;
  readonly latestOrderDate: string;
  readonly status: PlanOrderLifecycle;
  /** 被新版本取代的旧行不进队列（PRD 6.4：保留旧版本只是留痕，不是待处置项） */
  readonly superseded?: boolean;
  readonly suggestedSupplierId?: string | null;
}

export interface ExceptionIssueFact {
  readonly issueCode: string;
  readonly materialId: string | null;
  readonly message: string;
}

export interface ExceptionShortageFact {
  readonly materialId: string;
  readonly shortageQty: number;
}

export interface ExceptionSupplierFact {
  readonly supplierId: string;
  /** `active` = 合作中（主数据就绪校验的同一取值集合） */
  readonly status: 'active' | 'suspended' | 'blacklisted';
  readonly code?: string;
  readonly name?: string;
}

export interface ClassifyExceptionsInput {
  readonly plans: readonly ExceptionPlanFact[];
  readonly issues?: readonly ExceptionIssueFact[];
  readonly shortages?: readonly ExceptionShortageFact[];
  readonly suppliers?: readonly ExceptionSupplierFact[];
  /**
   * 上一轮**已完成**运算的同物料计划行（EX-03 / EX-04 的对比基准）。
   * 不给（首轮运算 / 无上一轮）时这两码**一条都不产**——不拿「无基准」冒充「无变化」。
   */
  readonly previousPlans?: readonly ExceptionPlanFact[] | null;
  readonly snapshotDate: string;
}

/** 一条例外行（工作台的列表行；一条计划行可命中多个码，逐码成行） */
export interface ExceptionRow {
  readonly code: ExceptionCodeId;
  /**
   * 语义键（`shortage` / … / `lockedConflict`）。
   * 界面按它挂**非状态机**的处置入口（EX-09 的「解除锁定」），
   * 而不是拿中文码名或编号去匹配——编号会随词表演进，语义键不会。
   */
  readonly key: ExceptionCodeKey;
  readonly label: string;
  readonly severity: 'high' | 'medium' | 'low';
  readonly materialId: string;
  readonly materialCode: string;
  readonly planId: string | null;
  /** 关联计划行的生命周期态（EX-07 这类结构缺陷没有计划行 → `null`） */
  readonly status: PlanOrderLifecycle | null;
  readonly statusLabel: string;
  /** 本码关注的数量（缺口 / 建议量 / 超量额 / 已分配额），无数量口径时为 `null` */
  readonly qty: number | null;
  /** 依据：把判定用的既有数值原样写出来，计划员可在详情里逐值核对 */
  readonly basis: string;
  readonly message: string;
  /** 建议动作（业务措辞，来自码表） */
  readonly action: string;
  readonly screen: string;
  /** 该行**当前状态**下真正可点的处置动作（码表 ∩ 状态机） */
  readonly dispositions: readonly PlanOrderAction[];
}

/** 码表建议动作 ∩ 该行状态可执行动作（顺序按状态机表，不按码表，保证与详情页一致） */
function dispositionsFor(
  definition: ExceptionDefinition,
  status: PlanOrderLifecycle | null,
): readonly PlanOrderAction[] {
  if (status === null || definition.dispositions.length === 0) return [];
  const allowed = allowedActions(status);
  return allowed.filter((action) => definition.dispositions.includes(action));
}

function planOf(plans: readonly ExceptionPlanFact[], materialId: string): ExceptionPlanFact | undefined {
  // 同物料可能有多行（多版本 / 多层级）：取**当前版**（未 superseded）的第一行，与计划清单同序
  return plans.find((plan) => plan.materialId === materialId && plan.superseded !== true);
}

/** 自然日差（`from` → `to`，正数 = 更晚）；只用于两轮对比措辞，不参与任何数量计算 */
function dayGap(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86_400_000);
}

/**
 * 本轮例外行判定（唯一一份实现，接口与界面都从这里取）。
 *
 * 排序固定：**级别（高→中→低）→ 例外码编号 → 物料编码 → 计划行标识**，
 * 因此同一批数据两次调用逐值相同（批量处置要按行取数，顺序抖动会让「选中 3 行」变成选中另外 3 行）。
 */
export function classifyRunExceptions(input: ClassifyExceptionsInput): ExceptionRow[] {
  const rows: ExceptionRow[] = [];
  const plans = input.plans.filter((plan) => plan.superseded !== true);
  const push = (
    key: ExceptionCodeKey,
    row: {
      materialId: string;
      materialCode: string;
      planId: string | null;
      qty: number | null;
      basis: string;
      message: string;
      status: PlanOrderLifecycle | null;
    },
  ) => {
    const definition = exceptionByKey(key);
    if (!definition.active) return; // 保留位不产出（EX-09）
    rows.push({
      code: definition.code,
      key: definition.key,
      label: definition.label,
      severity: definition.severity,
      materialId: row.materialId,
      materialCode: row.materialCode,
      planId: row.planId,
      status: row.status,
      statusLabel: row.status === null ? '—' : stateLabel(row.status),
      qty: row.qty === null ? null : q4(row.qty),
      basis: row.basis,
      message: row.message,
      action: definition.action,
      screen: definition.screen,
      dispositions: dispositionsFor(definition, row.status),
    });
  };

  /* EX-01 缺料：齐套缺口 > 0（与 5.7.3 同源同值，不二次估算） */
  for (const shortage of input.shortages ?? []) {
    if (!(shortage.shortageQty > 0)) continue;
    const plan = planOf(plans, shortage.materialId);
    push('shortage', {
      materialId: shortage.materialId,
      materialCode: plan?.materialCode ?? shortage.materialId,
      planId: plan?.planId ?? null,
      qty: shortage.shortageQty,
      basis: `齐套缺口 ${q4(shortage.shortageQty)}（需求 ${plan === undefined ? '—' : q4(plan.suggestedQty)} − 可用供应）`,
      message: `物料 ${plan?.materialCode ?? shortage.materialId} 齐套缺口 ${q4(shortage.shortageQty)}，按缺口优先处置。`,
      status: plan?.status ?? null,
    });
  }

  /* EX-02 / EX-07 / EX-08(缺少供应商)：由既有问题行映射入表，判定口径不在这里重写 */
  for (const issue of input.issues ?? []) {
    const code = exceptionCodeForIssue(issue.issueCode);
    if (code === null) continue;
    const plan = issue.materialId === null ? undefined : planOf(plans, issue.materialId);
    const definition = EXCEPTION_CODE_BY_ID[code];
    push(definition.key, {
      materialId: issue.materialId ?? '',
      materialCode: plan?.materialCode ?? issue.materialId ?? '—',
      planId: plan?.planId ?? null,
      qty: plan?.suggestedQty ?? null,
      basis: issue.message,
      message: issue.message,
      status: plan?.status ?? null,
    });
  }

  for (const plan of plans) {
    /* EX-05 超量：建议量高于净需求（批量 / 起订量 / 期间合并抬高） */
    if (plan.netRequirement > 0 && plan.suggestedQty > plan.netRequirement) {
      push('excess', {
        materialId: plan.materialId,
        materialCode: plan.materialCode,
        planId: plan.planId,
        qty: q4(plan.suggestedQty - plan.netRequirement),
        basis: `建议量 ${q4(plan.suggestedQty)} − 净需求 ${q4(plan.netRequirement)} = ${q4(plan.suggestedQty - plan.netRequirement)}`,
        message: `物料 ${plan.materialCode} 建议量高出净需求 ${q4(plan.suggestedQty - plan.netRequirement)}，确认前先看凑整依据。`,
        status: plan.status,
      });
    }

    /*
     * EX-06 已分配冲突：已分配量超过现存 + 预计入库（可用供应被占空）。
     * doc 49 · A-7：判定抽成 `domain/engine/availability.ts` 的 `overAllocated()`——
     * 「可满足性视图」要靠同一条判定决定「还能不能再许给别人」，两处各写一份不等式
     * 迟早会漂（漂了就会出现「齐套页说被占空、承诺视图还照许」这种自相矛盾的输出）。
     * 消息与依据串的**字面量一字未改**（既有断言钉着）。
     */
    const occupied = overAllocated({
      onHand: plan.onHand,
      inTransit: plan.inTransit,
      allocated: plan.allocated,
    });
    if (occupied) {
      push('allocationConflict', {
        materialId: plan.materialId,
        materialCode: plan.materialCode,
        planId: plan.planId,
        qty: occupied.over,
        basis: `已分配 ${q4(plan.allocated)} > 现存 ${q4(plan.onHand)} + 预计入库 ${q4(plan.inTransit)} = ${occupied.available}`,
        message: `物料 ${plan.materialCode} 已分配量超出可用供应 ${occupied.over}，先解分配再确认。`,
        status: plan.status,
      });
    }

    /* EX-08 供应商非合作中（默认供应商状态非「合作中」）——与「缺少供应商」同码不同依据 */
    if (plan.planType === 'purchase' && plan.suggestedSupplierId) {
      const supplier = (input.suppliers ?? []).find((item) => item.supplierId === plan.suggestedSupplierId);
      if (supplier && supplier.status !== 'active') {
        push('supplierUnavailable', {
          materialId: plan.materialId,
          materialCode: plan.materialCode,
          planId: plan.planId,
          qty: plan.suggestedQty,
          basis: `默认供应商 ${supplier.code ?? supplier.name ?? supplier.supplierId} 状态 = ${SUPPLIER_STATUS_LABEL[supplier.status]}`,
          message: `物料 ${plan.materialCode} 的默认供应商${SUPPLIER_STATUS_LABEL[supplier.status]}，建议量无法下达。`,
          status: plan.status,
        });
      }
    }
  }

  /* EX-03 / EX-04：与上一轮同物料对比最晚下单日的移动方向（无上一轮 → 一码不出） */
  const previous = input.previousPlans?.filter((plan) => plan.superseded !== true) ?? [];
  if (previous.length > 0) {
    for (const plan of plans) {
      const before = previous.find((item) => item.materialId === plan.materialId);
      if (!before || before.latestOrderDate === plan.latestOrderDate) continue;
      const gap = dayGap(before.latestOrderDate, plan.latestOrderDate);
      if (gap < 0) {
        push('advance', {
          materialId: plan.materialId,
          materialCode: plan.materialCode,
          planId: plan.planId,
          qty: plan.suggestedQty,
          basis: `上一轮 ${before.planId} 最晚下单日 ${before.latestOrderDate} → 本轮 ${plan.latestOrderDate}（提前 ${Math.abs(gap)} 天）`,
          message: `物料 ${plan.materialCode} 最晚下单日比上一轮提前 ${Math.abs(gap)} 天，下单要排到更早的班次。`,
          status: plan.status,
        });
      } else {
        push('postpone', {
          materialId: plan.materialId,
          materialCode: plan.materialCode,
          planId: plan.planId,
          qty: plan.suggestedQty,
          basis: `上一轮 ${before.planId} 最晚下单日 ${before.latestOrderDate} → 本轮 ${plan.latestOrderDate}（延后 ${gap} 天）`,
          message: `物料 ${plan.materialCode} 最晚下单日比上一轮延后 ${gap} 天，可考虑延后下单而不是取消。`,
          status: plan.status,
        });
      }
    }
  }

  return rows.sort((a, b) => {
    const bySeverity = ISSUE_SEVERITY_RANK[a.severity] - ISSUE_SEVERITY_RANK[b.severity];
    if (bySeverity !== 0) return bySeverity;
    const byCode = a.code.localeCompare(b.code);
    if (byCode !== 0) return byCode;
    const byMaterial = a.materialCode.localeCompare(b.materialCode);
    if (byMaterial !== 0) return byMaterial;
    return (a.planId ?? '').localeCompare(b.planId ?? '');
  });
}

/** 供应商状态中文标签（与 MRP-08 既有措辞同词） */
export const SUPPLIER_STATUS_LABEL: Readonly<Record<'active' | 'suspended' | 'blacklisted', string>> = {
  active: '合作中',
  suspended: '暂停合作',
  blacklisted: '黑名单',
};

/** 按码分组（工作台的码筛选与「每码几条」角标） */
export function groupExceptionRowsByCode(
  rows: readonly ExceptionRow[],
): ReadonlyMap<ExceptionCodeId, readonly ExceptionRow[]> {
  const grouped = new Map<ExceptionCodeId, ExceptionRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.code);
    if (list) list.push(row);
    else grouped.set(row.code, [row]);
  }
  return grouped;
}

/** 每码条数（**按码表顺序补齐九条**，没有命中的码给 0，界面筛选项不会凭空消失） */
export function countExceptionRowsByCode(
  rows: readonly ExceptionRow[],
): Readonly<Record<ExceptionCodeId, number>> {
  const counts = Object.fromEntries(EXCEPTION_CODE_IDS.map((code) => [code, 0])) as Record<ExceptionCodeId, number>;
  for (const row of rows) counts[row.code] += 1;
  return counts;
}

export interface ExceptionRowFilter {
  readonly codes?: readonly ExceptionCodeId[];
  readonly severities?: readonly ('high' | 'medium' | 'low')[];
}

/** 按码 / 级别筛选（空筛选 = 全量；筛选后顺序不变） */
export function filterExceptionRows(
  rows: readonly ExceptionRow[],
  filter: ExceptionRowFilter,
): readonly ExceptionRow[] {
  const codes = filter.codes && filter.codes.length > 0 ? new Set<string>(filter.codes) : null;
  const severities = filter.severities && filter.severities.length > 0 ? new Set<string>(filter.severities) : null;
  return rows.filter(
    (row) => (codes === null || codes.has(row.code)) && (severities === null || severities.has(row.severity)),
  );
}

/** 处置动作全集（供界面穷举渲染，**取自状态机唯一表**，本模块不另列一份） */
export const EXCEPTION_DISPOSITIONS: readonly PlanOrderAction[] = PLAN_ORDER_ACTIONS;

/* ───────────── 词表自检（PRD 表与代码不许各说一套） ───────────── */

export interface ExceptionTableViolation {
  readonly code: string;
  readonly field: string;
  readonly message: string;
}

/**
 * 码表完整性校验（PRD 5.7.5 的表格列不许在代码里缺项）。
 * 单独成函数是为了让测试能做**反向探针**：故意塞一条非法定义必须被抓住，
 * 而不是只断言「当前这份表没问题」。
 */
export function validateExceptionTable(
  table: readonly ExceptionDefinition[] = EXCEPTION_CODE_TABLE,
): ExceptionTableViolation[] {
  const violations: ExceptionTableViolation[] = [];
  const seen = new Set<string>();
  for (const definition of table) {
    if (!EXCEPTION_CODE_IDS.includes(definition.code)) {
      violations.push({ code: definition.code, field: 'code', message: `例外码 ${definition.code} 不在 EX-01…EX-09 之内。` });
    }
    if (seen.has(definition.code)) {
      violations.push({ code: definition.code, field: 'code', message: `例外码 ${definition.code} 重复定义。` });
    }
    seen.add(definition.code);
    if (definition.label.trim() === '') violations.push({ code: definition.code, field: 'label', message: '例外名称必填。' });
    if (definition.trigger.trim() === '') {
      violations.push({ code: definition.code, field: 'trigger', message: '触发条件必填（唯一判定口径，不许留空让界面猜）。' });
    }
    if (definition.action.trim() === '') {
      violations.push({ code: definition.code, field: 'action', message: '建议动作必填（计划员要看的是「该怎么办」）。' });
    }
    if (definition.screen.trim() === '') {
      violations.push({ code: definition.code, field: 'screen', message: '落点屏必填（5.7.5 表格列）。' });
    }
    if (!ISSUE_SEVERITIES.includes(definition.severity)) {
      violations.push({ code: definition.code, field: 'severity', message: `级别只能是 高 / 中 / 低（收到「${definition.severity}」）。` });
    }
    for (const action of definition.dispositions) {
      if (!(PLAN_ORDER_ACTIONS as readonly string[]).includes(action)) {
        violations.push({
          code: definition.code,
          field: 'dispositions',
          message: `处置动作 ${action} 不是 6.1 状态机的既有动作（A-3 硬口径：不新增动作）。`,
        });
      }
    }
    for (const issueCode of definition.issueCodes) {
      if (!(ISSUE_CODE_LIST as readonly string[]).includes(issueCode)) {
        violations.push({
          code: definition.code,
          field: 'issueCodes',
          message: `承接的问题码 ${issueCode} 不在 5.7.5 的既有问题码之内（映射不许凭空造码）。`,
        });
      }
    }
  }
  for (const orphan of unownedIssueCodes(table)) {
    violations.push({ code: orphan, field: 'issueCodes', message: `既有问题码 ${orphan} 没有归属（既不入例外码也不是运行诊断行）。` });
  }
  return violations;
}

/** 阻断级：码表不合法直接抛（与 `assertIssueValid` 同一处置风格） */
export function assertExceptionTableValid(table: readonly ExceptionDefinition[] = EXCEPTION_CODE_TABLE): void {
  const violations = validateExceptionTable(table);
  if (violations.length > 0) {
    throw new DomainError('VALIDATION_FAILED', violations[0]!.message, { violations });
  }
}
