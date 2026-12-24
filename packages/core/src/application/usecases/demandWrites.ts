/**
 * 独立需求的「带单据身份」读法与运算侧落库构造 —— doc 53 · O7b（第九轮裁决①②）。
 *
 * ## 为什么单独成模块
 *
 * 运算（`runMrp`）与重放（`replayRun`）要写的是**同一件事**：
 *  ① 独立需求来源行带**真实来源单据号**（裁决②，改造前恒写 `null`）；
 *  ② 分配生效时把物料级已分配量**登记到单据粒度**进 `plan_allocation_source`（裁决①，迁移 0025）。
 *
 * 两处各写一遍必然漂移（本仓历史上「两份事实」的代价已经付过多次：`kittingSupplyFor` 三份→一份、
 * `overAllocated` 内联→抽出、锁定措辞四文件→一处）。因此这里给**唯一一份**构造器：
 * 两个用例只是喂进各自的 `offsetResult` 与批次号映射，判定与文案完全同源。
 *
 * ## 两条硬口径（都写在函数里，不靠调用方自觉）
 *
 *  1. **对账闸门**：逐单据贡献之和必须等于展开层算出的独立需求量。
 *     相等才拆行；不等就退回一行汇总、单号写 `null`。
 *     理由：凑出来的单号会让计划员按它去改单，比没有单号更坏。
 *  2. **登记规则只有一份**：占用份额来自 `buildAllocationRegistrations()`
 *     （内部调 `buildAllocationSources()`），与 A-8 视图回退摊分用的是同一条规则。
 */
import { q4 } from '../../shared/decimal';
import {
  buildAllocationRegistrations,
  type AllocationDocumentFact,
  type AllocationRegistration,
} from '../../domain/engine/allocationSources';
import type { ForecastLine, SalesOrderLine } from '../../domain/demand/types';
import type { PlanAllocationSourceRecord, PlanSourceRecord } from '../ports/repositories';

/** 冲销后的订单行 / 预测行（`offsetDemand` 的返回值形状，两个用例都拿得到） */
export interface DemandRowsForDocs {
  readonly orders: readonly SalesOrderLine[];
  readonly forecasts: readonly ForecastLine[];
}

/**
 * 造一份「按物料取带单据身份的独立需求」的读法。
 * 过滤条件与 `independentDemandOf`（期间批量用的那一份）**逐字相同**：
 * 只取已审核订单、只取剩余量 > 0 的行 —— 两份读法必须来自同一批行，
 * 否则「来源行」与「需求行」会各算一套（同一颗料两个独立需求量）。
 */
export function makeIndependentDemandDocs(
  offset: DemandRowsForDocs,
  batchNoById: ReadonlyMap<string, string>,
): (materialId: string) => AllocationDocumentFact[] {
  return (materialId: string): AllocationDocumentFact[] => [
    ...offset.orders
      .filter((line) => line.materialId === materialId && line.status === 'approved' && line.remainingQty > 0)
      .map((line) => ({
        docType: 'sales-order' as const,
        docNo: line.orderNo,
        lineNo: String(line.lineNo),
        materialId,
        demandQty: line.qty,
        remainingQty: line.remainingQty,
        needDate: line.deliveryDate,
        hasSourceDocNo: line.orderNo !== '',
      })),
    ...offset.forecasts
      .filter((line) => line.materialId === materialId && line.remainingQty > 0)
      .map((line) => ({
        docType: 'forecast' as const,
        // 预测侧的「单号」是批次号（与 `planAllocationSources.ts` 的回连键同一套口径）
        docNo: batchNoById.get(line.batchId) ?? '',
        lineNo: null,
        materialId,
        demandQty: line.qty,
        remainingQty: line.remainingQty,
        needDate: line.weekBucketStart,
        hasSourceDocNo: batchNoById.get(line.batchId) !== undefined,
      })),
  ];
}

export interface RunDemandWritesInput {
  readonly orgId: string;
  readonly runId: string;
  readonly snapshotNo: string;
  readonly planId: string;
  readonly materialId: string;
  /** 展开层算出的独立需求量（对账基准） */
  readonly independentDemand: number;
  /** 计划行的物料级已分配量（与可满足性视图同一个字段） */
  readonly allocated: number;
  /** 本物料的带单据身份独立需求（`makeIndependentDemandDocs` 产出） */
  readonly documents: readonly AllocationDocumentFact[];
  readonly occupiedAt: string;
  /** 来源行标识生成器（沿用调用方的 `deps.ids.next('SRC')`，不另造一套编号规则） */
  readonly newSourceId: () => string;
  /** 本轮已登记的行数（跨物料偏移，保证 `allocation_id` 整轮唯一；见领域侧同名参数注释） */
  readonly allocationStartIndex?: number;
}

export interface RunDemandWrites {
  readonly sources: PlanSourceRecord[];
  readonly allocations: PlanAllocationSourceRecord[];
  /** 对账结论（供阶段留痕与测试断言，不静默吞掉） */
  readonly docSplit: boolean;
  readonly registeredQty: number;
}

/**
 * 一颗粒物料在「来源行 + 占用登记」两件事上的落库内容。
 * 运算与重放共用：重放同输入必须产出同一批登记（只有 run_id / 时间戳不同），
 * 这是 doc 53 用例③「重放同口径」的判据。
 */
export function buildRunDemandWrites(input: RunDemandWritesInput): RunDemandWrites {
  const docs = input.documents;
  const docSum = q4(docs.reduce((sum, doc) => sum + (doc.remainingQty ?? 0), 0));
  const docSplit = docs.length > 0 && docSum === q4(input.independentDemand);

  const sources: PlanSourceRecord[] = docSplit
    ? docs.map((doc) => ({
        sourceId: input.newSourceId(),
        planId: input.planId,
        sourceType: 'independent-demand' as const,
        sourceDocNo: doc.hasSourceDocNo ? doc.docNo : null,
        parentPlanId: null,
        usage: null,
        contribution: q4(doc.remainingQty ?? 0),
      }))
    : [
        {
          sourceId: input.newSourceId(),
          planId: input.planId,
          sourceType: 'independent-demand' as const,
          // 对不上账：保留改造前的一行汇总，单号老老实实写 null（不给凑出来的单号）
          sourceDocNo: null,
          parentPlanId: null,
          usage: null,
          contribution: input.independentDemand,
        },
      ];

  // 只有单据证据齐了才登记：否则登记的份额是凭空摊的，视图宁愿显示「无真实登记」并回退
  const allocations: PlanAllocationSourceRecord[] =
    input.allocated > 0 && docSplit
      ? toPortRecords(
          buildAllocationRegistrations({
            orgId: input.orgId,
            materialId: input.materialId,
            runId: input.runId,
            snapshotNo: input.snapshotNo,
            planId: input.planId,
            occupiedAt: input.occupiedAt,
            allocated: input.allocated,
            documents: docs,
            startIndex: input.allocationStartIndex ?? 0,
          }),
        )
      : [];

  return {
    sources,
    allocations,
    docSplit,
    registeredQty: q4(allocations.reduce((sum, row) => sum + row.occupiedQty, 0)),
  };
}

/** 领域登记行 → 端口记录（字段同名，这里只做一次显式映射，防两侧偷偷加字段） */
function toPortRecords(rows: readonly AllocationRegistration[]): PlanAllocationSourceRecord[] {
  return rows.map((row) => ({
    allocationId: row.allocationId,
    orgId: row.orgId,
    materialId: row.materialId,
    runId: row.runId,
    snapshotNo: row.snapshotNo,
    planId: row.planId,
    occupationKind: row.occupationKind,
    docType: row.docType,
    docNo: row.docNo,
    docLineNo: row.docLineNo,
    occupiedQty: row.occupiedQty,
    needDate: row.needDate,
    ruleId: row.ruleId,
    basis: row.basis,
    occupiedAt: row.occupiedAt,
  }));
}
