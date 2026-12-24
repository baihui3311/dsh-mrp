/**
 * 计划来源明细（两类分列）—— item 9 · docs/25 第 4 项 / PRD 10.3 ④ 屏侧落地。
 *
 * 纯展示组件（无 hook，可 SSR / 元素树直测）：
 *  - 「独立需求」与「上游展开」两张表**分列**，各自带 来源单据号 / 父计划行 / 贡献量 / 日期，
 *    两类不混装（各自只渲染自己 sourceType 的行）；
 *  - 空来源 / 无数据如实空态（每个分列各有空态，不伪造行）；
 *  - 只读展示，不发任何写请求；权限 / 只读错误由外层 DataState → LicenseErrorState 统一口径；
 *  - 数据取现有接口：需求网格 `sources[]` 与 `/api/v1/plans/{planId}/contributions`。
 */
import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  DataTable,
  EmptyState,
  type DataColumn,
  type DataRow,
} from '@mrp/ui';
import type { PlanContributions, RequirementGridSource } from '@mrp/api-client';
import { buildPlanSourceSections, type PlanSourceRow } from './planSourcesModel';

/** 两类分列共用列定义（字段逐列对齐：来源单据号 / 父计划行 / 贡献量 / 日期） */
export const PLAN_SOURCE_COLUMNS: readonly DataColumn[] = [
  { key: 'sourceDocNo', label: '来源单据号', type: 'title' },
  { key: 'parentPlanId', label: '父计划行', type: 'text' },
  { key: 'contribution', label: '贡献量', type: 'number' },
  { key: 'date', label: '日期', type: 'text' },
];

const UNMATCHED_PATH_COLUMNS: readonly DataColumn[] = [
  { key: 'pathId', label: '路径', type: 'title' },
  { key: 'parentPlanId', label: '父计划行', type: 'text' },
  { key: 'usage', label: '用量', type: 'number' },
  { key: 'contribution', label: '贡献量', type: 'number' },
];

export interface PlanSourceBreakdownProps {
  readonly gridSources?: readonly RequirementGridSource[] | null;
  readonly contributions?: PlanContributions | null;
  readonly demandDate?: string | null;
  /** contributions 接口不可用（旧接口 / 错误）时显式说明「当前按需求网格来源分列」，不假装数据齐全 */
  readonly sourceUnavailable?: boolean;
}

function toRows(rows: readonly PlanSourceRow[]): DataRow[] {
  return rows.map((row) => ({
    id: row.key,
    sourceDocNo: row.sourceDocNo ?? '—',
    parentPlanId: row.parentMaterialCode ?? (row.parentPlanId ? '上游计划行' : '—'),
    contribution: row.contribution,
    date: row.date ?? '—',
  }));
}

export function PlanSourceBreakdown({
  gridSources,
  contributions,
  demandDate,
  sourceUnavailable = false,
}: PlanSourceBreakdownProps) {
  const sections = buildPlanSourceSections({ gridSources, contributions, demandDate });
  return (
    <section className="mrp-plan-sources" aria-label="计划来源明细（独立需求与上游展开分列）">
      <div className="mrp-plan-sources__summary" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <strong>计划来源明细</strong>
        <Badge tone="neutral">毛需求 {sections.mergedGrossRequirement}</Badge>
        <Badge tone="info">独立需求合计 {sections.independentDemand}</Badge>
        <Badge tone="info">上游展开合计 {sections.upstreamContribution}</Badge>
        {sections.balanced === true ? <Badge tone="success">来源合计与毛需求一致</Badge> : null}
        {sections.balanced === false ? (
          <Badge tone="danger">来源合计与毛需求不一致（差额 {sections.residual ?? 0}）</Badge>
        ) : null}
      </div>
      {sourceUnavailable ? (
        <p role="note" className="mrp-readonly-hint">
          来源拆回明细暂不可用，当前按需求网格来源分列展示（独立需求 / 上游展开仍不混装）。
        </p>
      ) : null}
      {sections.warnings.length > 0 ? (
        <ul role="alert" className="mrp-plan-sources__warnings" style={{ margin: 0, paddingLeft: 18 }}>
          {sections.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}
      <div
        className="mrp-plan-sources__split"
        style={{ display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))' }}
      >
        <Card>
          <CardHeader
            title="独立需求"
            description="独立需求来源；按来源单据、父计划行、贡献量与日期列示。"
          />
          <CardContent>
            {sections.independent.length === 0 ? (
              <EmptyState
                title="暂无独立需求来源"
                text="该计划行没有独立需求来源记录。"
              />
            ) : (
              <DataTable editable={false}
                title="独立需求来源"
                columns={PLAN_SOURCE_COLUMNS as DataColumn[]}
                rows={toRows(sections.independent)}
              />
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader
            title="上游展开"
            description="上游展开来源；按来源单据、父计划行、贡献量与日期列示。"
          />
          <CardContent>
            {sections.upstream.length === 0 ? (
              <EmptyState
                title="暂无上游展开来源"
                text="该计划行没有上游展开来源记录。"
              />
            ) : (
              <DataTable editable={false}
                title="上游展开来源"
                columns={PLAN_SOURCE_COLUMNS as DataColumn[]}
                rows={toRows(sections.upstream)}
              />
            )}
          </CardContent>
        </Card>
      </div>
      {sections.unmatchedPaths.length > 0 ? (
        <Card>
          <CardHeader
            title="未匹配展开路径"
            description="展开路径配不到来源行时如实列出。"
          />
          <CardContent>
            <DataTable editable={false}
              title="未匹配展开路径"
              columns={UNMATCHED_PATH_COLUMNS as DataColumn[]}
              rows={sections.unmatchedPaths.map((path, index): DataRow => ({
                id: `${path.pathId}:${String(index)}`,
                pathId: `未匹配路径 #${String(index + 1)}`,
                parentPlanId: path.parentPlanId ? '上游计划行' : '—',
                usage: path.usage,
                contribution: path.contribution,
              }))}
            />
          </CardContent>
        </Card>
      ) : null}
    </section>
  );
}
