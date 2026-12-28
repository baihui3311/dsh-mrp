/**
 * 净需求与建议量计算过程 —— AI 建议证据链与 MCP 解释归因的**唯一一份实现**（docs/96）。
 *
 * 18 号 §5.2⑤ 已批：「解释归因 = 净需求与建议量的计算过程（逐行带口径：毛需求 → 冲销 →
 * 净需求 → 安全库存 → 批量规则 → 建议量 → 倒排日期），不照搬滚动线差异归因」。
 * 本文件把这条口径收成纯函数：`generateAiSuggestionDrafts` 的证据链/计算过程与
 * MCP `explain_attribution` 都调用 `calculateRequirementExplanation`，**不写第二套公式文案**。
 */
import { q4 } from '../../shared/decimal';
import type { SuggestionMaterialInput, SuggestionPlanInput, SuggestionSourceInput } from './suggestions';

export interface RequirementCalculationStep {
  readonly step: 'gross' | 'offset' | 'safety' | 'lot-sizing' | 'schedule';
  readonly label: string;
  readonly formula: string;
  readonly value: number | string;
  readonly detail: string;
}

export interface RequirementCalculationResult {
  readonly sourceDocNo: string;
  readonly independentDemand: number;
  readonly upstreamContribution: number;
  readonly leadTimeDays: number;
  readonly beforeRounding: number;
  readonly roundingBasis: string;
  readonly steps: readonly RequirementCalculationStep[];
  /** 逐行带口径的完整计算过程（供 MCP / 建议证据直接展示） */
  readonly calculationProcess: string;
  /** 一句话结论：净需求 + 安全库存经批量规则取整为建议量，按提前期倒排 */
  readonly conclusion: string;
}

export interface RequirementCalculationInput {
  readonly plan: SuggestionPlanInput;
  readonly material?: SuggestionMaterialInput;
  readonly sources: readonly SuggestionSourceInput[];
  /** 本次运算冲销明细条数（来自 offset_detail 快照；仅在给出时写入口径注记） */
  readonly offsetDetailCount?: number;
}

const num = (value: number): string => String(q4(value));

const uniq = (values: readonly (string | null | undefined)[]): string[] => {
  const out: string[] = [];
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const trimmed = value.trim();
    if (trimmed !== '' && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
};

export function suggestionLeadTimeDays(plan: SuggestionPlanInput, material: SuggestionMaterialInput | undefined): number {
  if (!material) return 0;
  if (material.acquisition === 'self-made' || plan.planType === 'mps' || plan.planType === 'self-made') {
    return material.manufacturingLeadTimeDays ?? 0;
  }
  return material.purchaseLeadTimeDays ?? 0;
}

/** 来源单据（订单号 / 预测批次号 / 上游计划号 / 回退计划行标识） */
export function suggestionSourceDocNo(plan: SuggestionPlanInput, sources: readonly SuggestionSourceInput[]): string {
  const docs = uniq(sources.map((source) => source.sourceDocNo));
  const parents = uniq(sources.map((source) => source.parentPlanId)).map((id) => `上游计划 ${id}`);
  const parts = [...docs, ...parents];
  return (parts.length > 0 ? parts.join('、') : plan.planId).slice(0, 500);
}

/**
 * 唯一一份计算实现：毛需求 → 冲销 → 净需求 → 安全库存 → 批量规则 → 建议量 → 倒排日期。
 * AI 建议生成、证据链、MCP `explain_attribution` 全部从这里取数，禁止另写公式文案。
 */
export function calculateRequirementExplanation(input: RequirementCalculationInput): RequirementCalculationResult {
  const { plan, material, sources, offsetDetailCount } = input;
  const independentDemand = q4(
    sources
      .filter((source) => source.sourceType === 'independent-demand')
      .reduce((sum, source) => sum + source.contribution, 0),
  );
  const upstreamContribution = q4(
    sources
      .filter((source) => source.sourceType === 'upstream-explosion')
      .reduce((sum, source) => sum + source.contribution, 0),
  );
  const sourceDocNo = suggestionSourceDocNo(plan, sources);
  const leadTimeDays = suggestionLeadTimeDays(plan, material);
  /**
   * 取整前值 = 净需求本身（批28 · P0-2：安全库存按**目标库存水平**计入净需求，
   * 不再在取整前二次叠加；旧口径 `净需求 + 安全库存` 会把目标量重复算一次）。
   */
  const beforeRounding = q4(plan.netRequirement);
  const roundingBasis = plan.roundingBasis || '按需';

  const grossDetail =
    sources.length === 0
      ? `毛需求 ${num(plan.grossRequirement)}（取自本快照冲销与 BOM 展开结果）`
      : `独立需求 ${num(independentDemand)} + 上游展开 ${num(upstreamContribution)} = ${num(plan.grossRequirement)}`;
  const offsetDetail = `${num(plan.grossRequirement)} + 安全库存目标 ${num(plan.safetyStock)} − ${num(plan.onHand)} − ${num(plan.inTransit)} + ${num(plan.allocated)} = ${num(plan.netRequirement)}`;
  const safetyDetail = `安全库存目标 ${num(plan.safetyStock)} 已计入净需求 ${num(plan.netRequirement)}（取整前 = 净需求）`;

  const steps: readonly RequirementCalculationStep[] = [
    {
      step: 'gross',
      label: '毛需求',
      formula: '毛需求 = 独立需求（冲销后剩余） + 上游展开贡献',
      value: plan.grossRequirement,
      detail: grossDetail,
    },
    {
      step: 'offset',
      label: '冲销',
      formula: '净需求 = max(0, 毛需求 − 即时库存 − 预计入库 + 已分配)',
      value: plan.netRequirement,
      detail: offsetDetail,
    },
    {
      step: 'safety',
      label: '安全库存',
      formula: '取整前 = 净需求 + 安全库存',
      value: plan.safetyStock,
      detail: safetyDetail,
    },
    {
      step: 'lot-sizing',
      label: '批量规则',
      formula: '建议量 = 净需求 + 安全库存，再按批量规则（起订量 / 包装倍数 / 固定批量）取整',
      value: plan.suggestedQty,
      detail: `取整前 ${num(beforeRounding)}；批量规则：${roundingBasis}；取整后建议量 ${num(plan.suggestedQty)}`,
    },
    {
      step: 'schedule',
      label: '倒排日期',
      formula: '建议下单日 = 需求日按提前期倒排工作日（含工作日历例外）',
      value: plan.latestOrderDate,
      detail: `需求日 ${plan.demandDate} − 提前期 ${leadTimeDays} 个工作日 = 建议下单日 ${plan.latestOrderDate}`,
    },
  ];

  const calculationProcess = [
    `1) 需求来源：来源单据 ${sourceDocNo}；计划行 ${plan.planId}（物料 ${plan.materialCode}，需求日 ${plan.demandDate}）。`,
    `2) 毛需求：${sources.length === 0 ? num(plan.grossRequirement) : `独立需求 ${num(independentDemand)} + 上游展开 ${num(upstreamContribution)} = ${num(plan.grossRequirement)}`}。`,
    `3) 冲销${offsetDetailCount === undefined ? '' : `（本快照冲销明细 ${offsetDetailCount} 条）`}：毛需求 ${num(plan.grossRequirement)} − 即时库存 ${num(plan.onHand)} − 预计入库 ${num(plan.inTransit)} + 已分配 ${num(plan.allocated)} = 扣供应后需求（不含安全库存）。`,
    `4) 安全库存：${num(plan.safetyStock)} 按目标库存水平计入 ⇒ 净需求 ${num(plan.netRequirement)}（下限 0）；取整前 = 净需求 ${num(beforeRounding)}。`,
    `5) 批量规则：${roundingBasis}；取整后建议量 ${num(plan.suggestedQty)}。`,
    `6) 倒排日期：需求日 ${plan.demandDate} 按提前期 ${leadTimeDays} 个工作日倒排 → 建议下单日 ${plan.latestOrderDate}。`,
  ].join('\n');

  const conclusion = `净需求 ${num(plan.netRequirement)} + 安全库存 ${num(plan.safetyStock)}，经批量规则（${roundingBasis}）取整为建议量 ${num(plan.suggestedQty)}；按提前期 ${leadTimeDays} 个工作日从需求日 ${plan.demandDate} 倒排，建议下单日 ${plan.latestOrderDate}。`;

  return {
    sourceDocNo,
    independentDemand,
    upstreamContribution,
    leadTimeDays,
    beforeRounding,
    roundingBasis,
    steps,
    calculationProcess,
    conclusion,
  };
}
