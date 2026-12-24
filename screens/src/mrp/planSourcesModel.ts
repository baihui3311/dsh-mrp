/**
 * 计划来源明细纯模型（item 9 · docs/25 第 4 项 / PRD 10.3 ④ 屏侧分列）。
 *
 * 数据只来自**现有接口**（不改接口字段、不改运算内核与既有数值）：
 *  - `GET /api/v1/plans/{planId}/contributions`（多路径拆回 `sources[]`，含 sourceType / 来源单据号 /
 *    父计划行 / 父件物料 / 用量 / 贡献量 / 路径）；
 *  - `GET /api/v1/plans/{planId}/requirement-grid` 的 `sources[]`（含 sourceType / sourceDocNo /
 *    parentPlanId / grossQty / date）。
 *
 * 本模块只做「两类分列、字段对齐、空数据如实空态」的纯整理：
 *  - `independent` 只放 `independent-demand`；`upstream` 只放 `upstream-explosion`，**绝不混装**；
 *  - 贡献量口径使用来源行自己的 `contribution` / `grossQty`（上游展开不是父件建议量反推）；
 *  - contributions 缺省（接口不可用 / 旧夹具）时回退需求网格 `sources[]`，仍分两类；
 *  - 两边都没有来源时返回两个空数组（界面据此渲染空态，不伪造行）。
 */
import type {
  PlanContributions,
  PlanSourceType,
  RequirementGridSource,
} from '@mrp/api-client';

export const PLAN_SOURCE_TYPE_LABEL: Readonly<Record<PlanSourceType, string>> = {
  'independent-demand': '独立需求',
  'upstream-explosion': '上游展开',
};

/** 屏侧统一来源行（两类共用字段形状，供各自表格分别渲染） */
export interface PlanSourceRow {
  readonly key: string;
  readonly sourceType: PlanSourceType;
  readonly sourceDocNo: string | null;
  readonly parentPlanId: string | null;
  readonly parentMaterialCode: string | null;
  readonly usage: number | null;
  readonly contribution: number;
  readonly date: string | null;
  readonly pathId: string | null;
}

export interface PlanSourceSections {
  readonly independent: readonly PlanSourceRow[];
  readonly upstream: readonly PlanSourceRow[];
  readonly mergedGrossRequirement: number;
  readonly independentDemand: number;
  readonly upstreamContribution: number;
  readonly total: number;
  /** 仅 contributions 提供平衡核对；回退网格时无毛需求基准 → null（不伪造「平衡」） */
  readonly balanced: boolean | null;
  readonly residual: number | null;
  readonly unmatchedPaths: readonly PlanContributions['unmatchedPaths'][number][];
  readonly warnings: readonly string[];
}

export interface PlanSourceSectionsInput {
  readonly gridSources?: readonly RequirementGridSource[] | null;
  readonly contributions?: PlanContributions | null;
  readonly demandDate?: string | null;
}

const EPSILON = 1e-6;

function sameAmount(a: number, b: number): boolean {
  return Math.abs(a - b) < EPSILON;
}

/**
 * 把现有两份来源数据整理成「独立需求 / 上游展开」两类分列清单。
 * contributions 有来源行时以其为主（信息更全），否则回退网格 sources[]；
 * 日期优先按「类型 + 单据号 + 父计划行 + 贡献量」匹配网格来源，匹配不到再用网格首个日期 / 计划需求日。
 */
export function buildPlanSourceSections(input: PlanSourceSectionsInput): PlanSourceSections {
  const grid = input.gridSources ?? [];
  const contributions = input.contributions ?? null;
  const fallbackDate = grid[0]?.date ?? input.demandDate ?? null;

  const dateFor = (
    sourceType: PlanSourceType,
    sourceDocNo: string | null,
    parentPlanId: string | null,
    contribution: number,
  ): string | null => {
    const exact = grid.find(
      (g) =>
        g.sourceType === sourceType &&
        g.sourceDocNo === sourceDocNo &&
        g.parentPlanId === parentPlanId &&
        sameAmount(g.grossQty, contribution),
    );
    if (exact) return exact.date;
    const sameType = grid.find((g) => g.sourceType === sourceType);
    return sameType?.date ?? fallbackDate;
  };

  const sourceRows: PlanSourceRow[] =
    contributions !== null && contributions.sources.length > 0
      ? contributions.sources.map((source, index) => ({
          key: `${source.sourceType}:${source.sourceId}:${String(index)}`,
          sourceType: source.sourceType,
          sourceDocNo: source.sourceDocNo,
          parentPlanId: source.parentPlanId,
          parentMaterialCode: source.parentMaterialCode,
          usage: source.usage,
          contribution: source.contribution,
          date: dateFor(source.sourceType, source.sourceDocNo, source.parentPlanId, source.contribution),
          pathId: source.pathId,
        }))
      : grid.map((source, index) => ({
          key: `${source.sourceType}:grid:${String(index)}`,
          sourceType: source.sourceType,
          sourceDocNo: source.sourceDocNo,
          parentPlanId: source.parentPlanId,
          parentMaterialCode: null,
          usage: null,
          contribution: source.grossQty,
          date: source.date ?? fallbackDate,
          pathId: null,
        }));

  const independent = sourceRows.filter((row) => row.sourceType === 'independent-demand');
  const upstream = sourceRows.filter((row) => row.sourceType === 'upstream-explosion');

  const independentFromGrid = independent.reduce((sum, row) => sum + row.contribution, 0);
  const upstreamFromGrid = upstream.reduce((sum, row) => sum + row.contribution, 0);
  const independentDemand = contributions ? contributions.independentDemand : independentFromGrid;
  const upstreamContribution = contributions ? contributions.upstreamContribution : upstreamFromGrid;
  const total = contributions ? contributions.total : independentFromGrid + upstreamFromGrid;
  const mergedGrossRequirement = contributions ? contributions.mergedGrossRequirement : total;

  return {
    independent,
    upstream,
    mergedGrossRequirement,
    independentDemand,
    upstreamContribution,
    total,
    balanced: contributions ? contributions.balanced : null,
    residual: contributions ? contributions.residual : null,
    unmatchedPaths: contributions ? contributions.unmatchedPaths : [],
    warnings: contributions ? contributions.warnings : [],
  };
}
