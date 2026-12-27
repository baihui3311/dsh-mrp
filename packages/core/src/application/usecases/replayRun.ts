/**
 * 重放 —— R-14。
 *
 * 验收口径：「同一运算编号按原输入重放，计划行数、建议量、需求日完全一致」。
 *
 * 设计要点：
 * 1. **算法版本闸门**：`runMrp` 在运算任务上记录了 `algorithmVersion`。
 *    只有原运算的算法版本与当前 `ALGORITHM_VERSION` 一致才允许重放；
 *    不一致说明内核已变更，原结果不可复现 —— 直接拒绝，而不是"跑一遍看看像不像"。
 * 2. **按原输入重放**：库存快照与供应批次按快照号固化且只允许追加，
 *    因此重放读取的是**原运算的 `snapshotNo`**（原输入），而不是新快照号。
 *    物料 / BOM / 需求没有快照副本，只能读当前值 —— 这正是要靠
 *    `inputHash` 校验的地方。
 *    **运算参数例外**（M1 · A-2 接线，PRD 6.4 / 7.4 重放判定第三元素）：
 *    参数版本随快照落库，故按 `original.parameterVersion` 解析应当使用的参数 ——
 *    版本一致用当前参数；不一致且能按版本取到历史记录则**用历史参数**
 *    （「历史快照仍按当时参数展示」）；取不到则回退当前参数但**显式告警**，
 *    不把「按新参数跑出来的结果」伪装成忠实重放。解析口径见
 *    `domain/plan/runParameters.ts` 的 `resolveReplayParameters()`。
 * 3. **输入漂移不静默**：用与 `runMrp` 完全相同的序列化口径重算输入哈希，
 *    与原运算的 `inputHash` 比对。漂移时**照常执行**（否则无从对比），
 *    但在返回值里显式标记 `inputHashDrifted` / `faithful=false` 并给出告警，
 *    不把漂移后的结果伪装成一次可信重放。
 * 4. **快照只追加**：重放写一条**新的**运算任务与快照头，原运算的任务行、
 *    计划行、快照行一律不更新、不删除（PRD 5.5.1）。
 * 5. **不重写算法**：六个阶段全部复用内核函数（offsetDemand / explodeBom /
 *    backwardSchedule / computeShortage / rollUpShortages / applyLotSizing 已在 explodeBom 内）。
 *    编排逻辑与 `runMrp` 有意保持同构，故按原样复制少量编排；
 *    M1 起两边的领域调用（问题构造器、参数归一、参数版本解析）已统一收口到
 *    `domain/plan/` 下的同一份实现，不再各写一遍字面量。
 */
import { DomainError } from '../../domain/errors/codes';
import { redactInternalError } from '../../domain/errors/redact';
import { resolveOrgTimeZoneFor, todayInTimeZone } from '../../shared/date';
import { offsetDemand } from '../../domain/demand/offset';
/* doc 53 · O7b：来源单号与占用登记的构造器唯一一份在 `demandWrites.ts`（与 runMrp 共用，重放同口径） */
import { buildRunDemandWrites, makeIndependentDemandDocs } from './demandWrites';
import { explodeBom } from '../../domain/engine/explode';
import { backwardSchedule, type WorkingCalendar } from '../../domain/engine/backwardSchedule';
import { applyBomOffsets } from '../../domain/engine/bomOffset';
import { computePeriodLots, normalizePeriodLotBasis, type PeriodLotResult } from '../../domain/engine/periodLotSizing';
import {
  explodeWithPeriodFeedback,
  periodFeedbackStageDetail,
} from '../../domain/engine/periodFeedback';
import { workingCalendarFromRecord } from '../../domain/masterdata/workCalendar';
import { computeShortage, kittingSupplyFor, rollUpShortages } from '../../domain/engine/kitting';
/* M1 · A-2 / A-3：批量规则归一 + 参数版本解析 + 问题清单构造器（与 runMrp 同一份） */
import { normalizeLotSizingRule, resolveReplayParameters } from '../../domain/plan/runParameters';
import {
  bomVersionMissingIssue,
  cycleIssue,
  lockedConflictIssue,
  noSupplierIssue,
  overdueIssue,
  periodLotUnconvergedIssue,
} from '../../domain/plan/issues';
/* doc 41 · A-5：锁定判定与措辞唯一一份在 `domain/plan/planLock.ts`，与 runMrp 共用（重放逐值复现的前提） */
import { applyLock, collectLockedLines, lockCarryNote, lockConflictBasis } from '../../domain/plan/planLock';
import { selectPriorRun } from '../../domain/plan/priorRun';
import type {
  ExplosionPathRecord,
  IssueRecord,
  KittingResultRecord,
  PlanOrderRecord,
  PlanAllocationSourceRecord,
  PlanSourceRecord,
  RunStage,
  RunTaskRecord,
} from '../ports/repositories';
import { ALGORITHM_VERSION, type RunMrpDeps } from './runMrp';
import { generateAiSuggestions } from './aiSuggestions';

export interface ReplayRunInput {
  readonly orgId: string;
  readonly operator: string;
  /** 被重放的原运算编号 */
  readonly originalRunId: string;
}

/** 单个物料上的取值差异；`null` 表示该物料在对应一侧没有计划行 */
export interface MaterialValueDiff<T> {
  readonly original: T | null;
  readonly replay: T | null;
}

/** 两次运算计划行的逐物料对比 */
export interface PlanComparison {
  readonly planRowCount: { readonly original: number; readonly replay: number };
  /** 建议量是否逐物料一致 */
  readonly suggestedQtyEqual: boolean;
  /** 建议量不一致的物料（一致的不列出） */
  readonly suggestedQtyDiffs: Readonly<Record<string, MaterialValueDiff<number>>>;
  /** 需求日是否逐物料一致 */
  readonly demandDateEqual: boolean;
  /** 需求日不一致的物料（一致的不列出） */
  readonly demandDateDiffs: Readonly<Record<string, MaterialValueDiff<string>>>;
  /** 计划行数、建议量、需求日三项全部一致 */
  readonly identical: boolean;
}

export interface ReplayComparison extends PlanComparison {
  readonly originalRunId: string;
  readonly replayRunId: string;
  readonly originalSnapshotNo: string;
  readonly replaySnapshotNo: string;
  readonly originalAlgorithmVersion: string;
  readonly algorithmVersion: string;
  readonly originalInputHash: string;
  readonly replayInputHash: string;
  /** 重算的输入哈希与原运算记录的不一致 —— 当前数据已不是原输入 */
  readonly inputHashDrifted: boolean;
  /** 可信重放：结果一致**且**输入未漂移 */
  readonly faithful: boolean;
  readonly warnings: readonly string[];
}

export interface ReplayRunResult {
  readonly run: RunTaskRecord;
  readonly comparison: ReplayComparison;
}

const STAGE_PROGRESS: Readonly<Record<RunStage, number>> = {
  queued: 0,
  snapshot: 15,
  offset: 30,
  explode: 50,
  'net-requirement': 70,
  kitting: 88,
  completed: 100,
  failed: 0,
};

/**
 * 逐物料对比两次运算的计划行。
 * `runMrp` 每个物料只产出一行计划（`explodeBom` 按物料合并），
 * 因此按 `materialId` 建索引即可；两侧物料集合的并集全部参与对比。
 */
export function comparePlanOrders(
  original: readonly PlanOrderRecord[],
  replay: readonly PlanOrderRecord[],
): PlanComparison {
  const originalByMaterial = new Map(original.map((row) => [row.materialId, row]));
  const replayByMaterial = new Map(replay.map((row) => [row.materialId, row]));
  const materialIds = [...new Set([...originalByMaterial.keys(), ...replayByMaterial.keys()])].sort();

  const suggestedQtyDiffs: Record<string, MaterialValueDiff<number>> = {};
  const demandDateDiffs: Record<string, MaterialValueDiff<string>> = {};

  for (const materialId of materialIds) {
    const before = originalByMaterial.get(materialId);
    const after = replayByMaterial.get(materialId);
    const beforeQty = before?.suggestedQty ?? null;
    const afterQty = after?.suggestedQty ?? null;
    if (beforeQty !== afterQty) suggestedQtyDiffs[materialId] = { original: beforeQty, replay: afterQty };

    const beforeDate = before?.demandDate ?? null;
    const afterDate = after?.demandDate ?? null;
    if (beforeDate !== afterDate) demandDateDiffs[materialId] = { original: beforeDate, replay: afterDate };
  }

  const suggestedQtyEqual = Object.keys(suggestedQtyDiffs).length === 0;
  const demandDateEqual = Object.keys(demandDateDiffs).length === 0;
  const planRowCount = { original: original.length, replay: replay.length };

  return {
    planRowCount,
    suggestedQtyEqual,
    suggestedQtyDiffs,
    demandDateEqual,
    demandDateDiffs,
    identical: planRowCount.original === planRowCount.replay && suggestedQtyEqual && demandDateEqual,
  };
}

function buildWarnings(comparison: {
  inputHashDrifted: boolean;
  identical: boolean;
  suggestedQtyEqual: boolean;
  demandDateEqual: boolean;
  planRowCount: { original: number; replay: number };
}): string[] {
  const warnings: string[] = [];
  if (comparison.inputHashDrifted) {
    warnings.push(
      '当前输入与原运算记录的输入哈希不一致（数据已漂移），本次结果不能视为原运算的忠实重放。',
    );
  }
  if (comparison.planRowCount.original !== comparison.planRowCount.replay) {
    warnings.push(
      `计划行数不一致：原运算 ${comparison.planRowCount.original} 行，重放 ${comparison.planRowCount.replay} 行。`,
    );
  }
  if (!comparison.suggestedQtyEqual) warnings.push('存在建议量不一致的物料。');
  if (!comparison.demandDateEqual) warnings.push('存在需求日不一致的物料。');
  return warnings;
}

/**
 * 读取两次运算已落库的计划行并对比（供 `GET /runs/{runId}/replay-diff` 按需计算）。
 *
 * 与 `replayRun` 返回值同构；差别在于输入哈希取两次运算**各自已记录的** `inputHash`，
 * 而不是重算 —— 因为这里不重新读取输入。
 */
export async function compareRuns(
  deps: Pick<RunMrpDeps, 'runRepo' | 'planRepo'>,
  input: { readonly orgId: string; readonly originalRunId: string; readonly replayRunId: string },
): Promise<ReplayComparison> {
  if (input.originalRunId === input.replayRunId) {
    throw new DomainError('VALIDATION_FAILED', '原运算与重放运算不能是同一个运算编号。');
  }
  const original = await deps.runRepo.findById(input.originalRunId);
  if (!original || original.orgId !== input.orgId) {
    throw new DomainError('NOT_FOUND', `原运算 ${input.originalRunId} 不存在。`, {
      runId: input.originalRunId,
    });
  }
  const replay = await deps.runRepo.findById(input.replayRunId);
  if (!replay || replay.orgId !== input.orgId) {
    throw new DomainError('NOT_FOUND', `重放运算 ${input.replayRunId} 不存在。`, {
      runId: input.replayRunId,
    });
  }

  const [originalOrders, replayOrders] = await Promise.all([
    deps.planRepo.listOrders(original.runId),
    deps.planRepo.listOrders(replay.runId),
  ]);
  const base = comparePlanOrders(originalOrders, replayOrders);
  const inputHashDrifted = original.inputHash !== replay.inputHash;

  return {
    ...base,
    originalRunId: original.runId,
    replayRunId: replay.runId,
    originalSnapshotNo: original.snapshotNo,
    replaySnapshotNo: replay.snapshotNo,
    originalAlgorithmVersion: original.algorithmVersion,
    algorithmVersion: replay.algorithmVersion,
    originalInputHash: original.inputHash,
    replayInputHash: replay.inputHash,
    inputHashDrifted,
    faithful: base.identical && !inputHashDrifted,
    warnings: buildWarnings({ ...base, inputHashDrifted }),
  };
}

export async function replayRun(deps: RunMrpDeps, input: ReplayRunInput): Promise<ReplayRunResult> {
  /* ── 前置校验：原运算必须存在 ── */
  const original = await deps.runRepo.findById(input.originalRunId);
  if (!original || original.orgId !== input.orgId) {
    throw new DomainError('NOT_FOUND', `原运算 ${input.originalRunId} 不存在。`, {
      runId: input.originalRunId,
    });
  }

  /* ── 算法版本闸门：版本变了就不可复现，直接拒绝 ── */
  if (original.algorithmVersion !== ALGORITHM_VERSION) {
    throw new DomainError(
      'CONFLICT',
      `原运算 ${original.runId} 使用算法版本 ${original.algorithmVersion}，当前内核版本为 ${ALGORITHM_VERSION}；算法已变更，原运算结果不可重放。`,
      {
        runId: original.runId,
        originalAlgorithmVersion: original.algorithmVersion,
        currentAlgorithmVersion: ALGORITHM_VERSION,
      },
    );
  }

  /* ── 同一组织同一时刻只允许一个运算在跑 ── */
  const running = await deps.runRepo.findRunning(input.orgId);
  if (running) {
    throw new DomainError(
      'RUN_ALREADY_RUNNING',
      `组织 ${input.orgId} 已有运算在跑（${running.runId}），同一时刻只允许一个运算。`,
      { runId: running.runId },
    );
  }

  /**
   * 参数解析（M1 · A-2 接线）：重放的参数**按原运算的参数版本**取，而不是无条件取当前值。
   * `findByVersion` 是可选端口方法（内存假件与部分实现可能没有），取不到时
   * `resolveReplayParameters()` 会回退到当前参数并给出告警 —— 不静默冒充忠实重放。
   */
  const currentParams = await deps.paramsRepo.get(input.orgId);
  const historicalParams =
    original.parameterVersion === currentParams.parameterVersion
      ? null
      : ((await deps.paramsRepo.findByVersion?.(input.orgId, original.parameterVersion)) ?? null);
  const parameterResolution = resolveReplayParameters({
    originalParameterVersion: original.parameterVersion,
    current: currentParams,
    byVersion: historicalParams,
  });
  const params = parameterResolution.params;
  // PRD 7.7：重放快照日同样按「发起运算的组织」时区当日取（与 runMrp 同一份口径）
  const orgTimeZone = await resolveOrgTimeZoneFor(deps.orgTimeZone, input.orgId);
  const snapshotDate = todayInTimeZone(orgTimeZone, deps.clock.now());
  const runId = deps.ids.next('RUN');
  const snapshotNo = deps.ids.next('SNAP');
  const nowIso = deps.clock.now().toISOString();

  const task: RunTaskRecord = {
    runId,
    orgId: input.orgId,
    snapshotNo,
    snapshotDate,
    inputHash: '',
    algorithmVersion: ALGORITHM_VERSION,
    parameterVersion: params.parameterVersion,
    stage: 'queued',
    progress: 0,
    errorMessage: null,
    inputContainsSampleData: false,
    startedAt: nowIso,
    endedAt: null,
  };
  await deps.runRepo.create(task);

  const beginStage = async (stage: RunStage) => {
    const event = {
      eventId: deps.ids.next('EVT'),
      runId,
      stage,
      startedAt: deps.clock.now().toISOString(),
      endedAt: null,
      result: 'running' as const,
      errorCode: null,
    };
    await deps.runRepo.appendStageEvent(event);
    task.stage = stage;
    task.progress = STAGE_PROGRESS[stage];
    await deps.runRepo.update(task);
    return event;
  };

  const endStage = async (
    event: { eventId: string; runId: string; stage: RunStage; startedAt: string },
    result: 'succeeded' | 'failed',
    errorCode: string | null = null,
    // doc 40 顺带①：阶段执行明细留痕（迁移 0023，可空）；不带就一个字都不写
    detail?: string,
  ) => {
    await deps.runRepo.appendStageEvent({
      ...event,
      endedAt: deps.clock.now().toISOString(),
      result,
      errorCode,
      ...(detail === undefined ? {} : { detail }),
    });
  };

  try {
    /* ── 阶段一：取快照（库存与供应批次按**原运算快照号**取原输入） ── */
    const evSnapshot = await beginStage('snapshot');
    const materials = await deps.materialRepo.listByOrg(input.orgId);
    const materialById = new Map(materials.map((m) => [m.materialId, m]));
    const orders = await deps.demandRepo.listOrders(input.orgId);
    const forecasts = await deps.demandRepo.listForecasts(input.orgId);
    const batches = await deps.demandRepo.listForecastBatches(input.orgId);
    const versions = await deps.bomRepo.listVersions(input.orgId);
    const bomLines = await deps.bomRepo.listLines(input.orgId);
    const inventory = await deps.supplyRepo.listInventory(input.orgId, original.snapshotNo);
    /** 本轮要冻结的库存行（物料排序，编号确定性：同输入重放得到同一批行内容） */
    const replayFrozenLines = [...inventory.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([materialId, position]) => ({
        lineId: deps.ids.next('ISL'),
        snapshotNo,
        orgId: input.orgId,
        materialId,
        onHand: position.onHand,
        inTransit: position.inTransit,
        allocated: position.allocated,
        isSample: false,
      }));
    const supplyBatches = await deps.supplyRepo.listSupplyBatches(input.orgId, original.snapshotNo);
    const exceptions = await deps.calendarRepo.listExceptions(params.calendarId);
    // item 9：与 runMrp 同口径读取日历档案的 defaultWorkingDays（旧数据 / 缺省回落周一至周五）
    const calendars = await deps.calendarRepo.listCalendars(input.orgId);
    const calendarRecord = calendars.find((c) => c.calendarId === params.calendarId);

    // 与 runMrp 完全相同的序列化口径：只有这样哈希才可比
    const replayInputHash = deps.hasher.sha256Hex(
      JSON.stringify({ materials, orders, forecasts, batches, versions, bomLines, inventory: [...inventory], params }),
    );
    task.inputHash = replayInputHash;
    task.inputContainsSampleData =
      materials.some((m) => m.isSample) ||
      orders.some((o) => o.isSample) ||
      forecasts.some((f) => f.isSample);

    await deps.unitOfWork.transaction(async () => {
      await deps.snapshotRepo.append({
        snapshotNo,
        organizationId: input.orgId,
        snapshotDate,
        inputHash: replayInputHash,
        createdAt: deps.clock.now().toISOString(),
      });
      /**
       * doc 54 · O8a：重放同样把自己**实际引用的那份库存位**冻结进本轮快照号
       * （与 `runMrp` 同一条不变量：`run_task.snapshot_no` 指向的那份必须有行，
       *  否则「重算只能引用快照」对重放这一轮又是空引用）。
       * 数值原样取自 `original.snapshotNo` 那一份 —— 不重新取最新库存，那会破坏逐值复现。
       */
      await deps.snapshotRepo.appendInventoryLines(replayFrozenLines);
    });
    await endStage(evSnapshot, 'succeeded', null, `库存来源快照 ${original.snapshotNo}｜冻结 ${String(replayFrozenLines.length)} 行（重放按原快照读数）`);

    /* ── 阶段二：冲销 ── */
    const evOffset = await beginStage('offset');
    const sourceByBatch = new Map(batches.map((b) => [b.batchId, b.source]));
    /** doc 53 · O7b：批次标识 → 批次号（来源单号与占用登记都落到单号，不落到内部标识） */
    const batchNoById = new Map(batches.map((b) => [b.batchId, b.batchNo]));
    const offsetResult = offsetDemand({
      runId,
      orders,
      forecasts,
      forecastSourceByBatch: sourceByBatch,
      /**
       * doc 33 · A-4：冲销窗口随运算参数下发（PRD 5.6.1 / 7.1）。
       * 历史参数行 / 未配置时两维都是 0 → `offsetDemand` 的候选集退化为同一个周桶，
       * 与改造前逐值等值；参数已进 `RUN_PARAMETER_FIELDS`，改窗口必升 `PV-` 版本（6.4 / 7.4）。
       */
      window: {
        backwardDays: params.offsetBackwardDays ?? 0,
        forwardDays: params.offsetForwardDays ?? 0,
      },
      now: deps.clock.now().toISOString(),
    });
    await deps.unitOfWork.transaction(async () => {
      await deps.demandRepo.appendOffsetDetails(offsetResult.details);
      await deps.demandRepo.saveOffsetResult(offsetResult.orders, offsetResult.forecasts);
    });
    await endStage(evOffset, 'succeeded');

    /* ── 阶段三：BOM 展开（含净需求与批量取整；doc 39 起可能是多轮回灌） ── */
    const evExplode = await beginStage('explode');
    const calendarForExplode: WorkingCalendar = workingCalendarFromRecord(calendarRecord, exceptions);
    /** 独立需求最早日（改造前口径），回灌每轮共用同一份 —— 与 runMrp 逐行同口径 */
    const baseDemandDate = new Map<string, string>();
    for (const order of offsetResult.orders) {
      if (order.status !== 'approved' || order.remainingQty <= 0) continue;
      const current = baseDemandDate.get(order.materialId);
      if (!current || order.deliveryDate < current) baseDemandDate.set(order.materialId, order.deliveryDate);
    }
    for (const forecast of offsetResult.forecasts) {
      if (forecast.remainingQty <= 0) continue;
      const current = baseDemandDate.get(forecast.materialId);
      if (!current || forecast.weekBucketStart < current) {
        baseDemandDate.set(forecast.materialId, forecast.weekBucketStart);
      }
    }
    const leadTimeDaysOf = (materialId: string): number => {
      const material = materialById.get(materialId);
      if (!material) return 0;
      return material.acquisition === 'self-made'
        ? (material.manufacturingLeadTimeDays ?? 0)
        : (material.purchaseLeadTimeDays ?? 0);
    };
    const periodLotBasis = normalizePeriodLotBasis(params.periodLotBasis ?? 'off') ?? 'off';
    const independentDemandOf = (materialId: string): { date: string; qty: number }[] => [
      ...offsetResult.orders
        .filter((line) => line.materialId === materialId && line.status === 'approved' && line.remainingQty > 0)
        .map((line) => ({ date: line.deliveryDate, qty: line.remainingQty })),
      ...offsetResult.forecasts
        .filter((line) => line.materialId === materialId && line.remainingQty > 0)
        .map((line) => ({ date: line.weekBucketStart, qty: line.remainingQty })),
    ];

    /** doc 53 · O7b：带单据身份的同一份独立需求（与 `runMrp` 同一个构造器） */
    const independentDemandDocsOf = makeIndependentDemandDocs(offsetResult, batchNoById);

    /**
     * doc 41 · A-5：与 `runMrp` **同一份**锁定基准与判定（`domain/plan/planLock.ts`）。
     * 重放的基准同样是「本轮之前最近一次已完成运算」，即原运算本身——
     * 于是原运算按锁定值落库的行，重放也按同一批锁定值落库，逐值复现不会被锁定语义破坏。
     */
    const priorRun = await selectPriorRun(deps.runRepo, input.orgId, task);
    const priorOrders = priorRun ? await deps.planRepo.listOrders(priorRun.runId) : [];
    const lockedLines = collectLockedLines(priorOrders);
    const lockQtyOverrides = new Map<string, number>();
    for (const [materialId, line] of lockedLines) lockQtyOverrides.set(materialId, line.suggestedQty);

    const explodeOnce = (overrides: ReadonlyMap<string, number> | null) =>
      explodeBom({
        snapshotDate,
        materials: materialById,
        bomVersions: versions,
        bomLines,
        independentGross: offsetResult.grossByMaterial,
        inventory,
        includeScrap: params.includeScrap,
        // A-2：与 runMrp 同口径 —— 批量规则（运算参数 5.6.1）接进内核；
        // 展示串归一到 'all-configured'，归一不了（非法值）时传 null → 内核按 7.4 顺序应用全部已配置规则
        lotSizingRule: normalizeLotSizingRule(params.lotSizingRule),
        // doc 39：回灌轮用上一轮的期间合并量向下传导子件贡献
        suggestedQtyOverride: overrides,
      });

    const analyzePass = (result: ReturnType<typeof explodeOnce>) => {
      const offsetDates = applyBomOffsets({
        materials: result.materials,
        baseDemandDate,
        fallbackDate: snapshotDate,
        leadTimeDaysOf,
        calendar: calendarForExplode,
      });
      const lots = new Map<string, PeriodLotResult>();
      const mergedQty = new Map<string, number>();
      for (const item of result.materials) {
        const material = materialById.get(item.materialId);
        if (!material) continue;
        const demandDate = offsetDates.demandDateByMaterial.get(item.materialId) ?? snapshotDate;
        const lot = computePeriodLots({
          basis: periodLotBasis,
          independent: independentDemandOf(item.materialId),
          upstream: item.upstreamContribution > 0 ? [{ date: demandDate, qty: item.upstreamContribution }] : [],
          onHand: item.onHand,
          inTransit: item.inTransit,
          allocated: item.allocated,
          safetyStock: item.safetyStock,
          minOrderQty: material.minOrderQty,
          packMultiple: material.packMultiple,
          fixedLot: material.fixedLot,
          lotSizingRule: normalizeLotSizingRule(params.lotSizingRule),
        });
        lots.set(item.materialId, lot);
        mergedQty.set(item.materialId, lot.totalSuggestedQty);
        // doc 41 · A-5：锁定行的合并量取锁定值，回灌循环不会把它抬回本轮算出的量（与 runMrp 同）
        const lockedLine = lockedLines.get(item.materialId);
        if (lockedLine !== undefined) mergedQty.set(item.materialId, lockedLine.suggestedQty);
      }
      return { mergedQty, detail: { offsetDates, lots } };
    };

    /**
     * doc 39：与 `runMrp` **同调同一个** `explodeWithPeriodFeedback`——
     * 重放要逐值复现原运算，回灌轮次与分析产物不能各算一套。
     */
    const feedback =
      periodLotBasis === 'off'
        ? (() => {
            // 基准关闭时没有回灌循环，锁定量靠这份 override 传给展开层；
            // 无锁定行时它是空 map → `explodeBom` 逐值等同改造前的 `null`（等值前提）
            const first = explodeOnce(lockQtyOverrides);
            return {
              exploded: first,
              analysis: analyzePass(first),
              passes: 1,
              converged: true,
              adjustedMaterials: [] as readonly string[],
              unresolvedMaterials: [] as readonly string[],
            };
          })()
        : explodeWithPeriodFeedback({ explode: explodeOnce, analyze: analyzePass });
    const exploded = feedback.exploded;
    // doc 40 顺带①：把回灌轮次与收敛结论写进本阶段留痕（`off` 返回 null → 不写，
    // 与改造前的阶段事件逐值一致）；两个用例共用 `periodFeedbackStageDetail` 一份措辞。
    await endStage(
      evExplode,
      'succeeded',
      null,
      periodFeedbackStageDetail(periodLotBasis, feedback) ?? undefined,
    );

    /* ── 阶段四：净需求 → 计划订单（含倒排） ── */
    const evNet = await beginStage('net-requirement');
    const calendar: WorkingCalendar = calendarForExplode;
    /** doc 39：需求日与期间合并结果直接取回灌收敛那一轮，不重算第二遍（与 runMrp 同） */
    const { offsetDates, lots: periodLotsByMaterial } = feedback.analysis.detail;

    const planOrders: PlanOrderRecord[] = [];
    const planSources: PlanSourceRecord[] = [];
    /** doc 53 · O7b（迁移 0025）：重放同样登记逐单占用（PRD 7.4 逐值复现的判据之一） */
    const planAllocations: PlanAllocationSourceRecord[] = [];
    const planPaths: ExplosionPathRecord[] = [];
    const planIdByMaterial = new Map<string, string>();
    const issues: IssueRecord[] = [];

    for (const item of exploded.materials) {
      if (item.suggestedQty <= 0) continue;
      const material = materialById.get(item.materialId);
      if (!material) continue;

      const planId = deps.ids.next('PL');
      planIdByMaterial.set(item.materialId, planId);

      const demandDate = offsetDates.demandDateByMaterial.get(item.materialId) ?? snapshotDate;
      const leadTimeDays =
        material.acquisition === 'self-made'
          ? (material.manufacturingLeadTimeDays ?? 0)
          : (material.purchaseLeadTimeDays ?? 0);
      const latestOrderDate = backwardSchedule({ demandDate, leadTimeDays, calendar });

      /** doc 39：取回灌收敛那一轮已算好的期间合并结果（与 runMrp 同口径），不在这里重算 */
      const periodLots = periodLotsByMaterial.get(item.materialId) ?? computePeriodLots({
        basis: periodLotBasis,
        independent: independentDemandOf(item.materialId),
        upstream: [],
        onHand: item.onHand,
        inTransit: item.inTransit,
        allocated: item.allocated,
        safetyStock: item.safetyStock,
        minOrderQty: material.minOrderQty,
        packMultiple: material.packMultiple,
        fixedLot: material.fixedLot,
        lotSizingRule: normalizeLotSizingRule(params.lotSizingRule),
      });
      const lotSuggestedQty = periodLots.totalSuggestedQty > 0 ? periodLots.totalSuggestedQty : item.suggestedQty;
      const lotRoundingBasis = periodLots.groups.length > 0 ? periodLots.basisNote : item.roundingBasis;

      /**
       * doc 41 · A-5：锁定行**不被本轮重算覆盖**（PRD 6.4），不一致时产 EX-09 承接问题行。
       * 与 `runMrp` 同一份判定，否则会出现「原运算说冲突、重放说不冲突」——
       * 那会被当成重放不复现的新缺陷去查。
       */
      const lock = applyLock(
        item.materialId,
        { suggestedQty: lotSuggestedQty, demandDate, latestOrderDate },
        lockedLines,
      );
      const lockedLine = lockedLines.get(item.materialId);
      if (lock.conflicts && lockedLine !== undefined) {
        issues.push(
          lockedConflictIssue({
            issueId: deps.ids.next('ISS'),
            runId,
            materialId: item.materialId,
            materialCode: material.code,
            lockedPlanId: lockedLine.planId,
            basis: lockConflictBasis(lockedLine, lock.computed),
          }),
        );
      }

      const planType: PlanOrderRecord['planType'] =
        material.acquisition === 'purchase'
          ? 'purchase'
          : material.acquisition === 'subcontract'
            ? 'subcontract'
            : item.upstreamContribution > 0
              ? 'self-made'
              : 'mps';

      const riskCodes: string[] = [];
      // A-3：问题行改由 `domain/plan/issues.ts` 的构造器产出（消息与级别口径唯一一份，
      // 与改造前的字面量逐字一致，输出不变）
      if (planType === 'purchase' && material.defaultSupplierId === null) {
        riskCodes.push('NO_SUPPLIER');
        issues.push(
          noSupplierIssue({
            issueId: deps.ids.next('ISS'),
            runId,
            materialId: item.materialId,
            materialCode: material.code,
            // 问题行的数量与计划行同源同值（期间批量取凑整结果；doc 41 起再套锁定保留值）
            suggestedQty: lock.suggestedQty,
          }),
        );
      }
      // 逾期按**落库值**判：锁定行的日期是计划员锁定的那一天（与 runMrp 同口径）
      if (lock.latestOrderDate < snapshotDate) {
        riskCodes.push('ORDER_OVERDUE');
        issues.push(
          overdueIssue({
            issueId: deps.ids.next('ISS'),
            runId,
            materialId: item.materialId,
            materialCode: material.code,
            // 问题行的数量与计划行同源同值（期间批量开启后以本行凑整结果为准）
            suggestedQty: lock.suggestedQty,
            latestOrderDate: lock.latestOrderDate,
            snapshotDate,
          }),
        );
      }

      planOrders.push({
        planId,
        runId,
        orgId: input.orgId,
        materialId: item.materialId,
        materialCode: material.code,
        materialName: material.name,
        planType,
        planLevel: item.level,
        grossRequirement: item.grossRequirement,
        onHand: item.onHand,
        inTransit: item.inTransit,
        allocated: item.allocated,
        netRequirement: item.netRequirement,
        safetyStock: item.safetyStock,
        suggestedQty: lock.suggestedQty,
        roundingBasis:
          lockedLine === undefined ? lotRoundingBasis : `${lotRoundingBasis}${lockCarryNote(lockedLine)}`,
        /**
         * doc 38 §3 · 裁决③（PRD 5.7.1）：本行提前期依据**在算出倒排的同一处留痕**。
         * 无偏置参与时就是「固定 N 个工作日」（改造前隐含口径，现在写出来才可核对）；
         * 有偏置时附上 `bomOffset` 产出的那句推算过程，措辞不另写一份。
         */
        schedulingBasis:
          (offsetDates.basis.get(item.materialId) === undefined
            ? `固定 ${leadTimeDays} 个工作日`
            : `固定 ${leadTimeDays} 个工作日 + ${offsetDates.basis.get(item.materialId)}`) +
          (lockedLine === undefined ? '' : lockCarryNote(lockedLine)),
        demandDate: lock.demandDate,
        latestOrderDate: lock.latestOrderDate,
        suggestedSupplierId: planType === 'purchase' ? material.defaultSupplierId : null,
        riskCode: riskCodes.length > 0 ? riskCodes.join(',') : null,
        status: 'suggested',
        version: 1,
        // 锁定标记跨运算继承（否则锁一次就失效）；未锁定的行不带该字段（0024 默认 0）
        ...(lock.carried ? { locked: true } : {}),
      });

      // 计划来源：独立需求（doc 53 · O7b：与运算同口径写实来源单号 + 登记占用）+ 上游展开
      if (item.independentDemand > 0) {
        const writes = buildRunDemandWrites({
          orgId: input.orgId,
          runId,
          // 重放读的是**原运算的冻结快照**（本文件头注第 1 条），登记的快照号必须是那一份，
          // 而不是本轮新写的 `snapshotNo`——否则「按同一份输入复现」这句话就落不到数上
          snapshotNo: original.snapshotNo,
          planId,
          materialId: item.materialId,
          independentDemand: item.independentDemand,
          allocated: item.allocated,
          documents: independentDemandDocsOf(item.materialId),
          occupiedAt: deps.clock.now().toISOString(),
          newSourceId: () => deps.ids.next('SRC'),
          allocationStartIndex: planAllocations.length,
        });
        planSources.push(...writes.sources);
        planAllocations.push(...writes.allocations);
      }

      for (const contribution of item.contributions) {
        const parentPlanId = planIdByMaterial.get(contribution.parentMaterialId) ?? null;
        planSources.push({
          sourceId: deps.ids.next('SRC'),
          planId,
          sourceType: 'upstream-explosion',
          sourceDocNo: null,
          parentPlanId,
          usage: contribution.usage,
          contribution: contribution.contribution,
        });
        if (parentPlanId) {
          planPaths.push({
            pathId: deps.ids.next('PATH'),
            runId,
            parentPlanId,
            childPlanId: planId,
            level: item.level,
            usage: contribution.usage,
            scrapRate: contribution.scrapRate,
            contribution: contribution.contribution,
            bomVersionNo: contribution.bomVersionNo,
          });
        }
      }
    }

    // 循环引用问题（A-3：构造器唯一一份，消息与改造前逐字一致）
    for (const cycle of exploded.cycles) {
      issues.push(cycleIssue({ issueId: deps.ids.next('ISS'), runId, cycle }));
    }

    /**
     * BOM 缺版本（B-7 / 10.3）：与 `runMrp` 同口径 —— 「展开阶段遇到缺版本即终止并报出问题，
     * **不做静默跳过**」，按 5.7.5 出「BOM 缺版本」问题（级别高：直接导致齐套缺口漏报）。
     */
    for (const gap of exploded.bomGaps) {
      const material = materialById.get(gap.materialId);
      if (!material) continue;
      const row = exploded.materials.find((item) => item.materialId === gap.materialId);
      issues.push(
        bomVersionMissingIssue({
          issueId: deps.ids.next('ISS'),
          runId,
          materialId: gap.materialId,
          materialCode: material.code,
          suggestedQty: row?.suggestedQty ?? 0,
          snapshotDate,
          versionNo: gap.versionNo,
        }),
      );
    }

    await deps.unitOfWork.transaction(async () => {
      await deps.planRepo.appendOrders(planOrders);
      await deps.planRepo.appendSources(planSources);
      // doc 53 · O7b：与计划行 / 来源行同事务（要么一起有、要么一起没有）
      // 即使本轮没有可登记的占用也照发一次调用：试算的写闸门断言要的是「每个写点都被接住」，
      // 用 `if` 跳过空批次会让那条断言变成「看运气」（doc 52 · 必须修 #2 的同一类盲点）
      await deps.planRepo.appendAllocationSources(planAllocations);
      await deps.planRepo.appendPaths(planPaths);
      await deps.planRepo.appendIssues(issues);
    });
    /** doc 39：与 runMrp 同口径——未收敛如实出问题行（不静默截断、不假装收敛） */
    if (!feedback.converged) {
      const codes = new Map<string, string>();
      for (const materialId of feedback.unresolvedMaterials) {
        const material = materialById.get(materialId);
        if (material) codes.set(materialId, material.code);
      }
      const unresolvedIds = feedback.unresolvedMaterials.length > 0 ? feedback.unresolvedMaterials : [...codes.keys()];
      for (const materialId of unresolvedIds) {
        issues.push(
          periodLotUnconvergedIssue({
            issueId: deps.ids.next('ISS'),
            runId,
            materialId,
            materialCode: codes.get(materialId) ?? materialId,
            passes: feedback.passes,
            unresolvedCount: unresolvedIds.length,
          }),
        );
      }
    }

    await endStage(evNet, 'succeeded');

    /* ── 阶段五：齐套 ── */
    const evKitting = await beginStage('kitting');
    /**
     * doc 49 · A-7：供给四项的组装改引 `kittingSupplyFor()`（原来这两个用例各抄一份 `sumByType`，
     * 逐字相同；视图再加第三份就变成三个来源）。算术一字未改（含 onHand 取计划行快照列）。
     */
    const kittingRows = planOrders.map((plan) => ({
      materialId: plan.materialId,
      demandQty: plan.suggestedQty,
      supply: kittingSupplyFor(plan.materialId, plan.onHand, supplyBatches),
    }));

    const parentsOf = new Map<string, { parentMaterialId: string; usage: number }[]>();
    for (const path of planPaths) {
      const parentOrder = planOrders.find((p) => p.planId === path.parentPlanId);
      const childOrder = planOrders.find((p) => p.planId === path.childPlanId);
      if (!parentOrder || !childOrder) continue;
      const list = parentsOf.get(childOrder.materialId) ?? [];
      list.push({ parentMaterialId: parentOrder.materialId, usage: path.usage });
      parentsOf.set(childOrder.materialId, list);
    }

    const rolled = rollUpShortages(kittingRows, parentsOf, baseDemandDate);
    const kittingRecords: KittingResultRecord[] = rolled.map((row) => ({
      kittingId: deps.ids.next('KIT'),
      runId,
      materialId: row.materialId,
      demandQty: row.demandQty,
      supplyQty: row.supplyQty,
      shortageQty: computeShortage(row.demandQty, row.supplyQty),
      shortageDemandDate: row.shortageDemandDate,
      affectedParentMaterialId: row.affectedParentMaterialId,
    }));

    await deps.unitOfWork.transaction(async () => {
      await deps.planRepo.appendKitting(kittingRecords);
    });
    await endStage(evKitting, 'succeeded');

    /* ── 重放运算完成：同样按当前快照自动生成 AI 建议（幂等；无手动生成端点；docs/96） ── */
    if (deps.aiSuggestionRepo !== undefined) {
      await generateAiSuggestions(
        {
          aiSuggestionRepo: deps.aiSuggestionRepo,
          materialRepo: deps.materialRepo,
          demandRepo: deps.demandRepo,
          paramsRepo: deps.paramsRepo,
          planRepo: deps.planRepo,
          runRepo: deps.runRepo,
          auditRepo: deps.auditRepo,
          unitOfWork: deps.unitOfWork,
          ids: deps.ids,
          clock: deps.clock,
        },
        { orgId: input.orgId, runId, operator: input.operator },
      );
    }

    /* ── 阶段六：完成 ── */
    const evDone = await beginStage('completed');
    task.stage = 'completed';
    task.progress = 100;
    task.endedAt = deps.clock.now().toISOString();
    await deps.runRepo.update(task);
    await endStage(evDone, 'succeeded');

    await deps.auditRepo.append({
      auditId: deps.ids.next('AUD'),
      orgId: input.orgId,
      operator: input.operator,
      objectType: '运算任务',
      objectId: runId,
      // 与 runMrp 记录 retryOfRunId 的方式一致：beforeValue 存被重放的原运算编号
      beforeValue: original.runId,
      afterValue: `重放原运算 ${original.runId}；计划行数 ${planOrders.length}`,
      occurredAt: deps.clock.now().toISOString(),
    });

    /* ── 对比：原运算计划行 vs 重放计划行 ── */
    const originalOrders = await deps.planRepo.listOrders(original.runId);
    const base = comparePlanOrders(originalOrders, planOrders);
    const inputHashDrifted = replayInputHash !== original.inputHash;

    const comparison: ReplayComparison = {
      ...base,
      originalRunId: original.runId,
      replayRunId: runId,
      originalSnapshotNo: original.snapshotNo,
      replaySnapshotNo: snapshotNo,
      originalAlgorithmVersion: original.algorithmVersion,
      algorithmVersion: ALGORITHM_VERSION,
      originalInputHash: original.inputHash,
      replayInputHash,
      inputHashDrifted,
      faithful: base.identical && !inputHashDrifted,
      warnings: [
        ...buildWarnings({ ...base, inputHashDrifted }),
        // 参数版本告警（A-2 / PRD 7.4 重放判定第三元素）：
        // 取不到原参数版本时回退到当前参数，必须显式告警，不得伪装成忠实重放
        ...(parameterResolution.warning ? [parameterResolution.warning] : []),
      ],
    };

    return { run: task, comparison };
  } catch (error) {
    // doc 91-② / 82-①：落库前过脱敏闸（原文只进 stderr；固定文本进可回读字段）
    task.stage = 'failed';
    task.progress = 0;
    task.errorMessage = redactInternalError(`replay:${input.orgId}`, error);
    task.endedAt = deps.clock.now().toISOString();
    await deps.runRepo.update(task);
    throw error;
  }
}
