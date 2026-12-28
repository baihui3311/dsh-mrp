/**
 * 批量与取整规则 —— PRD 7.4 / 5.6.5。
 *
 * 规则顺序：先判断起订量，再按包装倍数取整，最后按固定批量取整；任一规则未配置即跳过。
 * 建议量 = 净需求 + 安全库存，再按批量规则取整。
 *
 * **A-2 接线（M1）**：运算参数里的「批量规则」此前**只被仓储读出、没有被内核消费**
 * （14 号清单登记项）。现在 `LotSizingInput.lotSizingRule` 可选入参把这条参数接进来：
 *  - 不传（`undefined`）= **保持改造前口径**：把已配置的规则按 7.4 顺序全部应用一遍；
 *  - 传具体规则 = 只应用该规则（7.4 表「触发条件」列：按需 / 按起订量 / 按包装倍数 / 按固定批量）；
 *  - `'all-configured'` = 显式表达「按已配置规则全部应用」（历史展示串
 *    「起订量 → 包装倍数 → 固定批量」归一到这一档，见 `domain/plan/runParameters.ts`）。
 *
 * 决策 9：按 PRD V2.1 实现，**不做 L4L / EOQ / 再订货点**——「按需」就是
 * 「建议量 = 净需求 + 安全库存」，不是经济批量模型。
 */
import { ceilToMultiple, q4 } from '../../shared/decimal';

/** PRD 5.6.1「批量规则」枚举的四档（原词：按需 / 按起订量 / 按包装倍数 / 按固定批量） */
export type LotSizingRule = 'lot-for-lot' | 'min-order' | 'pack-multiple' | 'fixed-lot';

/**
 * 批量规则取值：四档之一，或 `'all-configured'`（已配置规则全部按序应用）。
 * 后者只为兼容历史展示串与「未指定」两种既有行为而存在。
 */
export type LotSizingRuleSelection = LotSizingRule | 'all-configured';

/** 中文标签（PRD 原词），界面与取整依据共用一份 */
export const LOT_SIZING_RULE_LABELS: Readonly<Record<LotSizingRuleSelection, string>> = {
  'lot-for-lot': '按需',
  'min-order': '按起订量',
  'pack-multiple': '按包装倍数',
  'fixed-lot': '按固定批量',
  'all-configured': '起订量 → 包装倍数 → 固定批量',
};

export interface LotSizingInput {
  readonly netRequirement: number;
  readonly safetyStock: number;
  /** 0 表示未配置 */
  readonly minOrderQty: number;
  /** 0 表示未配置 */
  readonly packMultiple: number;
  /** 0 表示未配置 */
  readonly fixedLot: number;
  /**
   * 本次运算的批量规则（运算参数 5.6.1）。
   * 缺省 = 按 7.4 顺序应用全部已配置规则（改造前口径，保持不变）。
   */
  readonly lotSizingRule?: LotSizingRuleSelection | null;
}

export interface LotSizingResult {
  readonly suggestedQty: number;
  /** 说明被哪条规则抬高或取整 */
  readonly roundingBasis: string;
  /** 相对「净需求 + 安全库存」被抬高的数量 */
  readonly raisedQty: number;
  /** 取整前值（= 净需求 + 安全库存，PRD 5.6.5 表） */
  readonly beforeRounding: number;
  /** 本次实际应用的规则；`null` = 未应用任何规则（按需） */
  readonly appliedRule: LotSizingRule | null;
}

/** 该规则下取整前值是否受约束（未配置即跳过，7.4） */
function ruleConfigured(rule: LotSizingRule, input: LotSizingInput): boolean {
  // 「按需」不是一条可配置的取整规则：建议量 = 净需求 + 安全库存，不取整（决策 9）
  if (rule === 'lot-for-lot') return false;
  if (rule === 'min-order') return input.minOrderQty > 0;
  if (rule === 'pack-multiple') return input.packMultiple > 0;
  return input.fixedLot > 0;
}

export function applyLotSizing(input: LotSizingInput): LotSizingResult {
  const base = q4(input.netRequirement + input.safetyStock);

  /**
   * 零缺口不建（批28 · P0-2）：取整前值 ≤ 0 说明供应已覆盖需求与安全库存目标，
   * 起订量 / 包装倍数 / 固定批量都**不得**把 0 抬成一笔订单（旧口径「库存 200 / 毛需 100 /
   * 目标 20 / 起订 50」会建出 50）。
   */
  if (base <= 0) {
    return {
      suggestedQty: 0,
      roundingBasis: '零缺口不建',
      raisedQty: 0,
      beforeRounding: base,
      appliedRule: null,
    };
  }

  let qty = base;
  let anyRuleApplied = false;
  const applied: string[] = [];

  /**
   * 规则应用顺序固定为 7.4 的「先起订量、再包装倍数、最后固定批量」。
   * 指定了规则时只保留该规则，顺序自然不变（也满足 5.6.5「多条规则同时存在时先起订量后包装倍数」）。
   */
  const order: readonly LotSizingRule[] = ['min-order', 'pack-multiple', 'fixed-lot'];
  const selected = input.lotSizingRule ?? 'all-configured';
  const active: readonly LotSizingRule[] =
    selected === 'all-configured' ? order : [selected as LotSizingRule];

  for (const rule of active) {
    if (!ruleConfigured(rule, input)) continue;
    anyRuleApplied = true;
    if (rule === 'min-order') {
      if (qty < input.minOrderQty) {
        qty = q4(input.minOrderQty);
        applied.push(`起订量 ${input.minOrderQty}`);
      } else {
        applied.push(`起订量 ${input.minOrderQty}（不抬高）`);
      }
      continue;
    }
    const multiple = rule === 'pack-multiple' ? input.packMultiple : input.fixedLot;
    const next = q4(ceilToMultiple(qty, multiple));
    if (next !== qty) applied.push(`${rule === 'pack-multiple' ? '包装倍数' : '固定批量'} ${multiple}`);
    qty = next;
  }

  /**
   * `appliedRule` 只表达「本次由哪条规则定案」：
   * 指定了单规则且该规则已配置 → 该规则；否则 `null`
   * （未配置任何规则 = 按需；`all-configured` 模式是多条规则共同作用，不归属单条）。
   */
  const appliedRule: LotSizingRule | null =
    anyRuleApplied && selected !== 'all-configured' ? (selected as LotSizingRule) : null;

  return {
    suggestedQty: qty,
    roundingBasis: applied.length > 0 ? applied.join('；') : '按需',
    raisedQty: q4(qty - base),
    beforeRounding: base,
    appliedRule,
  };
}