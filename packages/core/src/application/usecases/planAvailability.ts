/**
 * 可满足性视图的取数组装 —— PRD 5.7.3 追加段 / 报告 33 A-7 / 裁决 C-5（措辞禁用 ATP）。
 *
 * 判定本体是纯函数 `domain/engine/availability.ts`，本文件只负责**把输入喂成和 5.7.3 一样**：
 *  - 需求数量、现存、已分配、需求日 → **计划行本身**（运算落库的冻结值，不重算）；
 *  - 供给四项 → `kittingSupplyFor()`（与 `runMrp` / `replayRun` 阶段五同一份组装）；
 *  - 到货批次 → 同物料供应批次的预计到货日（在途 / 在制 / 已确认计划）；
 *  - 工作日判定 → `params.calendarId` 那张日历经 `workingCalendarFromRecord()`（与 PRD 7.6 倒排同一份）；
 *  - 「今天」→ 组织时区当日（PRD 7.7，与运算快照日同一份口径）。
 *
 * 为什么单独成一个用例而不是写在路由里：判定要能被内存假件直接测（手算等值），
 * 而且将来 MCP 工具 / 导出要引的是同一份组装，不是路由里的第二份代码。
 *
 * 只读：不写任何表，不新增单据 / 对象 / 状态，路径里没有一个版本分支。
 */
import { DomainError } from '../../domain/errors/codes';
import { AVAILABILITY_LABEL, computeAvailability, type AvailabilityView } from '../../domain/engine/availability';
import { kittingSupplyFor } from '../../domain/engine/kitting';
import { workingCalendarFromRecord } from '../../domain/masterdata/workCalendar';
import { resolveOrgTimeZoneFor, todayInTimeZone, type OrgTimeZoneSource } from '../../shared/date';
import type {
  CalendarRepo,
  PlanOrderRecord,
  PlanRepo,
  RunParametersRepo,
  RunRepo,
  SupplyRepo,
} from '../ports/repositories';

export interface PlanAvailabilityDeps {
  readonly planRepo: PlanRepo;
  readonly runRepo: RunRepo;
  readonly supplyRepo: SupplyRepo;
  readonly paramsRepo: RunParametersRepo;
  readonly calendarRepo: CalendarRepo;
  readonly clock: { now(): Date };
  readonly orgTimeZone: OrgTimeZoneSource;
}

export interface PlanAvailabilityInput {
  readonly orgId: string;
  readonly planId: string;
}

export interface PlanAvailabilityResult {
  readonly plan: {
    readonly planId: string;
    readonly materialId: string;
    readonly materialCode: string;
    readonly materialName: string;
    readonly planType: string;
    readonly demandQty: number;
    readonly demandDate: string;
    readonly status: string;
  };
  /** 视图依据的运算（含阶段：未完成的运算其计划行可能是半截的，界面要把这条念出来） */
  readonly basedOnRun: {
    readonly runId: string;
    readonly snapshotNo: string;
    readonly stage: string;
    readonly parameterVersion: string;
  };
  /** 组织时区下的「今天」（承诺起点） */
  readonly today: string;
  readonly calendarId: string;
  readonly availability: AvailabilityView;
  /** 能力边界措辞（服务端直发，屏侧 / 导出引这一份，别再写近似话） */
  readonly scopeNote: string;
}

/** 措辞里必须常驻的两句（对外能力宣称的边界，屏侧 / 导出引同一份） */
export const AVAILABILITY_SCOPE_NOTE =
  `${AVAILABILITY_LABEL}只回答「按现有供应与已确认计划，物料上能给多少、最早哪天能给」，不校验产线负荷（不含产能承诺）。`;

export async function getPlanAvailability(
  deps: PlanAvailabilityDeps,
  input: PlanAvailabilityInput,
): Promise<PlanAvailabilityResult> {
  const plan: PlanOrderRecord | null = await deps.planRepo.findOrder(input.planId);
  // 跨组织与「不存在」给同一个结果（不泄露别组织有这一行）
  if (!plan || plan.orgId !== input.orgId) {
    throw new DomainError('NOT_FOUND', `计划行 ${input.planId} 不存在或不属于当前组织。`, { planId: input.planId });
  }
  const run = await deps.runRepo.findById(plan.runId);
  if (!run) {
    throw new DomainError('NOT_FOUND', `计划行 ${plan.planId} 指向的运算 ${plan.runId} 已不存在，无法给出可满足性。`, {
      planId: plan.planId,
      runId: plan.runId,
    });
  }

  const batches = await deps.supplyRepo.listSupplyBatches(input.orgId, run.snapshotNo);
  // 停用批次已被仓储滤掉（`repositories/supply.ts:243` 的 `voided = 0`），这里只按物料收口
  const mine = batches.filter((batch) => batch.materialId === plan.materialId);
  const supply = kittingSupplyFor(plan.materialId, plan.onHand, mine);
  const arrivals = mine
    .filter((batch) => batch.supplyType !== 'on-hand')
    .map((batch) => ({
      batchNo: batch.batchNo,
      supplyType: batch.supplyType as
        | 'purchase-in-transit'
        | 'production-wip'
        | 'internal-confirmed-plan',
      qty: batch.qty,
      expectedDate: batch.expectedDate ?? null,
      sourceDocNo: batch.sourceDocNo ?? null,
    }));

  const params = await deps.paramsRepo.get(input.orgId);
  const calendars = await deps.calendarRepo.listCalendars(input.orgId);
  const calendarRecord = calendars.find((item) => item.calendarId === params.calendarId);
  const exceptions = calendarRecord
    ? await deps.calendarRepo.listExceptions(calendarRecord.calendarId)
    : [];
  const calendar = workingCalendarFromRecord(calendarRecord, exceptions);

  const orgTimeZone = await resolveOrgTimeZoneFor(deps.orgTimeZone, input.orgId);
  const today = todayInTimeZone(orgTimeZone, deps.clock.now());

  return {
    plan: {
      planId: plan.planId,
      materialId: plan.materialId,
      materialCode: plan.materialCode,
      materialName: plan.materialName,
      planType: plan.planType,
      // 需求口径与 5.7.3 一致：齐套用的是计划行的建议量
      demandQty: plan.suggestedQty,
      demandDate: plan.demandDate,
      status: plan.status,
    },
    basedOnRun: {
      runId: run.runId,
      snapshotNo: run.snapshotNo,
      stage: run.stage,
      parameterVersion: run.parameterVersion,
    },
    today,
    calendarId: params.calendarId,
    availability: computeAvailability({
      demandQty: plan.suggestedQty,
      supply,
      allocated: plan.allocated,
      onHand: plan.onHand,
      inTransit: plan.inTransit,
      arrivals,
      demandDate: plan.demandDate,
      today,
      calendar,
    }),
    scopeNote: AVAILABILITY_SCOPE_NOTE,
  };
}
