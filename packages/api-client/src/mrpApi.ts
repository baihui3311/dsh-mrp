/**
 * MRP 线业务端点签名 —— 路径与字段来自 `10` 章 §3（MRP-02/03/04 契约对象）。
 * 服务端路由与表**已建**（`packages/server/src/routes/`、`packages/data/src/migrations/`）。
 * 少数端点是**诚实空态桩**（AI 建议 / MCP 调用日志 / 开放接口 / 同步回写：对应的表属 P2/P3，
 * 桩里带 `notImplementedReason`，界面据此渲染空态而不是假数据）—— 见 `routes/index.ts`。
 * （docs/92 · 决策 20：原头注写「服务端与表在工程骨架阶段建立」，属过时陈述。）
 */

import type { ApiClient } from './client';
import type {
  RunExceptions,
  ErpOutboundRecord,
  ExplosionPath,
  KittingResult,
  PlanActionResult,
  PlanContributions,
  PlanLockResult,
  PlanDischarge,
  PlanIssue,
  PlanOrder,
  PlanSource,
  PlanTabKey,
  PurgeRecord,
  RequirementGrid,
  RunParameters,
  RunParametersInput,
  RunTask,
  SetupProgress,
  SetupStepStatus,
  SetupTask,
  StageEvent,
  SupplyBatchTrace,
  PlanAvailability,
  WhatIfInput,
  WhatIfResult,
  PlanAllocationSources,
} from './mrp';

/* ───────────── MRP-02 · 引导 ───────────── */

export interface SetupStepDefinition {
  stepId: string;
  title: string;
  description: string;
  phase: 'phase-1' | 'phase-2';
  /** RS-03：阶段一 7 步两条线共用，阶段二按产品线分叉 */
  productLine: 'mrp' | 'rolling' | 'both';
  /** 前置步骤；全部完成才允许进入本步 */
  prerequisites: readonly string[];
  /** 阻断项未清零不允许进入下一步 */
  blockingItems: readonly string[];
  completionCriteria: string;
}

export interface PurgePreview {
  previewCount: number;
  tables: readonly { table: string; count: number }[];
  /**
   * doc 46 · O6a（fail-closed）：本次清除会被拒时的依据清单（空 = 可以清除）。
   * 服务端直发，界面不重算——「拒绝原因」必须与接口 409 里的 `details.blockers` 同源。
   */
  blockers?: readonly {
    childTable: string;
    parentTable: string;
    parentId: string;
    realChildCount: number;
  }[];
  blocked?: boolean;
  /** 拒绝原因（逐表条数 + 父记录编号）；`blocked` 为真时非空 */
  blockReason?: string;
}

export interface SetupApi {
  getProgress(orgId: string): Promise<SetupProgress>;
  listSteps(orgId: string): Promise<readonly SetupStepDefinition[]>;
  listTasks(orgId: string): Promise<readonly SetupTask[]>;
  /** ③ 回退上游 → 下游降为「需复核」且数据保留 */
  reopenStep(orgId: string, stepId: string): Promise<SetupProgress>;
  completeStep(orgId: string, stepId: string): Promise<SetupProgress>;
  /** ⑤ 示例数据载入在后台执行、不阻塞引导 */
  loadSampleData(orgId: string): Promise<SetupTask>;
  /** ⑦ 清除前出预览，预览条数与实际删除条数一致 */
  previewPurge(orgId: string): Promise<PurgePreview>;
  purgeSampleData(orgId: string): Promise<PurgeRecord>;
}

export function createSetupApi(client: ApiClient): SetupApi {
  return {
    getProgress: (orgId) => client.request<SetupProgress>(`/api/v1/setup/progress?orgId=${orgId}`),
    listSteps: (orgId) => client.request<readonly SetupStepDefinition[]>(`/api/v1/setup/steps?orgId=${orgId}`),
    listTasks: (orgId) => client.request<readonly SetupTask[]>(`/api/v1/setup/tasks?orgId=${orgId}`),
    reopenStep: (orgId, stepId) =>
      client.request<SetupProgress>(`/api/v1/setup/steps/${stepId}:reopen`, { method: 'POST', body: { orgId } }),
    completeStep: (orgId, stepId) =>
      client.request<SetupProgress>(`/api/v1/setup/steps/${stepId}:complete`, { method: 'POST', body: { orgId } }),
    loadSampleData: (orgId) =>
      client.request<SetupTask>('/api/v1/setup/sample-data:load', { method: 'POST', body: { orgId } }),
    previewPurge: (orgId) => client.request<PurgePreview>(`/api/v1/setup/sample-data/purge-preview?orgId=${orgId}`),
    purgeSampleData: (orgId) =>
      client.request<PurgeRecord>('/api/v1/setup/sample-data:purge', { method: 'POST', body: { orgId } }),
  };
}

/* ───────────── 组织（MRP-19 / 决策 4 组织切换） ───────────── */

/**
 * 组织行 —— 服务端 `GET /api/v1/orgs` 的 `items` 元素形状
 * （`packages/server/src/routes/orgs.ts:91` 的 `OrganizationRecord`）。
 * **只返回当前用户可见组织**（持 `manage-orgs` 者见全部，其余按授权 `org_ids` 过滤）。
 */
export interface OrgRow {
  organizationId: string;
  orgCode: string;
  orgName: string;
  timezone: string;
  defaultCalendarId: string;
  erpOrgCode: string | null;
  status: string;
}

export interface OrgsResponse {
  items: readonly OrgRow[];
  total: number;
  page?: number;
  pageSize?: number;
  /** 服务端会话里的当前组织（切换后以它为准，**不信任前端**） */
  currentOrgId?: string;
}

/** `POST /api/v1/session/org` 的响应（`orgs.ts:212`） */
export interface OrgSwitchResult {
  currentOrgId: string;
  org: OrgRow;
}

export interface OrgsApi {
  /** 可见组织清单（外壳组织切换下拉的选项来源） */
  listOrgs(): Promise<OrgsResponse>;
  /**
   * 切换当前组织（**会话级**，不改数据归属）。
   * 闸门在服务端：越界 403、组织不存在 404、已停用 409 —— 客户端只诚实回显，不自算。
   */
  switchOrg(orgId: string): Promise<OrgSwitchResult>;
}

export function createOrgsApi(client: ApiClient): OrgsApi {
  return {
    listOrgs: () => client.request<OrgsResponse>('/api/v1/orgs'),
    switchOrg: (orgId) =>
      client.request<OrgSwitchResult>('/api/v1/session/org', { method: 'POST', body: { orgId } }),
  };
}

/* ───────────── MRP-03 · 运算 ───────────── */

export interface RunsApi {
  list(orgId: string): Promise<readonly RunTask[]>;
  get(runId: string): Promise<RunTask>;
  getParameters(orgId: string): Promise<RunParameters>;
  /** ① 参数摘要只读展示（计划员只读、审批人可保存）；写体只有九项，`parameterVersion` 由服务端生成 */
  saveParameters(orgId: string, params: RunParametersInput): Promise<RunParameters>;
  /** ④ 同一组织同一时刻只允许一个运算在跑；③ 重试产生新快照不覆盖原快照 */
  trigger(orgId: string, params?: RunParametersInput): Promise<RunTask>;
  retry(runId: string): Promise<RunTask>;
  listStageEvents(runId: string): Promise<readonly StageEvent[]>;
  /**
   * doc 48 · P1-1（A-6）+ doc 50 · P1-3 界面接线：**what-if 试算**。
   * 服务端零落库（写点全被闸门接住），因此本方法是**读语义的 POST**：
   * 结果只在本次响应里存在，界面必须常驻「不入库 / 刷新即失 / 不可下推」提示。
   */
  whatIf(input: WhatIfInput): Promise<WhatIfResult>;
  /*
   * （历史注记）doc 48 批次曾按「与 :replay 同现状不在本文件登记」处理；
   * `POST /runs/{runId}:replay`、`GET /runs/{runId}/replay-diff` 同现状——
   * 本批（doc 50 · P1-3）已把试算接到 MRP-03，`:replay` 仍只有服务端契约。
   */
}

export function createRunsApi(client: ApiClient): RunsApi {
  return {
    list: (orgId) => client.request<readonly RunTask[]>(`/api/v1/runs?orgId=${orgId}`),
    get: (runId) => client.request<RunTask>(`/api/v1/runs/${runId}`),
    getParameters: (orgId) => client.request<RunParameters>(`/api/v1/runs/parameters?orgId=${orgId}`),
    saveParameters: (orgId, params) =>
      client.request<RunParameters>('/api/v1/runs/parameters', { method: 'PUT', body: { orgId, ...params } }),
    trigger: (orgId, params) => client.request<RunTask>('/api/v1/runs', { method: 'POST', body: { orgId, ...params } }),
    retry: (runId) => client.request<RunTask>(`/api/v1/runs/${runId}:retry`, { method: 'POST' }),
    listStageEvents: (runId) => client.request<readonly StageEvent[]>(`/api/v1/runs/${runId}/stages`),
    whatIf: (input) => client.request<WhatIfResult>('/api/v1/runs/what-if', { method: 'POST', body: { ...input } }),
  };
}

/* ───────────── MRP-04 · 计划结果 ───────────── */

export interface Paged<T> {
  readonly items: readonly T[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

export interface PlansApi {
  listPlans(runId: string, tab: PlanTabKey, page: number, pageSize: number): Promise<Paged<PlanOrder>>;
  getPlanSources(planId: string): Promise<readonly PlanSource[]>;
  getExplosionPath(planId: string): Promise<readonly ExplosionPath[]>;
  getRequirementGrid(planId: string, bucket: 'day' | 'week' | 'month'): Promise<RequirementGrid>;
  /**
   * 计划来源多路径拆回（纯读、既有接口 `GET /api/v1/plans/{planId}/contributions`）。
   * 仅做屏侧分列展示取数，不改运算内核与既有数值口径。
   */
  getContributions(planId: string): Promise<PlanContributions>;
  listKitting(runId: string): Promise<readonly KittingResult[]>;
  listIssues(runId: string): Promise<readonly PlanIssue[]>;
  /**
   * 例外工作台取数（PRD 5.7.6 · doc 40 A-3；纯读、`GET /api/v1/runs/{runId}/exceptions`）。
   * **可选**：旧夹具 / 未挂该接口的部署下，屏侧给诚实的「接口未提供」空态，不伪造例外行。
   */
  listExceptions?(runId: string): Promise<RunExceptions>;
  /** ⑦ 供应批次追溯页签本轮可运行：批次数量之和必须等于该行预计入库 */
  getSupplyBatchTrace(runId: string, materialId: string): Promise<SupplyBatchTrace>;
  /**
   * 强制关闭已投放的计划（PRD 6.1 支线，权限位 `force-close-plan`）。
   * 原因必填且由服务端写入审计；非「已投放」态由服务端拒绝（409/400）。
   */
  forceClosePlan(planId: string, reason: string): Promise<PlanOrder>;

  /* ───────────── doc 41 · A-5：建议锁定 / 解锁（PRD 6.4，不进 6.1 状态机） ───────────── */

  /**
   * 锁定一条计划建议（权限位 `trigger-run`，两版都可用——锁定不触发执行动作，
   * 故不受 `plan-execution` 功能位门禁）。原因可选，填了写进审计。
   */
  lockPlan(planId: string, reason?: string): Promise<PlanLockResult>;
  /** 解锁（同样只改 `locked` 布尔；被锁定的行从此重新接受重算覆盖） */
  unlockPlan(planId: string, reason?: string): Promise<PlanLockResult>;

  /* ───────────── docs/91 · M2 · A-4：PRD 6.1 状态机七条动作 ───────────── */

  /**
   * 提交确认（建议 → 待审核，权限位 `trigger-run` 归计划员）。
   * 与 `confirmPlan` 是**两段**：6.1 里进入「已确认」的唯一一条边是「待审核 → 审批通过」。
   */
  submitPlan(planId: string): Promise<PlanActionResult>;
  /**
   * 人工确认 = **审批通过**（待审核 → 已确认，权限位 `confirm-plan` 归审批人）。
   * 可选 `qty`：PRD 6.2「确认数量不超过建议量」；超过由服务端拒绝（400）。
   */
  confirmPlan(planId: string, qty?: number): Promise<PlanActionResult>;
  /** 驳回（待审核 → 建议）；原因必填，由服务端写入审计。 */
  rejectPlan(planId: string, reason: string): Promise<PlanActionResult>;
  /** 作废（建议 / 待审核 → 已作废，**不可恢复**）；原因与操作人由服务端留痕。 */
  voidPlan(planId: string, reason: string): Promise<PlanActionResult>;
  /**
   * 投放（已确认 → 已投放）+ 下推与 ERP 出向（PRD 6.2 / 3.6）。
   * 可选 `splits`：一对多拆分；合计超过建议量由服务端拒绝（400），**不截断**。
   * 出向本轮只产生 `pending` 队列行（真实外呼属 M4），**不创建采购订单**。
   */
  releasePlan(planId: string, splits?: readonly { qty: number; supplierId?: string | null; basis: string }[]): Promise<PlanActionResult>;
  /** 变更（已确认 → 生成新版本，保留旧版本）；标识 / 归属 / 版本 / 生命周期留痕不可改。 */
  changePlan(planId: string, reason: string, changes: Readonly<Record<string, unknown>>): Promise<PlanActionResult>;
  /** 版本链（PRD 6.4「保留旧版本」的读取口；旧版在前） */
  listRevisions(planId: string): Promise<readonly PlanOrder[]>;
  /** 某计划行的下推清单（PRD 6.2 一对多） */
  listDischarges(planId: string): Promise<readonly PlanDischarge[]>;
  /**
   * doc 49 · P1-2（A-7）：某计划行的**可满足性视图**（只读，PRD 5.7.3 追加段）。
   * 对外措辞固定「可满足性」，不称 ATP；仅物料承诺、不含产能（裁决 C-5）。
   */
  getAvailability(planId: string): Promise<PlanAvailability>;
  /**
   * doc 50 · A-8：某计划行的**已分配拆来源单据**（只读摊分；摊不平的余额如实留白）。
   * 注意它给的是**按规则摊分**的结果，不是系统逐单记录的占用事实（PRD 5.7.3 追加段已写明）。
   */
  getAllocationSources(planId: string): Promise<PlanAllocationSources>;
  /** 某运算的 ERP 出向回写队列（PRD 3.6） */
  listErpOutbound(runId: string): Promise<readonly ErpOutboundRecord[]>;
  /** 待回写队列（M4 适配器的取件口） */
  listPendingErpOutbound(): Promise<readonly ErpOutboundRecord[]>;
}

export function createPlansApi(client: ApiClient): PlansApi {
  return {
    listPlans: (runId, tab, page, pageSize) =>
      client.request<Paged<PlanOrder>>(
        `/api/v1/runs/${runId}/plans?tab=${tab}&page=${page}&pageSize=${pageSize}`,
      ),
    getPlanSources: (planId) => client.request<readonly PlanSource[]>(`/api/v1/plans/${planId}/sources`),
    getExplosionPath: (planId) => client.request<readonly ExplosionPath[]>(`/api/v1/plans/${planId}/explosion`),
    getRequirementGrid: (planId, bucket) =>
      client.request<RequirementGrid>(`/api/v1/plans/${planId}/requirement-grid?bucket=${bucket}`),
    getContributions: (planId) =>
      client.request<PlanContributions>(`/api/v1/plans/${planId}/contributions`),
    listKitting: (runId) => client.request<readonly KittingResult[]>(`/api/v1/runs/${runId}/kitting`),
    listIssues: (runId) => client.request<readonly PlanIssue[]>(`/api/v1/runs/${runId}/issues`),
    listExceptions: (runId) => client.request<RunExceptions>(`/api/v1/runs/${runId}/exceptions`),
    getAvailability: (planId) => client.request<PlanAvailability>(`/api/v1/plans/${planId}/availability`),
    getAllocationSources: (planId) =>
      client.request<PlanAllocationSources>(`/api/v1/plans/${planId}/allocation-sources`),
    getSupplyBatchTrace: (runId, materialId) =>
      client.request<SupplyBatchTrace>(`/api/v1/runs/${runId}/supply-batches?materialId=${materialId}`),
    confirmPlan: (planId, qty) =>
      client.request<PlanActionResult>(`/api/v1/plans/${planId}:confirm`, {
        method: 'POST',
        // `qty` 缺省时不带字段：服务端按「建议量整条确认」处理（PRD 6.2）
        body: qty === undefined ? {} : { qty },
      }),
    forceClosePlan: (planId, reason) =>
      client.request<PlanOrder>(`/api/v1/plans/${planId}:force-close`, {
        method: 'POST',
        body: { reason },
      }),
    lockPlan: (planId, reason) =>
      client.request<PlanLockResult>(`/api/v1/plans/${planId}:lock`, {
        method: 'POST',
        body: reason === undefined ? {} : { reason },
      }),
    unlockPlan: (planId, reason) =>
      client.request<PlanLockResult>(`/api/v1/plans/${planId}:unlock`, {
        method: 'POST',
        body: reason === undefined ? {} : { reason },
      }),
    submitPlan: (planId) => client.request<PlanActionResult>(`/api/v1/plans/${planId}:submit`, { method: 'POST' }),
    rejectPlan: (planId, reason) =>
      client.request<PlanActionResult>(`/api/v1/plans/${planId}:reject`, { method: 'POST', body: { reason } }),
    voidPlan: (planId, reason) =>
      client.request<PlanActionResult>(`/api/v1/plans/${planId}:void`, { method: 'POST', body: { reason } }),
    releasePlan: (planId, splits) =>
      client.request<PlanActionResult>(`/api/v1/plans/${planId}:release`, {
        method: 'POST',
        body: splits === undefined ? {} : { splits },
      }),
    changePlan: (planId, reason, changes) =>
      client.request<PlanActionResult>(`/api/v1/plans/${planId}:change`, { method: 'POST', body: { reason, changes } }),
    listRevisions: (planId) => client.request<readonly PlanOrder[]>(`/api/v1/plans/${planId}/revisions`),
    listDischarges: (planId) =>
      client.request<readonly PlanDischarge[]>(`/api/v1/plans/${planId}/discharges`),
    listErpOutbound: (runId) =>
      client.request<readonly ErpOutboundRecord[]>(`/api/v1/runs/${runId}/erp-outbound`),
    listPendingErpOutbound: () => client.request<readonly ErpOutboundRecord[]>(`/api/v1/erp-outbound/pending`),
  };
}

/** 引导步骤状态的中文标签 */
export const SETUP_STEP_STATUS_LABEL: Readonly<Record<SetupStepStatus, string>> = {
  'not-started': '未开始',
  'in-progress': '进行中',
  completed: '已完成',
  'needs-review': '需复核',
  failed: '失败',
};
