/**
 * MRP-02 · 初始化引导（两段式）
 *
 * 路由：`/setup`（阶段一数据就绪 + 阶段二首次运算）
 * 契约对象：引导进度（8.4.18）、引导任务（8.4.19）、清除记录（8.4.20）
 * 依赖组件：stepper-form、card、data-table、badge、button、empty-state、dialog、dropzone、segmented-control、skeleton
 *
 * 关键交互：
 *  ① 定位规则落在「第一个未完成且前置已完成」的步骤（5.1.1）
 *  ③ 回退上游 → 下游降为「需复核」且数据保留
 *  ④ 阻断项未清零不允许进入下一步
 *  ⑤ 示例数据载入在后台执行、不阻塞引导；任务状态按组织轮询，单次轮询间隔不小于 2 秒
 *  ⑥ 示例数据未清除时顶部常驻示例标记与清除入口
 *  ⑦ 清除前出预览，预览条数与实际删除条数一致
 *  ⑧ 引导版本不一致时提示「引导已更新」并按新定义重走未完成步
 *  ⑨ 步骤定义支持「产品线」维度（RS-03）
 */
import { useEffect, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  DataState,
  DataTable,
  Dialog,
  PageHeader,
  SegmentedControl,
  StepperForm,
  businessErrorMessage,
  reasonCodeLabel,
  useResource,
  type DataColumn,
  type DataRow,
  type Step,
} from '@mrp/ui';
import { EmptyState } from '@mrp/ui';
import { Dropzone } from '@mrp/ui';
import { SETUP_POLL_MIN_INTERVAL_MS, type SetupProgress, type SetupTask } from '@mrp/api-client';
import { SETUP_STEP_STATUS_LABEL, type PurgePreview, type SetupApi, type SetupStepDefinition } from '@mrp/api-client';

export interface MRP02SetupProps {
  readonly orgId: string;
  readonly setupApi: SetupApi;
  /** ⑧ 客户端已知的引导版本；与进度里的版本不一致时提示「引导已更新」 */
  readonly expectedSetupVersion?: string;
  readonly onCompleted?: () => void;
}

type PhaseKey = 'phase-1' | 'phase-2';

const TASK_COLUMNS: DataColumn[] = [
  { key: 'taskType', label: '任务类型', type: 'title' },
  { key: 'relatedStep', label: '关联步骤', type: 'text' },
  { key: 'status', label: '状态', type: 'tag' },
  { key: 'progress', label: '进度', type: 'number' },
  { key: 'doneCount', label: '已完成条数', type: 'number' },
  { key: 'errorCode', label: '异常原因', type: 'text' },
];

const TASK_TYPE_LABEL: Readonly<Record<string, string>> = {
  'sample-data-load': '示例数据载入',
  'erp-sync': 'ERP 同步',
  run: '运算',
};

const TASK_STATUS_LABEL: Readonly<Record<string, string>> = {
  queued: '排队中',
  running: '进行中',
  succeeded: '已完成',
  failed: '失败',
};

const PURGE_TABLE_LABEL: Readonly<Record<string, string>> = {
  demand_pool_component: '需求池冲销明细',
  explosion_path: '展开路径',
  kitting_result: '齐套结果',
  plan_source: '计划来源',
  ai_suggestion_evidence: 'AI 建议证据',
  ai_suggestion: 'AI 建议',
  issue: '问题诊断',
  offset_detail: '冲销明细',
  plan_order: '计划订单',
  stage_event: '阶段进度',
  inventory_snapshot_line: '库存快照明细',
  snapshot_header: '快照头',
  run_task: '运算任务',
  forecast_line: '预测行',
  sales_order_line: '销售订单行',
  forecast_batch: '预测批次',
  bom_line: 'BOM 行',
  bom_version: 'BOM 版本',
  supply_batch: '供应批次',
  in_transit_ledger: '在途记录',
  wip_ledger: '在制记录',
  calendar_exception: '日历例外',
  work_calendar: '工作日历',
  material: '物料档案',
  supplier: '供应商',
  customer: '客户',
};

function taskTypeLabel(value: string): string {
  return TASK_TYPE_LABEL[value] ?? '其他任务';
}

function taskStatusLabel(value: string): string {
  return TASK_STATUS_LABEL[value] ?? '其他';
}

export function MRP02Setup({ orgId, setupApi, expectedSetupVersion, onCompleted }: MRP02SetupProps) {
  const [phase, setPhase] = useState<PhaseKey>('phase-1');
  const [purgePreview, setPurgePreview] = useState<PurgePreview | null>(null);
  const [purgeOpen, setPurgeOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const progress = useResource<SetupProgress>(() => setupApi.getProgress(orgId), [orgId, setupApi]);
  const steps = useResource<readonly SetupStepDefinition[]>(() => setupApi.listSteps(orgId), [orgId, setupApi]);
  const tasks = useResource<readonly SetupTask[]>(() => setupApi.listTasks(orgId), [orgId, setupApi]);

  // ⑤ 任务状态按组织轮询，单次轮询间隔不小于 2 秒（09 章）
  const hasRunningTask = (tasks.data ?? []).some((task) => task.status === 'running' || task.status === 'queued');
  useEffect(() => {
    if (!hasRunningTask) return;
    const timer = window.setInterval(() => tasks.reload(), SETUP_POLL_MIN_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasRunningTask, tasks]);

  const versionMismatch =
    expectedSetupVersion !== undefined &&
    progress.data !== null &&
    progress.data.setupVersion !== expectedSetupVersion;

  async function handleLoadSample() {
    setActionError(null);
    try {
      await setupApi.loadSampleData(orgId);
      tasks.reload();
    } catch (error) {
      setActionError(businessErrorMessage(error, '载入示例数据失败，请稍后重试。'));
    }
  }

  async function handleOpenPurge() {
    setActionError(null);
    try {
      // ⑦ 清除前出预览
      setPurgePreview(await setupApi.previewPurge(orgId));
      setPurgeOpen(true);
    } catch (error) {
      setActionError(businessErrorMessage(error, '无法获取清除预览，请稍后重试。'));
    }
  }

  async function handleConfirmPurge() {
    setActionError(null);
    try {
      const record = await setupApi.purgeSampleData(orgId);
      // ⑦ 预览条数与实际删除条数必须一致
      if (purgePreview && record.deletedCount !== purgePreview.previewCount) {
        setActionError(`清除条数与预览不一致：预览 ${purgePreview.previewCount} 条，实际删除 ${record.deletedCount} 条。`);
      }
      setPurgeOpen(false);
      progress.reload();
    } catch (error) {
      setActionError(businessErrorMessage(error, '清除示例数据失败，请稍后重试。'));
    }
  }

  /** 预览回传的拒绝标记（缺字段按「未拒绝」处理，由服务端 409 兜底，不在屏侧自己数行） */
  const purgeBlocked = purgePreview?.blocked === true;

  const phaseSteps = (steps.data ?? []).filter((step) => step.phase === phase);

  const wizardSteps: Step<Record<string, unknown>>[] = phaseSteps.map((step) => ({
    id: step.stepId,
    title: step.title,
    description: step.description,
    render: () => (
      <div style={{ display: 'grid', gap: 10 }}>
        <div className="mrp-field-grid">
          <span className="mrp-field-grid__label">完成判据</span>
          <span className="mrp-field-grid__value">{step.completionCriteria}</span>
          <span className="mrp-field-grid__label">适用产品</span>
          <span className="mrp-field-grid__value">
            {step.productLine === 'both' ? '通用' : step.productLine === 'mrp' ? 'MRP' : '滚动计划'}
          </span>
          <span className="mrp-field-grid__label">前置步骤</span>
          <span className="mrp-field-grid__value">
            {step.prerequisites.length > 0 ? step.prerequisites.join('、') : '无'}
          </span>
        </div>
        {/* ④ 阻断项未清零不允许进入下一步 */}
        {step.blockingItems.length > 0 ? (
          <Card>
            <CardHeader title="阻断项" />
            <CardContent>
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                {step.blockingItems.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </CardContent>
          </Card>
        ) : (
          <Badge tone="success">无阻断项</Badge>
        )}
        {/* 步骤三：主数据文件导入入口（阶段一） */}
        {step.stepId.includes('masterdata') ? (
          <Dropzone
            accept={['.csv', '.xlsx']}
            hint="拖拽主数据文件到此处，或点击选择文件"
            onUpload={async () => {
              /* 上传由服务端处理；本轮仅提供入口 */
            }}
          />
        ) : null}
      </div>
    ),
  }));

  return (
    <div className="mrp-page">
      <PageHeader
        title="初始化引导"
        subtitle="阶段一：数据就绪；阶段二：首次运算。"
        actions={
          <SegmentedControl<PhaseKey>
            options={[
              { value: 'phase-1', label: '阶段一 · 数据就绪' },
              { value: 'phase-2', label: '阶段二 · 首次运算' },
            ]}
            value={phase}
            onChange={setPhase}
            aria-label="引导阶段"
          />
        }
      />

      {/* ⑧ 引导版本不一致 */}
      {versionMismatch ? (
        <Card>
          <CardContent>
            <Badge tone="warning">引导已更新</Badge>
            <span style={{ marginLeft: 8 }}>
              引导定义已更新（当前 {progress.data?.setupVersion}，期望 {expectedSetupVersion}），未完成的步骤将按新定义重走。
            </span>
          </CardContent>
        </Card>
      ) : null}

      {actionError ? (
        <p role="alert" className="mrp-page__subtitle">
          {actionError}
        </p>
      ) : null}

      {/* 引导进度 */}
      <Card>
        <CardHeader title="引导进度" />
        <CardContent>
          <DataState
            state={progress}
            emptyTitle="暂无引导进度"
            emptyText="当前组织还没有引导进度。"
          >
            {(data) => (
              <div className="mrp-field-grid">
                <span className="mrp-field-grid__label">当前组织</span>
                <span className="mrp-field-grid__value">当前会话组织</span>
                <span className="mrp-field-grid__label">引导版本</span>
                <span className="mrp-field-grid__value">{data.setupVersion}</span>
                <span className="mrp-field-grid__label">阶段</span>
                <span className="mrp-field-grid__value">
                  {data.phase === 'phase-1' ? '阶段一 · 数据就绪' : '阶段二 · 首次运算'}
                </span>
                <span className="mrp-field-grid__label">当前步骤</span>
                <span className="mrp-field-grid__value">
                  {(steps.data ?? []).find((step) => step.stepId === data.currentStep)?.title ?? '当前步骤'}
                </span>
                <span className="mrp-field-grid__label">步骤状态</span>
                <span className="mrp-field-grid__value">
                  <Badge tone={data.stepStatus === 'failed' ? 'danger' : data.stepStatus === 'needs-review' ? 'warning' : 'info'}>
                    {SETUP_STEP_STATUS_LABEL[data.stepStatus]}
                  </Badge>
                </span>
                <span className="mrp-field-grid__label">完成判据摘要</span>
                <span className="mrp-field-grid__value">{data.completionCriteria}</span>
                <span className="mrp-field-grid__label">示例数据</span>
                <span className="mrp-field-grid__value">{data.sampleDataLoaded ? '已载入' : '未载入'}</span>
              </div>
            )}
          </DataState>
        </CardContent>
      </Card>

      {/* ⑤⑥ 示例数据 */}
      <Card>
        <CardHeader
          title="示例数据"
          action={
            <div style={{ display: 'flex', gap: 10 }}>
              <Button variant="secondary" size="sm" onClick={handleLoadSample}>
                后台载入示例数据
              </Button>
              <Button variant="ghost" size="sm" onClick={handleOpenPurge}>
                清除示例数据
              </Button>
            </div>
          }
        />
        <CardContent>
          <p className="mrp-page__subtitle">
            载入在后台执行，不阻塞引导。示例数据未清除时，顶栏会显示「含示例数据」标记，可在其中清除。
          </p>
        </CardContent>
      </Card>

      {/* 引导任务 */}
      <Card>
        <CardHeader title="引导任务" description="任务状态会自动刷新。" />
        <CardContent>
          <DataState
            state={tasks}
            hasData={(data) => data.length > 0}
            emptyTitle="暂无引导任务"
            emptyText="当前还没有引导任务。"
          >
            {(data) => (
              <DataTable editable={false}
                title="引导任务"
                columns={TASK_COLUMNS}
                rows={data.map(
                  (task): DataRow => ({
                    id: task.taskId,
                    taskType: taskTypeLabel(task.taskType),
                    relatedStep:
                      (steps.data ?? []).find((step) => step.stepId === task.relatedStep)?.title ?? '—',
                    status: taskStatusLabel(task.status),
                    progress: task.progress,
                    doneCount: task.doneCount,
                    errorCode: task.errorCode ? reasonCodeLabel(task.errorCode) : '—',
                  }),
                )}
              />
            )}
          </DataState>
        </CardContent>
      </Card>

      {/* 引导步骤向导 */}
      <Card>
        <CardHeader title="引导步骤" description="定位规则：第一个未完成且前置已完成的步骤。" />
        <CardContent>
          <DataState
            state={steps}
            hasData={(data) => data.length > 0}
            emptyTitle="暂无步骤定义"
            emptyText="当前还没有步骤定义。"
          >
            {() =>
              wizardSteps.length > 0 ? (
                <StepperForm<Record<string, unknown>>
                  steps={wizardSteps}
                  initialValues={{}}
                  submitLabel="完成引导"
                  onComplete={() => onCompleted?.()}
                />
              ) : (
                <EmptyState title="本阶段暂无步骤" text="当前阶段没有需要执行的步骤。" />
              )
            }
          </DataState>
        </CardContent>
      </Card>

      {/* ⑦ 清除预览（doc 46 · O6a：含真实数据的示例记录会在这里就被拒掉） */}
      <Dialog
        open={purgeOpen}
        onOpenChange={setPurgeOpen}
        title="清除示例数据"
        description="清除前请确认预览条数。预览条数与实际删除条数必须一致。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPurgeOpen(false)}>
              取消
            </Button>
            {/*
             * doc 46 · O6a：示例记录底下有真实数据时，确认按钮不可点并说明原因。
             * 这是**数据状态**的阻断（不是角色无权限、也不是版本缺能力），
             * 所以按既有分法用「不可点 + 页内原因」表达，而不是把按钮藏掉。
             * 原因句直接透传服务端 `blockReason`（措辞只在领域层有一份，屏侧不再补一句近似话）。
             */}
            <Button variant="destructive" disabled={purgeBlocked} onClick={handleConfirmPurge}>
              {purgeBlocked ? '不可清除' : '确认清除'}
            </Button>
          </>
        }
      >
        {purgePreview ? (
          <div className="mrp-field-grid">
            {purgeBlocked ? (
              <p role="alert" className="mrp-readonly-hint">
                {purgePreview.blockReason}
              </p>
            ) : null}
            <span className="mrp-field-grid__label">预览条数</span>
            <span className="mrp-field-grid__value">{purgePreview.previewCount}</span>
            {purgePreview.tables.map((row) => (
              <div key={row.table} style={{ display: 'contents' }}>
                <span className="mrp-field-grid__label">{PURGE_TABLE_LABEL[row.table] ?? '其他数据'}</span>
                <span className="mrp-field-grid__value">{row.count}</span>
              </div>
            ))}
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}
