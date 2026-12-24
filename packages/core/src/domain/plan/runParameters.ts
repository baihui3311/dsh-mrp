/**
 * 运算参数值对象 —— PRD 5.6.1（运算参数）/ 6.4（变更、版本与审计）/ 7.4（重放判定）。
 *
 * **A-2 缺口**（两条，都登记在 14 号清单）：
 *  ① PRD 5.6.1 的**七个参数**没有值对象与取值范围校验：
 *     `RunParametersRecord` 只是端口上的裸接口，`PUT /api/v1/runs/parameters`
 *     直接 `{...current, ...body}` 落库，**既不校验也不升参数版本**，
 *     与 6.4「运算参数变更 → 参数版本随快照落库」相反；
 *  ② `run_parameter.lot_sizing_rule` **被仓储读出却没有被内核消费**
 *     （上一轮登记项）。决策 9：按 PRD V2.1 实现「按需 / 按起订量 / 按包装倍数 / 按固定批量」
 *     四档，**不做 L4L / EOQ / 再订货点**。
 *
 * 另有一处实测口径必须处理：示例数据与历史库里 `lot_sizing_rule` 存的是**展示串**
 * 「起订量 → 包装倍数 → 固定批量」、`substitute_strategy` 存的是「不启用」
 * （`packages/data/src/sample/dataset.ts` 的 `RUN_PARAMETERS`），
 * 不是端口类型里的枚举码。直接当枚举用会把非法值喂给内核，
 * 故本模块提供 `normalize*` 三件套：枚举码与展示串都能归一，
 * 归一不了的给违规而不是静默兜底。
 *
 * 展示串「起订量 → 包装倍数 → 固定批量」归一到 `'all-configured'`
 * （= 按已配置规则全部按序应用，即 7.4 的「规则顺序」），
 * **不**归一到某一单档 —— 否则会把历史口径悄悄改窄。
 */
import { q4 } from '../../shared/decimal';
import { DomainError } from '../errors/codes';
import type { ValidationIssue } from '../masterdata/material';
import type { LotSizingRuleSelection } from '../engine/lotSizing';
import { LOT_SIZING_RULE_LABELS } from '../engine/lotSizing';
import { normalizePeriodLotBasis, type PeriodLotBasisSelection } from '../engine/periodLotSizing';

/*
 * 注意：`LotSizingRuleSelection` 与 `LOT_SIZING_RULE_LABELS` **不在这里再导出**——
 * 桶文件 `packages/core/src/index.ts` 同时 `export *` 了 `engine/lotSizing`，
 * 同名再导出会触发 TS2308（模块二义性）。使用方直接从 `@mrp/core` 取即可。
 */

/** 计划层级（PRD 5.6.1：主生产计划 / 物料需求计划） */
export const PLAN_LEVELS = { mps: '主生产计划', mrp: '物料需求计划' } as const;
export type PlanLevel = keyof typeof PLAN_LEVELS;

/** 替代料策略（PRD 5.6.1：不启用 / 主料不足时启用） */
export const SUBSTITUTE_STRATEGIES = { none: '不启用', 'when-short': '主料不足时启用' } as const;
export type SubstituteStrategy = keyof typeof SUBSTITUTE_STRATEGIES;

/**
 * 展望期取值范围（周）。
 * 上界 520 周（10 年）是**配置错误护栏**，不是业务限制：
 * PRD 5.6.1 只说「单位为周，决定展开范围」，没给上限；
 * 示例数据的 180 周落在区间内（不改示例数据，也不因护栏拒跑）。
 */
export const HORIZON_WEEKS_RANGE: Readonly<{ min: number; max: number }> = { min: 1, max: 520 };

/**
 * 冲销窗口取值范围（天，PRD 7.1 · doc 33 A-4）。
 * 下界 0 = 关闭窗口（现行同周桶）；上界 366 是**配置错误护栏**：
 * 展望期上界 520 周，但冲销窗口超过一年就已越过任何合理预测桶间距，
 * 再大只会让「超窗不冲销」这条口径失去意义。
 */
export const OFFSET_WINDOW_RANGE: Readonly<{ min: number; max: number }> = { min: 0, max: 366 };

/** 七个参数的中文标签（PRD 5.6.1 表「字段」列原词） */
export const RUN_PARAMETER_LABELS: Readonly<Record<string, string>> = {
  horizonWeeks: '展望期',
  planLevel: '计划层级',
  lotSizingRule: '批量规则',
  substituteStrategy: '替代料策略',
  includeScrap: '损耗计入',
  calendarId: '工作日历',
  // V2.9 · A-4：冲销窗口两维（向前 = 较早方向，向后 = 较晚方向），0 表示关闭
  offsetBackwardDays: '冲销窗口（向前，天）',
  offsetForwardDays: '冲销窗口（向后，天）',
  // V2.10 · 报告 33 A-2：期间批量基准（默认关闭）
  periodLotBasis: '期间批量基准',
  parameterVersion: '参数版本',
};

/** 运算参数值对象（V2.10 起十项，与 5.6.1 表逐行对应） */
export interface RunParameters {
  readonly orgId: string;
  /** 展望期（周） */
  readonly horizonWeeks: number;
  readonly planLevel: PlanLevel;
  readonly lotSizingRule: LotSizingRuleSelection;
  readonly substituteStrategy: SubstituteStrategy;
  readonly includeScrap: boolean;
  /** 指向组织日历，必须已配置 */
  readonly calendarId: string;
  /** 冲销窗口·向前（天）：0 = 不允许向较早的预测桶冲销（PRD 7.1） */
  readonly offsetBackwardDays: number;
  /** 冲销窗口·向后（天）：0 = 不允许向较晚的预测桶冲销；0/0 = 现行同周桶口径 */
  readonly offsetForwardDays: number;
  /**
   * 期间批量基准（PRD 7.4 第五条）。**`'off'` = 关闭**：全部需求落进唯一一个期间组，
   * 凑整一次 = 改造前口径。基准为周时复用 7.1 / 5.7.2 的同一个周桶函数。
   */
  readonly periodLotBasis: PeriodLotBasisSelection;
  /** 参数变更生成新版本，随快照落库 */
  readonly parameterVersion: string;
}

/** 宽松入参形态：库里的值可能是展示串或任意类型，先归一再校验 */
export interface RawRunParameters {
  readonly orgId?: unknown;
  readonly horizonWeeks?: unknown;
  readonly planLevel?: unknown;
  readonly lotSizingRule?: unknown;
  readonly substituteStrategy?: unknown;
  readonly includeScrap?: unknown;
  readonly offsetBackwardDays?: unknown;
  readonly offsetForwardDays?: unknown;
  readonly periodLotBasis?: unknown;
  readonly calendarId?: unknown;
  readonly parameterVersion?: unknown;
}

export interface RunParametersContext {
  /** 组织内已配置的日历标识；给出时才判定「工作日历必须已配置」（5.6.1） */
  readonly calendarIds?: readonly string[];
  /** 同组织既有参数版本；给出时才判定版本不重复（6.4） */
  readonly existingVersions?: readonly string[];
}

/* ───────────── 归一化：枚举码与历史展示串都能认 ───────────── */

/** 计划层级归一；认不出返回 `null`（由校验报违规，不静默兜底） */
export function normalizePlanLevel(raw: unknown): PlanLevel | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text === 'mps' || text === PLAN_LEVELS.mps) return 'mps';
  if (text === 'mrp' || text === PLAN_LEVELS.mrp) return 'mrp';
  // 端口上的历史映射：`planLevels` 数值 0 = 主生产计划，其余 = 物料需求计划
  if (text === '0') return 'mps';
  if (text === '1' || text === '4') return 'mrp';
  return null;
}

/** 替代料策略归一 */
export function normalizeSubstituteStrategy(raw: unknown): SubstituteStrategy | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text === 'none' || text === SUBSTITUTE_STRATEGIES.none) return 'none';
  if (text === 'when-short' || text === SUBSTITUTE_STRATEGIES['when-short']) return 'when-short';
  return null;
}

/**
 * 批量规则归一 —— 认枚举码、PRD 中文原词与历史展示串。
 * 「起订量 → 包装倍数 → 固定批量」归一到 `'all-configured'`（按已配置规则全部按序应用），
 * 不归一到单档，避免把历史口径悄悄改窄（见模块头注）。
 */
export function normalizeLotSizingRule(raw: unknown): LotSizingRuleSelection | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const byCode: Readonly<Record<string, LotSizingRuleSelection>> = {
    'lot-for-lot': 'lot-for-lot',
    'min-order': 'min-order',
    'pack-multiple': 'pack-multiple',
    'fixed-lot': 'fixed-lot',
    'all-configured': 'all-configured',
  };
  if (text in byCode) return byCode[text]!;
  const byLabel: Readonly<Record<string, LotSizingRuleSelection>> = {
    '按需': 'lot-for-lot',
    '按起订量': 'min-order',
    '起订量': 'min-order',
    '按包装倍数': 'pack-multiple',
    '包装倍数': 'pack-multiple',
    '按固定批量': 'fixed-lot',
    '固定批量': 'fixed-lot',
    '起订量 → 包装倍数 → 固定批量': 'all-configured',
    '起订量->包装倍数->固定批量': 'all-configured',
  };
  if (text in byLabel) return byLabel[text]!;
  return null;
}

/* ───────────── 校验 ───────────── */

/**
 * 解析 + 校验（不抛错，返回全部违规）。
 * `value` 为 `null` 表示**有阻断违规**，调用方不得拿它去运算或落库。
 */
export function parseRunParameters(
  raw: RawRunParameters,
  context: RunParametersContext = {},
): { readonly value: RunParameters | null; readonly violations: readonly ValidationIssue[] } {
  const violations: ValidationIssue[] = [];
  const push = (field: string, code: string, message: string) => violations.push({ field, code, message });

  const orgId = typeof raw.orgId === 'string' ? raw.orgId.trim() : '';
  if (orgId === '') push('orgId', 'REQUIRED', '运算参数必须归属组织。');

  // 展望期：整数 + 区间（5.6.1「单位为周，决定展开范围」）
  let horizonWeeks = 0;
  if (typeof raw.horizonWeeks !== 'number' || !Number.isFinite(raw.horizonWeeks)) {
    push('horizonWeeks', 'TYPE', '展望期必须是数值（单位：周）。');
  } else if (!Number.isInteger(raw.horizonWeeks)) {
    push('horizonWeeks', 'INTEGER', `展望期必须是整数周（收到 ${raw.horizonWeeks}）。`);
  } else if (raw.horizonWeeks < HORIZON_WEEKS_RANGE.min || raw.horizonWeeks > HORIZON_WEEKS_RANGE.max) {
    push(
      'horizonWeeks',
      'RANGE',
      `展望期必须在 ${HORIZON_WEEKS_RANGE.min}–${HORIZON_WEEKS_RANGE.max} 周之间（收到 ${raw.horizonWeeks}）。`,
    );
  } else {
    horizonWeeks = q4(raw.horizonWeeks);
  }

  const planLevel = normalizePlanLevel(raw.planLevel);
  if (planLevel === null) {
    push('planLevel', 'ENUM', `计划层级只能是 ${PLAN_LEVELS.mps} / ${PLAN_LEVELS.mrp}（收到「${String(raw.planLevel)}」）。`);
  }

  const lotSizingRule = normalizeLotSizingRule(raw.lotSizingRule);
  if (lotSizingRule === null) {
    push(
      'lotSizingRule',
      'ENUM',
      `批量规则只能是 ${Object.values(LOT_SIZING_RULE_LABELS).join(' / ')}（收到「${String(raw.lotSizingRule)}」）。`,
    );
  }

  const substituteStrategy = normalizeSubstituteStrategy(raw.substituteStrategy);
  if (substituteStrategy === null) {
    push(
      'substituteStrategy',
      'ENUM',
      `替代料策略只能是 ${SUBSTITUTE_STRATEGIES.none} / ${SUBSTITUTE_STRATEGIES['when-short']}（收到「${String(raw.substituteStrategy)}」）。`,
    );
  }

  if (typeof raw.includeScrap !== 'boolean') {
    push('includeScrap', 'TYPE', '损耗计入必须是布尔值（为真时毛需求按损耗率放大）。');
  }

  /**
   * 冲销窗口两维（doc 33 · A-4）。缺省按 0 处理 = 不启用窗口 = 改造前同周桶口径，
   * 这样历史参数行（库里没这两列时回填 0）与前端未填都落在同一语义上。
   */
  const readWindowDays = (field: 'offsetBackwardDays' | 'offsetForwardDays', label: string): number => {
    const value = raw[field];
    if (value === undefined || value === null) return 0;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      push(field, 'TYPE', `${label}必须是整数天（收到「${String(value)}」）。`);
      return 0;
    }
    if (!Number.isInteger(value)) {
      push(field, 'INTEGER', `${label}必须是整数天（收到 ${value}）。`);
      return 0;
    }
    if (value < OFFSET_WINDOW_RANGE.min || value > OFFSET_WINDOW_RANGE.max) {
      push(
        field,
        'RANGE',
        `${label}必须在 ${OFFSET_WINDOW_RANGE.min}–${OFFSET_WINDOW_RANGE.max} 天之间（收到 ${value}；0 表示关闭该方向）。`,
      );
      return 0;
    }
    return value;
  };
  const offsetBackwardDays = readWindowDays('offsetBackwardDays', '冲销窗口（向前）');
  const offsetForwardDays = readWindowDays('offsetForwardDays', '冲销窗口（向后）');

  const periodLotBasis = normalizePeriodLotBasis(raw.periodLotBasis ?? 'off');
  if (periodLotBasis === null) {
    push(
      'periodLotBasis',
      'ENUM',
      `期间批量基准只能是 off / day / week / month（收到「${String(raw.periodLotBasis)}」；off = 关闭）。`,
    );
  }

    const calendarId = typeof raw.calendarId === 'string' ? raw.calendarId.trim() : '';
  if (calendarId === '') {
    push('calendarId', 'REQUIRED', '工作日历必填（指向组织日历，必须已配置）。');
  } else if (context.calendarIds !== undefined && !context.calendarIds.includes(calendarId)) {
    push('calendarId', 'NOT_FOUND', `工作日历 ${calendarId} 在本组织内不存在（5.6.1：必须已配置）。`);
  }

  const parameterVersion = typeof raw.parameterVersion === 'string' ? raw.parameterVersion.trim() : '';
  if (parameterVersion === '') {
    push('parameterVersion', 'REQUIRED', '参数版本必填（参数变更生成新版本，随快照落库）。');
  } else if (context.existingVersions !== undefined && context.existingVersions.includes(parameterVersion)) {
    push('parameterVersion', 'DUPLICATE', `参数版本 ${parameterVersion} 已存在（6.4：参数变更生成新版本）。`);
  }

  if (violations.length > 0) return { value: null, violations };

  return {
    value: {
      orgId,
      horizonWeeks,
      planLevel: planLevel!,
      lotSizingRule: lotSizingRule!,
      substituteStrategy: substituteStrategy!,
      includeScrap: raw.includeScrap as boolean,
      calendarId,
      offsetBackwardDays,
      offsetForwardDays,
      periodLotBasis: periodLotBasis ?? 'off',
      parameterVersion,
    },
    violations: [],
  };
}

/** 已归一值的取值校验（不再做类型归一，只判区间与存在性） */
export function validateRunParameters(
  params: RunParameters,
  context: RunParametersContext = {},
): readonly ValidationIssue[] {
  const violations: ValidationIssue[] = [];
  if (!Number.isInteger(params.horizonWeeks)) {
    violations.push({ field: 'horizonWeeks', code: 'INTEGER', message: `展望期必须是整数周（收到 ${params.horizonWeeks}）。` });
  } else if (params.horizonWeeks < HORIZON_WEEKS_RANGE.min || params.horizonWeeks > HORIZON_WEEKS_RANGE.max) {
    violations.push({
      field: 'horizonWeeks',
      code: 'RANGE',
      message: `展望期必须在 ${HORIZON_WEEKS_RANGE.min}–${HORIZON_WEEKS_RANGE.max} 周之间（收到 ${params.horizonWeeks}）。`,
    });
  }
  if (params.calendarId.trim() === '') {
    violations.push({ field: 'calendarId', code: 'REQUIRED', message: '工作日历必填（指向组织日历，必须已配置）。' });
  } else if (context.calendarIds !== undefined && !context.calendarIds.includes(params.calendarId)) {
    violations.push({
      field: 'calendarId',
      code: 'NOT_FOUND',
      message: `工作日历 ${params.calendarId} 在本组织内不存在（5.6.1：必须已配置）。`,
    });
  }
  if (normalizePeriodLotBasis(params.periodLotBasis ?? 'off') === null) {
    violations.push({
      field: 'periodLotBasis',
      code: 'ENUM',
      message: `期间批量基准只能是 off / day / week / month（收到「${String(params.periodLotBasis)}」）。`,
    });
  }
    for (const field of ['offsetBackwardDays', 'offsetForwardDays'] as const) {
    const value = params[field];
    if (!Number.isInteger(value) || value < OFFSET_WINDOW_RANGE.min || value > OFFSET_WINDOW_RANGE.max) {
      violations.push({
        field,
        code: 'RANGE',
        message: `${RUN_PARAMETER_LABELS[field]}必须是 ${OFFSET_WINDOW_RANGE.min}–${OFFSET_WINDOW_RANGE.max} 之间的整数天（收到 ${value}）。`,
      });
    }
  }
    if (params.parameterVersion.trim() === '') {
    violations.push({ field: 'parameterVersion', code: 'REQUIRED', message: '参数版本必填。' });
  }
  return violations;
}

/** 阻断级校验：不通过抛 `VALIDATION_FAILED`（details 带全部违规） */
export function assertRunParametersValid(
  params: RunParameters,
  context: RunParametersContext = {},
): void {
  const violations = validateRunParameters(params, context);
  if (violations.length > 0) {
    throw new DomainError('VALIDATION_FAILED', violations[0]!.message, { issues: violations });
  }
}

/* ───────────── 参数版本（6.4：参数变更生成新版本，随快照落库） ───────────── */

/**
 * 参与变更判定的八个用户可改字段（`parameterVersion` 是系统字段，不参与比对）。
 * V2.9 · A-4 加了冲销窗口两维：**必须进这张表**，否则「改了窗口却不升参数版本」，
 * 6.4「参数变更随快照落库」与 7.4 重放判定第三元素就同时失守。
 */
export const RUN_PARAMETER_FIELDS = [
  'horizonWeeks',
  'planLevel',
  'lotSizingRule',
  'substituteStrategy',
  'includeScrap',
  'calendarId',
  'offsetBackwardDays',
  'offsetForwardDays',
  // 期间批量基准同样参与升版：改了凑整节奏却不升参数版本，7.4 重放判定第三元素就失守
  'periodLotBasis',
] as const;
export type RunParameterField = (typeof RUN_PARAMETER_FIELDS)[number];

export interface RunParameterChange {
  readonly field: RunParameterField;
  readonly label: string;
  readonly before: unknown;
  readonly after: unknown;
}

/** 逐项比对，返回**实际变更**的字段（值相同的不进清单，避免版本噪声） */
export function changedRunParameterFields(
  before: RunParameters,
  after: RunParameters,
): readonly RunParameterChange[] {
  const changes: RunParameterChange[] = [];
  for (const field of RUN_PARAMETER_FIELDS) {
    if (before[field] !== after[field]) {
      changes.push({
        field,
        label: RUN_PARAMETER_LABELS[field] ?? field,
        before: before[field],
        after: after[field],
      });
    }
  }
  return changes;
}

export function isSameRunParameters(before: RunParameters, after: RunParameters): boolean {
  return changedRunParameterFields(before, after).length === 0;
}

/**
 * 生成新参数版本（6.4）。
 *  - 没有实际变更 → **不升版**（返回原版本，避免每次保存都产生新版本噪声）；
 *  - 有变更 → `PV-{yyyyMMddHHmmss}`，与既有版本冲突时追加序号。
 *
 * 已知边界：`existingVersions` 缺省时只能避开「与当前版本同名」，
 * 同一秒内连续两次变更会撞号；个人版单用户串行写，实际不会发生，
 * 企业版接入时由调用方把既有版本列表传进来（`RunParametersContext.existingVersions`）。
 */
export function nextParameterVersion(
  current: string,
  changedFields: readonly RunParameterChange[],
  occurredAt: string,
  existingVersions: readonly string[] = [],
): string {
  if (changedFields.length === 0) return current;
  // 时间戳取**纯数字** yyyyMMddHHmmss：ISO 串里的 `T` / `Z` / `.` 一律不进版本号
  // （`2026-12-14T10:30:05.000Z` → `20261214103005`），否则版本号里会混进字母，排序与比对都不可控。
  const stamp = occurredAt.replace(/[^0-9]/g, '').slice(0, 14);
  let candidate = `PV-${stamp}`;
  let seq = 1;
  while (candidate === current || existingVersions.includes(candidate)) {
    candidate = `PV-${stamp}-${seq}`;
    seq += 1;
  }
  return candidate;
}

/**
 * 按原运算的参数版本解析重放应当使用的参数（7.4 重放判定第三元素：参数版本）。
 *
 * `original.parameterVersion` 是原运算落库的版本；
 * `current` 是组织当前参数；`byVersion` 是按版本取历史参数的能力（可选）。
 *
 * 三种结果：
 *  - 版本一致 → 用当前参数，无告警；
 *  - 版本不一致且取到历史参数 → **用历史参数**（「历史快照仍按当时参数展示」，6.4），
 *    并给出告警说明本次重放用的是原参数版本；
 *  - 版本不一致且取不到历史参数 → 回退到当前参数，但**显式告警**
 *    （不得把「按新参数跑出来的结果」伪装成忠实重放）。
 */
/**
 * 携带参数版本的最小结构。
 * 泛型化是为了让「值对象 `RunParameters`」与「仓储记录 `RunParametersRecord`」都能直接传入 ——
 * 重放判定只需要 `parameterVersion` 一个字段，不必先构造值对象（构造会牵出整轮校验）。
 */
export interface ParameterVersionCarrier {
  readonly parameterVersion: string;
}

export function resolveReplayParameters<T extends ParameterVersionCarrier>(input: {
  readonly originalParameterVersion: string;
  readonly current: T;
  readonly byVersion: T | null | undefined;
}): {
  readonly params: T;
  readonly drifted: boolean;
  readonly historical: boolean;
  readonly warning: string | null;
} {
  const { originalParameterVersion, current, byVersion } = input;
  if (originalParameterVersion === current.parameterVersion) {
    return { params: current, drifted: false, historical: false, warning: null };
  }
  if (byVersion !== null && byVersion !== undefined) {
    return {
      params: byVersion,
      drifted: true,
      historical: true,
      warning: `原运算参数版本为 ${originalParameterVersion}，本次重放按**该历史版本**的参数执行（6.4：历史快照仍按当时参数展示）。`,
    };
  }
  return {
    params: current,
    drifted: true,
    historical: false,
    warning: `原运算参数版本为 ${originalParameterVersion}，但取不到该版本的参数记录，本次重放按**当前参数**（${current.parameterVersion}）执行，结果不能视为忠实重放。`,
  };
}