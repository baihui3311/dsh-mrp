/**
 * doc 50 · P1-3 —— what-if 试算的界面模型（纯函数，可脱离 DOM 直测）。
 *
 * 三条纪律：
 *  1. **枚举与标签是领域层的镜像**：屏包不引领域桶（`@mrp/core` 桶含 node-only 模块，
 *     见 `apps/preview/vite.config.ts` 的注），所以这里带一份可渲染词表。镜像**不靠自觉**——
 *     `screens/test/whatIfPanel.test.ts` 逐字段读领域源码（`domain/plan/runParameters.ts`、
 *     `domain/engine/lotSizing.ts`、`domain/engine/periodLotSizing.ts`）对账，
 *     任一侧改了另一侧没跟即判红（与本仓 `dispositionPermission.test.ts` 的状态机镜像对账同法）。
 *  2. **只发用户真正改过的项**：未定义的覆盖字段名会被判 400（拼错字段被当成「这个参数没影响」
 *     比不试更坏），所以界面对当前值做差集后再发。
 *  3. **差异表不自己算**：两侧数值、行存在性与汇总全部来自响应；本文件只做计数与格式化，
 *     并在响应自身对不上时显式报「不可用于决定」，不挑一个数显示。
 */
import type { WhatIfDiffRow, WhatIfResult } from '@mrp/api-client';

/** 缺侧一律显示「无此行」而不是 0 —— 把「没有这行」画成「建议量 0」是谎报 */
export const MISSING_SIDE_LABEL = '—（无此行）';

/** 九项可覆盖参数（PRD 5.6.1 的字段名与中文标签；镜像，由屏测与领域层逐字段对账） */
export const WHAT_IF_FIELD_LABELS: Readonly<Record<string, string>> = {
  horizonWeeks: '展望期',
  planLevel: '计划层级',
  lotSizingRule: '批量规则',
  substituteStrategy: '替代料策略',
  includeScrap: '损耗计入',
  calendarId: '工作日历',
  offsetBackwardDays: '冲销窗口（向前，天）',
  offsetForwardDays: '冲销窗口（向后，天）',
  periodLotBasis: '期间批量基准',
};

export const LOT_SIZING_RULE_OPTIONS: { value: string; label: string }[] = [
  { value: 'lot-for-lot', label: '按需' },
  { value: 'min-order', label: '按起订量' },
  { value: 'pack-multiple', label: '按包装倍数' },
  { value: 'fixed-lot', label: '按固定批量' },
  { value: 'all-configured', label: '起订量 → 包装倍数 → 固定批量' },
];

export const PLAN_LEVEL_OPTIONS: { value: string; label: string }[] = [
  { value: 'mps', label: '主生产计划' },
  { value: 'mrp', label: '物料需求计划' },
];

export const SUBSTITUTE_OPTIONS: { value: string; label: string }[] = [
  { value: 'none', label: '不启用' },
  { value: 'when-short', label: '主料不足时启用' },
];

export const PERIOD_LOT_OPTIONS: { value: string; label: string }[] = [
  { value: 'off', label: '关闭' },
  { value: 'day', label: '按日' },
  { value: 'week', label: '按周' },
  { value: 'month', label: '按月' },
];

/** 与领域层字段清单同序的九项（顺序也要对上，对账按序比） */
export const WHAT_IF_FIELDS: readonly WhatIfParameterField[] = [
  'horizonWeeks',
  'planLevel',
  'lotSizingRule',
  'substituteStrategy',
  'includeScrap',
  'calendarId',
  'offsetBackwardDays',
  'offsetForwardDays',
  'periodLotBasis',
];

export type OverrideDraft = Record<string, string | number | boolean>;

/**
 * 屏侧回读「当前参数」所需的最小形状（doc 52 · 必须修 #1）。
 *
 * 为什么不是 `Record<string, unknown>`：那种写法逼调用方写 `as unknown as` 强转才能把
 * `RunParameters` 传进来，而**强转一开，「客户端契约的字段名与实盘不一致」这整类缺陷就从 tsc
 * 眼皮底下消失了**（评审报告 51 必须修 #1 的根因正是这条）。改成显式结构化类型后：
 *  - 字段名漂移 ⇒ 屏侧直接编译不过（暴露，而不是绕过）；
 *  - 值类型留 `string` 而不是枚举联合：库里的历史值可能是**展示串**（如「起订量 → 包装倍数 → 固定批量」），
 *    `sameValue` 要靠它判「同义展示串不算改动」。
 * 字段名与领域 `RUN_PARAMETER_FIELDS` 逐项同序，由 `screens/test/whatIfPanel.test.ts` 对账钉住。
 */
export interface WhatIfCurrentParameters {
  readonly horizonWeeks?: number;
  readonly planLevel?: string;
  readonly lotSizingRule?: string;
  readonly substituteStrategy?: string;
  readonly includeScrap?: boolean;
  readonly calendarId?: string;
  readonly offsetBackwardDays?: number;
  readonly offsetForwardDays?: number;
  readonly periodLotBasis?: string;
}

export type WhatIfParameterField = keyof WhatIfCurrentParameters;

export interface ParameterFieldSpec {
  readonly field: WhatIfParameterField;
  readonly label: string;
  readonly kind: 'number' | 'select' | 'switch' | 'text';
  readonly options?: readonly { value: string; label: string }[];
  readonly unit?: string;
}

export const WHAT_IF_PARAMETER_SPECS: readonly ParameterFieldSpec[] = WHAT_IF_FIELDS.map((field) => {
  const label = WHAT_IF_FIELD_LABELS[field] ?? field;
  switch (field) {
    case 'horizonWeeks':
      return { field, label, kind: 'number', unit: '周' };
    case 'offsetBackwardDays':
    case 'offsetForwardDays':
      return { field, label, kind: 'number', unit: '天' };
    case 'planLevel':
      return { field, label, kind: 'select', options: PLAN_LEVEL_OPTIONS };
    case 'lotSizingRule':
      return { field, label, kind: 'select', options: LOT_SIZING_RULE_OPTIONS };
    case 'substituteStrategy':
      return { field, label, kind: 'select', options: SUBSTITUTE_OPTIONS };
    case 'periodLotBasis':
      return { field, label, kind: 'select', options: PERIOD_LOT_OPTIONS };
    case 'includeScrap':
      return { field, label, kind: 'switch' };
    default:
      // 工作日历：选项是组织内的日历档案，运行时注入，词表不在这里硬编码
      return { field, label, kind: 'text' };
  }
});

/** 历史库存的枚举展示串 → 枚举码（只在归一后同义时不算「改动」） */
const ENUM_ALIASES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  lotSizingRule: {
    按需: 'lot-for-lot',
    按起订量: 'min-order',
    按包装倍数: 'pack-multiple',
    按固定批量: 'fixed-lot',
    '起订量 → 包装倍数 → 固定批量': 'all-configured',
    '起订量->包装倍数->固定批量': 'all-configured',
  },
  substituteStrategy: { 不启用: 'none', 主料不足时启用: 'when-short' },
  planLevel: { 主生产计划: 'mps', 物料需求计划: 'mrp' },
  periodLotBasis: { 关闭: 'off', 按日: 'day', 按周: 'week', 按月: 'month' },
};

function sameValue(field: string, next: string | number | boolean, now: unknown): boolean {
  if (next === now) return true;
  if (typeof next !== 'string' || typeof now !== 'string') return false;
  const table = ENUM_ALIASES[field];
  if (table === undefined) return false;
  // 双向同义：库里可能存展示串而选项给枚举码，也可能反过来；
  // 判成「已改」会把没动的参数发出去，判成「没改」才会漏掉真正的覆盖
  return table[next] === now || table[now] === next || table[next] === table[now];
}

/** 与当前参数比，只留下**真正改过**的字段（值相同不发，免得把「没改」冒充成「覆盖过」） */
export function buildOverrides(
  current: WhatIfCurrentParameters | null,
  draft: OverrideDraft,
): Record<string, unknown> {
  const overrides: Record<string, unknown> = {};
  if (current === null) return overrides;
  for (const spec of WHAT_IF_PARAMETER_SPECS) {
    if (!Object.prototype.hasOwnProperty.call(draft, spec.field)) continue;
    const next = draft[spec.field];
    if (next === undefined || next === '') continue; // 空输入框 = 没填，不是覆盖成空值
    if (sameValue(spec.field, next, current[spec.field])) continue;
    overrides[spec.field] = next;
  }
  return overrides;
}

export function formatSide(value: unknown): string {
  if (value === null || value === undefined) return MISSING_SIDE_LABEL;
  return String(value);
}

/** 两侧原值的展示对（缺侧用 MISSING_SIDE_LABEL，不填 0） */
export function sidePair(pair: { original: unknown; replay: unknown } | null | undefined): [string, string] {
  if (!pair) return ['—', '—'];
  return [formatSide(pair.original), formatSide(pair.replay)];
}

export const PRESENCE_LABEL: Readonly<Record<WhatIfDiffRow['presence'], string>> = {
  both: '两侧都有',
  'base-only': '仅原运算有（试算后不再产生）',
  'whatif-only': '仅试算产生（新增）',
};

export interface WhatIfSummary {
  readonly rowCount: number;
  readonly added: number;
  readonly removed: number;
  readonly qtyChanged: number;
  readonly dateChanged: number;
  readonly orderDateChanged: number;
  readonly consistent: boolean;
  readonly inconsistentText: string | null;
}

/**
 * 差异汇总：只做计数与格式化，判定仍来自响应。对账口径两条——
 *  ① 行数两侧之差必须等于「新增行数 − 消失行数」；
 *  ② `rows.length === 0` 必须与 `identical` 同真同假。
 * 任一条不符就显式说不一致，而不是挑一个数显示：屏幕上同时出现两套数是最难被发现的那种错。
 *
 * **三个 `*Changed` 计数都必须带 `presence === 'both'` 条件**（doc 52 · 建议 #3）：
 * 单侧行的 diff 字段也是 `null`，但那个 `null` 是「这一侧没有行」而不是「没变」
 * （三义见 `packages/api-client/src/mrp.ts` 的 `WhatIfDiffRow`）。
 * 今天生产侧只在两侧都有行时才填 `latestOrderDate`，所以少判一个条件不会立刻出错——
 * 但那份正确性就只剩「生产侧恰好这么写」在撑，改成「每行都给两侧原值」（看着更符合 PRD 的
 * 「逐物料两侧量」）时会立刻变成「所有 both 行都算日期变了」，且没有任何断言会红。
 * 把条件写进代码，意图就不依赖对面的实现了。
 */
export function summarizeWhatIf(result: WhatIfResult): WhatIfSummary {
  const rows = result.comparison.rows;
  const added = rows.filter((row) => row.presence === 'whatif-only').length;
  const removed = rows.filter((row) => row.presence === 'base-only').length;
  const bothRows = rows.filter((row) => row.presence === 'both');
  const counts = result.comparison.planRowCount;
  const consistent =
    counts.replay - counts.original === added - removed &&
    (rows.length === 0) === result.comparison.identical;
  return {
    rowCount: rows.length,
    added,
    removed,
    qtyChanged: bothRows.filter((row) => row.suggestedQty !== null).length,
    dateChanged: bothRows.filter((row) => row.demandDate !== null).length,
    orderDateChanged: bothRows.filter((row) => row.latestOrderDate !== null).length,
    consistent,
    inconsistentText: consistent
      ? null
      : `差异表与汇总数对不上（原运算 ${counts.original} 行 / 试算 ${counts.replay} 行，` +
        `新增 ${added} 行、消失 ${removed} 行）。本报告不可用于决定，请重新试算或改跑一次真实运算。`,
  };
}

/** 覆盖清单的一句话（响应里已有标签与两侧值，界面只串起来） */
export function overrideChips(result: WhatIfResult): readonly string[] {
  return result.overriddenParameters.map(
    (item) => `${item.label}：${formatOverrideValue(item.before)} → ${formatOverrideValue(item.after)}`,
  );
}

export function formatOverrideValue(value: unknown): string {
  if (value === null || value === undefined) return '未配置';
  if (typeof value === 'boolean') return value ? '是' : '否';
  return String(value);
}

/** 面板常驻提示（措辞避开可见文案禁词：不写技术字段名、不写编号） */
export const WHAT_IF_PANEL_HINT =
  '试算只算不写：结果不保存、刷新后即失效，也不能提交或确认。要把这套参数落成计划，请改用「重新运算」。';

/** 「没改任何参数」时的提示（等价复现仍可跑，但要说清它验的是什么） */
export const WHAT_IFNoOverrideHint =
  '未改任何参数：这次只验「同一套参数再算一遍结果是否一致」，不会产生差异。';
