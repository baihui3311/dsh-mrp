/**
 * M1 · A-2 —— 运算参数值对象单测（PRD 5.6.1 七项参数 / 6.4 变更升版 / 7.4 重放判定）。
 *
 * 验收口径②：「七个运算参数有取值范围校验，并随快照落库」。
 * 覆盖：
 *  1. **归一化**：枚举码、PRD 中文原词、历史**展示串**都能认；认不出给 `null`（报违规，不静默兜底）。
 *     展示串「起订量 → 包装倍数 → 固定批量」归一到 `'all-configured'`，**不**归一到某一单档
 *     （否则会把历史口径悄悄改窄）。
 *  2. **取值范围校验**：展望期整数 + 区间、日历必填且已配置、版本必填且不重复。
 *     示例数据的 180 周落在区间内（不改示例数据，也不因护栏拒跑）。
 *  3. **批量规则真的被内核消费**（上一轮登记项：`run_parameter.lot_sizing_rule` 被仓储读出却没被消费）。
 *     决策 9：四档「按需 / 按起订量 / 按包装倍数 / 按固定批量」，**不做 L4L / EOQ / 再订货点**。
 *  4. **参数版本**：无变更不升版；有变更升 `PV-{yyyyMMddHHmmss}`；撞号追加序号。
 *  5. **重放按原参数版本解析**（7.4 第三元素）：取不到历史参数时回退当前参数但**显式告警**。
 */
import { describe, expect, it } from 'vitest';
import { DomainError } from '../src/domain/errors/codes';
import { applyLotSizing, LOT_SIZING_RULE_LABELS } from '../src/domain/engine/lotSizing';
import {
  HORIZON_WEEKS_RANGE,
  PLAN_LEVELS,
  RUN_PARAMETER_FIELDS,
  RUN_PARAMETER_LABELS,
  SUBSTITUTE_STRATEGIES,
  assertRunParametersValid,
  changedRunParameterFields,
  isSameRunParameters,
  nextParameterVersion,
  normalizeLotSizingRule,
  normalizePlanLevel,
  normalizeSubstituteStrategy,
  parseRunParameters,
  resolveReplayParameters,
  validateRunParameters,
  type RawRunParameters,
  type RunParameters,
} from '../src/domain/plan/runParameters';

/** 一份合规基准（展示串口径：与示例数据同形，验证「库里存展示串也能跑」） */
function raw(overrides: RawRunParameters = {}): RawRunParameters {
  return {
    orgId: 'ORG-A',
    horizonWeeks: 8,
    planLevel: 'mrp',
    lotSizingRule: 'lot-for-lot',
    substituteStrategy: 'none',
    includeScrap: true,
    calendarId: 'CAL-STD',
    parameterVersion: 'PV-1',
    ...overrides,
  };
}

function codes(result: ReturnType<typeof parseRunParameters>): string[] {
  return result.violations.map((v) => `${v.field}:${v.code}`);
}

/* ───────────── 1 · 归一化 ───────────── */

describe('运算参数 · 归一化（枚举码 / 中文原词 / 历史展示串）', () => {
  it('计划层级：码与原词都认，历史数值映射也认', () => {
    expect(normalizePlanLevel('mps')).toBe('mps');
    expect(normalizePlanLevel(PLAN_LEVELS.mps)).toBe('mps');
    expect(normalizePlanLevel('0')).toBe('mps');
    expect(normalizePlanLevel('mrp')).toBe('mrp');
    expect(normalizePlanLevel(PLAN_LEVELS.mrp)).toBe('mrp');
    expect(normalizePlanLevel('1')).toBe('mrp');
    expect(normalizePlanLevel('4')).toBe('mrp');
    // 认不出给 null，由校验报违规（不静默兜底成 mrp）
    expect(normalizePlanLevel('MPS ')).toBeNull();
    expect(normalizePlanLevel('2')).toBeNull();
    expect(normalizePlanLevel(null)).toBeNull();
    expect(normalizePlanLevel(4)).toBeNull();
  });

  it('替代料策略：码与原词都认', () => {
    expect(normalizeSubstituteStrategy('none')).toBe('none');
    expect(normalizeSubstituteStrategy(SUBSTITUTE_STRATEGIES.none)).toBe('none');
    expect(normalizeSubstituteStrategy('when-short')).toBe('when-short');
    expect(normalizeSubstituteStrategy(SUBSTITUTE_STRATEGIES['when-short'])).toBe('when-short');
    expect(normalizeSubstituteStrategy('启用')).toBeNull();
    expect(normalizeSubstituteStrategy(undefined)).toBeNull();
  });

  it('批量规则：四档码 + PRD 中文原词都认', () => {
    expect(normalizeLotSizingRule('lot-for-lot')).toBe('lot-for-lot');
    expect(normalizeLotSizingRule('min-order')).toBe('min-order');
    expect(normalizeLotSizingRule('pack-multiple')).toBe('pack-multiple');
    expect(normalizeLotSizingRule('fixed-lot')).toBe('fixed-lot');
    expect(normalizeLotSizingRule('all-configured')).toBe('all-configured');
    expect(normalizeLotSizingRule('按需')).toBe('lot-for-lot');
    expect(normalizeLotSizingRule('按起订量')).toBe('min-order');
    expect(normalizeLotSizingRule('起订量')).toBe('min-order');
    expect(normalizeLotSizingRule('按包装倍数')).toBe('pack-multiple');
    expect(normalizeLotSizingRule('包装倍数')).toBe('pack-multiple');
    expect(normalizeLotSizingRule('按固定批量')).toBe('fixed-lot');
    expect(normalizeLotSizingRule('固定批量')).toBe('fixed-lot');
  });

  it('历史展示串归一到 all-configured，**不**归一到某一单档', () => {
    // 示例数据 `packages/data/src/sample/dataset.ts` 的 RUN_PARAMETERS.lotSizingRule 就是这一串
    expect(normalizeLotSizingRule('起订量 → 包装倍数 → 固定批量')).toBe('all-configured');
    expect(normalizeLotSizingRule('起订量->包装倍数->固定批量')).toBe('all-configured');
    // 不能悄悄改窄成「按起订量」
    expect(normalizeLotSizingRule('起订量 → 包装倍数 → 固定批量')).not.toBe('min-order');
    // 标签表与归一表同源
    expect(LOT_SIZING_RULE_LABELS['all-configured']).toBe('起订量 → 包装倍数 → 固定批量');
  });

  it('非法值给 null（调用方报违规，不静默兜底）', () => {
    expect(normalizeLotSizingRule('L4L')).toBeNull();
    expect(normalizeLotSizingRule('EOQ')).toBeNull();
    expect(normalizeLotSizingRule('随便填')).toBeNull();
    expect(normalizeLotSizingRule(0)).toBeNull();
  });
});

/* ───────────── 2 · 七项参数与取值范围校验 ───────────── */

describe('运算参数 · 七项与取值范围（PRD 5.6.1）', () => {
  it('十项参数齐备（V2.9 冲销窗口两维 + V2.10 期间批量基准），标签用 PRD 原词', () => {
    const { value, violations } = parseRunParameters(raw());
    expect(violations).toEqual([]);
    expect(Object.keys(value!)).toEqual([
      'orgId',
      'horizonWeeks',
      'planLevel',
      'lotSizingRule',
      'substituteStrategy',
      'includeScrap',
      'calendarId',
      // doc 33 · A-4：冲销窗口两维随参数版本走，必须出现在值对象里
      'offsetBackwardDays',
      'offsetForwardDays',
      'periodLotBasis',
      'parameterVersion',
    ]);
    expect(RUN_PARAMETER_LABELS).toEqual({
      horizonWeeks: '展望期',
      planLevel: '计划层级',
      lotSizingRule: '批量规则',
      substituteStrategy: '替代料策略',
      includeScrap: '损耗计入',
      calendarId: '工作日历',
      offsetBackwardDays: '冲销窗口（向前，天）',
      offsetForwardDays: '冲销窗口（向后，天）',
      periodLotBasis: '期间批量基准',
      parameterVersion: '参数版本',
    });
    // 九个用户可改字段 + 系统字段（版本）——版本不参与变更比对
    expect([...RUN_PARAMETER_FIELDS]).toEqual([
      'horizonWeeks',
      'planLevel',
      'lotSizingRule',
      'substituteStrategy',
      'includeScrap',
      'calendarId',
      'offsetBackwardDays',
      'offsetForwardDays',
      'periodLotBasis',
    ]);
    expect(RUN_PARAMETER_FIELDS).not.toContain('parameterVersion');
  });

  it('展示串口径的库值也能解析成合规值对象（历史数据不被判死）', () => {
    const { value, violations } = parseRunParameters(
      raw({
        planLevel: '物料需求计划',
        lotSizingRule: '起订量 → 包装倍数 → 固定批量',
        substituteStrategy: '不启用',
      }),
    );
    expect(violations).toEqual([]);
    expect(value!.planLevel).toBe('mrp');
    expect(value!.lotSizingRule).toBe('all-configured');
    expect(value!.substituteStrategy).toBe('none');
  });

  it('展望期：必须整数 + 落在区间内（单位：周）', () => {
    expect(HORIZON_WEEKS_RANGE).toEqual({ min: 1, max: 520 });
    // 示例数据的 180 周落在区间内（不改示例数据，也不因护栏拒跑）
    expect(parseRunParameters(raw({ horizonWeeks: 180 })).violations).toEqual([]);
    expect(codes(parseRunParameters(raw({ horizonWeeks: 0 })))).toContain('horizonWeeks:RANGE');
    expect(codes(parseRunParameters(raw({ horizonWeeks: 521 })))).toContain('horizonWeeks:RANGE');
    expect(codes(parseRunParameters(raw({ horizonWeeks: 2.5 })))).toContain('horizonWeeks:INTEGER');
    expect(codes(parseRunParameters(raw({ horizonWeeks: '8' })))).toContain('horizonWeeks:TYPE');
  });

  it('其余六项的违规逐条报出（不是一条就短路）', () => {
    const { value, violations } = parseRunParameters(
      raw({ orgId: '  ', planLevel: 'x', lotSizingRule: 'y', substituteStrategy: 'z', includeScrap: 'true', calendarId: '', parameterVersion: '' }),
    );
    expect(value).toBeNull();
    expect(violations.map((v) => v.field)).toEqual([
      'orgId',
      'planLevel',
      'lotSizingRule',
      'substituteStrategy',
      'includeScrap',
      'calendarId',
      'parameterVersion',
    ]);
    for (const v of violations) expect(v.message.length, v.field).toBeGreaterThan(0);
  });

  it('工作日历必须在本组织内已配置（5.6.1）', () => {
    expect(codes(parseRunParameters(raw(), { calendarIds: ['CAL-STD'] }))).toEqual([]);
    expect(codes(parseRunParameters(raw(), { calendarIds: ['CAL-OTHER'] }))).toContain('calendarId:NOT_FOUND');
    // 不给 calendarIds 时不判定存在性（端口能力缺省不阻塞）
    expect(codes(parseRunParameters(raw()))).toEqual([]);
  });

  it('参数版本不得与既有版本重复（6.4：变更生成新版本）', () => {
    expect(codes(parseRunParameters(raw(), { existingVersions: ['PV-1'] }))).toContain('parameterVersion:DUPLICATE');
    expect(codes(parseRunParameters(raw(), { existingVersions: ['PV-0'] }))).toEqual([]);
  });

  it('已归一值的取值校验与阻断断言（assert 抛 VALIDATION_FAILED，details 带全部违规）', () => {
    const base: RunParameters = parseRunParameters(raw() )!.value!;
    expect(validateRunParameters(base)).toEqual([]);

    const bad: RunParameters = { ...base, horizonWeeks: 999, calendarId: '  ' };
    const issues = validateRunParameters(bad, { calendarIds: ['CAL-STD'] });
    expect(issues.map((i) => i.field)).toEqual(['horizonWeeks', 'calendarId']);

    try {
      assertRunParametersValid(bad, { calendarIds: ['CAL-STD'] });
      throw new Error('未按预期抛出');
    } catch (e) {
      const err = e as DomainError;
      expect(err.code).toBe('VALIDATION_FAILED');
      expect((err.details as { issues: unknown[] }).issues).toHaveLength(2);
    }
    expect(() => assertRunParametersValid(base)).not.toThrow();
  });
});

/* ───────────── 3 · 批量规则被内核消费（A-2 接线） ───────────── */

describe('运算参数 · 批量规则接进内核（决策 9：四档，不做 L4L / EOQ）', () => {
  /** 三条规则都配置：起订量 1000、包装倍数 300、固定批量 500 */
  const configured = { netRequirement: 100, safetyStock: 0, minOrderQty: 1000, packMultiple: 300, fixedLot: 500 };

  it('不传规则 = 改造前口径：已配置规则按 7.4 顺序全部应用', () => {
    const legacy = applyLotSizing(configured);
    const explicit = applyLotSizing({ ...configured, lotSizingRule: 'all-configured' });
    expect(legacy.suggestedQty).toBe(explicit.suggestedQty);
    // 100 → 起订量抬到 1000 → 包装倍数取整到 1200 → 固定批量取整到 1500
    expect(legacy.suggestedQty).toBe(1500);
    expect(legacy.beforeRounding).toBe(100);
    expect(legacy.raisedQty).toBe(1400);
    expect(legacy.roundingBasis).toBe('起订量 1000；包装倍数 300；固定批量 500');
  });

  it('单档规则只应用该档（参数真的被消费，不再无视）', () => {
    expect(applyLotSizing({ ...configured, lotSizingRule: 'lot-for-lot' }).suggestedQty).toBe(100);
    expect(applyLotSizing({ ...configured, lotSizingRule: 'min-order' }).suggestedQty).toBe(1000);
    expect(applyLotSizing({ ...configured, lotSizingRule: 'pack-multiple' }).suggestedQty).toBe(300);
    expect(applyLotSizing({ ...configured, lotSizingRule: 'fixed-lot' }).suggestedQty).toBe(500);
  });

  it('归一化后的档位直接喂内核：展示串 = 全部按序应用', () => {
    const rule = normalizeLotSizingRule('起订量 → 包装倍数 → 固定批量');
    expect(rule).toBe('all-configured');
    expect(applyLotSizing({ ...configured, lotSizingRule: rule }).suggestedQty).toBe(1500);
    // 非法值 → null → 内核按改造前口径（全部已配置规则），不炸也不静默改档
    expect(normalizeLotSizingRule('L4L')).toBeNull();
    expect(applyLotSizing({ ...configured, lotSizingRule: null }).suggestedQty).toBe(1500);
  });

  it('未配置即跳过（7.4），按需档不受影响', () => {
    const bare = { netRequirement: 7, safetyStock: 3, minOrderQty: 0, packMultiple: 0, fixedLot: 0 };
    const r = applyLotSizing({ ...bare, lotSizingRule: 'all-configured' });
    expect(r.suggestedQty).toBe(10);
    expect(r.roundingBasis).toBe('按需');
    expect(r.appliedRule).toBeNull();
    // 单档且该档未配置 → 同样按需，且 appliedRule 为 null
    expect(applyLotSizing({ ...bare, lotSizingRule: 'min-order' })).toMatchObject({ suggestedQty: 10, appliedRule: null });
    // 单档且已配置 → appliedRule 点明是哪条
    expect(applyLotSizing({ ...configured, lotSizingRule: 'fixed-lot' }).appliedRule).toBe('fixed-lot');
  });

  it('决策 9：不存在 L4L / EOQ / 再订货点档位', () => {
    expect(normalizeLotSizingRule('lot-for-lot')).toBe('lot-for-lot'); // 「按需」的码，非经济批量
    expect(normalizeLotSizingRule('eoq')).toBeNull();
    expect(normalizeLotSizingRule('reorder-point')).toBeNull();
    expect(Object.keys(LOT_SIZING_RULE_LABELS)).toEqual([
      'lot-for-lot',
      'min-order',
      'pack-multiple',
      'fixed-lot',
      'all-configured',
    ]);
  });
});

/* ───────────── 4 · 参数版本（6.4） ───────────── */

describe('运算参数 · 变更升版（PRD 6.4）', () => {
  const base: RunParameters = parseRunParameters(raw())!.value!;

  it('逐项比对：只报**实际变更**的字段', () => {
    expect(changedRunParameterFields(base, base)).toEqual([]);
    expect(isSameRunParameters(base, base)).toBe(true);

    const changes = changedRunParameterFields(base, {
      ...base,
      horizonWeeks: 12,
      lotSizingRule: 'min-order',
      // 同值不改 → 不进清单
      planLevel: 'mrp',
    });
    expect(changes.map((c) => c.field)).toEqual(['horizonWeeks', 'lotSizingRule']);
    expect(changes[0]).toMatchObject({ label: '展望期', before: 8, after: 12 });
    expect(changes[1]).toMatchObject({ label: '批量规则', before: 'lot-for-lot', after: 'min-order' });
  });

  it('无变更不升版（避免每次保存都产生版本噪声）', () => {
    expect(nextParameterVersion('PV-1', [], '2026-12-14T10:30:00.000Z')).toBe('PV-1');
  });

  it('有变更升 PV-{yyyyMMddHHmmss}（纯数字时间戳，ISO 串里的 T / Z / . 不进版本号）', () => {
    const changes = changedRunParameterFields(base, { ...base, horizonWeeks: 12 });
    expect(nextParameterVersion('PV-1', changes, '2026-12-14T10:30:05.000Z')).toBe('PV-20261214103005');
    // 缺省秒位也不影响：截到 14 位为止
    expect(nextParameterVersion('PV-1', changes, '2026-12-14T10:30:00.000Z')).toBe('PV-20261214103000');
  });

  it('撞号追加序号（当前版本同名 / 既有版本列表含同名）', () => {
    const changes = [{ field: 'horizonWeeks' as const, label: '展望期', before: 8, after: 12 }];
    expect(nextParameterVersion('PV-20261214103005', changes, '2026-12-14T10:30:05.000Z')).toBe('PV-20261214103005-1');
    expect(
      nextParameterVersion('PV-1', changes, '2026-12-14T10:30:05.000Z', [
        'PV-20261214103005',
        'PV-20261214103005-1',
      ]),
    ).toBe('PV-20261214103005-2');
  });
});

/* ───────────── 5 · 重放按原参数版本解析（7.4 第三元素） ───────────── */

describe('运算参数 · 重放参数解析（PRD 7.4 / 6.4）', () => {
  const current = { parameterVersion: 'PV-2', horizonWeeks: 12 };

  it('版本一致 → 用当前参数，无告警', () => {
    const r = resolveReplayParameters({ originalParameterVersion: 'PV-2', current, byVersion: null });
    expect(r.params).toBe(current);
    expect(r.drifted).toBe(false);
    expect(r.historical).toBe(false);
    expect(r.warning).toBeNull();
  });

  it('版本不一致且取到历史参数 → **用历史参数**（历史快照仍按当时参数展示）', () => {
    const historical = { parameterVersion: 'PV-1', horizonWeeks: 8 };
    const r = resolveReplayParameters({ originalParameterVersion: 'PV-1', current, byVersion: historical });
    expect(r.params).toBe(historical);
    expect(r.drifted).toBe(true);
    expect(r.historical).toBe(true);
    expect(r.warning).toContain('PV-1');
    expect(r.warning).toContain('历史版本');
  });

  it('版本不一致且取不到历史参数 → 回退当前参数但**显式告警**（不伪装忠实重放）', () => {
    const r = resolveReplayParameters({ originalParameterVersion: 'PV-1', current, byVersion: undefined });
    expect(r.params).toBe(current);
    expect(r.drifted).toBe(true);
    expect(r.historical).toBe(false);
    expect(r.warning).toContain('取不到该版本的参数记录');
    expect(r.warning).toContain('不能视为忠实重放');
  });
});