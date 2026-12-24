/**
 * M3 · AI 建议规则引擎单测（docs/96；PRD 5.8.1 + 18 号 §5.2 七项已批口径）。
 *
 * 纯函数层断言：
 *  - 三类建议（下单 / 催交 / 参数调整）可从快照计划 / 齐套 / 问题 / 计划来源产出；
 *  - 替代料枚举保留但**从不生成**；
 *  - 优先级规则可断言（高 / 中 / 低）；
 *  - 每条建议带来源单据、逐步计算过程（毛需求→冲销→净需求→安全库存→批量规则→建议量→倒排日期）
 *    与至少一条证据；
 *  - 驳回 = 终态（状态机断言）。
 */
import { describe, expect, it } from 'vitest';
import {
  AI_ADOPTION_MODES,
  AI_SUGGESTION_TYPES,
  PARAMETER_ADJUST_LOT_SIZING_RULE,
  assertAiSuggestionDispositionAllowed,
  calculateRequirementExplanation,
  generateAiSuggestionDrafts,
  type AiSuggestionInput,
  type SuggestionMaterialInput,
  type SuggestionPlanInput,
} from '../src/index';

const SNAPSHOT = '2026-12-16';

function material(overrides: Partial<SuggestionMaterialInput> = {}): SuggestionMaterialInput {
  return {
    materialId: 'RM-A',
    code: 'RM-A',
    name: '原料 A',
    acquisition: 'purchase',
    purchaseLeadTimeDays: 10,
    manufacturingLeadTimeDays: null,
    safetyStock: 0,
    minOrderQty: 0,
    packMultiple: 0,
    fixedLot: 0,
    defaultSupplierId: 'SUP-1',
    ...overrides,
  };
}

function plan(overrides: Partial<SuggestionPlanInput> = {}): SuggestionPlanInput {
  return {
    planId: 'PL-A',
    materialId: 'RM-A',
    materialCode: 'RM-A',
    materialName: '原料 A',
    planType: 'purchase',
    grossRequirement: 100,
    onHand: 20,
    inTransit: 10,
    allocated: 5,
    netRequirement: 75,
    safetyStock: 0,
    suggestedQty: 100,
    roundingBasis: '按需',
    demandDate: '2026-12-30',
    latestOrderDate: '2026-12-16',
    riskCode: null,
    status: 'suggested',
    ...overrides,
  };
}

function baseInput(overrides: Partial<AiSuggestionInput> = {}): AiSuggestionInput {
  return {
    orgId: 'ORG-HZ',
    runId: 'RUN-1',
    snapshotDate: SNAPSHOT,
    plans: [plan()],
    materials: [material()],
    kitting: [],
    issues: [],
    sources: [
      {
        planId: 'PL-A',
        sourceType: 'independent-demand',
        sourceDocNo: 'XSDD000001',
        parentPlanId: null,
        contribution: 100,
      },
    ],
    ...overrides,
  };
}

describe('M3 · AI 建议规则引擎', () => {
  it('三类建议（下单 / 催交 / 参数调整）按快照产出；替代料从不生成', () => {
    const drafts = generateAiSuggestionDrafts(
      baseInput({
        plans: [
          plan({
            planId: 'PL-PARAM',
            materialId: 'RM-PARAM',
            materialCode: 'RM-PARAM',
            materialName: '原料 参数',
            grossRequirement: 100,
            onHand: 0,
            inTransit: 0,
            allocated: 0,
            netRequirement: 100,
            suggestedQty: 160,
            roundingBasis: '起订量 160',
          }),
        ],
        materials: [
          material({
            materialId: 'RM-PARAM',
            code: 'RM-PARAM',
            name: '原料 参数',
            minOrderQty: 160,
          }),
        ],
        sources: [
          {
            planId: 'PL-PARAM',
            sourceType: 'independent-demand',
            sourceDocNo: 'XSDD000009',
            parentPlanId: null,
            contribution: 100,
          },
        ],
        kitting: [
          {
            kittingId: 'KIT-1',
            materialId: 'RM-PARAM',
            demandQty: 160,
            supplyQty: 60,
            shortageQty: 100,
            shortageDemandDate: '2026-12-20',
            affectedParentMaterialId: null,
          },
        ],
      }),
    );
    const types = new Set(drafts.map((draft) => draft.suggestionType));
    expect(types.has('order')).toBe(true);
    expect(types.has('expedite')).toBe(true);
    expect(types.has('parameter-adjust')).toBe(true);
    expect(types.has('substitute')).toBe(false);
    // 枚举四值保留，但生成器只产出三类
    expect(AI_SUGGESTION_TYPES).toEqual(['order', 'expedite', 'substitute', 'parameter-adjust']);
    expect(drafts.map((draft) => draft.suggestionType)).not.toContain('substitute');
    // 每条建议可回答「是什么单子的需求、怎么算出来、为什么这么建议」
    for (const draft of drafts) {
      expect(draft.sourceDocNo).toContain('XSDD000009');
      expect(draft.evidence.length).toBeGreaterThanOrEqual(1);
      expect(draft.evidenceText.length).toBeGreaterThan(0);
      for (const keyword of ['毛需求', '冲销', '净需求', '安全库存', '批量规则', '建议量', '倒排']) {
        expect(draft.calculationProcess, `${draft.suggestionKey} 计算过程缺 ${keyword}`).toContain(keyword);
      }
      expect(draft.evidence.some((item) => item.evidenceType === 'source-document')).toBe(true);
      expect(draft.evidence.some((item) => item.evidenceType === 'calculation')).toBe(true);
      expect(draft.evidence.some((item) => item.evidenceType === 'schedule')).toBe(true);
    }
    const order = drafts.find((draft) => draft.suggestionType === 'order')!;
    expect(order.suggestedQty).toBe(160);
    expect(order.suggestedOrderDate).toBe('2026-12-16');
    const expedite = drafts.find((draft) => draft.suggestionType === 'expedite')!;
    expect(expedite.suggestedQty).toBe(100);
    expect(expedite.suggestedOrderDate).toBe('2026-12-20');
    const param = drafts.find((draft) => draft.suggestionType === 'parameter-adjust')!;
    expect(param.suggestedQty).toBeNull();
    expect(param.suggestedOrderDate).toBeNull();
    expect(param.calculationProcess).toContain('起订量 160');
  });

  it('优先级规则可断言：逾期/缺口 → 高；7 天内 → 中；其余 → 低', () => {
    const drafts = generateAiSuggestionDrafts(
      baseInput({
        plans: [
          plan({ planId: 'PL-HIGH', materialId: 'RM-H', materialCode: 'RM-H', latestOrderDate: '2026-12-15', demandDate: '2027-01-30' }),
          plan({ planId: 'PL-MED', materialId: 'RM-M', materialCode: 'RM-M', latestOrderDate: '2026-12-20', demandDate: '2027-02-01' }),
          plan({ planId: 'PL-LOW', materialId: 'RM-L', materialCode: 'RM-L', latestOrderDate: '2027-01-20', demandDate: '2027-02-15' }),
        ],
        materials: [
          material({ materialId: 'RM-H', code: 'RM-H', name: 'H' }),
          material({ materialId: 'RM-M', code: 'RM-M', name: 'M' }),
          material({ materialId: 'RM-L', code: 'RM-L', name: 'L' }),
        ],
        sources: [
          { planId: 'PL-HIGH', sourceType: 'independent-demand', sourceDocNo: 'SO-H', parentPlanId: null, contribution: 100 },
          { planId: 'PL-MED', sourceType: 'independent-demand', sourceDocNo: 'SO-M', parentPlanId: null, contribution: 100 },
          { planId: 'PL-LOW', sourceType: 'independent-demand', sourceDocNo: 'SO-L', parentPlanId: null, contribution: 100 },
        ],
      }),
    );
    const orderOf = (materialCode: string) =>
      drafts.find((draft) => draft.suggestionType === 'order' && draft.materialCode === materialCode)!;
    expect(orderOf('RM-H').priority).toBe('high');
    expect(orderOf('RM-M').priority).toBe('medium');
    expect(orderOf('RM-L').priority).toBe('low');
    // 每条下单建议都带优先级依据证据
    for (const p of ['RM-H', 'RM-M', 'RM-L']) {
      expect(orderOf(p).evidence.some((item) => item.evidenceType === 'priority')).toBe(true);
    }
  });

  it('催交由齐套缺口 / 已逾期问题触发；无缺口无逾期不生成催交', () => {
    const withShortage = generateAiSuggestionDrafts(
      baseInput({
        kitting: [
          {
            kittingId: 'KIT-9',
            materialId: 'RM-A',
            demandQty: 100,
            supplyQty: 55,
            shortageQty: 45,
            shortageDemandDate: '2026-12-10',
            affectedParentMaterialId: 'FG-1',
          },
        ],
      }),
    );
    const exp = withShortage.find((draft) => draft.suggestionType === 'expedite')!;
    expect(exp.suggestedQty).toBe(45);
    expect(exp.priority).toBe('high'); // 缺口需求日 12-10 <= 最晚下单日 12-16
    expect(exp.evidence.some((item) => item.evidenceType === 'kitting')).toBe(true);
    expect(exp.evidence.some((item) => item.evidenceType === 'issue')).toBe(false);

    const overdueOnly = generateAiSuggestionDrafts(
      baseInput({
        issues: [
          {
            issueId: 'ISS-1',
            issueCode: '已逾期',
            severity: 'high',
            materialId: 'RM-A',
            message: 'RM-A 的最晚下单日 2026-12-16 早于快照日。',
          },
        ],
      }),
    );
    const exp2 = overdueOnly.find((draft) => draft.suggestionType === 'expedite')!;
    expect(exp2).toBeDefined();
    expect(exp2.priority).toBe('high');
    expect(exp2.suggestedQty).toBe(100);
    expect(exp2.evidence.some((item) => item.evidenceType === 'issue')).toBe(true);

    const clean = generateAiSuggestionDrafts(
      baseInput({
        plans: [plan({ latestOrderDate: '2027-01-20' })],
      }),
    );
    expect(clean.some((draft) => draft.suggestionType === 'expedite')).toBe(false);
  });

  it('参数调整仅当批量规则抬高建议量时生成，优先级按抬高比例分档；每个快照只生成抬高高最大的一条', () => {
    const onePlan = (code: string, suggestedQty: number, roundingBasis: string) =>
      generateAiSuggestionDrafts(
        baseInput({
          plans: [
            plan({
              planId: `PL-${code}`,
              materialId: code,
              materialCode: code,
              materialName: code,
              grossRequirement: 100,
              onHand: 0,
              inTransit: 0,
              allocated: 0,
              netRequirement: 100,
              safetyStock: 0,
              suggestedQty,
              roundingBasis,
            }),
          ],
          materials: [material({ materialId: code, code, name: code })],
          sources: [],
        }),
      ).find((draft) => draft.suggestionType === 'parameter-adjust')!;
    expect(onePlan('RM-P1', 160, '起订量 160').priority).toBe('high'); // 60%
    expect(onePlan('RM-P2', 120, '包装倍数 20').priority).toBe('medium'); // 20%
    expect(onePlan('RM-P3', 105, '固定批量 5').priority).toBe('low'); // 5%
    expect(
      generateAiSuggestionDrafts(
        baseInput({
          plans: [plan({ planId: 'PL-P4', suggestedQty: 100, netRequirement: 100, roundingBasis: '按需' })],
          sources: [],
        }),
      ).some((draft) => draft.suggestionType === 'parameter-adjust'),
    ).toBe(false); // 未抬高不生成

    const drafts = generateAiSuggestionDrafts(
      baseInput({
        plans: [
          plan({ planId: 'PL-P3', materialId: 'RM-P3', materialCode: 'RM-P3', netRequirement: 100, safetyStock: 0, suggestedQty: 105, roundingBasis: '固定批量 5' }),
          plan({ planId: 'PL-P1', materialId: 'RM-P1', materialCode: 'RM-P1', netRequirement: 100, safetyStock: 0, suggestedQty: 160, roundingBasis: '起订量 160' }),
          plan({ planId: 'PL-P2', materialId: 'RM-P2', materialCode: 'RM-P2', netRequirement: 100, safetyStock: 0, suggestedQty: 120, roundingBasis: '包装倍数 20' }),
        ],
        materials: [
          material({ materialId: 'RM-P1', code: 'RM-P1', name: 'P1', minOrderQty: 160 }),
          material({ materialId: 'RM-P2', code: 'RM-P2', name: 'P2', packMultiple: 20 }),
          material({ materialId: 'RM-P3', code: 'RM-P3', name: 'P3', fixedLot: 5 }),
        ],
        sources: [],
      }),
    );
    const params = drafts.filter((draft) => draft.suggestionType === 'parameter-adjust');
    expect(params).toHaveLength(1);
    expect(params[0]!.materialCode).toBe('RM-P1'); // 60% 最大
    expect(params[0]!.priority).toBe('high');
    expect(params[0]!.suggestedQty).toBeNull();
    expect(params[0]!.suggestedOrderDate).toBeNull();
    expect(params[0]!.evidence.some((item) => item.evidenceType === 'parameter')).toBe(true);
    expect(params[0]!.evidence.some((item) => item.evidenceType === 'calculation')).toBe(true);
    expect(params[0]!.calculationProcess).toContain(PARAMETER_ADJUST_LOT_SIZING_RULE);
    // 白盒口径：采纳参数调整 = 写入参数（模式枚举新增 parameter-write）
    expect(AI_ADOPTION_MODES).toContain('parameter-write');
  });

  it('证据链计算过程与 MCP explain_attribution 共用同一份 calculateRequirementExplanation 实现', () => {
    const input = baseInput({
      offsetDetailCount: 5,
      plans: [plan({ planId: 'PL-SHARED', materialId: 'RM-A', materialCode: 'RM-A' })],
      sources: [
        {
          planId: 'PL-SHARED',
          sourceType: 'independent-demand',
          sourceDocNo: 'XSDD000001',
          parentPlanId: null,
          contribution: 100,
        },
      ],
    });
    const draft = generateAiSuggestionDrafts(input).find((item) => item.suggestionType === 'order')!;
    const explanation = calculateRequirementExplanation({
      plan: input.plans[0]!,
      material: input.materials[0],
      sources: input.sources,
      offsetDetailCount: 5,
    });
    expect(draft.sourceDocNo).toBe(explanation.sourceDocNo);
    expect(draft.calculationProcess.startsWith(explanation.calculationProcess)).toBe(true);
    expect(explanation.steps.map((step) => step.step)).toEqual(['gross', 'offset', 'safety', 'lot-sizing', 'schedule']);
    for (const keyword of ['毛需求', '冲销', '净需求', '安全库存', '批量规则', '建议量', '倒排']) {
      expect(explanation.calculationProcess).toContain(keyword);
    }
    expect(explanation.conclusion).toContain(explanation.steps[4]!.value as string);
  });

  it('跳过作废 / 历史版本 / 建议量 <= 0 的计划行；上游展开来源单据同样可追溯', () => {
    const drafts = generateAiSuggestionDrafts(
      baseInput({
        plans: [
          plan({ planId: 'PL-VOID', voided: true }),
          plan({ planId: 'PL-HIST', supersededBy: 'PL-NEW' }),
          plan({ planId: 'PL-ZERO', suggestedQty: 0 }),
          plan({ planId: 'PL-CHILD', materialId: 'RM-C', materialCode: 'RM-C', materialName: '子件' }),
        ],
        materials: [material({ materialId: 'RM-C', code: 'RM-C', name: '子件' })],
        sources: [
          { planId: 'PL-CHILD', sourceType: 'upstream-explosion', sourceDocNo: null, parentPlanId: 'PL-PARENT', contribution: 100 },
        ],
      }),
    );
    expect(drafts.every((draft) => draft.linkedPlanId === 'PL-CHILD')).toBe(true);
    const order = drafts.find((draft) => draft.suggestionType === 'order')!;
    expect(order.sourceDocNo).toContain('上游计划 PL-PARENT');
  });

  it('确定性：同一输入两次生成顺序与键一致', () => {
    const input = baseInput();
    expect(generateAiSuggestionDrafts(input).map((d) => d.suggestionKey)).toEqual(
      generateAiSuggestionDrafts(input).map((d) => d.suggestionKey),
    );
  });
});

describe('M3 · AI 建议处置状态机（驳回 = 终态）', () => {
  it('待处理可处置；已驳回 / 已采纳再处置一律 CONFLICT', () => {
    expect(() =>
      assertAiSuggestionDispositionAllowed({ suggestionId: 'AIS-1', adoptStatus: 'pending' }, 'adopt'),
    ).not.toThrow();
    expect(() =>
      assertAiSuggestionDispositionAllowed({ suggestionId: 'AIS-1', adoptStatus: 'pending' }, 'reject'),
    ).not.toThrow();
    for (const status of ['rejected', 'adopted'] as const) {
      for (const action of ['adopt', 'reject', 'enter-confirm'] as const) {
        try {
          assertAiSuggestionDispositionAllowed({ suggestionId: 'AIS-1', adoptStatus: status }, action);
          throw new Error('应抛 CONFLICT');
        } catch (error) {
          const err = error as { code?: string; details?: Record<string, unknown> };
          expect(err.code).toBe('CONFLICT');
          expect(err.details).toMatchObject({ suggestionId: 'AIS-1', status, action });
        }
      }
    }
  });
});
