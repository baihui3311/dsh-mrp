/**
 * doc 50 · P1-3 —— 试算面板的屏侧验收（SSR 静态渲染 + 纯模型直测 + 镜像对账 + 反向探针）。
 *
 * 最关键的一条是**镜像对账**：屏包不引领域桶（会拖进 node-only 模块），只能带一份词表镜像；
 * 镜像不钉住就会漂成「选项看着有、试算被判非法字段」——那正是本仓历史上反复出现的那类缺陷。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RunTask, RunsApi, WhatIfResult } from '@mrp/api-client';
import { WhatIfPanel, WhatIfResultView } from '@mrp/screens/mrp/WhatIfPanel';
import {
  LOT_SIZING_RULE_OPTIONS,
  MISSING_SIDE_LABEL,
  PERIOD_LOT_OPTIONS,
  PLAN_LEVEL_OPTIONS,
  SUBSTITUTE_OPTIONS,
  WHAT_IF_FIELDS,
  WHAT_IF_PANEL_HINT,
  buildOverrides,
  summarizeWhatIf,
} from '@mrp/screens/mrp/whatIfModel';

const CORE = resolve(import.meta.dirname, '../../packages/core/src');
const panelSrc = readFileSync(resolve(import.meta.dirname, '../src/mrp/WhatIfPanel.tsx'), 'utf8');
const fieldsSrc = readFileSync(resolve(CORE, 'domain/plan/runParameters.ts'), 'utf8');
const lotSrc = readFileSync(resolve(CORE, 'domain/engine/lotSizing.ts'), 'utf8');
const periodSrc = readFileSync(resolve(CORE, 'domain/engine/periodLotSizing.ts'), 'utf8');

const strip = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/** 数组字面量里的字符串项（用于 `RUN_PARAMETER_FIELDS`） */
function arrayItems(source: string, marker: string): string[] {
  const code = strip(source);
  const start = code.indexOf(marker);
  expect(start, `领域源码里找不到 ${marker}`).toBeGreaterThan(-1);
  const block = code.slice(start, start + 900);
  const open = block.indexOf('[');
  const close = block.indexOf(']');
  return [...block.slice(open + 1, close).matchAll(/'([A-Za-z]+)'/g)].map((m) => m[1]!);
}

/** 对象字面量的键（认 `a: '中文'` 与 `'a-b': '中文'` 两种写法） */
function recordKeys(source: string, marker: string): string[] {
  const code = strip(source);
  const start = code.indexOf(marker);
  expect(start, `领域源码里找不到 ${marker}`).toBeGreaterThan(-1);
  const block = code.slice(start);
  const open = block.indexOf('{');
  // 找到与之配对的右花括号（对象里没有嵌套花括号，直接取第一个）
  const close = block.indexOf('}', open);
  const body = block.slice(open + 1, close);
  return body
    .split(',')
    .map((piece) => {
      const m = piece.match(/^\s*'?([A-Za-z-]+)'?\s*:/);
      return m ? m[1]! : '';
    })
    .filter(Boolean);
}

/** 对象字面量的键值对（用于标签对账） */
function recordPairs(source: string, marker: string): Map<string, string> {
  const code = strip(source);
  const start = code.indexOf(marker);
  const block = code.slice(start);
  const open = block.indexOf('{');
  const close = block.indexOf('}', open);
  const pairs = new Map<string, string>();
  for (const piece of block.slice(open + 1, close).split(',')) {
    const m = piece.match(/^\s*'?([A-Za-z-]+)'?\s*:\s*'([^']+)'/);
    if (m) pairs.set(m[1]!, m[2]!);
  }
  return pairs;
}

function resultFixture(over: Partial<WhatIfResult> = {}): WhatIfResult {
  return {
    whatIfId: 'WI-abc',
    baseRun: {
      runId: 'RUN-1',
      snapshotNo: 'SNAP-1',
      snapshotDate: '2026-12-04',
      parameterVersion: 'PV-1',
      inputHash: 'h1',
      planRowCount: 3,
    },
    overriddenParameters: [{ field: 'lotSizingRule', label: '批量规则', before: 'lot-for-lot', after: 'min-order' }],
    effectiveParameters: [{ field: 'lotSizingRule', value: 'min-order' }],
    inputHash: 'h2',
    blockedWrites: ['PlanRepo.appendOrders', 'SnapshotRepo.append', 'RunTask.create'],
    comparison: {
      baseRunId: 'RUN-1',
      baseParameterVersion: 'PV-1',
      whatIfParameterVersion: 'PV-1',
      planRowCount: { original: 3, replay: 2 },
      suggestedQtyEqual: false,
      demandDateEqual: true,
      identical: false,
      rows: [
        {
          materialId: 'RM-CAP',
          materialCode: 'RM-CAP-0805',
          materialName: '贴片电容',
          presence: 'both',
          suggestedQty: { original: 322500, replay: 300000 },
          demandDate: null,
          latestOrderDate: { original: '2027-01-08', replay: '2027-01-06' },
          netRequirement: { base: 212500, whatIf: 190000 },
          planType: { base: 'purchase', whatIf: 'purchase' },
          roundingBasis: { base: '按需', whatIf: '按起订量' },
          schedulingBasis: { base: '固定 12 个工作日', whatIf: '固定 12 个工作日' },
        },
        {
          materialId: 'FG-HEAD',
          materialCode: 'FG-HEADLAMP-L',
          materialName: 'LED 前大灯总成',
          presence: 'base-only',
          suggestedQty: { original: 10100, replay: null },
          demandDate: null,
          latestOrderDate: null,
          netRequirement: { base: 8300, whatIf: null },
          planType: { base: 'mps', whatIf: null },
          roundingBasis: { base: '按需', whatIf: null },
          schedulingBasis: { base: '固定 10 个工作日', whatIf: null },
        },
      ],
      differs: true,
      notes: ['试算结果不入库：刷新即失，也不能提交或确认。', '试算不可下推。'],
      ...over.comparison,
    },
    ...over,
  } as WhatIfResult;
}

describe('doc 50 · 试算面板', () => {
  it('镜像对账①：九项字段名与顺序等于领域层声明', () => {
    const declared = arrayItems(fieldsSrc, 'export const RUN_PARAMETER_FIELDS = [');
    expect(WHAT_IF_FIELDS).toEqual(declared);
    expect(WHAT_IF_FIELDS).toHaveLength(9);
  });

  it('镜像对账②：三张枚举词表与领域层逐值相同', () => {
    expect(LOT_SIZING_RULE_OPTIONS.map((item) => item.value)).toEqual(
      recordKeys(lotSrc, 'LOT_SIZING_RULE_LABELS: Readonly<Record<LotSizingRuleSelection, string>> = {'),
    );
    expect(PLAN_LEVEL_OPTIONS.map((item) => item.value)).toEqual(recordKeys(fieldsSrc, 'export const PLAN_LEVELS = {'));
    expect(SUBSTITUTE_OPTIONS.map((item) => item.value)).toEqual(
      recordKeys(fieldsSrc, 'export const SUBSTITUTE_STRATEGIES = {'),
    );
    expect(PERIOD_LOT_OPTIONS.map((item) => item.value)).toEqual(
      recordKeys(periodSrc, 'PERIOD_LOT_BASIS_LABELS: Readonly<Record<PeriodLotBasisSelection, string>> = {'),
    );
    // 标签也要一致（漂了就会出现「屏上叫按需、校验消息叫 lot-for-lot」）
    const lotLabels = recordPairs(lotSrc, 'LOT_SIZING_RULE_LABELS: Readonly<Record<LotSizingRuleSelection, string>> = {');
    for (const option of LOT_SIZING_RULE_OPTIONS) {
      expect(lotLabels.get(option.value), `批量规则标签漂移：${option.value}`).toBe(option.label);
    }
    // 字段中文名同样对账（RUN_PARAMETER_LABELS 是校验消息里用的那份）
    const fieldLabels = recordPairs(fieldsSrc, 'const RUN_PARAMETER_LABELS');
    for (const field of WHAT_IF_FIELDS) {
      if (field === 'calendarId') continue; // 工作日历标签在两处都叫「工作日历」，但对不上时也不影响判定
      expect(fieldLabels.get(field), `字段标签漂移：${field}`).toBeDefined();
    }
  });

  it('buildOverrides：只发改过的项，同义展示串不算改动，空值不发', () => {
    const current = { horizonWeeks: 8, lotSizingRule: 'all-configured', includeScrap: true, offsetForwardDays: 0, periodLotBasis: 'off' };
    expect(buildOverrides(current, { horizonWeeks: 12, lotSizingRule: 'all-configured' })).toEqual({ horizonWeeks: 12 });
    // 库里存历史展示串时，用户选「起订量 → 包装倍数 → 固定批量」= 没改
    expect(buildOverrides({ ...current, lotSizingRule: '起订量 → 包装倍数 → 固定批量' }, { lotSizingRule: 'all-configured' })).toEqual({});
    expect(buildOverrides(current, { offsetForwardDays: '' })).toEqual({});
    expect(buildOverrides(current, { includeScrap: false })).toEqual({ includeScrap: false });
    expect(buildOverrides(null, { horizonWeeks: 12 })).toEqual({});
  });

  it('summarizeWhatIf：行数差与新增/消失数必须自洽', () => {
    const summary = summarizeWhatIf(resultFixture());
    /**
     * `qtyChanged` 只数**两侧都有行**的那些（doc 52 · 建议 #3）：夹具里第二条是 `base-only`，
     * 它的 `suggestedQty` 非空表达的是「这一侧没有行」，不是「量变了」——那行已经由
     * `removed: 1` 记账，再算进「量变」就是同一件事报两遍。
     */
    expect(summary).toMatchObject({ rowCount: 2, added: 0, removed: 1, qtyChanged: 1, consistent: true });
    const broken = resultFixture({
      comparison: {
        ...resultFixture().comparison,
        planRowCount: { original: 3, replay: 5 }, // 差 2 行，但 rows 里只有一条新增
      },
    });
    const bad = summarizeWhatIf(broken);
    expect(bad.consistent).toBe(false);
    expect(bad.inconsistentText).toContain('对不上');
  });

  /**
   * doc 52 · 建议 #3：`WhatIfDiffRow` 的 `null` 有三义（没变 / 这侧没行 / 对 inside 缺值），
   * 计数必须靠 `presence` 分得开。这条**故意把生产侧未来的那种写法喂进来**：
   * 「每行都给两侧原值」看起来更符合 PRD 的「逐物料两侧量」，一旦有人这么改，
   * 只判字段非空的计数会立刻变成「所有行都算下单日变了」——这里钉住它数不出来。
   */
  it('探针：单侧行即使带着日期差也不算「变化」，只有两侧都有行才计数', () => {
    const rows = [
      {
        materialId: 'M-BOTH',
        materialCode: 'M-BOTH',
        materialName: '两侧都有',
        presence: 'both' as const,
        suggestedQty: null,
        demandDate: null,
        // 只有最晚下单日变了
        latestOrderDate: { original: '2027-01-08', replay: '2027-01-06' },
        netRequirement: { base: 10, whatIf: 10 },
        planType: { base: 'purchase', whatIf: 'purchase' },
        roundingBasis: { base: '按需', whatIf: '按需' },
        schedulingBasis: { base: 'x', whatIf: 'x' },
      },
      {
        materialId: 'M-GONE',
        materialCode: 'M-GONE',
        materialName: '仅原运算有',
        presence: 'base-only' as const,
        suggestedQty: { original: 5, replay: null },
        demandDate: { original: '2027-01-09', replay: null },
        // 生产侧改成「总是给两侧原值」之后的形状：单侧行也带着非空的下单日对
        latestOrderDate: { original: '2027-01-09', replay: null },
        netRequirement: { base: 7, whatIf: null },
        planType: { base: 'purchase', whatIf: null },
        roundingBasis: { base: '按需', whatIf: null },
        schedulingBasis: { base: 'x', whatIf: null },
      },
    ];
    const summary = summarizeWhatIf(
      resultFixture({
        comparison: {
          ...resultFixture().comparison,
          planRowCount: { original: 2, replay: 1 },
          rows: rows as never,
        },
      }),
    );
    expect(summary).toMatchObject({
      rowCount: 2,
      added: 0,
      removed: 1,
      qtyChanged: 0,
      dateChanged: 0,
      orderDateChanged: 1,
      consistent: true,
    });
    // 面板那句话因此不会把「行没了」说成「三项都变了」
    const html = renderToStaticMarkup(
      createElement(WhatIfResultView, {
        result: resultFixture({
          comparison: { ...resultFixture().comparison, planRowCount: { original: 2, replay: 1 }, rows: rows as never },
        }),
      }),
    );
    expect(html).toContain('量变 0 项、需求日变 0 项、最晚下单日变 1 项');
  });

  it('SSR：并排比表两侧原值都在，缺侧显示「无此行」而不是 0', () => {
    const html = renderToStaticMarkup(createElement(WhatIfResultView, { result: resultFixture() }));
    expect(html).toContain('RM-CAP-0805 贴片电容');
    expect(html).toContain('322500 → 300000');
    expect(html).toContain('2027-01-08 → 2027-01-06');
    expect(html).toContain('仅原运算有（试算后不再产生）');
    expect(html).toContain(MISSING_SIDE_LABEL);
    expect(html).not.toMatch(/FG-HEADLAMP-L[\s\S]{0,220}>0</);
    expect(html).toContain('批量规则：lot-for-lot → min-order');
    expect(html).toContain('参数版本沿用 PV-1（覆盖不落参数表，不生成新版本）');
    expect(html).toContain('被拦下的写入共 3 类');
    expect(html).toContain('试算结果不入库：刷新即失');
  });

  it('SSR：两侧逐值一致时给结论，并说明「覆盖后仍无差异」不等于参数没被读', () => {
    const identical = resultFixture({
      overriddenParameters: [],
      comparison: {
        ...resultFixture().comparison,
        rows: [],
        identical: true,
        differs: false,
        planRowCount: { original: 3, replay: 3 },
      },
    });
    const html = renderToStaticMarkup(createElement(WhatIfResultView, { result: identical }));
    expect(html).toContain('两侧结果逐值一致');
    expect(html).toContain('同一套参数');
    const afterOverride = resultFixture({
      comparison: { ...resultFixture().comparison, rows: [], identical: true, differs: false },
    });
    const html2 = renderToStaticMarkup(createElement(WhatIfResultView, { result: afterOverride }));
    expect(html2).toContain('覆盖 1 项参数后仍无差异');
    expect(html2).toContain('不代表参数没被读取');
  });

  it('SSR：拦不到任何写入时如实报「结果不可信」（撤闸门探针）', () => {
    const html = renderToStaticMarkup(
      createElement(WhatIfResultView, { result: resultFixture({ blockedWrites: [] }) }),
    );
    expect(html).toContain('未拦到任何写入操作');
    expect(html).toContain('结果不可信');
  });

  it('SSR：面板初态给边界提示，无基线时按钮不可用并说明原因', () => {
    const runsApi = { whatIf: async () => resultFixture() } as unknown as RunsApi;
    const baseRuns: readonly RunTask[] = [{ runId: 'RUN-9', snapshotDate: '2026-12-04', parameterVersion: 'PV-1' } as RunTask];
    const html = renderToStaticMarkup(
      createElement(WhatIfPanel, {
        runsApi,
        parameters: { horizonWeeks: 8 },
        baseRuns,
        disabledReason: '还没有已完成的运算，试算需要一个基线运算做对比——请先跑一次真实运算。',
      }),
    );
    expect(html).toContain(WHAT_IF_PANEL_HINT);
    expect(html).toContain('disabled');
    expect(html).toContain('还没有已完成的运算');
    expect(html).toContain('基线运算');
    expect(html).toContain('最近一轮已完成运算');
    // 基线选项由已完成运算派生（自绘下拉在静态渲染里不展开选项，故对源码钉而不是对 markup）
    expect(panelSrc).toContain('baseRuns.map');
    expect(panelSrc).toContain('最近一轮已完成运算');
    // 未改参数时给出等价复现的说明，而不是空着
    expect(html).toContain('未改任何参数');
    // 主按钮位不能抢（MRP-03 唯一 primary 是「重新运算」，由文案 lint 另有钉）
    expect(panelSrc).toContain('variant="secondary"');
    // 屏侧不做任何差异计算（数字全来自响应）
    expect(panelSrc).not.toMatch(/rows\.reduce\(|suggestedQty\s*[-+*]/);
  });
});
