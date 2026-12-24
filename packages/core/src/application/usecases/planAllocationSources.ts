/**
 * 已分配拆来源单据的取数组装 —— doc 50 · P1-3（A-8），**doc 53 · O7b 起登记优先**。
 *
 * 三条读法（判定唯一一份在 `domain/engine/allocationSources.ts` 的 `buildAllocationView()`）：
 *  1. **本轮有登记**（`plan_allocation_source` 有行，0025 之后新跑的运算）⇒ 逐单明细直接念登记值，
 *     并带登记规则号与登记时点；
 *  2. **没有登记但有单据证据**（0025 之前跑的历史运算）⇒ 回退到读时按同一规则摊分，
 *     并必须标明「规则摊分（无真实登记）」；
 *  3. **两者都没有** ⇒ 整笔留在未记录余额里。
 * 三种形状共用同一条硬恒等式 `Σ + 未记录 === allocated`。
 *
 * 候选单据（回退摊分用）的装配口径：
 *  - `plan_source` 里 `sourceType = 'independent-demand'` 且**带来源单号**的行（裁决② 起运算会写实）；
 *  - 销售订单按 `order_no` 匹配、预测批次按 `batch_no` 匹配，取剩余量与需求日（与 7.1 同口径）；
 *  - 匹配不到需求行的单号仍列出（`docType = 'unknown'`、上限取来源贡献量），不静默丢。
 *
 * 只读：不写任何表，`allocated` 与可满足性视图取的是同一个计划行字段。
 */
import { DomainError } from '../../domain/errors/codes';
import {
  buildAllocationView,
  type AllocationDocumentFact,
  type AllocationSourceResult,
} from '../../domain/engine/allocationSources';
import type { DemandRepo, PlanRepo } from '../ports/repositories';

export interface PlanAllocationDeps {
  readonly planRepo: PlanRepo;
  readonly demandRepo: DemandRepo;
}

export interface PlanAllocationInput {
  readonly orgId: string;
  readonly planId: string;
}

export interface PlanAllocationResult {
  readonly plan: {
    readonly planId: string;
    readonly materialId: string;
    readonly materialCode: string;
    readonly runId: string;
  };
  readonly allocation: AllocationSourceResult;
  /** 参与摊分的候选单据条数（界面要显示「按 N 张需求单据摊分」） */
  readonly candidateCount: number;
  /** 本轮登记的行数（0 = 回退摊分；界面据此说明读的是哪一侧） */
  readonly registeredCount: number;
}

export async function getPlanAllocationSources(
  deps: PlanAllocationDeps,
  input: PlanAllocationInput,
): Promise<PlanAllocationResult> {
  const plan = await deps.planRepo.findOrder(input.planId);
  if (!plan || plan.orgId !== input.orgId) {
    throw new DomainError('NOT_FOUND', `计划行 ${input.planId} 不存在或不属于当前组织。`, { planId: input.planId });
  }
  const [sources, registered, orders, forecasts, batches] = await Promise.all([
    deps.planRepo.listSources(plan.planId),
    // doc 53 · O7b：登记优先。取不到（0025 之前的历史运算）就是空数组，由视图判回退
    deps.planRepo.listAllocationSources(plan.planId),
    deps.demandRepo.listOrders(input.orgId),
    deps.demandRepo.listForecasts(input.orgId),
    deps.demandRepo.listForecastBatches(input.orgId),
  ]);
  const independent = sources.filter((source) => source.sourceType === 'independent-demand');
  const documentsRaw = independent.map((source) => {
    const docNo = source.sourceDocNo ?? '';
    const matchedOrders = docNo === '' ? [] : orders.filter((line) => line.materialId === plan.materialId && line.orderNo === docNo);
    const matchedBatch = docNo === '' ? null : batches.find((batch) => batch.batchNo === docNo) ?? null;
    const matchedForecasts = matchedBatch
      ? forecasts.filter((line) => line.batchId === matchedBatch.batchId && line.materialId === plan.materialId)
      : [];
    if (matchedOrders.length > 0) {
      return matchedOrders.map((line) => ({
        docType: 'sales-order' as const,
        docNo,
        lineNo: String(line.lineNo),
        materialId: plan.materialId,
        demandQty: line.qty,
        remainingQty: line.remainingQty,
        needDate: line.deliveryDate,
        hasSourceDocNo: true,
      }));
    }
    if (matchedForecasts.length > 0) {
      return matchedForecasts.map((line) => ({
        docType: 'forecast' as const,
        docNo,
        lineNo: null,
        materialId: plan.materialId,
        demandQty: line.qty,
        remainingQty: line.remainingQty,
        needDate: line.weekBucketStart,
        hasSourceDocNo: true,
      }));
    }
    // 有单号但本物料下匹配不到需求行（或运算产物根本没写单号）：如实列成 unknown / 无证据
    return [
      {
        docType: 'unknown' as const,
        docNo,
        lineNo: null,
        materialId: plan.materialId,
        demandQty: source.contribution,
        remainingQty: null,
        needDate: null,
        hasSourceDocNo: docNo !== '',
      },
    ];
  });

  /**
   * 候选单据按「单据类型 + 单号 + 行号」去重（doc 53）：0025 之后一颗料可能出多行
   * 同一单号不同行号的来源行，而 `matchedOrders` 是按单号回连的——不去重就会把同一张需求行
   * 当成两张候选单据，摊分上限翻倍（恒等式仍然成立，但每行的数就不可信了）。
   */
  const seen = new Set<string>();
  const documents: AllocationDocumentFact[] = [];
  for (const doc of documentsRaw.flat()) {
    const key = `${doc.docType}|${doc.docNo}|${doc.lineNo ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    documents.push(doc);
  }

  const allocation = buildAllocationView({
    allocated: plan.allocated,
    registered: registered.map((row) => ({
      docType: row.docType,
      docNo: row.docNo,
      // 端口记录里空串 = 无行号；视图侧统一成 null（界面按 null 显示「—」）
      lineNo: row.docLineNo === '' ? null : row.docLineNo,
      needDate: row.needDate,
      occupiedQty: row.occupiedQty,
      basis: row.basis,
      ruleId: row.ruleId,
      occupiedAt: row.occupiedAt,
    })),
    documents,
  });
  return {
    plan: {
      planId: plan.planId,
      materialId: plan.materialId,
      materialCode: plan.materialCode,
      runId: plan.runId,
    },
    allocation,
    candidateCount: allocation.rows.length,
    registeredCount: registered.length,
  };
}
