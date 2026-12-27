/**
 * MRP-03 · 运算（参数 + 执行 + 阶段进度）
 *
 * 路由：`/runs`、`/runs/new`、`/runs/:runId`
 * 契约对象：运算任务（8.4.11）、阶段事件（8.4.12）、运算参数（本轮补表，5.6.1）
 * 依赖组件：stepper-form、number-input、select、switch、segmented-control、card、stat-card、badge、data-table、button、empty-state、skeleton
 *
 * 关键交互：
 *  ① 参数摘要只读展示（计划员只读、审批人可保存，6.3）
 *  ② 触发后播放八阶段进度，每阶段显示名称 / 状态 / 进度百分比 / 发生时间
 *  ③ 失败显示错误信息并可重试，重试产生新快照不覆盖原快照
 *  ④ 同一组织同一时刻只允许一个运算在跑
 *  ⑤ 运算中保存退出，任务继续执行
 *  ⑥ 详情页展示输入哈希与算法版本用于判断能否重放
 *
 * 注意：`bhmrp-screens/03-new-run` 的参数是滚动线口径（长短交期阈值 / 冻结期），
 * 本屏按 MRP 5.6.1 的参数集合实现，冻结期与长短交期阈值属滚动线，MRP 线删除。
 */
import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  businessErrorMessage,
  CardContent,
  CardHeader,
  DataState,
  DataTable,
  NumberInput,
  PageHeader,
  Select,
  StatCard,
  Switch,
  useResource,
  type DataColumn,
  type DataRow,
} from '@mrp/ui';
import { RUN_STAGES, type RunParameters, type RunStage, type RunTask, type StageEvent } from '@mrp/api-client';
import type { RunsApi } from '@mrp/api-client';
import { formatOrgDateTime, useOrgTimeZone } from './orgTimeZone';
import { WhatIfPanel } from './WhatIfPanel';
import { LOT_SIZING_RULE_OPTIONS, PLAN_LEVEL_OPTIONS, SUBSTITUTE_OPTIONS } from './whatIfModel';

/** 历史库里数值可能是字符串或空；屏上按数值显示，不猜 0（空就留空） */
function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}

const STAGE_STATUS_LABEL: Readonly<Record<string, string>> = {
  pending: '未开始',
  queued: '排队中',
  running: '进行中',
  completed: '已完成',
  succeeded: '已完成',
  failed: '失败',
};

function stageStatusLabel(status: string | undefined): string {
  if (!status) return '未开始';
  return STAGE_STATUS_LABEL[status] ?? '其他';
}

export const RUN_STAGE_LABEL: Readonly<Record<RunStage, string>> = {
  queued: '排队',
  snapshot: '取快照',
  offset: '冲销',
  explode: '展开',
  'net-requirement': '净需求',
  kitting: '齐套',
  completed: '完成',
  failed: '失败',
};

const STAGE_COLUMNS: DataColumn[] = [
  { key: 'stage', label: '阶段', type: 'title' },
  { key: 'status', label: '状态', type: 'tag' },
  { key: 'progress', label: '进度百分比', type: 'number' },
  { key: 'occurredAt', label: '发生时间', type: 'text' },
  /* doc 40 顺带①：本列取 `stage_event.detail`（迁移 0023）——期间批量回灌跑了几轮、
     是否收敛只有写在这里才看得见（doc 39 §7① 的盲点）。历史运算读回 null 显示「未记录」，
     不回填一句推断。数据列仍 5 个，未破「列表最多 6 个数据列」的屏规格。 */
  { key: 'detail', label: '执行明细', type: 'text' },
];

const RUN_COLUMNS: DataColumn[] = [
  { key: 'runId', label: '运算', type: 'title' },
  { key: 'snapshotNo', label: '快照号', type: 'number' },
  { key: 'snapshotDate', label: '快照日', type: 'text' },
  { key: 'stage', label: '阶段', type: 'tag' },
  { key: 'progress', label: '进度', type: 'number' },
  { key: 'startedAt', label: '开始时间', type: 'text' },
];

export interface MRP03RunsProps {
  readonly orgId: string;
  readonly runsApi: RunsApi;
  /** ① 计划员只读、审批人可保存 */
  readonly canSaveParameters: boolean;
  readonly selectedRunId?: string;
  readonly onSelectRun?: (runId: string) => void;
  /** 组织时区（IANA）；缺省取会话当前组织时区（PRD 7.7），不写死固定时区 */
  readonly timeZone?: string;
}

export function MRP03Runs({ orgId, runsApi, canSaveParameters, selectedRunId, onSelectRun, timeZone }: MRP03RunsProps) {
  const [actionError, setActionError] = useState<string | null>(null);
  const sessionTimeZone = useOrgTimeZone();
  const tz = timeZone ?? sessionTimeZone;

  const runs = useResource<readonly RunTask[]>(() => runsApi.list(orgId), [orgId, runsApi]);
  const params = useResource<RunParameters>(() => runsApi.getParameters(orgId), [orgId, runsApi]);
  const detail = useResource<RunTask | null>(
    () => (selectedRunId ? runsApi.get(selectedRunId) : Promise.resolve(null)),
    [selectedRunId, runsApi],
  );
  const stageEvents = useResource<readonly StageEvent[]>(
    () => (selectedRunId ? runsApi.listStageEvents(selectedRunId) : Promise.resolve([])),
    [selectedRunId, runsApi],
  );

  const runningExists = (runs.data ?? []).some(
    (run) => run.stage !== 'completed' && run.stage !== 'failed',
  );

  async function handleTrigger() {
    setActionError(null);
    if (!params.data) return;
    try {
      await runsApi.trigger(orgId, params.data);
      runs.reload();
    } catch (error) {
      setActionError(businessErrorMessage(error, '重新运算失败，请稍后重试；若持续失败请联系管理员。'));
    }
  }

  async function handleRetry(runId: string) {
    setActionError(null);
    try {
      // ③ 重试产生新快照，不覆盖原快照
      await runsApi.retry(runId);
      runs.reload();
      detail.reload();
    } catch (error) {
      setActionError(businessErrorMessage(error, '重试失败，请稍后重试；若持续失败请联系管理员。'));
    }
  }

  return (
    <div className="mrp-page">
      <PageHeader
        title="运算"
        subtitle="用当前参数重算全部需求"
        actions={
          <Button
            variant="primary"
            size="sm"
            onClick={handleTrigger}
            /* ④ 同一组织同一时刻只允许一个运算在跑 */
            disabled={runningExists || params.data === null}
          >
            {runningExists ? '已有运算在跑' : '重新运算'}
          </Button>
        }
      />
      <Card>
        <CardContent>
          <p style={{ margin: 0, lineHeight: 1.8 }}>
            <strong>流程边界</strong>：本部署按毛需求运算（BOM 直接展开，不扣库存/在途）——销售/预测录入 → 选方案运算 → 计划订单 → 投放生成采购申请与生产订单。
            净需求为企业版能力（库存/在途数据由接口对接客户现有系统）；采购执行 / 生产执行纵深不在本部署。
          </p>
        </CardContent>
      </Card>

      {actionError ? (
        <p role="alert" className="mrp-page__subtitle">
          {actionError}
        </p>
      ) : null}

      {/* ① 参数摘要 */}
      <Card>
        <CardHeader
          title="运算参数"
          description={
            canSaveParameters
              ? '当前可保存参数。'
              : '当前为只读摘要；如需调整参数，请联系审批人。'
          }
        />
        <CardContent>
          <DataState
            state={params}
            emptyTitle="暂无运算参数"
            emptyText="当前组织尚未配置运算参数。"
          >
            {(data) => (
              <div className="mrp-field-grid">
                {/*
                 * doc 50 · P1-3 顺手修掉的既有缺陷：这里原先绑 `data.horizon` / `data.planLevels`
                 * 两个**服务端根本不回传的字段名**，于是展望期与计划层级在屏上恒为空；
                 * 计划层级还是枚举（主生产计划 / 物料需求计划），用数值框本身就是错的。
                 * doc 52 · O7a 必须修 #1 补上根因：那两个名字来自 api-client 的陈旧契约，
                 * 契约已与 `RunParametersRecord`（`ports/repositories.ts:220-241`）对齐，
                 * 因此这里**直接读 `data.horizonWeeks` / `data.planLevel`**——
                 * 不留 `as unknown as` 强转、也不留 `?? data.horizon` 死分支：
                 * 强转会把「客户端契约与实盘字段名不一致」这整类缺陷从 tsc 眼皮底下关掉，
                 * 死分支则向下一个读者暗示「两个名字都可能」，与本仓「不许有第二份事实」的纪律相反。
                 */}
                <span className="mrp-field-grid__label">展望期</span>
                <span className="mrp-field-grid__value">
                  <NumberInput value={toNumber(data.horizonWeeks)} disabled={!canSaveParameters} aria-label="展望期" />
                </span>
                <span className="mrp-field-grid__label">计划层级</span>
                <span className="mrp-field-grid__value">
                  <Select aria-label="计划层级" value={data.planLevel} disabled={!canSaveParameters} options={PLAN_LEVEL_OPTIONS} />
                </span>
                <span className="mrp-field-grid__label">批量规则</span>
                <span className="mrp-field-grid__value">
                  <Select
                    aria-label="批量规则"
                    value={data.lotSizingRule}
                    disabled={!canSaveParameters}
                    options={LOT_SIZING_RULE_OPTIONS}
                  />
                </span>
                <span className="mrp-field-grid__label">替代料策略</span>
                <span className="mrp-field-grid__value">
                  <Select
                    aria-label="替代料策略"
                    value={data.substituteStrategy}
                    disabled={!canSaveParameters}
                    options={SUBSTITUTE_OPTIONS}
                  />
                </span>
                <span className="mrp-field-grid__label">损耗计入</span>
                <span className="mrp-field-grid__value">
                  <Switch checked={data.includeScrap} disabled={!canSaveParameters} aria-label="损耗计入" />
                </span>
                {/*
                  * 冲销窗口（PRD 7.1 · doc 33 A-4）：两维都是 0 时就是「只有同一个周桶能冲销」，
                  * 界面必须把这一步显出来，否则计划员看到假缺料无从判断是不是窗口没开。
                  */}
                <span className="mrp-field-grid__label">冲销窗口（向前，天）</span>
                <span className="mrp-field-grid__value">
                  <NumberInput
                    value={data.offsetBackwardDays ?? 0}
                    disabled={!canSaveParameters}
                    aria-label="冲销窗口向前天数"
                  />
                </span>
                <span className="mrp-field-grid__label">冲销窗口（向后，天）</span>
                <span className="mrp-field-grid__value">
                  <NumberInput
                    value={data.offsetForwardDays ?? 0}
                    disabled={!canSaveParameters}
                    aria-label="冲销窗口向后天数"
                  />
                </span>
                {/*
                  * 报告 33 · A-2（PRD 7.4 第五条 / 5.6.1）：期间批量基准。
                  * 默认「关闭」= 未配置即跳过，凑整仍是整期一笔；这里必须让用户看见当前是哪一档，
                  * 否则「同一物料每周期各凑一次起订量」的数量变化无从解释。
                  */}
                <span className="mrp-field-grid__label">期间批量基准</span>
                <span className="mrp-field-grid__value">
                  <Select
                    aria-label="期间批量基准"
                    value={data.periodLotBasis ?? 'off'}
                    disabled={!canSaveParameters}
                    options={[
                      { value: 'off', label: '关闭（整期一笔）' },
                      { value: 'day', label: '按日合并' },
                      { value: 'week', label: '按周合并（复用周桶口径）' },
                      { value: 'month', label: '按月合并' },
                    ]}
                  />
                </span>
                <span className="mrp-field-grid__label">工作日历</span>
                <span className="mrp-field-grid__value">{data.calendarId}</span>
                <span className="mrp-field-grid__label">参数版本</span>
                <span className="mrp-field-grid__value">{data.parameterVersion}</span>
              </div>
            )}
          </DataState>
        </CardContent>
      </Card>

      {/*
       * doc 50 · P1-3（A-6 界面接线）：试算面板挂在参数卡之后——它改的就是这组参数，
       * 放在同一屏才看得见「改了会怎样」。基线取已完成运算（试算必须有基线）。
       */}
      <WhatIfPanel
        runsApi={runsApi}
        parameters={params.data ?? null}
        baseRuns={(runs.data ?? []).filter((run) => run.stage === 'completed')}
        disabledReason={
          (runs.data ?? []).some((run) => run.stage === 'completed')
            ? null
            : '还没有已完成的运算，试算需要一个基线运算做对比——请先跑一次真实运算。'
        }
      />

      {/* 运算列表 */}
      <Card>
        <CardHeader title="运算任务" description="运算期间可离开页面，任务继续执行。" />
        <CardContent>
          <DataState
            state={runs}
            hasData={(data) => data.length > 0}
            emptyTitle="暂无运算任务"
            emptyText="当前组织还没有运算任务，可配置参数后发起一次运算。"
          >
            {(data) => (
              <DataTable editable={false}
                title="运算任务"
                columns={RUN_COLUMNS}
                rows={data.map(
                  (run): DataRow => ({
                    id: run.runId,
                    runId: run.snapshotDate ? `${run.snapshotDate} 运算` : '运算任务',
                    snapshotNo: run.snapshotNo ? (run.snapshotDate ? `快照 ${run.snapshotDate}` : '历史快照') : '—',
                    snapshotDate: run.snapshotDate,
                    stage: RUN_STAGE_LABEL[run.stage],
                    progress: run.progress,
                    startedAt: formatOrgDateTime(run.startedAt, tz),
                  }),
                )}
                onSelectionChange={(ids) => {
                  const first = ids[0];
                  if (first && onSelectRun) onSelectRun(first);
                }}
              />
            )}
          </DataState>
        </CardContent>
      </Card>

      {/* 运算详情 + ⑥ 输入哈希与算法版本 */}
      {selectedRunId ? (
        <Card>
          <CardHeader title="运算详情" description="查看本次运算使用的快照、算法版本与输入信息。" />
          <CardContent>
            <DataState state={detail} emptyTitle="暂无运算详情" emptyText="请选择一条运算任务查看详情。">
              {(run) =>
                run ? (
                  <div style={{ display: 'grid', gap: 10 }}>
                    <div className="mrp-stat-row">
                      <StatCard label="快照号" value={run.snapshotNo ? (run.snapshotDate ? `快照 ${run.snapshotDate}` : '历史快照') : '—'} />
                      <StatCard label="快照日" value={run.snapshotDate} />
                      <StatCard label="算法版本" value={run.algorithmVersion} />
                      <StatCard label="参数版本" value={run.parameterVersion} />
                    </div>
                    <div className="mrp-field-grid">
                      <span className="mrp-field-grid__label">输入摘要</span>
                      <span className="mrp-field-grid__value">{run.inputHash ? '已记录（用于重放校验）' : '—'}</span>
                      <span className="mrp-field-grid__label">输入含示例数据</span>
                      <span className="mrp-field-grid__value">
                        {run.inputContainsSampleData ? <Badge tone="warning">是</Badge> : '否'}
                      </span>
                      <span className="mrp-field-grid__label">当前阶段</span>
                      <span className="mrp-field-grid__value">
                        <Badge tone={run.stage === 'failed' ? 'danger' : run.stage === 'completed' ? 'success' : 'info'}>
                          {RUN_STAGE_LABEL[run.stage]}
                        </Badge>
                      </span>
                    </div>
                    {/* ③ 失败显示错误信息并可重试 */}
                    {run.stage === 'failed' ? (
                      <div style={{ display: 'grid', gap: 8 }}>
                        <p role="alert" className="mrp-page__subtitle">
                          {run.errorMessage ?? '运算失败，未提供错误信息。'}
                        </p>
                        <Button variant="secondary" size="sm" onClick={() => handleRetry(run.runId)}>
                          重试（生成新快照）
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <p className="mrp-page__subtitle">未选择运算。</p>
                )
              }
            </DataState>
          </CardContent>
        </Card>
      ) : null}

      {/* ② 八阶段进度 */}
      {selectedRunId ? (
        <Card>
          <CardHeader title="阶段进度" description="查看各阶段的名称、状态、进度与发生时间。" />
          <CardContent>
            <DataState
              state={stageEvents}
              hasData={(data) => data.length > 0}
              emptyTitle="暂无阶段事件"
              emptyText="该运算还没有阶段进度记录。"
            >
              {(data) => (
                <DataTable editable={false}
                  title="阶段进度"
                  columns={STAGE_COLUMNS}
                  rows={RUN_STAGES.map((stage): DataRow => {
                    const event = data.find((item) => item.stage === stage);
                    return {
                      id: stage,
                      stage: RUN_STAGE_LABEL[stage],
                      status: stageStatusLabel(event?.status),
                      progress: event?.progress ?? 0,
                      occurredAt: formatOrgDateTime(event?.occurredAt ?? null, tz),
                      detail: event?.detail ?? (event ? '未记录' : '—'),
                    };
                  })}
                />
              )}
            </DataState>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
