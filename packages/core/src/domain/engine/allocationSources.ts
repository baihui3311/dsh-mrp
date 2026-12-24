/**
 * 已分配拆来源单据 —— 报告 33 §3 A-8 / 批次记录 doc 50；**doc 53 · O7b 起接上真实登记**。
 *
 * ## 先说清一件事：改造前系统没有逐单记录占用
 *
 * 实读结论（doc 50 §1 附证据）：`plan_order.allocated` 的唯一上游是库存快照行
 * `inventory_snapshot_line.allocated`（物料级标量，`0001_init_core.ts:214 / :316` 两列），
 * 从写入到落库**没有任何一处**按单据粒度记录「这张单占了这颗料多少」——
 * `offset_detail` 记的是订单冲销预测（需求侧对冲），`supply_batch.source_doc_no` 记的是
 * 供给来自哪张采购单（入库侧），两者都不是占用。
 *
 * **doc 53 · O7b 补上了登记路径**：迁移 0025 建 `plan_allocation_source`（只追加 ledger），
 * 运算在**分配生效**（阶段四算完净需求、与计划行同事务）时把物料级已分配量按本文件的
 * 同一份规则登记到单据粒度。于是本模块出现两种读数：
 *  - `buildAllocationRegistrations()`：**写侧**，运算调用，落库；
 *  - `buildAllocationView()`：**读侧**，视图调用，登记优先 / 回退摊分 / 无证据三形状。
 *
 * 两条纪律一条没松：
 *  1. **规则只有一份**——写侧登记用的就是读侧摊分的 `buildAllocationSources()`，
 *     不存在「登记一套算法、查看另一套算法」；
 *  2. **登记 ≠ 上游事实**——登记的是运算按 `ALLOCATION_RULE_ID` 分配出来的结果，
 *     界面继续明说它不等于上游系统逐单登记的占用（PRD 5.7.3）。
 *
 * 合计恒等式（硬口径，三形状同样成立）：`Σ rows[].occupiedQty + unrecordedQty === allocated`，
 * 且这里的 `allocated` 与可满足性视图（`planAvailability.ts`）读的是**同一个计划行字段**，
 * 两侧不可能出现两个已分配数。登记合计反超物料级已分配量时不压数，
 * 改由 `overRegistered` 显式报「两侧口径不一致」。
 */
import { floorZero, q4 } from '../../shared/decimal';

export type AllocationDocType = 'sales-order' | 'forecast' | 'unknown';

/** 参与摊分的候选需求单据（调用方从 `plan_source` + 需求行装配后送进来） */
export interface AllocationDocumentFact {
  readonly docType: AllocationDocType;
  readonly docNo: string;
  readonly lineNo: string | null;
  readonly materialId: string;
  /** 单据需求数量（原始量，不是剩余量） */
  readonly demandQty: number;
  /** 未被冲销的剩余量；`null` = 未记录，按 demandQty 取上限 */
  readonly remainingQty: number | null;
  /** 需求日（销售订单取交付日、预测取周桶起始日，与 7.1 同口径） */
  readonly needDate: string | null;
  /** 来源是否带真单号：`plan_source.source_doc_no` 为 null 时是 false（运算产物目前恒为 null） */
  readonly hasSourceDocNo: boolean;
}

export interface AllocationSourceRow {
  readonly docType: AllocationDocType;
  readonly docNo: string;
  readonly lineNo: string | null;
  readonly needDate: string | null;
  readonly demandQty: number;
  readonly remainingQty: number | null;
  /** 本行摊到的占用量 */
  readonly occupiedQty: number;
  /** 摊分依据串（顺序规则 + 上限，用户能自己复算） */
  readonly basis: string;
}

export interface AllocationSourceResult {
  /** 计划行的已分配量（与可满足性视图同一个字段） */
  readonly allocated: number;
  readonly rows: readonly AllocationSourceRow[];
  /** 摊到单据上的合计 */
  readonly recordedQty: number;
  /** 摊不掉的部分（> 0 就说明单据侧证据不足以解释这个已分配量） */
  readonly unrecordedQty: number;
  /** 恒等式核对：`recordedQty + unrecordedQty === allocated` */
  readonly balanced: boolean;
  /** 候选单据里没有一张带真单号（运算产出的 `plan_source.source_doc_no` 恒为 null 时的形状） */
  readonly noDocumentEvidence: boolean;
  /**
   * 本表的数从哪来（doc 53 · O7b）。旧调用方不读这个字段也能工作，
   * 但界面**必须**把它念出来：`registered` 与 `apportioned` 是两种可信度不同的东西。
   */
  readonly origin?: AllocationViewOrigin;
  /** 登记合计超过物料级已分配量 ⇒ 两侧口径不一致，界面要显式报而不是压数 */
  readonly overRegistered?: boolean;
  /** 登记规则号（`origin = 'registered'` 时有值） */
  readonly ruleId?: string | null;
  /** 登记时点（`origin = 'registered'` 时有值） */
  readonly registeredAt?: string | null;
  readonly notes: readonly string[];
}

/** 顺序规则（写死并在依据串里念出来，换规则必须同时改这里与文档） */
const docOrder = (a: AllocationDocumentFact, b: AllocationDocumentFact): number =>
  String(a.needDate ?? '9999-12-31').localeCompare(String(b.needDate ?? '9999-12-31')) ||
  a.docNo.localeCompare(b.docNo) ||
  String(a.lineNo ?? '').localeCompare(String(b.lineNo ?? ''));

export const ALLOCATION_SOURCE_NOTES: readonly string[] = [
  '已分配量按「需求日最早优先、同日按单号与行号」的顺序摊到需求单据上，是**按规则摊分**的结果，不是系统逐单记录的占用事实。',
  '系统当前只在物料级记录已分配量，没有逐单的占用明细；摊不平的余额会原样列在「未记录到单据粒度」里，不折算、不补齐。',
  '本视图只读，不改变已分配量、计划行状态与运算结果。',
];

/* ───────────── O7b（doc 53）：登记口径 ───────────── */

/**
 * 占用口径。**当前只有一种**：`inventory-allocation` = 本轮运算在分配生效时登记的占用。
 * 为什么不加「冲销占用」这一类：冲销生效的逐单事实**已经在 `offset_detail`**
 * （订单行 ↔ 预测行 ↔ 数量 ↔ 序号），再抄一份进 `plan_allocation_source` 就是第二份事实。
 * 留这一列（而不是隐式约定）是为了将来接人工 / 导入登记时不必改判定。
 */
export const ALLOCATION_OCCUPATION_KINDS = ['inventory-allocation'] as const;
export type AllocationOccupationKind = (typeof ALLOCATION_OCCUPATION_KINDS)[number];

/**
 * 登记规则号（随行入库，界面与依据串都念它）。
 * **换规则必须同时改这里、依据串文案与 PRD 5.7.3** —— 规则号变了而历史行还是旧号，
 * 视图就要按 `rule_id` 分别说明口径，不能拿新规则去解释旧登记。
 */
export const ALLOCATION_RULE_ID = 'need-date-then-doc-line';

/** 登记后的行（`plan_allocation_source` 的一行；由运算写入，视图只读回） */
export interface AllocationRegistration {
  readonly allocationId: string;
  readonly orgId: string;
  readonly materialId: string;
  readonly runId: string;
  readonly snapshotNo: string;
  readonly planId: string | null;
  readonly occupationKind: AllocationOccupationKind;
  readonly docType: AllocationDocType;
  readonly docNo: string;
  readonly docLineNo: string;
  readonly occupiedQty: number;
  readonly needDate: string | null;
  readonly ruleId: string;
  readonly basis: string;
  readonly occupiedAt: string;
}

/**
 * 运算侧的登记构造器 —— **规则本体仍然只有一份**（`buildAllocationSources` 的摊分），
 * 本函数只是把同一份结果在「分配生效」时按行落盘，并补上可复现的编号与留痕字段。
 *
 * 编号确定性：`${runId}-AS-${顺序号}`（同 `offset_detail.detail_id` 的做法）⇒
 * 重放同输入得到同一批编号，逐值可比；不用随机数是有意的（不可复现的登记等于没登记）。
 */
export function buildAllocationRegistrations(input: {
  readonly orgId: string;
  readonly materialId: string;
  readonly runId: string;
  readonly snapshotNo: string;
  readonly planId: string | null;
  readonly occupiedAt: string;
  readonly allocated: number;
  readonly documents: readonly AllocationDocumentFact[];
  /**
   * 本轮已登记的行数（跨物料偏移）。
   * 编号必须**整轮唯一**：只按本物料的序号编，两颗料都会从 `-AS-000001` 起，
   * 第二颗直接撞主键（本批实测就是这条 500）。偏移由调用方传当前账本长度，
   * 因此同输入重放得到同一批编号（确定性没丢）。
   */
  readonly startIndex?: number;
}): AllocationRegistration[] {
  const result = buildAllocationSources({
    allocated: input.allocated,
    documents: input.documents,
  });
  const base = Math.max(0, Math.floor(input.startIndex ?? 0));
  return result.rows.map((row, index) => ({
    allocationId: `${input.runId}-AS-${String(base + index + 1).padStart(6, '0')}`,
    orgId: input.orgId,
    materialId: input.materialId,
    runId: input.runId,
    snapshotNo: input.snapshotNo,
    planId: input.planId,
    occupationKind: 'inventory-allocation' as const,
    docType: row.docType,
    docNo: row.docNo,
    docLineNo: row.lineNo ?? '',
    occupiedQty: row.occupiedQty,
    needDate: row.needDate,
    ruleId: ALLOCATION_RULE_ID,
    basis: row.basis,
    occupiedAt: input.occupiedAt,
  }));
}

/** 已登记行的最小必需字段（视图回读用；与端口记录同形，避免视图依赖整张表） */
export interface AllocationRegisteredRow {
  readonly docType: AllocationDocType;
  readonly docNo: string;
  readonly lineNo: string | null;
  readonly needDate: string | null;
  readonly occupiedQty: number;
  readonly basis: string;
  readonly ruleId: string;
  readonly occupiedAt: string;
}

/**
 * 视图来源（doc 53 §4 的三形状判定，**只在这里判一次**）：
 *  - `registered` = 本轮有登记行 ⇒ 逐单明细直接念登记值；
 *  - `apportioned` = 没有登记行（0025 之前的历史运算 / 没跑过运算的行）⇒
 *    回退到读时摊分，并必须标明「规则摊分（无真实登记）」；
 *  - `none` = 既没登记、也没有可摊的需求单据证据 ⇒ 整笔留在未记录里。
 */
export type AllocationViewOrigin = 'registered' | 'apportioned' | 'none';

/** 登记版的补充说明句（第一句随来源换掉，其余两句与摊分版共用同一份事实） */
export const ALLOCATION_REGISTERED_NOTE_HEAD =
  `下列占用是这一轮运算在分配生效时登记的（登记规则 ${ALLOCATION_RULE_ID}），每行都带可复算依据串；` +
  '它是运算登记的分配结果，仍不等于上游系统逐单登记的占用事实。';

/** 回退版的补充说明句（界面必须显示，否则用户分不清看到的是登记值还是读时摊分） */
export const ALLOCATION_APPORTIONED_NOTE_HEAD =
  ALLOCATION_SOURCE_NOTES[0]! + '（这一轮**没有真实登记**，本表是读时按同一规则摊分的结果）';

export interface AllocationViewInput {
  readonly allocated: number;
  /** 本轮登记的行（`plan_allocation_source` 回读）；空数组 ⇒ 回退摊分 */
  readonly registered: readonly AllocationRegisteredRow[];
  /** 回退摊分用的候选单据（与登记时同一份装配口径） */
  readonly documents: readonly AllocationDocumentFact[];
}

/**
 * 视图装配：登记优先 → 回退摊分 → 无证据，**三种形状都保持同一条硬恒等式**
 * `Σ(真实登记或摊分) + 未记录余额 === allocated`。
 *
 * 登记的合计**超过**物料级已分配量时不压数、不静默取小：
 * `overRegistered = true` 并给出显式结论「登记口径与计划行已分配量不一致」——
 * 出现这种形状说明两侧有一只写错了，屏幕上必须看得见，而不是挑一个数显示。
 */
export function buildAllocationView(input: AllocationViewInput): AllocationSourceResult {
  const allocated = q4(input.allocated);
  if (input.registered.length === 0) {
    const fallback = buildAllocationSources({ allocated, documents: input.documents });
    return {
      ...fallback,
      origin: input.documents.some((doc) => doc.hasSourceDocNo && doc.docNo !== '') ? 'apportioned' : 'none',
      notes:
        fallback.noDocumentEvidence
          ? fallback.notes
          : [ALLOCATION_APPORTIONED_NOTE_HEAD, ...fallback.notes.slice(1)],
    };
  }
  const rows: AllocationSourceRow[] = input.registered.map((row) => ({
    docType: row.docType,
    docNo: row.docNo,
    lineNo: row.lineNo,
    needDate: row.needDate,
    // 登记行不再回连需求行取原值：登记的就是当时算出的量与上限，回连反而可能拿到今天改过的数
    demandQty: row.occupiedQty,
    remainingQty: null,
    occupiedQty: q4(row.occupiedQty),
    basis: row.basis,
  }));
  const recordedQty = q4(rows.reduce((sum, row) => sum + row.occupiedQty, 0));
  const unrecordedQty = floorZero(q4(allocated - recordedQty));
  const overRegistered = recordedQty > allocated;
  return {
    allocated,
    rows,
    recordedQty,
    unrecordedQty,
    balanced: overRegistered ? false : q4(recordedQty + unrecordedQty) === allocated,
    overRegistered,
    noDocumentEvidence: false,
    origin: 'registered',
    ruleId: input.registered[0]?.ruleId ?? null,
    registeredAt: input.registered[0]?.occupiedAt ?? null,
    notes: [ALLOCATION_REGISTERED_NOTE_HEAD, ALLOCATION_SOURCE_NOTES[1]!, ALLOCATION_SOURCE_NOTES[2]!],
  };
}

export function buildAllocationSources(input: {
  allocated: number;
  documents: readonly AllocationDocumentFact[];
}): AllocationSourceResult {
  const allocated = q4(input.allocated);
  const candidates = input.documents
    .filter((doc) => doc.hasSourceDocNo && doc.docNo !== '')
    .slice()
    .sort(docOrder);

  let remaining = floorZero(allocated);
  const rows: AllocationSourceRow[] = [];
  for (const doc of candidates) {
    if (remaining <= 0) break;
    const ceiling = floorZero(q4(doc.remainingQty ?? doc.demandQty));
    if (ceiling <= 0) continue; // 已全部冲销 / 剩余为零的单据不占量
    const occupied = Math.min(remaining, ceiling);
    rows.push({
      docType: doc.docType,
      docNo: doc.docNo,
      lineNo: doc.lineNo,
      needDate: doc.needDate,
      demandQty: q4(doc.demandQty),
      remainingQty: doc.remainingQty === null ? null : q4(doc.remainingQty),
      occupiedQty: q4(occupied),
      basis:
        `按需求日 ${doc.needDate ?? '未记录'} 排序摊入：本单剩余 ${ceiling}，` +
        `已分配余 ${q4(remaining)} ⇒ 本行占 ${q4(occupied)}`,
    });
    remaining = q4(remaining - occupied);
  }

  const recordedQty = q4(rows.reduce((sum, row) => sum + row.occupiedQty, 0));
  const unrecordedQty = floorZero(q4(allocated - recordedQty));
  return {
    allocated,
    rows,
    recordedQty,
    unrecordedQty,
    balanced: q4(recordedQty + unrecordedQty) === allocated,
    noDocumentEvidence: candidates.length === 0,
    notes: ALLOCATION_SOURCE_NOTES,
  };
}
