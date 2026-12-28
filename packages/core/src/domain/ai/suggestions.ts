/**
 * AI 建议规则引擎 —— PRD `shared/mod_ai_mcp.md` §5.8.1（MRP-15 后端口径）。
 *
 * 本文件只做**确定性纯函数**：给定一次运算快照的结果（计划订单 / 计划来源 /
 * 齐套缺口 / 问题清单 / 物料主数据），产出可解释、可核对的建议草案与证据链。
 * **不读库、不写库、不读时钟**；落库与事务编排在 `application/usecases/aiSuggestions.ts`。
 *
 * 口径（18 号 §5.2 七项已批）：
 *  - 建议类型四值枚举保留：`order`（下单）/ `expedite`（催交）/ `substitute`（替代料）/ `parameter-adjust`（参数调整）；
 *  - **替代料枚举保留、本轮不生成**（PRD 07 章无替代料算法，决策 9 同类处置）；
 *  - 每条建议必须回答「是什么单子的需求、怎么算出来、为什么这么建议」：
 *    来源单据 + 逐步带口径的计算过程 + 至少一条证据；
 *  - 建议 = 规则引擎产物，**驳回是终态**（同 run 幂等生成不复活），由用例层保证。
 *
 * 规则（全部可从快照数据核对，文档见 docs/96）：
 *  1. **下单**：每条有效计划订单（建议量 > 0 且未作废 / 非历史版本）一条；
 *     建议数量 = `suggestedQty`，建议下单日 = `latestOrderDate`。
 *     优先级：高 = 已到期/逾期（`latestOrderDate <= snapshotDate` 或问题码「已逾期」）或齐套有缺口或存在高级别问题；
 *             中 = 7 天内到期或存在「缺少供应商」/中级别问题；低 = 其余。
 *  2. **催交**：齐套结果有缺口（`shortageQty > 0`）的计划行一条（建议量 = 缺口）；
 *     若无缺口但存在「已逾期」问题，也生成一条（建议量 = 计划建议量）。
 *     优先级：齐套缺口且缺口需求日不晚于最晚下单日（或缺口日缺失）→ 高，否则中；逾期问题 → 高。
 *  3. **参数调整**：净需求经批量规则取整后被抬高（`suggestedQty > netRequirement`；批28 · P0-2 起
 *     安全库存按目标库存水平计入净需求，不再在取整前二次叠加）的计划行一条；
 *     建议采纳权随 `save-parameters` 权限位（路由层判定），这里只产出建议。
 *     优先级：抬高比例 >= 50% → 高；>= 10% → 中；其余 → 低。
 *  4. **替代料**：本轮不生成。
 */
import { q4 } from '../../shared/decimal';
import { addDays } from '../../shared/date';
import { calculateRequirementExplanation } from './attribution';
import { DomainError } from '../errors/codes';
import { ISSUE_CODES } from '../plan/issues';

/* ───────────── 枚举与标签（PRD 原词） ───────────── */

export const AI_SUGGESTION_TYPES = ['order', 'expedite', 'substitute', 'parameter-adjust'] as const;
export type AiSuggestionType = (typeof AI_SUGGESTION_TYPES)[number];

export const AI_SUGGESTION_TYPE_LABELS: Readonly<Record<AiSuggestionType, string>> = {
  order: '下单',
  expedite: '催交',
  substitute: '替代料',
  'parameter-adjust': '参数调整',
};

export const AI_SUGGESTION_PRIORITIES = ['high', 'medium', 'low'] as const;
export type AiSuggestionPriority = (typeof AI_SUGGESTION_PRIORITIES)[number];

export const AI_SUGGESTION_PRIORITY_LABELS: Readonly<Record<AiSuggestionPriority, string>> = {
  high: '高',
  medium: '中',
  low: '低',
};

export const AI_SUGGESTION_STATUSES = ['pending', 'adopted', 'rejected'] as const;
export type AiSuggestionStatus = (typeof AI_SUGGESTION_STATUSES)[number];

export const AI_SUGGESTION_STATUS_LABELS: Readonly<Record<AiSuggestionStatus, string>> = {
  pending: '待处理',
  adopted: '已采纳',
  rejected: '已驳回',
};

/** 采纳落地形态：浅采纳（两版可用，只记状态与留痕） / 进入确认流程（企业版 `plan-execution`） */
export const AI_ADOPTION_MODES = ['shallow', 'parameter-write', 'confirm-flow'] as const;
export type AiSuggestionAdoptionMode = (typeof AI_ADOPTION_MODES)[number];

export const AI_ADOPTION_MODE_LABELS: Readonly<Record<AiSuggestionAdoptionMode, string>> = {
  shallow: '浅采纳（仅标记）',
  'parameter-write': '写入运算参数',
  'confirm-flow': '进入确认流程',
};

/** 参数调整类建议的采纳动作：把组织运算参数的批量规则改为「按需」（等待写入参数，受 save-parameters 门禁） */
export const PARAMETER_ADJUST_LOT_SIZING_RULE = 'lot-for-lot' as const;

export const AI_EVIDENCE_TYPES = [
  'source-document',
  'calculation',
  'schedule',
  'issue',
  'kitting',
  'parameter',
  'priority',
] as const;
export type AiSuggestionEvidenceType = (typeof AI_EVIDENCE_TYPES)[number];

export const AI_SUGGESTION_PRIORITY_RANK: Readonly<Record<AiSuggestionPriority, number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

/* ───────────── 输入形状（领域层不反向依赖应用层端口） ───────────── */

export interface SuggestionPlanInput {
  readonly planId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly materialName: string;
  readonly planType: string;
  readonly grossRequirement: number;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
  readonly netRequirement: number;
  readonly safetyStock: number;
  readonly suggestedQty: number;
  readonly roundingBasis: string;
  readonly demandDate: string;
  readonly latestOrderDate: string;
  readonly riskCode: string | null;
  readonly status?: string;
  readonly voided?: boolean;
  readonly supersededBy?: string | null;
}

export interface SuggestionMaterialInput {
  readonly materialId: string;
  readonly code: string;
  readonly name: string;
  readonly acquisition: string;
  readonly purchaseLeadTimeDays: number | null;
  readonly manufacturingLeadTimeDays: number | null;
  readonly safetyStock: number;
  readonly minOrderQty: number;
  readonly packMultiple: number;
  readonly fixedLot: number;
  readonly defaultSupplierId: string | null;
}

export interface SuggestionKittingInput {
  readonly kittingId: string;
  readonly materialId: string;
  readonly demandQty: number;
  readonly supplyQty: number;
  readonly shortageQty: number;
  readonly shortageDemandDate: string | null;
  readonly affectedParentMaterialId: string | null;
}

export interface SuggestionIssueInput {
  readonly issueId: string;
  readonly issueCode: string;
  readonly severity: 'high' | 'medium' | 'low';
  readonly materialId: string | null;
  readonly message: string;
}

export interface SuggestionSourceInput {
  readonly planId: string;
  readonly sourceType: 'independent-demand' | 'upstream-explosion';
  readonly sourceDocNo: string | null;
  readonly parentPlanId: string | null;
  readonly contribution: number;
}

export interface AiSuggestionInput {
  readonly orgId: string;
  readonly runId: string;
  readonly snapshotDate: string;
  readonly plans: readonly SuggestionPlanInput[];
  readonly materials: readonly SuggestionMaterialInput[];
  readonly kitting: readonly SuggestionKittingInput[];
  readonly issues: readonly SuggestionIssueInput[];
  readonly sources: readonly SuggestionSourceInput[];
  /** 本次运算的冲销明细条数（来自 offset_detail 快照；用于计算过程/证据中显式引用冲销结果） */
  readonly offsetDetailCount?: number;
}

export interface AiSuggestionEvidenceDraft {
  readonly evidenceType: AiSuggestionEvidenceType;
  readonly title: string;
  readonly content: string;
  readonly sourceRef: string | null;
}

export interface AiSuggestionDraft {
  readonly suggestionKey: string;
  readonly orgId: string;
  readonly runId: string;
  readonly suggestionType: AiSuggestionType;
  readonly priority: AiSuggestionPriority;
  readonly materialId: string;
  readonly materialCode: string;
  readonly materialName: string;
  readonly suggestedQty: number | null;
  readonly suggestedOrderDate: string | null;
  readonly sourceDocNo: string;
  readonly calculationProcess: string;
  readonly evidenceText: string;
  readonly linkedPlanId: string | null;
  readonly evidence: readonly AiSuggestionEvidenceDraft[];
}

/* ───────────── 文本与证据工具（计算口径统一来自 attribution.ts） ───────────── */

const MAX_TEXT = 3800;
const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text);
const num = (value: number): string => String(q4(value));

const OVERDUE_RISKS = ['已逾期', 'ORDER_OVERDUE'];
const NO_SUPPLIER_RISKS = ['缺少供应商', 'NO_SUPPLIER'];

function riskList(riskCode: string | null): string[] {
  if (riskCode === null || riskCode.trim() === '') return [];
  return riskCode
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

function appendSuggestionDetail(
  baseProcess: string,
  input: {
    readonly type: AiSuggestionType;
    readonly plan: SuggestionPlanInput;
    readonly material: SuggestionMaterialInput | undefined;
    readonly kitting: SuggestionKittingInput | undefined;
    readonly beforeRounding: number;
  },
): string {
  const { type, plan, material, kitting, beforeRounding } = input;
  const lines = [baseProcess];
  if (type === 'expedite' && kitting) {
    lines.push(
      `7) 催交依据：齐套结果（${kitting.kittingId}）需求 ${num(kitting.demandQty)} − 供应 ${num(kitting.supplyQty)} = 缺口 ${num(kitting.shortageQty)}；缺口需求日 ${kitting.shortageDemandDate ?? '未给出'}${kitting.affectedParentMaterialId ? `，影响父件 ${kitting.affectedParentMaterialId}` : ''}。`,
    );
  }
  if (type === 'parameter-adjust') {
    const raised = q4(plan.suggestedQty - beforeRounding);
    lines.push(
      `7) 参数调整建议：当前批量规则（${plan.roundingBasis || '按需'}）将物料 ${plan.materialCode} 的建议量由 ${num(beforeRounding)} 抬高至 ${num(plan.suggestedQty)}（抬高 ${num(raised)}）；建议将组织运算参数的批量规则调整为「按需（${PARAMETER_ADJUST_LOT_SIZING_RULE}）」，避免批量取整放大需求。采纳后写入新的运算参数版本（受 save-parameters 权限位门禁，不进入计划确认流程）。`,
    );
  }
  if (type === 'order') {
    lines.push(
      `7) 建议：按建议量 ${num(plan.suggestedQty)}、建议下单日 ${plan.latestOrderDate} 安排下单；采纳不直接创建采购订单，进入计划确认流程需企业版功能位 plan-execution。`,
    );
  }
  // keep material referenced for parameter-adjust evidence text (avoids unused warning in strict builds)
  void material;
  return clip(lines.join('\n'));
}

function buildEvidence(input: {
  readonly plan: SuggestionPlanInput;
  readonly material: SuggestionMaterialInput | undefined;
  readonly planSources: readonly SuggestionSourceInput[];
  readonly sourceDocNo: string;
  readonly leadTimeDays: number;
  readonly kitting: SuggestionKittingInput | undefined;
  readonly issues: readonly SuggestionIssueInput[];
  readonly calculationProcess: string;
  readonly priority: AiSuggestionPriority;
  readonly priorityReason: string;
  readonly type: AiSuggestionType;
}): AiSuggestionEvidenceDraft[] {
  const { plan, material, planSources, sourceDocNo, leadTimeDays, kitting, issues, calculationProcess, priority, priorityReason, type } = input;
  const evidence: AiSuggestionEvidenceDraft[] = [
    {
      evidenceType: 'source-document',
      title: '来源单据',
      content: `来源单据：${sourceDocNo}；计划行 ${plan.planId}；物料 ${plan.materialCode}（${plan.materialName}）；需求日 ${plan.demandDate}。${planSources.length > 0 ? `计划来源 ${planSources.length} 条（独立需求 ${planSources.filter((s) => s.sourceType === 'independent-demand').length} 条、上游展开 ${planSources.filter((s) => s.sourceType === 'upstream-explosion').length} 条）。` : ''}`,
      sourceRef: plan.planId,
    },
    {
      evidenceType: 'calculation',
      title: '计算过程',
      content: calculationProcess,
      sourceRef: plan.planId,
    },
    {
      evidenceType: 'schedule',
      title: '周期与倒排结论',
      content: `需求日 ${plan.demandDate}；提前期 ${leadTimeDays} 个工作日（${material?.acquisition ?? plan.planType}）；倒排建议下单日 ${plan.latestOrderDate}。`,
      sourceRef: plan.planId,
    },
    {
      evidenceType: 'priority',
      title: '优先级依据',
      content: `优先级 ${AI_SUGGESTION_PRIORITY_LABELS[priority]}：${priorityReason}`,
      sourceRef: plan.planId,
    },
  ];
  if (kitting) {
    evidence.push({
      evidenceType: 'kitting',
      title: '齐套缺口',
      content: `齐套结果 ${kitting.kittingId}：需求 ${num(kitting.demandQty)}，供应 ${num(kitting.supplyQty)}，缺口 ${num(kitting.shortageQty)}，缺口需求日 ${kitting.shortageDemandDate ?? '未给出'}${kitting.affectedParentMaterialId ? `，影响父件 ${kitting.affectedParentMaterialId}` : ''}。`,
      sourceRef: kitting.kittingId,
    });
  }
  for (const issue of issues) {
    evidence.push({
      evidenceType: 'issue',
      title: `问题清单：${issue.issueCode}`,
      content: `${issue.message}（级别 ${issue.severity}）`,
      sourceRef: issue.issueId,
    });
  }
  if (material) {
    evidence.push({
      evidenceType: 'parameter',
      title: '物料与批量参数',
      content: `物料 ${material.code}（${material.name}）；取得方式 ${material.acquisition}；提前期 采购 ${material.purchaseLeadTimeDays ?? '未配置'} / 自制 ${material.manufacturingLeadTimeDays ?? '未配置'} 个工作日；安全库存 ${num(material.safetyStock)}；起订量 ${num(material.minOrderQty)}；包装倍数 ${num(material.packMultiple)}；固定批量 ${num(material.fixedLot)}；默认供应商 ${material.defaultSupplierId ?? '未配置'}。`,
      sourceRef: plan.materialId,
    });
  }
  if (type === 'parameter-adjust') {
    // 批28 · P0-2：安全库存已计入净需求，取整前值 = 净需求本身
    const base = q4(plan.netRequirement);
    const raised = q4(plan.suggestedQty - base);
    evidence.push({
      evidenceType: 'calculation',
      title: '参数调整量化依据',
      content: `取整前 ${num(base)}（净需求 ${num(plan.netRequirement)}，已含安全库存目标 ${num(plan.safetyStock)}），取整后 ${num(plan.suggestedQty)}，抬高 ${num(raised)}；来源批量规则：${plan.roundingBasis || '按需'}；建议将运算参数批量规则调整为按需（${PARAMETER_ADJUST_LOT_SIZING_RULE}）。`,
      sourceRef: plan.planId,
    });
  }
  return evidence.map((item) => ({
    ...item,
    content: clip(item.content),
  }));
}

function buildParameterAdjustDraft(params: {
  readonly input: AiSuggestionInput;
  readonly plan: SuggestionPlanInput;
  readonly material: SuggestionMaterialInput | undefined;
  readonly planSources: readonly SuggestionSourceInput[];
  readonly issues: readonly SuggestionIssueInput[];
  readonly kitting: SuggestionKittingInput | undefined;
  readonly base: number;
  readonly raisedQty: number;
  readonly ratio: number;
  readonly sourceDocNo: string;
  readonly leadTimeDays: number;
  readonly calculationProcess: string;
}): AiSuggestionDraft {
  const { input, plan, material, planSources, issues, kitting, raisedQty, ratio, sourceDocNo, leadTimeDays, calculationProcess } = params;
  const priority: AiSuggestionPriority = ratio >= 0.5 ? 'high' : ratio >= 0.1 ? 'medium' : 'low';
  const priorityReason =
    ratio >= 0.5
      ? `批量规则抬高比例 ${(ratio * 100).toFixed(2)}% >= 50%`
      : ratio >= 0.1
        ? `批量规则抬高比例 ${(ratio * 100).toFixed(2)}% 在 10%~50%`
        : `批量规则抬高比例 ${(ratio * 100).toFixed(2)}% < 10%`;
  const evidence = buildEvidence({
    plan,
    material,
    planSources,
    sourceDocNo,
    leadTimeDays,
    kitting,
    issues,
    calculationProcess,
    priority,
    priorityReason,
    type: 'parameter-adjust',
  });
  void raisedQty;
  return {
    suggestionKey: `parameter-adjust:${plan.materialId}:${plan.planId}`,
    orgId: input.orgId,
    runId: input.runId,
    suggestionType: 'parameter-adjust',
    priority,
    materialId: plan.materialId,
    materialCode: plan.materialCode || material?.code || plan.materialId,
    materialName: plan.materialName || material?.name || plan.materialId,
    suggestedQty: null,
    suggestedOrderDate: null,
    sourceDocNo,
    calculationProcess,
    evidenceText: clip(evidence.map((item) => `${item.title}：${item.content}`).join('\n')),
    linkedPlanId: plan.planId,
    evidence,
  };
}

/* ───────────── 主入口 ───────────── */

export function generateAiSuggestionDrafts(input: AiSuggestionInput): AiSuggestionDraft[] {
  const materialById = new Map(input.materials.map((material) => [material.materialId, material] as const));
  const kittingByMaterial = new Map(input.kitting.map((row) => [row.materialId, row] as const));
  const sourcesByPlan = new Map<string, SuggestionSourceInput[]>();
  for (const source of input.sources) {
    const list = sourcesByPlan.get(source.planId);
    if (list) list.push(source);
    else sourcesByPlan.set(source.planId, [source]);
  }
  const issuesByMaterial = new Map<string, SuggestionIssueInput[]>();
  for (const issue of input.issues) {
    if (issue.materialId === null) continue;
    const list = issuesByMaterial.get(issue.materialId);
    if (list) list.push(issue);
    else issuesByMaterial.set(issue.materialId, [issue]);
  }

  const drafts: AiSuggestionDraft[] = [];
  const plans = [...input.plans]
    .filter((plan) => plan.voided !== true && (plan.supersededBy === null || plan.supersededBy === undefined))
    .filter((plan) => q4(plan.suggestedQty) > 0)
    .sort((a, b) => a.materialCode.localeCompare(b.materialCode) || a.planId.localeCompare(b.planId));

  let parameterCandidate: { readonly ratio: number; readonly planId: string; readonly materialCode: string; readonly draft: AiSuggestionDraft } | null = null;

  for (const plan of plans) {
    const material = materialById.get(plan.materialId);
    const planSources = sourcesByPlan.get(plan.planId) ?? [];
    const issues = issuesByMaterial.get(plan.materialId) ?? [];
    const kitting = kittingByMaterial.get(plan.materialId);
    const explanation = calculateRequirementExplanation({
      plan,
      material,
      sources: planSources,
      offsetDetailCount: input.offsetDetailCount,
    });
    const sourceDocNo = explanation.sourceDocNo;
    const leadTimeDays = explanation.leadTimeDays;
    const risks = riskList(plan.riskCode);
    const overdue =
      plan.latestOrderDate <= input.snapshotDate ||
      risks.some((risk) => OVERDUE_RISKS.includes(risk)) ||
      issues.some((issue) => issue.issueCode === ISSUE_CODES.overdue);
    const shortage = kitting !== undefined && q4(kitting.shortageQty) > 0;
    const base = explanation.beforeRounding;

    /* ── ① 下单建议 ── */
    {
      const highIssue = issues.some((issue) => issue.severity === 'high');
      const mediumTrigger =
        !overdue &&
        (plan.latestOrderDate <= addDays(input.snapshotDate, 7) ||
          risks.some((risk) => NO_SUPPLIER_RISKS.includes(risk)) ||
          issues.some((issue) => issue.severity === 'medium'));
      let priority: AiSuggestionPriority = 'low';
      let priorityReason = '最晚下单日在 7 天之后且无高/中级别风险。';
      if (overdue || shortage || highIssue) {
        priority = 'high';
        priorityReason = overdue
          ? `最晚下单日 ${plan.latestOrderDate} 不晚于快照日 ${input.snapshotDate}（已到期/逾期）`
          : shortage
            ? `齐套缺口 ${num(kitting!.shortageQty)}`
            : '存在高级别问题清单项';
      } else if (mediumTrigger) {
        priority = 'medium';
        priorityReason =
          plan.latestOrderDate <= addDays(input.snapshotDate, 7)
            ? `最晚下单日 ${plan.latestOrderDate} 在快照日 ${input.snapshotDate} 起 7 天内`
            : risks.some((risk) => NO_SUPPLIER_RISKS.includes(risk))
              ? '缺少供应商'
              : '存在中级别问题清单项';
      }
      const calculationProcess = appendSuggestionDetail(explanation.calculationProcess, {
        type: 'order',
        plan,
        material,
        kitting,
        beforeRounding: base,
      });
      const evidence = buildEvidence({
        plan,
        material,
        planSources,
        sourceDocNo,
        leadTimeDays,
        kitting,
        issues,
        calculationProcess,
        priority,
        priorityReason,
        type: 'order',
      });
      drafts.push({
        suggestionKey: `order:${plan.planId}`,
        orgId: input.orgId,
        runId: input.runId,
        suggestionType: 'order',
        priority,
        materialId: plan.materialId,
        materialCode: plan.materialCode || material?.code || plan.materialId,
        materialName: plan.materialName || material?.name || plan.materialId,
        suggestedQty: q4(plan.suggestedQty),
        suggestedOrderDate: plan.latestOrderDate,
        sourceDocNo,
        calculationProcess,
        evidenceText: clip(evidence.map((item) => `${item.title}：${item.content}`).join('\n')),
        linkedPlanId: plan.planId,
        evidence,
      });
    }

    /* ── ② 催交建议（齐套缺口优先；无缺口时由「已逾期」问题触发） ── */
    if (shortage || overdue) {
      const fromKitting = shortage;
      const shortageDemandDate = kitting?.shortageDemandDate ?? null;
      const priority: AiSuggestionPriority =
        fromKitting
          ? shortageDemandDate === null || shortageDemandDate <= plan.latestOrderDate
            ? 'high'
            : 'medium'
          : 'high';
      const priorityReason = fromKitting
        ? shortageDemandDate === null
          ? '齐套缺口未给出需求日，按高优先级催交'
          : shortageDemandDate <= plan.latestOrderDate
            ? `缺口需求日 ${shortageDemandDate} 不晚于最晚下单日 ${plan.latestOrderDate}`
            : `缺口需求日 ${shortageDemandDate} 晚于最晚下单日 ${plan.latestOrderDate}`
        : `问题清单标记已逾期（最晚下单日 ${plan.latestOrderDate} 早于/等于快照日 ${input.snapshotDate}）`;
      const calculationProcess = clip(
        [
          appendSuggestionDetail(explanation.calculationProcess, {
            type: 'expedite',
            plan,
            material,
            kitting,
            beforeRounding: base,
          }),
          fromKitting
            ? `8) 催交建议：对物料 ${plan.materialCode} 催交 ${num(kitting!.shortageQty)}，目标到货日 ${shortageDemandDate ?? plan.demandDate}（不直接创建采购订单）。`
            : `8) 催交建议：物料 ${plan.materialCode} 最晚下单日 ${plan.latestOrderDate} 已到/已逾期，建议催交或加急 ${num(plan.suggestedQty)}（不直接创建采购订单）。`,
        ].join('\n'),
      );
      const evidence = buildEvidence({
        plan,
        material,
        planSources,
        sourceDocNo,
        leadTimeDays,
        kitting,
        issues,
        calculationProcess,
        priority,
        priorityReason,
        type: 'expedite',
      });
      drafts.push({
        suggestionKey: `expedite:${plan.planId}`,
        orgId: input.orgId,
        runId: input.runId,
        suggestionType: 'expedite',
        priority,
        materialId: plan.materialId,
        materialCode: plan.materialCode || material?.code || plan.materialId,
        materialName: plan.materialName || material?.name || plan.materialId,
        suggestedQty: fromKitting ? q4(kitting!.shortageQty) : q4(plan.suggestedQty),
        suggestedOrderDate: fromKitting
          ? (shortageDemandDate ?? plan.demandDate)
          : plan.latestOrderDate,
        sourceDocNo,
        calculationProcess,
        evidenceText: clip(evidence.map((item) => `${item.title}：${item.content}`).join('\n')),
        linkedPlanId: plan.planId,
        evidence,
      });
    }

    /* ── ③ 参数调整建议候选（仅当批量规则把建议量抬高）──
     * 采纳 = 写运算参数（批量规则改为「按需」），同一组织同一时刻只有一个当前参数版本，
     * 因此每个快照只生成一条「抬高高最高」的参数调整建议（确定性 tie-break：物料编码 / 计划号）。
     */
    const raisedQty = q4(plan.suggestedQty - base);
    if (raisedQty > 0) {
      const ratio = base > 0 ? raisedQty / base : 1;
      const alreadyBetter =
        parameterCandidate !== null &&
        (parameterCandidate.ratio > ratio ||
          (parameterCandidate.ratio === ratio &&
            (parameterCandidate.materialCode < (plan.materialCode || material?.code || plan.materialId) ||
              (parameterCandidate.materialCode === (plan.materialCode || material?.code || plan.materialId) &&
                parameterCandidate.planId <= plan.planId))));
      if (!alreadyBetter) {
        parameterCandidate = {
          ratio,
          planId: plan.planId,
          materialCode: plan.materialCode || material?.code || plan.materialId,
          draft: buildParameterAdjustDraft({
            input,
            plan,
            material,
            planSources,
            issues,
            kitting,
            base,
            raisedQty,
            ratio,
            sourceDocNo,
            leadTimeDays,
            calculationProcess: appendSuggestionDetail(explanation.calculationProcess, {
              type: 'parameter-adjust',
              plan,
              material,
              kitting,
              beforeRounding: base,
            }),
          }),
        };
      }
    }
  }

  if (parameterCandidate !== null) drafts.push(parameterCandidate.draft);

  return drafts.sort((a, b) => {
    const byPriority = AI_SUGGESTION_PRIORITY_RANK[a.priority] - AI_SUGGESTION_PRIORITY_RANK[b.priority];
    if (byPriority !== 0) return byPriority;
    const order: readonly AiSuggestionType[] = ['order', 'expedite', 'parameter-adjust', 'substitute'];
    const byType = order.indexOf(a.suggestionType) - order.indexOf(b.suggestionType);
    if (byType !== 0) return byType;
    const byMaterial = a.materialCode.localeCompare(b.materialCode);
    if (byMaterial !== 0) return byMaterial;
    return a.suggestionKey.localeCompare(b.suggestionKey);
  });
}

/**
 * 建议处置状态机：驳回 = 终态；已采纳不可重复处置；只有待处理可被采纳/驳回/进入确认流程。
 * 同 run 不复活已驳回建议由用例层「幂等跳过已存在 key」配合本断言保证。
 */
export function assertAiSuggestionDispositionAllowed(
  suggestion: { readonly suggestionId: string; readonly adoptStatus: AiSuggestionStatus },
  action: 'adopt' | 'reject' | 'enter-confirm',
): void {
  if (suggestion.adoptStatus === 'rejected') {
    throw new DomainError(
      'CONFLICT',
      `建议 ${suggestion.suggestionId} 已驳回（终态），不可再次处置（${action}）。`,
      { suggestionId: suggestion.suggestionId, status: suggestion.adoptStatus, action },
    );
  }
  if (suggestion.adoptStatus === 'adopted') {
    throw new DomainError(
      'CONFLICT',
      `建议 ${suggestion.suggestionId} 已采纳，不可重复处置（${action}）。`,
      { suggestionId: suggestion.suggestionId, status: suggestion.adoptStatus, action },
    );
  }
  if (suggestion.adoptStatus !== 'pending') {
    throw new DomainError(
      'VALIDATION_FAILED',
      `建议 ${suggestion.suggestionId} 状态 ${String(suggestion.adoptStatus)} 非法（PRD 5.8.1 三值之一）。`,
      { suggestionId: suggestion.suggestionId, status: suggestion.adoptStatus, action },
    );
  }
}
