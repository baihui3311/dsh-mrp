/**
 * 一次运算编排 —— R-11。
 *
 * 六阶段推进并写阶段事件；任一阶段失败则整次运算标记失败并保留错误信息；
 * 重试产生新快照而不是覆盖原快照；同一组织同一时刻只允许一个运算在跑。
 * 事务边界：运算按阶段提交。
 */
import { DomainError } from '../../domain/errors/codes';
import { addDays, resolveOrgTimeZoneFor, todayInTimeZone, type OrgTimeZoneSource } from '../../shared/date';
import { offsetDemand } from '../../domain/demand/offset';
/* doc 53 · O7b：占用登记的规则本体只有一份（与 A-8 视图回退摊分共用同一模块） */
import { buildRunDemandWrites, makeIndependentDemandDocs } from './demandWrites';
import { pruneSnapshotRetention } from './snapshotRetention';
import { explodeBom, type InventoryPosition } from '../../domain/engine/explode';
import { redactInternalError } from '../../domain/errors/redact';
import { backwardSchedule, type WorkingCalendar } from '../../domain/engine/backwardSchedule';
import { applyBomOffsets } from '../../domain/engine/bomOffset';
import { computePeriodLots, normalizePeriodLotBasis, type PeriodLotResult } from '../../domain/engine/periodLotSizing';
import {
  explodeWithPeriodFeedback,
  periodFeedbackStageDetail,
} from '../../domain/engine/periodFeedback';
import { workingCalendarFromRecord } from '../../domain/masterdata/workCalendar';
import { computeShortage, kittingSupplyFor, rollUpShortages } from '../../domain/engine/kitting';
import { generateAiSuggestions } from './aiSuggestions';
/* M1 · A-2：批量规则（运算参数）接线到内核；A-3：问题清单构造器唯一一份 */
import { normalizeLotSizingRule } from '../../domain/plan/runParameters';
import {
  bomVersionMissingIssue,
  cycleIssue,
  lockedConflictIssue,
  noSupplierIssue,
  overdueIssue,
  periodLotUnconvergedIssue,
} from '../../domain/plan/issues';
/* doc 41 · A-5：锁定判定与措辞唯一一份在 `domain/plan/planLock.ts`，两个用例共用（重放逐值复现的前提） */
import { applyLock, collectLockedLines, lockCarryNote, lockConflictBasis } from '../../domain/plan/planLock';
import { selectPriorRun } from '../../domain/plan/priorRun';
/* doc 54 · O8a：库存快照取数选择（选法唯一一份在 `domain/supply/inventorySnapshot.ts`） */
import {
  INVENTORY_SAMPLE_SOURCE_WARNING,
  selectInventorySourceSnapshot,
} from '../../domain/supply/inventorySnapshot';
import type {
  AiSuggestionRepo,
  AuditRepo,
  Clock,
  IdGenerator,
  IssueRecord,
  KittingResultRecord,
  MaterialRepo,
  BomRepo,
  CalendarRepo,
  CustomerRepo,
  DemandRepo,
  PlanOrderRecord,
  PlanRepo,
  PlanAllocationSourceRecord,
  PlanSourceRecord,
  ExplosionPathRecord,
  RunParametersRepo,
  RunRepo,
  RunStage,
  RunTaskRecord,
  SnapshotRepo,
  SupplyBatchRecord,
  SupplyRepo,
  UnitOfWork,
} from '../ports/repositories';

/** 运算内核版本：算法变更时升版，用于判断能否重放 */
export const ALGORITHM_VERSION = '2026.12.3';
/**
 * 批29 · 算法语义版本线：`>= 2026.12.3` 的运算**按需求时点对齐冲抵供应**
 * （带预计入库日的供应批次按期间归期，第三周入库不冲第一周缺口）；
 * `2026.12.2` 及以前 = 旧语义（扁平在途期初一次性冲抵）。历史重放按原轮版本选语义（`replayRun`）。
 */
export const SUPPLY_DATED_SEMANTIC_SINCE = '2026.12.3';

/**
 * 供应批次 → 「物料 → 带预计入库日的期间供应」（批29 · 2026.12.3 语义，`runMrp` 与 `replayRun` 共用一份）。
 * 只收「非现存」三类的有日期批次：现存（`on-hand`）已在 `onHand` 里、无日期批次无法归期（按旧口径留在扁平在途）。
 * 传入 `periodLotSizing` 的 `supply` 后，该物料的扁平 `inTransit` 不再重复计入
 * （PRD 5.7.4：采购在途 + 生产在制批次之和 = 该行预计入库）。
 */
export function buildDatedSupplyByMaterial(
  batches: readonly Pick<SupplyBatchRecord, 'materialId' | 'supplyType' | 'qty' | 'expectedDate'>[],
): ReadonlyMap<string, readonly { date: string; qty: number }[]> {
  const map = new Map<string, { date: string; qty: number }[]>();
  for (const batch of batches) {
    if (batch.expectedDate === null) continue;
    if (batch.supplyType === 'on-hand') continue;
    if (!(batch.qty > 0)) continue;
    const list = map.get(batch.materialId);
    const entry = { date: batch.expectedDate, qty: batch.qty };
    if (list) list.push(entry);
    else map.set(batch.materialId, [entry]);
  }
  return map;
}

export interface Hasher {
  /** 输入变化即哈希变化 */
  sha256Hex(input: string): string;
}

export interface RunMrpDeps {
  readonly materialRepo: MaterialRepo;
  readonly bomRepo: BomRepo;
  readonly calendarRepo: CalendarRepo;
  readonly customerRepo: CustomerRepo;
  readonly demandRepo: DemandRepo;
  readonly supplyRepo: SupplyRepo;
  readonly snapshotRepo: SnapshotRepo;
  readonly runRepo: RunRepo;
  readonly planRepo: PlanRepo;
  readonly paramsRepo: RunParametersRepo;
  readonly auditRepo: AuditRepo;
  readonly unitOfWork: UnitOfWork;
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly hasher: Hasher;
  /**
   * 组织时区（PRD 7.7：快照日取发起运算的组织时区当日）。
   * 支持静态字符串（单组织 / 测试）或按组织取时区的 resolver（多组织：organization.timezone）。
   */
  readonly orgTimeZone: OrgTimeZoneSource;
  /**
   * docs/96 · M3：AI 建议仓储（可选）。传入时在运算完成路径自动按当前快照生成
   * AI 建议（同一快照幂等、不重复、不复活已驳回）；缺省时跳过（既有单测假件不受影响）。
   */
  readonly aiSuggestionRepo?: AiSuggestionRepo;
  /**
   * doc 60 · 裁决③：快照留存额度来源（许可 `limits.snapshotRetention`，单位 = **份**）。
   * 缺省 / 非正整数 ⇒ 本轮不清理（原因由 `pruneSnapshotRetention` 原样报出）。
   */
  readonly snapshotRetentionOf?: () => number | null | Promise<number | null>;
  /**
   * 归档文件落点（装配层给路径；内核不碰文件系统）。
   * **没给就不清理**：删数据必须先有可查的 NDJSON 归档，无痕删除比不清理更坏。
   */
  readonly snapshotArchiveFileFor?: (orgId: string, snapshotNo: string) => string;
  /**
   * doc 90 · 毛需求制分支（用户裁决「个人版=纯毛需求，不关联进销存」）：`true` =
   * 运算跳过**供应侧全部输入**（库存快照取数/供应批次/在途读数），BOM 直接展开后
   * 毛需求即净需求（净需求 = 企业版能力；库存/在途改走接口拉取——**本批只留缝不实现**，
   * 缝位 = 本开关 + `requirementsSourcingNote` 警告行）。缺省 `false` = 企业版净需求路径逐值不变。
   */
  readonly grossRequirementsOnly?: boolean | Promise<boolean>;
  /** doc 90 · 毛需求制分支：跳过供应侧后写进阶段留痕/警告的口径句（装配层给，避免用例层拼文案） */
  readonly requirementsSourcingNote?: string;
}

export interface RunMrpInput {
  readonly orgId: string;
  readonly operator: string;
  /** 重试时传入原运算编号：产生新快照，不覆盖原快照 */
  readonly retryOfRunId?: string;
}

const STAGE_SEQUENCE: readonly RunStage[] = [
  'snapshot',
  'offset',
  'explode',
  'net-requirement',
  'kitting',
  'completed',
];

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

export async function runMrp(deps: RunMrpDeps, input: RunMrpInput): Promise<RunTaskRecord> {
  // ④ 同一组织同一时刻只允许一个运算在跑
  const running = await deps.runRepo.findRunning(input.orgId);
  if (running) {
    throw new DomainError(
      'RUN_ALREADY_RUNNING',
      `组织 ${input.orgId} 已有运算在跑（${running.runId}），同一时刻只允许一个运算。`,
      { runId: running.runId },
    );
  }

  const params = await deps.paramsRepo.get(input.orgId);
  // PRD 7.7：快照日取「发起运算的组织」时区当日（不是服务器本地日 / 固定时区）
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
    /* ── 阶段一：取快照 ── */
    const evSnapshot = await beginStage('snapshot');
    const materials = await deps.materialRepo.listByOrg(input.orgId);
    const materialById = new Map(materials.map((m) => [m.materialId, m]));
    const orders = await deps.demandRepo.listOrders(input.orgId);
    const forecasts = await deps.demandRepo.listForecasts(input.orgId);
    const batches = await deps.demandRepo.listForecastBatches(input.orgId);
    const versions = await deps.bomRepo.listVersions(input.orgId);
    const bomLines = await deps.bomRepo.listLines(input.orgId);
    /**
     * doc 54 · O8a（PRD 5.5.1「快照落库后不可修改，重算只能引用快照」）。
     *
     * 改造前这里读的是 `snapshotNo` —— 本轮刚生成的那个号，而**没有任何一条通道往它写过库存行**
     * （docs/91 未尽项 3 把写端点推到 M4），于是每次新运算读到的都是空图：
     * 即时库存 / 在途 / 已分配全为 0 ⇒ 净需求 = 毛需求，doc 53 的占用登记也天然不会触发。
     * 现在按「本组织最新的**有库存行的**快照」取数（选法唯一一份在 `selectInventorySourceSnapshot`），
     * 取不到才退回本轮号（与改造前逐值一致：本轮没有行就是没有，不拿上一轮的数凑）。
     *
     * 读法仍走 `supplyRepo.listInventory`：试算 (`runWhatIf`) 正是靠代理这个方法来把输入冻结到基线快照，
     * 换新读法会让试算悄悄改吃最新库存 —— 那正是 doc 48 立「输入冻结」要防的事。
     */
    /**
     * doc 59 · 必须修 #2（报告 58 §1）：候选清单在**数据层就按「真实优先」排好**
     * （含 `is_sample=0` 行的快照排在前），这里只取第一份 ⇒ 用户录入 / 导入的真实库存
     * 不会被示例库里日期更大的那份静默盖过。
     * 只由示例行构成的快照仍会被选中（本组织确实只有它），但必须留下两件事：
     *  ① `inputContainsSampleData=true`（PRD 8.2 / 8.4.9「输入含示例数据 ⇒ 结果整体视为示例结果」，
     *     改造前这一项只看物料/订单/预测，**吃示例库存的一轮可能不被标为示例**）；
     *  ② 阶段留痕写明「库存来源是示例快照」+ 告警句，让"示例库盖过真实库存"不可能静默发生。
     */
    /*
     * doc 90 · 毛需求制分支：`grossRequirementsOnly === true`（个人版）⇒ 跳过供应侧取数
     * （不选快照、不读供应批次/在途/占用），`inventory = []` ⇒ 净需求恒等于毛需求
     * （netRequirement 内核不变——供零即毛）。缝位注释：净需求的库存/在途改走
     * 「接口拉取客户现有系统」时，只改这一段取数实现，内核零改动（挂账 V2.29+）。
     */
    const grossOnly = (await deps.grossRequirementsOnly) === true;
    const inventorySource = grossOnly
      ? null
      : selectInventorySourceSnapshot(
          await deps.snapshotRepo.listInventorySnapshotSources(input.orgId),
        );
    const inventorySourceSnapshotNo = grossOnly ? snapshotNo : (inventorySource?.snapshotNo ?? snapshotNo);
    const inventorySourceIsSample = grossOnly ? false : (inventorySource?.sampleOnly === true);
    const inventory: Map<string, InventoryPosition> = grossOnly
      ? new Map()
      : await deps.supplyRepo.listInventory(input.orgId, inventorySourceSnapshotNo);
    const supplyBatches: Awaited<ReturnType<typeof deps.supplyRepo.listSupplyBatches>> = grossOnly
      ? []
      : await deps.supplyRepo.listSupplyBatches(input.orgId, snapshotNo);
    /**
     * 批29 · 供应时点（算法语义 2026.12.3+）：**带预计入库日的供应**按需求期间归期冲抵——
     * 第三周入库不得冲第一周缺口。只取「非现存」三类的有日期批次
     * （PRD 5.7.4：采购在途 + 生产在制 + 内部确认计划；现存批次已含在 onHand 里）。
     * 传入 `periodLotSizing` 后该物料的扁平 `inTransit` 不再重复计入（批次之和即预计入库）。
     * grossOnly（标准版）不读供应 ⇒ 恒为空 map，行为与批28 前一致。
     */
    const datedSupplyByMaterial = buildDatedSupplyByMaterial(supplyBatches);
    const exceptions = await deps.calendarRepo.listExceptions(params.calendarId);
    // docs/25 · 第 2 项（item 9）：组织级周工作模式落库后，把本次运算所用日历的
    // `defaultWorkingDays`（7 日逐日）真正送进倒排；旧数据 / 缺省回落周一至周五（既有结果不变）。
    const calendars = await deps.calendarRepo.listCalendars(input.orgId);
    const calendarRecord = calendars.find((c) => c.calendarId === params.calendarId);

    const priorRun = await selectPriorRun(deps.runRepo, input.orgId, task);
    const priorOrders = priorRun ? await deps.planRepo.listOrders(priorRun.runId) : [];
    const lockedLines = collectLockedLines(priorOrders);
    const frozenInput = JSON.stringify({
      snapshotDate, materials, orders, forecasts, batches, versions, bomLines,
      inventory: [...inventory], inventorySourceIsSample, supplyBatches, grossOnly,
      params, calendarRecord, exceptions, locks: [...lockedLines],
    } satisfies import('../ports/repositories').FrozenRunInput);
    const inputHash = deps.hasher.sha256Hex(frozenInput);
    task.inputHash = inputHash;
    // 输入含示例数据 → 结果整体视为示例结果
    task.inputContainsSampleData =
      materials.some((m) => m.isSample) ||
      orders.some((o) => o.isSample) ||
      forecasts.some((f) => f.isSample) ||
      // doc 59 · 必须修 #2：库存来源是示例快照也算「输入含示例数据」
      inventorySourceIsSample;

    /**
     * 输入冻结落地：本轮实际引用的库存位**复制进本轮快照号**（只追加，与快照头同事务）。
     * 为什么复制而不是让 `run_task` 直接指向来源快照：本轮的输入哈希、重放与留存都以
     * 「本轮那一份」为锚；指向共享的来源快照会让两轮运算共用同一批行，追溯就断了。
     * 本轮无来源（空图）时仍然调用一次写口 —— 空批次跳过会让 doc 52 的写点等集断言变成看运气。
     */
    const frozenInventoryLines =
      inventorySourceSnapshotNo === snapshotNo
        ? []
        : [...inventory.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([materialId, position]) => ({
              lineId: deps.ids.next('ISL'),
              snapshotNo,
              orgId: input.orgId,
              materialId,
              onHand: position.onHand,
              inTransit: position.inTransit,
              allocated: position.allocated,
              /**
               * 冻结行的示例标记**继承来源快照**（doc 59 · 必须修 #2）：
               * 一律写 false 会让「从示例快照复制来的本轮行」变成真实数据，
               * 下一轮按「真实优先」排序时就会被这份副本盖过 —— 等于把示例库存洗白成真实库存。
               */
              isSample: inventorySourceIsSample,
            }));

    await deps.unitOfWork.transaction(async () => {
      await deps.snapshotRepo.append({
        snapshotNo,
        organizationId: input.orgId,
        snapshotDate,
        inputHash,
        frozenInput,
        createdAt: deps.clock.now().toISOString(),
      });
      await deps.snapshotRepo.appendInventoryLines(frozenInventoryLines);
    });
    await endStage(
      evSnapshot,
      'succeeded',
      // `endStage` 的形参顺序是 (event, result, errorCode, detail)：errorCode 必须显式给 null，
      // 否则这句留痕会被当成错误码写进去（本批实测第一次就踩了这条：detail 为 null、errorCode 变成那句话）
      null,
      // 0023 的阶段明细列：把「这一轮引用了哪份快照、冻了几行」写进运算详情；
      // 否则用户只看到一个空图结果，不知道空在哪一步
      `库存来源快照 ${inventorySourceSnapshotNo}｜冻结 ${String(frozenInventoryLines.length)} 行` +
        (inventorySourceSnapshotNo === snapshotNo ? '（本组织还没有任何含库存行的快照，本轮即时库存按 0 计）' : '') +
        (inventorySourceIsSample ? `｜${INVENTORY_SAMPLE_SOURCE_WARNING}` : ''),
    );

    /* ── 阶段二：冲销 ── */
    const evOffset = await beginStage('offset');
    const sourceByBatch = new Map(batches.map((b) => [b.batchId, b.source]));
    /** 预测批次标识 → 批次号（doc 53 · O7b：来源单号与占用登记都要落到**单号**而不是内部标识） */
    const batchNoById = new Map(batches.map((b) => [b.batchId, b.batchNo]));
    // 逾期未结需求保留，远期需求不参加本轮冲销。
    const cutoff = addDays(snapshotDate, params.horizonWeeks * 7);
    const mps = params.planLevel === 'mps';
    const inScope = (id: string) => !mps || materialById.get(id)?.materialType === 'finished';
    const offsetResult = offsetDemand({
      runId,
      orders: orders.filter(o => o.deliveryDate < cutoff && inScope(o.materialId)),
      forecasts: forecasts.filter(f => f.weekBucketStart < cutoff && inScope(f.materialId)),
      forecastSourceByBatch: sourceByBatch,
      /**
       * 批28 · P0-1 验收④：稳定业务行序——同桶内按**业务批号**排序（重导换代理主键不改匹配顺序）。
       * 与 `runMrp` 同口径的重放侧接线见报告 120 §遗留（`replayRun` 属第 7 项在跑批范围，本批不动）。
       */
      forecastBatchNoByBatch: batchNoById,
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
    /** 独立需求最早日（改造前口径：订单交付日 / 预测周桶取最早），回灌每轮都用同一份 */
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
    /** 本物料的分期独立需求：订单剩余按交付日、预测剩余按周桶（两者都是既有期间口径） */
    const independentDemandOf = (materialId: string): { date: string; qty: number }[] => [
      ...offsetResult.orders
        .filter((line) => line.materialId === materialId && line.status === 'approved' && line.remainingQty > 0)
        .map((line) => ({ date: line.deliveryDate, qty: line.remainingQty })),
      ...offsetResult.forecasts
        .filter((line) => line.materialId === materialId && line.remainingQty > 0)
        .map((line) => ({ date: line.weekBucketStart, qty: line.remainingQty })),
    ];

    /**
     * 同一份独立需求的**带单据身份**读法（doc 53 · O7b 裁决②③）：
     * 构造器唯一一份在 `demandWrites.ts`，重放走同一个函数 ⇒ 两侧不可能各算一套需求行。
     */
    const independentDemandDocsOf = makeIndependentDemandDocs(offsetResult, batchNoById);

    /**
     * doc 41 · A-5：上一轮**已完成**运算里被锁定的计划行（PRD 6.4「锁定行不被重算覆盖」）。
     * 基准取本组织最近一次已完成运算（与例外工作台的「提前 / 延后」同一份基准选择），
     * 取不到就没有锁定保护——不拿「没查到」当「没锁定」之外的任何推断。
     * 锁定量同时喂给展开层（`lockQtyOverrides`），否则会出现
     * 「本行按锁定值落库、子件却按本轮计算量备料」的两套数（doc 39 刚修掉的那类分叉）。
     */
    const lockQtyOverrides = new Map<string, number>();
    for (const [materialId, line] of lockedLines) lockQtyOverrides.set(materialId, line.suggestedQty);

    /** 一轮展开（`overrides = null` 即改造前口径） */
    const explodeOnce = (overrides: ReadonlyMap<string, number> | null) =>
      explodeBom({
        snapshotDate,
        materials: materialById,
        bomVersions: versions,
        bomLines,
        independentGross: offsetResult.grossByMaterial,
        mps,
        substitute: !grossOnly && params.substituteStrategy === 'when-short',
        inventory,
        includeScrap: params.includeScrap,
        // A-2：批量规则（运算参数 5.6.1）接进内核；展示串归一到 'all-configured'，
        // 归一不了（非法值）时传 null → 内核按 7.4 顺序应用全部已配置规则（改造前口径）
        lotSizingRule: normalizeLotSizingRule(params.lotSizingRule),
        // doc 39：回灌轮用上一轮的期间合并量向下传导子件贡献
        suggestedQtyOverride: overrides,
      });

    /**
     * 一轮展开 → 需求日（含 A-1 偏置）→ 每个物料的期间合并结果。
     * 阶段四直接复用这里算出的 `offsetDates` 与 `lots`，**不在循环外重算第二遍**
     * （重算就是两套口径，回灌轮次一多必然对不上）。
     */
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
          // 批29 · 供应时点：有带日期批次的物料按期归期冲抵（该物料扁平在途不再重复计入）
          supply: datedSupplyByMaterial.get(item.materialId),
          safetyStock: item.safetyStock,
          minOrderQty: material.minOrderQty,
          packMultiple: material.packMultiple,
          fixedLot: material.fixedLot,
          lotSizingRule: normalizeLotSizingRule(params.lotSizingRule),
        });
        lots.set(item.materialId, lot);
        mergedQty.set(item.materialId, lot.totalSuggestedQty);
        // doc 41 · A-5：锁定行的合并量直接取锁定值，回灌循环因此不会把它抬回本轮算出的量
        const lockedLine = lockedLines.get(item.materialId);
        if (lockedLine !== undefined) mergedQty.set(item.materialId, lockedLine.suggestedQty);
      }
      return { mergedQty, detail: { offsetDates, lots } };
    };

    /**
     * doc 39 · 用户裁决「修：二次展开回灌」。
     * `off` 时合计建议量恒等于展开层自己凑整的那个数，回灌只是重复计算 ——
     * 因此**关闭路径不做多轮**，与改造前逐值相同（含明细顺序）；开启时走不动点循环。
     */
    const feedback =
      periodLotBasis === 'off'
        ? (() => {
            // 基准关闭时没有回灌循环，锁定量靠这一份 override 传给展开层；
            // 没有任何锁定行时它是空 map → `explodeBom` 逐值等同改造前的 `null`（等值前提）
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
    const blocking: IssueRecord[] = [];
    // 循环引用问题（A-3：构造器唯一一份，消息与改造前逐字一致）
    const demanded = new Set(exploded.materials.filter(row => row.grossRequirement > 0).map(row => row.materialId));
    for (const cycle of exploded.cycles) {
      if (!cycle.some(id => demanded.has(id) && materialById.get(id)?.acquisition !== 'purchase')) continue;
      blocking.push(cycleIssue({ issueId: deps.ids.next('ISS'), runId, cycle }));
    }

    /**
     * BOM 缺版本（B-7 / 10.3）：「展开阶段遇到缺版本即终止并报出问题，**不做静默跳过**」。
     * 改造前缺版本的物料被内核 `continue` 掉，缺口随之漏报且无任何提示；
     * 现在按 5.7.5 出「BOM 缺版本」问题（级别高：直接导致齐套缺口漏报）。
     */
    for (const gap of exploded.bomGaps) {
      const material = materialById.get(gap.materialId);
      if (!material) continue;
      const row = exploded.materials.find((item) => item.materialId === gap.materialId);
      blocking.push(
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

    if (blocking.length) {
      const message = blocking.map(issue => issue.message).join('；');
      await deps.planRepo.appendIssues(blocking);
      await endStage(evExplode, 'failed', 'VALIDATION_FAILED', message);
      throw new DomainError('VALIDATION_FAILED', message);
    }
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
    /**
     * doc 39：需求日（A-1 偏置）与每物料的期间合并结果**直接取回灌收敛后的那一轮**，
     * 阶段四不再自己算第二遍 —— 否则「展开用的量」与「计划行用的量」又是两套口径。
     */
    const { offsetDates, lots: periodLotsByMaterial } = feedback.analysis.detail;

    const planOrders: PlanOrderRecord[] = [];
    const planSources: PlanSourceRecord[] = [];
    /** doc 53 · O7b（迁移 0025）：逐单占用登记，与计划行 / 来源行同事务落库 */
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

      /**
       * 期间批量凑整（PRD 7.4 第五条）：取回灌收敛那一轮已算好的结果（doc 39），
       * 不在这里重算 —— 重算会把「收敛用的量」与「计划行落库的量」拆成两套。
       */
      const periodLots = periodLotsByMaterial.get(item.materialId) ?? computePeriodLots({
        basis: periodLotBasis,
        independent: independentDemandOf(item.materialId),
        upstream: [],
        onHand: item.onHand,
        inTransit: item.inTransit,
        allocated: item.allocated,
        // 批29 · 供应时点：与回灌轮同一份带日期供应（两处不得各算一套）
        supply: datedSupplyByMaterial.get(item.materialId),
        safetyStock: item.safetyStock,
        minOrderQty: material.minOrderQty,
        packMultiple: material.packMultiple,
        fixedLot: material.fixedLot,
        lotSizingRule: normalizeLotSizingRule(params.lotSizingRule),
      });
      const lotSuggestedQty = periodLots.totalSuggestedQty > 0 ? periodLots.totalSuggestedQty : item.suggestedQty;
      const lotRoundingBasis = periodLots.groups.length > 0 ? periodLots.basisNote : item.roundingBasis;

      /**
       * doc 41 · A-5：锁定行**不被本轮重算覆盖**（PRD 6.4）。
       * 量 / 需求日 / 最晚下单日三值取锁定行；与本轮算得的不一致时出一条 EX-09 承接问题行
       * （两侧数值原样写进依据）。判定与措辞都在 `domain/plan/planLock.ts`，本处只接线。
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

      // 四层计划清单：主生产计划 / 自制件 / 采购 / 委外（PRD 5.7.1）
      // 顶层且无上游展开贡献的自制件为主生产计划；有上游贡献的自制件归自制件层
      const planType: PlanOrderRecord['planType'] =
        material.acquisition === 'purchase'
          ? 'purchase'
          : material.acquisition === 'subcontract'
            ? 'subcontract'
            : item.upstreamContribution > 0
              ? 'self-made'
              : 'mps';

      // 风险码：缺少供应商（采购层且无默认供应商）
      // A-3：问题行改由 `domain/plan/issues.ts` 的构造器产出（消息与级别口径唯一一份，
      // 与改造前的字面量逐字一致，输出不变）
      const riskCodes: string[] = [];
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
      // 逾期按**落库值**判：锁定行的日期是计划员锁定的那一天，不能拿被覆盖前的算得值报逾期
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
        // 批29 · 供应时点：净需求取期间合并结果（含带日期供应的冲抵），与建议量同一套口径——
        // 否则会出现「毛 584 / 净 584 / 建议 84」的自相矛盾行（off 基准下两者逐值相同，仅供应时点/分期时不同）
        netRequirement: periodLots.totalNetRequirement,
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

      // 计划来源：独立需求（doc 53 · O7b：写实来源单号）+ 上游展开
      if (item.independentDemand > 0) {
        const writes = buildRunDemandWrites({
          orgId: input.orgId,
          runId,
          snapshotNo,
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

    await deps.unitOfWork.transaction(async () => {
      await deps.planRepo.appendOrders(planOrders);
      await deps.planRepo.appendSources(planSources);
      // doc 53 · O7b：占用登记与计划行同事务（要么一起有、要么一起没有，不允许出现「有计划行没登记」的半套）
      // 即使本轮没有可登记的占用也照发一次调用：试算的写闸门断言要的是「每个写点都被接住」，
      // 用 `if` 跳过空批次会让那条断言变成「看运气」（doc 52 · 必须修 #2 的同一类盲点）
      await deps.planRepo.appendAllocationSources(planAllocations);
      await deps.planRepo.appendPaths(planPaths);
      await deps.planRepo.appendIssues(issues);
    });
    /**
     * doc 39：回灌撞到迭代上限或检出量振荡 → **如实出高优先级问题行**，
     * 不静默截断、也不把最后一轮结果当成已收敛值悄悄用掉（结果仍落库，供人工核对）。
     */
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

    /* ── 运算完成后：规则引擎按当前快照自动生成 AI 建议（docs/96） ──
     * 幂等由 `ai_suggestion` 唯一键 (org, run, suggestion_key) + 用例层「已存在即跳过」保证；
     * 已驳回建议保持终态不复活。无手动生成端点；四层边界：这里只调应用层用例。 */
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

    /**
     * doc 60 · 裁决③：留存裁剪挂在**运算收尾**（本轮快照与 `run_task` 都已落库，
     * 所以「本轮那份」天然是被引用状态，不会被自己清掉）。
     * 三条保护线见 `snapshotRetention.ts` 头注；结果写一条审计而不是新增阶段事件
     * （`RunStage` 枚举不扩 ⇒ 0 新增状态值）。
     */
    /*
     * doc 81 · O9 必须修 #3：留存裁剪是**收尾动作**，与运算成败无关——
     * 归档目录不可写 / 磁盘满这类文件系统错误**不得**把已经算完、已经落库的运算标成
     * `failed`（外层 catch 会把原始 FS/驱动文本写进 `task.errorMessage`；这条路径
     * 直写库不经过 router，报告 61 的路由层脱敏白名单盖不住它）。
     * 失败形状：本轮照常 `completed` + 一条「裁剪失败」审计（**固定业务文案，不回显 FS 原文**，doc 61 口径）；
     * 审计自身也失败时只吞掉（宁可少一条账，不可把好运算标坏）。
     */
    try {
      const retentionOutcome = await pruneSnapshotRetention(
        { snapshotRepo: deps.snapshotRepo, unitOfWork: deps.unitOfWork },
        {
          orgId: input.orgId,
          retention: (await deps.snapshotRetentionOf?.()) ?? null,
          archiveFileFor: deps.snapshotArchiveFileFor,
        },
      );
      await deps.auditRepo.append({
        auditId: deps.ids.next('AUD'),
        orgId: input.orgId,
        operator: input.operator,
        objectType: 'snapshot-retention',
        objectId: runId,
        beforeValue: `${String(retentionOutcome.candidateCount)} 份候选｜额度 ${String(retentionOutcome.retention ?? '未配置')}`,
        afterValue:
          `${retentionOutcome.reason}｜清理 ${String(retentionOutcome.archived.length)} 份` +
          `｜额度外因引用保留 ${String(retentionOutcome.keptBeyondQuota)} 份`,
        occurredAt: deps.clock.now().toISOString(),
      });
    } catch (retentionError) {
      // 脱敏：不透传 retentionError 原文（EACCES / ENOSPC / 绝对路径一律不进库）
      try {
        await deps.auditRepo.append({
          auditId: deps.ids.next('AUD'),
          orgId: input.orgId,
          operator: input.operator,
          objectType: 'snapshot-retention',
          objectId: runId,
          beforeValue: null,
          afterValue:
            '留存裁剪失败（文件系统错误，已脱敏）：本轮运算结果不受影响；历史快照未清理，' +
            '请检查归档目录权限与磁盘空间后人工处理或重跑一轮',
          occurredAt: deps.clock.now().toISOString(),
        });
      } catch {
        /* 审计兜底也失败：吞掉，completed 不受影响 */
      }
      void retentionError;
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
      beforeValue: input.retryOfRunId ?? null,
      afterValue: `计划行数 ${planOrders.length}`,
      occurredAt: deps.clock.now().toISOString(),
    });

    return task;
  } catch (error) {
    // doc 91-② / 82-①：落库前过脱敏闸（原文只进 stderr；固定文本进可回读字段）
    task.stage = 'failed';
    task.progress = 0;
    task.errorMessage = redactInternalError(`run:${input.orgId}`, error);
    task.endedAt = deps.clock.now().toISOString();
    await deps.runRepo.update(task);
    throw error;
  }
}

export { STAGE_SEQUENCE };
