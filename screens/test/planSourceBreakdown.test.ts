/**
 * item 9 · 第 4 项（docs/25 / PRD 10.3 ④）：来源类型（source-types）屏侧分列展示测试。
 *
 * 无 DOM 环境（与仓内既有屏测试同手法）：纯模型直测 + SSR 静态渲染 + 源码机检 / 反向探针。
 * 钉住：
 *  ① 独立需求 / 上游展开**两类分列、不混装**；每行带来源单据号 / 父计划行 / 贡献量 / 日期；
 *  ② 数据取现有接口（contributions 拆回 + 需求网格 sources[]），不改数值口径；
 *  ③ 空来源 / 无数据如实空态；contributions 不可用时回退网格并显式说明；
 *  ④ 只读展示、不发写请求；源码机检 + 反向探针（去掉分列 / 混装即判红）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PlanContributions, RequirementGridSource } from '@mrp/api-client';
import { PlanSourceBreakdown } from '@mrp/screens/mrp/PlanSourceBreakdown';
import {
  buildPlanSourceSections,
  PLAN_SOURCE_TYPE_LABEL,
  type PlanSourceSections,
} from '@mrp/screens/mrp/planSourcesModel';

const MRP = resolve(import.meta.dirname, '../src/mrp');
const SCREEN_SRC = readFileSync(resolve(MRP, 'MRP04Plans.tsx'), 'utf8');
const BREAKDOWN_SRC = readFileSync(resolve(MRP, 'PlanSourceBreakdown.tsx'), 'utf8');
const MODEL_SRC = readFileSync(resolve(MRP, 'planSourcesModel.ts'), 'utf8');

const GRID_SOURCES: readonly RequirementGridSource[] = [
  {
    date: '2026-12-20',
    grossQty: 100,
    sourceType: 'independent-demand',
    sourceDocNo: 'SO-0001',
    parentPlanId: null,
  },
  {
    date: '2026-12-20',
    grossQty: 50,
    sourceType: 'upstream-explosion',
    sourceDocNo: null,
    parentPlanId: 'PL-PARENT',
  },
];

const CONTRIBUTIONS: PlanContributions = {
  planId: 'PL-CHILD',
  runId: 'RUN-1',
  materialId: 'RM-1',
  materialCode: 'RM-1',
  materialName: '子件物料',
  mergedGrossRequirement: 150,
  independentDemand: 100,
  upstreamContribution: 50,
  total: 150,
  sources: [
    {
      sourceId: 'SRC-1',
      sourceType: 'independent-demand',
      sourceDocNo: 'SO-0001',
      parentPlanId: null,
      parentMaterialId: null,
      parentMaterialCode: null,
      usage: null,
      scrapRate: null,
      contribution: 100,
      bomVersionNo: null,
      level: null,
      pathId: null,
    },
    {
      sourceId: 'SRC-2',
      sourceType: 'upstream-explosion',
      sourceDocNo: null,
      parentPlanId: 'PL-PARENT',
      parentMaterialId: 'FG-1',
      parentMaterialCode: 'FG-001',
      usage: 2,
      scrapRate: 0,
      contribution: 50,
      bomVersionNo: 'V1',
      level: 1,
      pathId: 'PATH-1',
    },
  ],
  balanced: true,
  residual: 0,
  unmatchedPaths: [],
  warnings: [],
};

function isSplitClean(sections: PlanSourceSections): boolean {
  return (
    sections.independent.length > 0 &&
    sections.upstream.length > 0 &&
    sections.independent.every((row) => row.sourceType === 'independent-demand') &&
    sections.upstream.every((row) => row.sourceType === 'upstream-explosion') &&
    !sections.independent.some((row) => row.sourceType === 'upstream-explosion') &&
    !sections.upstream.some((row) => row.sourceType === 'independent-demand')
  );
}

function render(props: Parameters<typeof PlanSourceBreakdown>[0]): string {
  return renderToStaticMarkup(createElement(PlanSourceBreakdown, props));
}

describe('① 纯模型：两类分列、字段齐全、不混装、空态如实', () => {
  it('独立需求与上游展开各归各列，字段来自现有接口且不混装', () => {
    const sections = buildPlanSourceSections({ gridSources: GRID_SOURCES, contributions: CONTRIBUTIONS });
    expect(PLAN_SOURCE_TYPE_LABEL['independent-demand']).toBe('独立需求');
    expect(PLAN_SOURCE_TYPE_LABEL['upstream-explosion']).toBe('上游展开');
    expect(sections.independent).toHaveLength(1);
    expect(sections.upstream).toHaveLength(1);
    expect(isSplitClean(sections)).toBe(true);

    expect(sections.independent[0]).toMatchObject({
      sourceType: 'independent-demand',
      sourceDocNo: 'SO-0001',
      parentPlanId: null,
      contribution: 100,
      date: '2026-12-20',
    });
    expect(sections.upstream[0]).toMatchObject({
      sourceType: 'upstream-explosion',
      sourceDocNo: null,
      parentPlanId: 'PL-PARENT',
      parentMaterialCode: 'FG-001',
      contribution: 50,
      date: '2026-12-20',
      pathId: 'PATH-1',
    });
    // 合计与数值口径直接取接口字段（不改写、不推算）
    expect(sections.mergedGrossRequirement).toBe(150);
    expect(sections.independentDemand).toBe(100);
    expect(sections.upstreamContribution).toBe(50);
    expect(sections.total).toBe(150);
    expect(sections.balanced).toBe(true);
    expect(sections.residual).toBe(0);
  });

  it('contributions 缺省/不可用 → 回退需求网格 sources[]，仍按两类分列且不伪造平衡结论', () => {
    const sections = buildPlanSourceSections({ gridSources: GRID_SOURCES, contributions: null });
    expect(isSplitClean(sections)).toBe(true);
    expect(sections.independent[0]).toMatchObject({
      sourceDocNo: 'SO-0001',
      parentPlanId: null,
      contribution: 100,
      date: '2026-12-20',
    });
    expect(sections.upstream[0]).toMatchObject({
      sourceDocNo: null,
      parentPlanId: 'PL-PARENT',
      contribution: 50,
      date: '2026-12-20',
    });
    expect(sections.independentDemand).toBe(100);
    expect(sections.upstreamContribution).toBe(50);
    expect(sections.total).toBe(150);
    expect(sections.mergedGrossRequirement).toBe(150);
    expect(sections.balanced).toBeNull();
    expect(sections.residual).toBeNull();
  });

  it('两边都没有来源 → 两类都是空数组、合计 0（不伪造来源行）', () => {
    const sections = buildPlanSourceSections({ gridSources: [], contributions: null });
    expect(sections.independent).toEqual([]);
    expect(sections.upstream).toEqual([]);
    expect(sections.total).toBe(0);
    expect(sections.mergedGrossRequirement).toBe(0);
    expect(sections.balanced).toBeNull();
  });

  it('contributions 在但不平衡 / 有未匹配路径 / 显式告警 → 原样保留供界面如实展示', () => {
    const sections = buildPlanSourceSections({
      gridSources: GRID_SOURCES,
      contributions: {
        ...CONTRIBUTIONS,
        balanced: false,
        residual: 10,
        warnings: ['合并后毛需求 160 与逐路径合计 150 不一致（差额 10）。'],
        unmatchedPaths: [{ pathId: 'PATH-X', parentPlanId: 'PL-PARENT', usage: 1, contribution: 7 }],
      },
    });
    expect(sections.balanced).toBe(false);
    expect(sections.residual).toBe(10);
    expect(sections.warnings).toEqual(['合并后毛需求 160 与逐路径合计 150 不一致（差额 10）。']);
    expect(sections.unmatchedPaths).toEqual([
      { pathId: 'PATH-X', parentPlanId: 'PL-PARENT', usage: 1, contribution: 7 },
    ]);
  });

  it('反向探针（模型）：把上游展开行混进独立需求列 → 分列判据判红', () => {
    const clean = buildPlanSourceSections({ gridSources: GRID_SOURCES, contributions: CONTRIBUTIONS });
    expect(isSplitClean(clean)).toBe(true);
    // 缺陷态：上游展开行混入独立需求列（两类混装）
    const mixed: PlanSourceSections = {
      ...clean,
      independent: [...clean.independent, ...clean.upstream],
    };
    expect(isSplitClean(mixed)).toBe(false);
  });
});

describe('② SSR 静态渲染：两列表分列展示、字段可见、空态如实、告警可见', () => {
  it('两类来源各带 来源单据号 / 父计划行 / 贡献量 / 日期，且两类不混装', () => {
    const html = render({ gridSources: GRID_SOURCES, contributions: CONTRIBUTIONS });
    expect(html).toContain('独立需求');
    expect(html).toContain('上游展开');
    expect(html).toContain('独立需求来源');
    expect(html).toContain('上游展开来源');
    expect(html).toContain('来源单据号');
    expect(html).toContain('父计划行');
    expect(html).toContain('贡献量');
    expect(html).toContain('日期');
    expect(html).toContain('SO-0001');
    expect(html).toContain('FG-001'); // 父件物料编码（业务名），不裸出内部计划 ID
    expect(html).not.toContain('PL-PARENT');
    expect(html).toContain('2026-12-20');
    expect(html).toContain('毛需求 150');
    expect(html).toContain('独立需求合计 100');
    expect(html).toContain('上游展开合计 50');
    expect(html).toContain('来源合计与毛需求一致');
    // 不混装：独立需求列区域只放独立需求行、上游展开列区域只放上游行
    const upstreamSectionAt = html.indexOf('上游展开来源');
    expect(upstreamSectionAt).toBeGreaterThan(-1);
    const beforeUpstream = html.slice(0, upstreamSectionAt);
    const afterUpstream = html.slice(upstreamSectionAt);
    expect(beforeUpstream).toContain('SO-0001');
    expect(beforeUpstream).not.toContain('FG-001');
    expect(afterUpstream).toContain('FG-001');
    expect(afterUpstream).not.toContain('SO-0001');
  });

  it('空来源 / 无数据 → 两个分列各自如实空态，不伪造行', () => {
    const html = render({ gridSources: [], contributions: null });
    expect(html).toContain('暂无独立需求来源');
    expect(html).toContain('暂无上游展开来源');
    expect(html).toContain('该计划行没有独立需求来源记录。');
    expect(html).toContain('该计划行没有上游展开来源记录。');
    expect(html).not.toContain('SO-0001');
    expect(html).not.toContain('PL-PARENT');
    expect(html).not.toContain('FG-001');
  });

  it('只有一类来源 → 另一类仍如实空态（不把两类塞进同一张表）', () => {
    const onlyIndependent = render({
      gridSources: [GRID_SOURCES[0]!],
      contributions: { ...CONTRIBUTIONS, sources: [CONTRIBUTIONS.sources[0]!], upstreamContribution: 0, total: 100 },
    });
    expect(onlyIndependent).toContain('SO-0001');
    expect(onlyIndependent).toContain('暂无上游展开来源');
    expect(onlyIndependent).not.toContain('暂无独立需求来源');

    const onlyUpstream = render({
      gridSources: [GRID_SOURCES[1]!],
      contributions: { ...CONTRIBUTIONS, sources: [CONTRIBUTIONS.sources[1]!], independentDemand: 0, total: 50 },
    });
    expect(onlyUpstream).toContain('FG-001');
    expect(onlyUpstream).not.toContain('PL-PARENT');
    expect(onlyUpstream).toContain('暂无独立需求来源');
    expect(onlyUpstream).not.toContain('暂无上游展开来源');
  });

  it('contributions 不可用 → 显式说明按网格分列；不平衡 / 告警 / 未匹配路径如实展示', () => {
    const fallbackHtml = render({ gridSources: GRID_SOURCES, contributions: null, sourceUnavailable: true });
    expect(fallbackHtml).toContain('来源拆回明细暂不可用');
    expect(fallbackHtml).toContain('SO-0001');
    expect(fallbackHtml).toContain('上游计划行');
    expect(fallbackHtml).not.toContain('PL-PARENT');

    const warnHtml = render({
      gridSources: GRID_SOURCES,
      contributions: {
        ...CONTRIBUTIONS,
        balanced: false,
        residual: 10,
        warnings: ['合并后毛需求 160 与逐路径合计 150 不一致（差额 10）。'],
        unmatchedPaths: [{ pathId: 'PATH-X', parentPlanId: 'PL-PARENT', usage: 1, contribution: 7 }],
      },
    });
    expect(warnHtml).toContain('来源合计与毛需求不一致（差额 10）');
    expect(warnHtml).toContain('合并后毛需求 160 与逐路径合计 150 不一致（差额 10）。');
    expect(warnHtml).toContain('未匹配展开路径');
    expect(warnHtml).toContain('未匹配路径 #1');
    expect(warnHtml).not.toContain('PATH-X');
  });
});

describe('③ 源码机检与反向探针：MRP04 接线、两类分列、不发写请求', () => {
  function screenWiresSources(src: string): boolean {
    return (
      src.includes('getContributions') &&
      src.includes('<PlanSourceBreakdown') &&
      src.includes('gridSources={data.sources ?? []}') &&
      src.includes('contributions={contributions.data}') &&
      src.includes('demandDate={detailPlan?.demandDate ?? null}')
    );
  }
  function modelSplitsTypes(src: string): boolean {
    return (
      src.includes("row.sourceType === 'independent-demand'") &&
      src.includes("row.sourceType === 'upstream-explosion'") &&
      src.includes('const independent = sourceRows.filter') &&
      src.includes('const upstream = sourceRows.filter')
    );
  }
  function breakdownSplitColumns(src: string): boolean {
    return (
      src.includes('sections.independent.length === 0') &&
      src.includes('sections.upstream.length === 0') &&
      src.includes('sections.independent') &&
      src.includes('sections.upstream') &&
      src.includes('暂无独立需求来源') &&
      src.includes('暂无上游展开来源')
    );
  }

  it('MRP04Plans 接入 contributions + 需求网格 sources[] 并渲染 PlanSourceBreakdown', () => {
    expect(screenWiresSources(SCREEN_SRC)).toBe(true);
    expect(modelSplitsTypes(MODEL_SRC)).toBe(true);
    expect(breakdownSplitColumns(BREAKDOWN_SRC)).toBe(true);
    // 数据来自既有接口（不改运算内核 / 不发写请求）
    expect(SCREEN_SRC).toContain('plansApi.getContributions(detailPlan.planId)');
    expect(BREAKDOWN_SRC).not.toContain("method: 'POST'");
    expect(BREAKDOWN_SRC).not.toContain('plansApi.');
    expect(MODEL_SRC).not.toContain('plansApi.');
  });

  it('反向探针①：抹掉两类过滤（把独立需求过滤换成恒真）→ 模型分列机检判红', () => {
    const corrupted = MODEL_SRC.replace(
      "row.sourceType === 'independent-demand'",
      'true',
    );
    expect(corrupted).not.toBe(MODEL_SRC);
    expect(modelSplitsTypes(corrupted)).toBe(false);
  });

  it('反向探针②：把上游展开列改为渲染同一份 rows（混装）→ 分列机检判红', () => {
    const corrupted = BREAKDOWN_SRC.replace(
      'sections.upstream.length === 0',
      'sections.independent.length === 0',
    ).replace('toRows(sections.upstream)', 'toRows(sections.independent)');
    expect(corrupted).not.toBe(BREAKDOWN_SRC);
    expect(breakdownSplitColumns(corrupted)).toBe(false);
  });

  it('反向探针③：MRP04Plans 抹掉 PlanSourceBreakdown 接线 → 屏幕机检判红', () => {
    const corrupted = SCREEN_SRC.replace('<PlanSourceBreakdown', '<div data-missing-breakdown');
    expect(corrupted).not.toBe(SCREEN_SRC);
    expect(screenWiresSources(corrupted)).toBe(false);
  });
});
