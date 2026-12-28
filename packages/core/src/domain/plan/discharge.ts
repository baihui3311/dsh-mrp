/**
 * 计划下推 —— PRD 6.2「下推与选单关系」的领域侧唯一一份实现（docs/91 · M2 · A-6）。
 *
 * 6.2 的下推关系表写死了三条「一对多」与各自的数量控制：
 *
 * | 上游单据 | 下游单据 | 关系 | 数量控制 |
 * |---|---|---|---|
 * | 计划订单（采购） | 请购建议 | 一对多 | 按供应商配额拆分，合计不超过建议量 |
 * | 计划订单（自制） | 生产计划 | 一对多 | 按批量规则拆分，合计不超过建议量 |
 * | 计划订单（委外） | 委外计划 | 一对多 | 同上 |
 * | 计划订单（已投放） | ERP 计划订单 | 一对一 | 回写数量等于投放数量 |
 *
 * 本模块只做三件纯计算：
 *  ① 计划类型 → 下推单据类型（`planDischargeType()`）；
 *  ② 拆分描述 → 下推行草稿（`buildDischargeRows()`），**数量控制在这里收口**：
 *     合计超过建议量一律拒绝，不截断、不静默少下推；
 *  ③ 主生产计划**不下推**（6.2 的三行里没有它）—— 不自创第四条关系。
 *
 * 落库形状与 `plan_discharge` 表一一对应（迁移 0013）；接入层与应用层都从这里派生，
 * 不得各写一份「采购转请购、自制转生产」的字面量映射。
 *
 * **不臆造 PRD 没有的口径**：6.2 的「按供应商配额拆分」要求配额数值，
 * 而配额在 PRD 5.3.3 属供应商档案字段、本轮供应商表没有这两列，
 * 故 `splits` 由调用方给出（有几条拆几条），本模块只校验与编号，**不自己发明配额分配算法**。
 */
import { DomainError } from '../errors/codes';

/** 下推单据类型（词取 PRD 6.2 原词：请购建议 / 生产计划 / 委外计划） */
export const DISCHARGE_TYPES = ['purchase-requisition', 'production-plan', 'subcontract-plan'] as const;
export type DischargeType = (typeof DISCHARGE_TYPES)[number];

/** 中文标签（界面与错误消息共用，原词不改字） */
export const DISCHARGE_TYPE_LABEL: Readonly<Record<DischargeType, string>> = {
  'purchase-requisition': '请购建议',
  'production-plan': '生产计划',
  'subcontract-plan': '委外计划',
};

/**
 * 计划类型 → 下推单据类型（PRD 6.2 上游单据列）。
 * `mps`（主生产计划）→ `null`：6.2 的三行下推关系里没有它，**不下推**。
 */
export const PLAN_TYPE_TO_DISCHARGE_TYPE: Readonly<Record<string, DischargeType | null>> = {
  purchase: 'purchase-requisition',
  'self-made': 'production-plan',
  subcontract: 'subcontract-plan',
  mps: null,
};

/** 下推上游：计划订单里本模块要用到的字段（不依赖应用层端口类型，保持领域纯净） */
export interface DischargeSourcePlan {
  readonly planId: string;
  readonly runId: string;
  readonly orgId: string;
  readonly materialId: string;
  readonly planType: string;
  /** 建议量：数量控制上限（6.2「合计不超过建议量」） */
  readonly suggestedQty: number;
  /**
   * 批30 · A-03：审批确认数量（随计划版本持久化）。给出时数量控制上限取它
   * （投放默认量与拆分校验**同一上限**——交接单第 10 项），缺省回落建议量。
   */
  readonly confirmedQty?: number | null;
  readonly demandDate: string;
  readonly latestOrderDate: string;
  readonly suggestedSupplierId: string | null;
}

/** 一条拆分（一对多里的一项）：下多少、给哪家供应商、按什么拆 */
export interface DischargeSplit {
  readonly qty: number;
  /** 供应商；采购层缺省时回落到计划行的建议供应商 */
  readonly supplierId?: string | null;
  /** 拆分依据口径文本（供应商配额 / 批量规则），落 `plan_discharge.split_basis` */
  readonly basis: string;
}

/** 下推行草稿（字段与 `plan_discharge` 表同构；标识由调用方注入） */
export interface DischargeRowDraft {
  readonly dischargeType: DischargeType;
  readonly splitNo: number;
  readonly materialId: string;
  readonly qty: number;
  readonly suggestedQty: number;
  readonly supplierId: string | null;
  readonly demandDate: string;
  readonly latestOrderDate: string;
  readonly splitBasis: string;
}

/** 该计划类型对应的下推单据；不下推返回 `null` */
export function planDischargeType(planType: string): DischargeType | null {
  return PLAN_TYPE_TO_DISCHARGE_TYPE[planType] ?? null;
}

/**
 * 按下推关系把计划行拆成下推行草稿。
 *
 * 抛错口径（都是 `VALIDATION_FAILED`，400 语义）：
 *  - 计划类型不在 6.2 的三条关系里（含主生产计划、未知类型）；
 *  - 拆分为空（「一对多」至少要有一条）；
 *  - 任一分录数量不是正数（0 或负数的下推行没有业务含义）；
 *  - 拆分依据为空（6.2 要求能看出「按什么拆」，落库后不可追溯就等于没拆）；
 *  - **合计超过建议量**（6.2 数量控制硬口径：拒绝，不截断）。
 */
export function buildDischargeRows(input: {
  readonly plan: DischargeSourcePlan;
  readonly splits: readonly DischargeSplit[];
}): readonly DischargeRowDraft[] {
  const dischargeType = planDischargeType(input.plan.planType);
  if (dischargeType === null) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `计划类型 ${input.plan.planType} 没有下推关系（PRD 6.2 只定义采购→请购建议、自制→生产计划、委外→委外计划三条）。`,
      { planId: input.plan.planId, planType: input.plan.planType },
    );
  }
  if (input.splits.length === 0) {
    throw new DomainError('VALIDATION_FAILED', '下推拆分不能为空（PRD 6.2：一对多至少一条）。', {
      planId: input.plan.planId,
    });
  }

  const total = input.splits.reduce((sum, s) => sum + s.qty, 0);
  // 批30 · A-03：数量控制上限 = **确认量**（持久化值）?? 建议量——投放默认量与拆分校验同一上限，
  // 否则「建议 100 / 确认 60」的行仍能拆出 100（确认量只留审计时的超额投放缺陷）
  const cap = input.plan.confirmedQty ?? input.plan.suggestedQty;
  if (total > cap) {
    // doc 91-①：合计超上限是「数量冲突」——统一 409 冲突口径（与 :close 等状态类动作一致；
    // 原 400 语义留 VALIDATION_FAILED 给「拆分为空 / 数量非正」这类入参形状错误）
    throw new DomainError(
      'CONFLICT',
      `下推合计 ${total} 超过${input.plan.confirmedQty === undefined || input.plan.confirmedQty === null ? '建议量' : '确认数量'} ${cap}（PRD 6.2 数量控制：合计不超过确认数量 / 建议量；重复投放请走状态机拦截）。`,
      { planId: input.plan.planId, total, cap, suggestedQty: input.plan.suggestedQty, confirmedQty: input.plan.confirmedQty ?? null },
    );
  }

  return input.splits.map((split, index) => {
    if (!Number.isFinite(split.qty) || split.qty <= 0) {
      throw new DomainError('VALIDATION_FAILED', `下推数量必须为正数（PRD 6.2 一对多拆分）。`, {
        planId: input.plan.planId,
        splitNo: index + 1,
        qty: split.qty,
      });
    }
    const basis = split.basis.trim();
    if (basis === '') {
      throw new DomainError('VALIDATION_FAILED', '下推拆分必须写明拆分依据（PRD 6.2 数量控制列）。', {
        planId: input.plan.planId,
        splitNo: index + 1,
      });
    }
    return {
      dischargeType,
      splitNo: index + 1,
      materialId: input.plan.materialId,
      qty: split.qty,
      suggestedQty: input.plan.suggestedQty,
      // 采购层缺省回落到计划行的建议供应商（PRD 6.2「按供应商配额拆分」的供应商来源）
      supplierId: split.supplierId ?? input.plan.suggestedSupplierId,
      demandDate: input.plan.demandDate,
      latestOrderDate: input.plan.latestOrderDate,
      splitBasis: basis,
    };
  });
}