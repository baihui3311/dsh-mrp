/**
 * 应用层端口 —— 由数据层实现并注入。
 * 领域层与应用层只依赖这些接口，**不感知具体数据库**。
 */
import type {
  BomLine,
  BomVersion,
  CalendarException,
  Customer,
  Material,
  Supplier,
  WorkCalendar,
} from '../../domain/masterdata/types';
import type { ForecastBatch, ForecastLine, OffsetDetail, SalesOrderLine } from '../../domain/demand/types';
import type { InventoryPosition } from '../../domain/engine/explode';
/* M1 · A-2：批量规则档位的唯一一份定义（含 'all-configured' = 按已配置规则全部按序应用） */
import type { LotSizingRuleSelection } from '../../domain/engine/lotSizing';
import type { SetupProgressState } from '../../domain/setup/progress';
/* docs/91 · M2：下推单据类型枚举的唯一一份在领域层（PRD 6.2） */
import type { DischargeType } from '../../domain/plan/discharge';
/* M3 · AI 建议与 MCP 调用日志端口（docs/96） */
import type {
  AiSuggestionAdoptionMode,
  AiSuggestionPriority,
  AiSuggestionStatus,
  AiSuggestionType,
} from '../../domain/ai/suggestions';
import type { McpResult, McpToolKind } from '../../domain/mcp/tools';
/* item 46 · AI 原生 R1：Agent 会话 / 消息 / 工具调用 / 审批端口（迁移 0018） */
import type {
  AgentApprovalAction,
  AgentApprovalStatus,
  AgentMessageRole,
  AgentMessageStatus,
  AgentSessionStatus,
  AgentToolCallStatus,
  AgentToolKind,
} from '../../domain/agent/types';

/* ───────────── 主数据 ───────────── */

/**
 * **A-15（docs/91 · M2）写入端口的统一约定** —— 端点返回「实际受影响行数」。
 * `0` 即「不存在，或不属于本组织，或**已经停用过了**」—— 接入层据此判 404，
 * 而不是「先查一次再写」（两次调用之间有竞态，且多一次往返）。
 * 组织范围由数据层写进 `WHERE`（`bom_line` / `calendar_exception` 两张表没有
 * `organization_id` 列，归属判定只能在接入层按父件反查，见 `businessWrites.ts`）。
 *
 * ⚠️ **docs/92 · 第 4 项（用户裁决，`18` 号 §6④）：这里的「删除」一律是停用 / 软删，不是物理删。**
 * 11 条 DELETE 端点的**方法与路径不变**，但落库改成 `UPDATE`：
 * 行留在库里（快照引用、批次追溯、冲销回指都不被抹掉），读通道不再返回它。
 * 因此端口名从 `remove*` 改成 `disable` / `void*` —— **名字必须说实话**：
 * 一个叫 `remove` 的方法如果不删行，下一个读代码的人会按字面理解它，然后在别处补一刀物理删除。
 *
 * 两种落法（判据 = 表里有没有「语义就是停用」的状态列，详见迁移 0014 文件头）：
 *  - `disable`：`material.status → 'disabled'`（PRD 4.1）、`supplier.status → 'suspended'`；
 *  - `void`：`bom_version` / `bom_line` / `customer` / `work_calendar` / `calendar_exception` /
 *    `forecast_batch` / `forecast_line` / `sales_order_line` / `supply_batch` 补 `voided` 列。
 */
export interface MaterialRepo {
  listByOrg(orgId: string): Promise<Material[]>;
  findById(orgId: string, materialId: string): Promise<Material | null>;
  findByCode(orgId: string, code: string): Promise<Material | null>;
  upsert(material: Material): Promise<void>;
  /** A-15 停用（录入/编辑/停用三件缺一件都还是「只能看与导出」）；落 `status = 'disabled'` */
  disable(orgId: string, materialId: string): Promise<number>;
}

export interface BomRepo {
  listVersions(orgId: string): Promise<BomVersion[]>;
  listLines(orgId: string): Promise<BomLine[]>;
  upsertVersion(version: BomVersion): Promise<void>;
  upsertLine(line: BomLine): Promise<void>;
  /** A-15 停用版本（**连带停用该版本下的行**，不留「版本停用、行还生效」的半截结构）；返回版本行数 */
  voidVersion(orgId: string, versionId: string): Promise<number>;
  /** A-15 停用单行；返回受影响行数 */
  voidLine(lineId: string): Promise<number>;
}

export interface SupplierRepo {
  listByOrg(orgId: string): Promise<Supplier[]>;
  upsert(supplier: Supplier): Promise<void>;
  /** A-15 停用；落 `status = 'suspended'`（**不是** `'blacklisted'`，拉黑属风控，另一条决策线） */
  disable(orgId: string, supplierId: string): Promise<number>;
}

export interface CustomerRepo {
  listByOrg(orgId: string): Promise<Customer[]>;
  upsert(customer: Customer): Promise<void>;
  /** A-15 停用；落 `voided = 1` */
  void(orgId: string, customerId: string): Promise<number>;
}

export interface CalendarRepo {
  listCalendars(orgId: string): Promise<WorkCalendar[]>;
  /** 只返回活动例外（`voided = 0`）；已被停用的例外不占位（同日可重建） */
  listExceptions(calendarId: string): Promise<CalendarException[]>;
  upsertCalendar(calendar: WorkCalendar): Promise<void>;
  upsertException(exception: CalendarException): Promise<void>;
  /** A-15 停用日历（**连带停用该日历下的例外日**）；返回日历行数 */
  voidCalendar(orgId: string, calendarId: string): Promise<number>;
  /** A-15 停用单个例外日 */
  voidException(exceptionId: string): Promise<number>;
}

/**
 * 预测批次停用连带口径（item 6 · Q2，2026-12-16 覆盖 docs/92 旧「不连带停行」口径）。
 *
 * - 判定：活动预测行 `offset_qty = 0` **且** `offset_detail` 无记录 → 随批次停用置 `voided = 1`；
 * - 有冲销记录的行（含部分冲销：`offset_qty > 0` 或存在 `offset_detail` 记录）**保留不动**；
 * - 只统计 / 只处理活动行（`voided = 0`）且限当前组织、该批次。
 */
export interface ForecastBatchVoidImpact {
  /** 将随批次停用的活动预测行数（`offset_qty = 0` 且无 `offset_detail`） */
  readonly willVoidCount: number;
  /** 保留不动的活动预测行数（已有冲销记录：`offset_qty > 0` 或存在 `offset_detail`） */
  readonly retainCount: number;
}

/** 预测批次停用结果：批次本身受影响行数 + 连带停用 / 保留计数（审计 afterValue 用） */
export interface ForecastBatchVoidResult extends ForecastBatchVoidImpact {
  /** 实际停用批次头行数（0 = 不存在 / 不属于本组织 / 已停用） */
  readonly batchVoided: number;
}

/* ───────────── 需求 ───────────── */

export interface DemandRepo {
  listOrders(orgId: string): Promise<SalesOrderLine[]>;
  listForecasts(orgId: string): Promise<ForecastLine[]>;
  listForecastBatches(orgId: string): Promise<ForecastBatch[]>;
  /** 冲销明细按快照固化：只追加，不更新不删除 */
  appendOffsetDetails(details: readonly OffsetDetail[]): Promise<void>;
  /** P-12 需求池：冲销明细查询（只读） */
  listOffsetDetails(orgId: string): Promise<OffsetDetail[]>;
  /** 冲销结果回写订单与预测行的已冲销 / 剩余数量 */
  saveOffsetResult(orders: readonly SalesOrderLine[], forecasts: readonly ForecastLine[]): Promise<void>;

  /* ── A-15（docs/91 · M2）录入 / 编辑 / 停用 ──
     单条读取一律带 `orgId`：数据层的 `findById` 不带组织范围，
     由适配器按 `organization_id` 过滤后再返回，避免「拿到别组织的行」。 */
  findForecastBatch(orgId: string, batchId: string): Promise<ForecastBatch | null>;
  findForecastLine(orgId: string, lineId: string): Promise<ForecastLine | null>;
  findOrderLine(orgId: string, lineId: string): Promise<SalesOrderLine | null>;
  /**
   * 批31 · P1-6：按「组织 + 单号 + 行号」查行——**含 voided 作废行**（占号语义：
   * 作废行仍占用 (org, order_no, line_no) 唯一索引，新单不复用作废号；
   * 勿照搬 0016 日历例外的「有效行唯一」策略——这里唯一范围就是三列，与有效与否无关）。
   */
  findByOrderAndLineNo(orgId: string, orderNo: string, lineNo: number): Promise<SalesOrderLine | null>;
  saveForecastBatch(batch: ForecastBatch): Promise<void>;
  saveForecastLine(line: ForecastLine): Promise<void>;
  saveOrderLine(line: SalesOrderLine): Promise<void>;
  /**
   * 预测批次停用的**只读预查询**（item 6 · Q2）：只统计活动行，不写库、不写审计。
   * 返回 `null` = 批次不存在 / 不属于本组织 / 已停用（接入层判 404）。
   */
  forecastBatchVoidImpact(orgId: string, batchId: string): Promise<ForecastBatchVoidImpact | null>;
  /**
   * 停用预测批次并**在同一动作内连带停用无冲销行**（item 6 · Q2，2026-12-16 覆盖 docs/92 旧
   * 「不连带停行」口径）：活动行 `offset_qty = 0` 且无 `offset_detail` 记录的一并 `voided = 1`；
   * 有冲销记录的行（含部分冲销）保留不动。返回批次实际停用行数与两类计数
   * （0 = 不存在 / 不属于本组织 / 已停用，此时不动任何行）。
   *
   * ⚠️ 与审计写同一事务（接入层 `writeAudited` 包事务：任一步失败整体回滚，含连带停用）；
   *    数据层自身在无外层事务时也会开事务，保证批次头与连带行不会半截落库。
   * ⚠️ 销售订单行停用走 `voided` 而**不是** `order_status = 'closed'`：后者是订单履行生命周期，
   *    由业务人员按订单事实维护，机器停用去改它会让两种来源混在一个字段里（见迁移 0014 文件头）。
   */
  voidForecastBatch(orgId: string, batchId: string): Promise<ForecastBatchVoidResult>;
  voidForecastLine(orgId: string, lineId: string): Promise<number>;
  voidOrderLine(orgId: string, lineId: string): Promise<number>;
}

/* ───────────── 供应 ───────────── */

export interface SupplyBatchRecord {
  batchId: string;
  organizationId: string;
  materialId: string;
  batchNo: string;
  supplyType: 'on-hand' | 'purchase-in-transit' | 'production-wip' | 'internal-confirmed-plan';
  qty: number;
  expectedDate: string | null;
  sourceDocNo: string | null;
  isSample: boolean;
}

export interface SupplyRepo {
  listInventory(orgId: string, snapshotNo: string): Promise<Map<string, InventoryPosition>>;
  listSupplyBatches(orgId: string, snapshotNo: string): Promise<SupplyBatchRecord[]>;
  listInTransit(orgId: string): Promise<{ materialId: string; qty: number; expectedDate: string | null }[]>;
  listWip(orgId: string): Promise<{ materialId: string; qty: number; expectedDate: string }[]>;

  /* ── A-15（docs/91 · M2）供应批次的录入 / 编辑 / 停用 ──
     **库存快照行不在本轮写端口内**：`inventory_snapshot_line` 按 PRD 09「快照不可修改」只追加，
     且其记录类型 `InventorySnapshotLineRecord` 落在数据层（提到 core 端口要动契约）；
     人工写快照行会破坏「按快照重放」的可信度 → 随 A-7 导入在 M4 一起做（见 docs/91 未尽项）。 */
  findSupplyBatch(orgId: string, batchId: string): Promise<SupplyBatchRecord | null>;
  saveSupplyBatch(record: SupplyBatchRecord): Promise<void>;
  /** A-15 停用（返回实际受影响行数，0 = 不存在 / 不属于本组织 / 已停用）。软删让批次追溯（5.7.4）与重放都对得上 */
  voidSupplyBatch(orgId: string, batchId: string): Promise<number>;
}

/* ───────────── 快照与运算 ───────────── */

export interface FrozenRunInput {
  snapshotDate: string;
  materials: Material[];
  orders: SalesOrderLine[];
  forecasts: ForecastLine[];
  batches: ForecastBatch[];
  versions: BomVersion[];
  bomLines: BomLine[];
  inventory: [string, InventoryPosition][];
  inventorySourceIsSample: boolean;
  supplyBatches: SupplyBatchRecord[];
  grossOnly: boolean;
  params: RunParametersRecord;
  calendarRecord?: WorkCalendar;
  exceptions: CalendarException[];
  locks: [string, import('../../domain/plan/planLock').LockedPlanLine][];
}

export interface SnapshotHeader {
  frozenInput?: string;
  snapshotNo: string;
  organizationId: string;
  snapshotDate: string;
  inputHash: string;
  createdAt: string;
}

/**
 * 库存快照行（PRD 5.5.1 / 8.4.9，迁移 0001 的 `inventory_snapshot_line`）—— doc 54 · O8 接通录入通道。
 *
 * **这是数据层记录 `InventorySnapshotLineRecord` 在端口上的镜像**（docs/91 未尽项 3 当年就是
 * 以「记录类型落在数据层、提到端口要动契约」为由没做）。本批选择**镜像 + 机检钉字段集**
 * 而不是把数据层类型搬进 core：搬动会连带动 seed / 归档 / 端口三处引用，属无谓风险；
 * 镜像不钉住就会漂（本仓先例：屏侧词表镜像由源码对账机检钉住），
 * 所以 `inventorySnapshot.test.ts` 的「⑧ 机检」逐字段比两侧声明与真库列集。
 */
export interface InventorySnapshotLine {
  lineId: string;
  snapshotNo: string;
  orgId: string;
  materialId: string;
  /** 即时库存（PRD 5.5.1：可为 0，不可为负） */
  onHand: number;
  /** 在途数量（否填 = 0） */
  inTransit: number;
  /** 已分配数量（否填 = 0） */
  allocated: number;
  /** 示例数据标记（与其余业务表同口径，导入/录入产生的行一律 false） */
  isSample: boolean;
}

export interface SnapshotRepo {
  /** 快照表只追加：禁止更新与删除 */
  append(header: SnapshotHeader): Promise<void>;
  /**
   * 库存快照行写入口（doc 54 · O8a / PRD 5.5.1「手工录入或导入库存快照」）。
   *
   * **只有「整份新快照」这一条创建口**：往既有快照号补行 / 改行 / 删行都没有通道
   * （`m2BusinessWrites.test.ts:1001` 与 `m2BusinessWritesHttp.test.ts:416` 那条
   * 「`POST /api/v1/supply/inventory-snapshot-lines` → 无端点」探针因此继续有效，本批不削弱——
   * 那是「改历史」的入口，会破坏「按快照重放」的可信度）。
   * 落库侧由 `inventory_snapshot_line` 的 appendOnly 触发器兜住 UPDATE / DELETE（真库实测，两版方言都有）；
   * 同 `line_id` 重复写不覆盖。
   *
   * 运算侧也用它把「取数」拿到的库存位**冻结进本轮自己的快照号** ⇒ `run_task.snapshot_no` 不再指向空图。
   */
  appendInventoryLines(lines: readonly InventorySnapshotLine[]): Promise<void>;
  /** 按「组织 + 快照号」回读行（端口读法一律带组织：跨组织取不到行，不返回别人的库存） */
  listInventoryLines(orgId: string, snapshotNo: string): Promise<InventorySnapshotLine[]>;
  /**
   * 本组织「有库存行的快照」来源候选清单（doc 59 · O8b2 必须修 #2 把返回值从 `string[]` 升级为记录）。
   *
   * **排序即结论**（数据层那一份 SQL 是唯一的排序规则，领域层不重排也不做二次判别）：
   *  1. **含真实行的快照优先**（`is_sample = 0` 的行至少一条 ⇒ 排在前），只由示例数据构成的快照一律靠后；
   *  2. 同一优先档内按快照日倒序、同日按快照号倒序。
   * ⇒ 用户手工录入 / 导入的真实库存**不会**被示例库里日期更大的那份静默盖过。
   * `sampleOnly` 表示这份整份都是示例数据：运算照用，但必须把本轮标成「输入含示例数据」并告警（PRD 8.2 / 8.4.9）。
   */
  listInventorySnapshotSources(orgId: string): Promise<InventorySnapshotSource[]>;
  findByNo(snapshotNo: string): Promise<SnapshotHeader | null>;
  /**
   * 本组织快照头清单（数据层按 snapshot_date DESC, snapshot_no 排序）。
   * item 9 联调：MRP-13 库存快照页「快照号 / 快照日期」取本组织最新快照头；无快照返回空数组。
   */
  listByOrg(orgId: string): Promise<SnapshotHeader[]>;
  /**
   * 留存裁剪的候选清单（doc 60 · 裁决③）：按快照日倒序给出每份的
   * 「被多少个运算任务引用」与「有几行库存行」。
   * **这里只数不判**——清理规则（额度、引用保护、留一份有行）写在用例 `pruneSnapshotRetention` 里，
   * 判据写在两处就会漂成「数据层以为留 12 份、用例以为留 12 份但数法不同」。
   */
  listSnapshotsForRetention(orgId: string): Promise<SnapshotRetentionCandidate[]>;
  /**
   * 归档一份快照（头 + 行）后删除：先以 NDJSON 追加到 `archiveFile`，再在**按表的归档许可**
   * （`connection.withArchivePermit(table, …)`，一次只放行一张表）下删除。
   * 这是全仓唯一能对快照两张表生效的删除通道 —— 常规写通道没有改删口
   * （见本文件上方 `appendInventoryLines` 注与 docs/91 未尽项 3）。
   * 不属于该组织的快照一律不动（也不报错说"别人的存在"）。
   */
  archiveSnapshot(input: {
    orgId: string;
    snapshotNo: string;
    archiveFile: string;
    /**
     * doc 81 · O9 必须修 #4：**幽灵块治理**。`true` = 数据在实现内内存留存、许可内删除后
     * **不写盘**，NDJSON 段随 `SnapshotArchiveResult.content` 返回；调用方必须在**所在事务
     * 提交之前**经 {@link SnapshotRepo.writeArchiveFile} 落盘，写失败回滚删除。
     * 缺省 `false` = 旧形状（先落盘再删）。
     */
    readonly deferFileWrite?: boolean;
  }): Promise<SnapshotArchiveResult>;

  /** 事务提交前发布完整归档，调用方负责重试。 */
  writeArchiveFile?(input: { archiveFile: string; content: string }): Promise<void>;
}

/** 留存裁剪候选（doc 60 · 裁决③） */
export interface SnapshotRetentionCandidate {
  readonly snapshotNo: string;
  readonly snapshotDate: string;
  /** 被 `run_task.snapshot_no` 引用的次数：> 0 就**永不清理**（删了会毁掉「按快照重放」这条硬口径） */
  readonly referencedByRuns: number;
  readonly inventoryLines: number;
}

/** 归档结果（`archived*` = 写进归档文件的行数，`deleted*` = 许可下真删掉的行数） */
export interface SnapshotArchiveResult {
  readonly archivedHeader: number;
  readonly archivedLines: number;
  readonly deletedHeader: number;
  readonly deletedLines: number;
  readonly archiveFile: string;
  /** doc 81 · O9 必须修 #4：defer 模式返回的 NDJSON 段（事务提交前由调用方落盘） */
  readonly content?: string;
}

/** 一条库存快照来源候选（doc 59 · 必须修 #2） */
export interface InventorySnapshotSource {
  readonly snapshotNo: string;
  /** 整份快照的行**全部**带示例标记 ⇒ 运算吃它就得把本轮标为示例输入并告警 */
  readonly sampleOnly: boolean;
}

export interface RunParametersRecord {
  orgId: string;
  horizonWeeks: number;
  planLevel: 'mps' | 'mrp';
  /**
   * 批量规则档位。含 `'all-configured'`（按已配置规则全部按序应用，PRD 5.6.5 / 7.4 的顺序口径）——
   * 示例数据与历史库里这一列存的是**展示串**「起订量 → 包装倍数 → 固定批量」，
   * 归一后正落在这一档（见 `domain/plan/runParameters.ts` 的 `normalizeLotSizingRule`）。
   */
  lotSizingRule: LotSizingRuleSelection;
  substituteStrategy: 'none' | 'when-short';
  includeScrap: boolean;
  calendarId: string;
  /**
   * 冲销窗口·向前（天），PRD 7.1 · doc 33 A-4。
   * **0 = 关闭该方向**；两维都 0 即改造前的「同周桶才能冲销」。
   * 声明为可选是为了让既有的内存假件与历史参数行不必全改（缺省即 0）。
   */
  offsetBackwardDays?: number;
  offsetForwardDays?: number;
  /**
   * 期间批量基准（PRD 7.4 第五条 · 报告 33 A-2）：`'off' | 'day' | 'week' | 'month'`。
   * **缺省 / `'off'` = 关闭**，内核退化为改造前的一次性凑整。
   */
  periodLotBasis?: string;
  parameterVersion: string;
}

export interface RunParametersRepo {
  get(orgId: string): Promise<RunParametersRecord>;
  save(params: RunParametersRecord): Promise<void>;
  /**
   * 按参数版本取历史参数（PRD 6.4「参数版本随快照落库」/ 7.4 重放判定第三元素）。
   *
   * 声明为**可选**：`data` 层仓储已有 `findByVersion`（`repositories/run.ts`），
   * 但用例侧的内存假件与未来其他实现未必提供；
   * 取不到时由 `resolveReplayParameters()` 回退到当前参数并**显式告警**（不伪装忠实重放）。
   */
  findByVersion?(orgId: string, parameterVersion: string): Promise<RunParametersRecord | null>;
}

export type RunStage =
  | 'queued'
  | 'snapshot'
  | 'offset'
  | 'explode'
  | 'net-requirement'
  | 'kitting'
  | 'completed'
  | 'failed';

export interface RunTaskRecord {
  runId: string;
  orgId: string;
  snapshotNo: string;
  snapshotDate: string;
  inputHash: string;
  algorithmVersion: string;
  parameterVersion: string;
  stage: RunStage;
  progress: number;
  errorMessage: string | null;
  inputContainsSampleData: boolean;
  startedAt: string;
  endedAt: string | null;
}

export interface StageEventRecord {
  eventId: string;
  runId: string;
  stage: RunStage;
  startedAt: string;
  endedAt: string | null;
  result: 'running' | 'succeeded' | 'failed';
  errorCode: string | null;
  /**
   * 阶段执行明细留痕（PRD 5.6.2 · doc 40 顺带①，迁移 0023 补列，**可空**）。
   * 本轮唯一用途是把期间批量回灌的「跑了几轮 / 是否收敛」写进 `explode` 阶段，
   * 否则收敛过程只体现在计划行数量上，深层 BOM 无从排查（doc 39 §7①）。
   * 0023 之前的历史事件读回 `null`，界面标「未记录」，不回填推断值。
   */
  detail?: string | null;
}

export interface RunRepo {
  create(task: RunTaskRecord): Promise<void>;
  update(task: RunTaskRecord): Promise<void>;
  findById(runId: string): Promise<RunTaskRecord | null>;
  listByOrg(orgId: string): Promise<RunTaskRecord[]>;
  /** ④ 同一组织同一时刻只允许一个运算在跑 */
  findRunning(orgId: string): Promise<RunTaskRecord | null>;
  appendStageEvent(event: StageEventRecord): Promise<void>;
  listStageEvents(runId: string): Promise<StageEventRecord[]>;
}

/* ───────────── 计划结果 ───────────── */

export interface PlanOrderRecord {
  planId: string;
  runId: string;
  orgId: string;
  materialId: string;
  materialCode: string;
  materialName: string;
  planType: 'mps' | 'self-made' | 'purchase' | 'subcontract';
  planLevel: number;
  grossRequirement: number;
  onHand: number;
  inTransit: number;
  allocated: number;
  netRequirement: number;
  safetyStock: number;
  suggestedQty: number;
  roundingBasis: string;
  /**
   * 本行提前期依据（PRD 5.7.1 · doc 38 §3 裁决③）：`固定 N 个工作日`
   * 或 `固定 N 个工作日 + 父件 X 开工日后偏置 ±d 天 → 需求日 D`。
   * **可空**：0022 之前落库的历史行没有留痕，读回 `null` 由界面标「未记录」，不得回填推断值。
   */
  schedulingBasis?: string | null;
  demandDate: string;
  latestOrderDate: string;
  suggestedSupplierId: string | null;
  riskCode: string | null;
  status: 'suggested' | 'pending-review' | 'confirmed' | 'released' | 'closed';
  version: number;
  /**
   * 建议锁定标记（doc 41 · A-5 / PRD 6.4，迁移 0024）：`true` = 后续重算**不覆盖**本行的
   * 建议量与需求日 / 最晚下单日，只在与重算结果不一致时产 EX-09 例外交人处置。
   * **不进 6.1 状态机**（裁决 C-1：不新增单据状态）——与状态正交的布尔属性，
   * 故声明为可选、0024 之前的库按「未锁定」读。
   */
  locked?: boolean;
  /**
   * 审批确认数量（批30 · A-03：随计划版本持久化，交接单第 10 项）。
   * NULL / 缺省 = 未走部分确认（语义同整条确认）；
   * 投放默认量与拆分校验上限统一取 `confirmedQty ?? suggestedQty`。
   */
  readonly confirmedQty?: number | null;
  /* ── docs/91 · M2（迁移 0013 补列；全部可选 —— 运算与种子数据不产出它们） ── */
  /** 作废标记（PRD 6.4：终态且不可恢复） */
  voided?: boolean;
  voidReason?: string | null;
  voidedBy?: string | null;
  voidedAt?: string | null;
  /** 被哪一行的新版本取代；`null` = 当前版（PRD 6.4：生成新版本，保留旧版本） */
  supersededBy?: string | null;
}

export interface PlanSourceRecord {
  sourceId: string;
  planId: string;
  sourceType: 'independent-demand' | 'upstream-explosion';
  /**
   * 来源单据号。**doc 53 · O7b 裁决②** 起由运算写实：
   * 独立需求行 = 销售订单号 `order_no` 或预测批次号 `batch_no`（与 A-8 视图的回连键同一套），
   * 上游展开行仍为 `null`（它的来源是父件计划行，不是需求单据 —— 混装会造出第二类假单号）。
   * 0025 之前跑出来的历史运算行仍是 `null`，视图据此回退到读时摊分并标明。
   */
  sourceDocNo: string | null;
  parentPlanId: string | null;
  usage: number | null;
  contribution: number;
}

/**
 * 逐单占用登记（迁移 0025 / PRD 5.7.3 · doc 53 · O7b）。
 * 只追加：改口径的办法是再跑一轮运算产生新一轮登记，而不是改历史行。
 */
export interface PlanAllocationSourceRecord {
  allocationId: string;
  orgId: string;
  materialId: string;
  runId: string;
  snapshotNo: string;
  planId: string | null;
  occupationKind: 'inventory-allocation';
  docType: 'sales-order' | 'forecast' | 'unknown';
  docNo: string;
  /** 来源行号；预测等无行号场景是空串（不是 null —— 唯一索引在两版方言对 NULL 处理不一致） */
  docLineNo: string;
  occupiedQty: number;
  needDate: string | null;
  ruleId: string;
  basis: string;
  occupiedAt: string;
}

export interface ExplosionPathRecord {
  pathId: string;
  runId: string;
  parentPlanId: string;
  childPlanId: string;
  level: number;
  usage: number;
  scrapRate: number;
  contribution: number;
  bomVersionNo: string;
}

export interface KittingResultRecord {
  kittingId: string;
  runId: string;
  materialId: string;
  demandQty: number;
  supplyQty: number;
  shortageQty: number;
  shortageDemandDate: string | null;
  affectedParentMaterialId: string | null;
}

export interface IssueRecord {
  issueId: string;
  runId: string;
  issueCode: string;
  severity: 'high' | 'medium' | 'low';
  materialId: string | null;
  demandQty: number | null;
  path: string | null;
  message: string;
}

export interface PlanRepo {
  appendOrders(orders: readonly PlanOrderRecord[]): Promise<void>;
  appendSources(sources: readonly PlanSourceRecord[]): Promise<void>;
  /**
   * 逐单占用登记落库（迁移 0025，doc 53 · O7b 裁决①的录入路径）。
   * **只追加**：同轮重复写会撞唯一索引报错（宁可失败也不要两份数），
   * 换口径的办法是再跑一轮运算产生新 `run_id` 的一批登记。
   */
  appendAllocationSources(rows: readonly PlanAllocationSourceRecord[]): Promise<void>;
  /** 按行号顺序回读（视图按 `plan_id` 取，判定「本轮有没有登记」） */
  listAllocationSources(planId: string): Promise<PlanAllocationSourceRecord[]>;
  appendPaths(paths: readonly ExplosionPathRecord[]): Promise<void>;
  appendKitting(rows: readonly KittingResultRecord[]): Promise<void>;
  appendIssues(issues: readonly IssueRecord[]): Promise<void>;
  listOrders(runId: string, planType?: PlanOrderRecord['planType']): Promise<PlanOrderRecord[]>;
  findOrder(planId: string): Promise<PlanOrderRecord | null>;
  listSources(planId: string): Promise<PlanSourceRecord[]>;
  listPaths(runId: string): Promise<ExplosionPathRecord[]>;
  listKitting(runId: string): Promise<KittingResultRecord[]>;
  listIssues(runId: string): Promise<IssueRecord[]>;
  /* ── docs/91 · M2（PRD 6.4 两条支线的落库口；迁移 0013 补列后才落得下去） ── */
  /** 作废落库：作废标记 + 原因 + 操作人 + 时间（**不可恢复**，故不提供撤销口） */
  voidOrder(planId: string, patch: { reason: string; operator: string; at: string }): Promise<void>;
  /** 旧版被新版本取代（保留旧版本，只打标记不删行；重复调用幂等） */
  markSuperseded(planId: string, newPlanId: string): Promise<void>;
  /** 版本链（同运算同物料的全部版本，旧版在前）—— 「保留旧版本」的读取口 */
  listRevisions(runId: string, materialId: string): Promise<PlanOrderRecord[]>;
  /**
   * 锁定 / 解锁落库（A-5 / PRD 6.4）：只改 `locked` 一个布尔，**不碰 status 与 version**；
   * 带组织谓词（PRD 2.6 数据范围），返回受影响行数（0 行由用例如实报未变更，不假装成功）。
   */
  setLock(planId: string, orgId: string, locked: boolean): Promise<number>;
  /**
   * 批30 · A-03：审批确认数量持久化（随计划版本；在 changePlanStatus 同一事务内调用——
   * 状态流转已带版本乐观锁，确认量写入不再重复判版本）。
   */
  saveConfirmedQty(planId: string, confirmedQty: number | null): Promise<void>;
}

/* ───────────── 计划下推与 ERP 出向（docs/91 · M2 · PRD 6.2 / 3.6） ───────────── */

/** 下推单据（PRD 6.2 三条下推关系的下游单据；落 `plan_discharge`，迁移 0013） */
export interface PlanDischargeRecord {
  dischargeId: string;
  orgId: string;
  runId: string;
  /** 上游计划订单标识 */
  sourcePlanId: string;
  dischargeType: DischargeType;
  /** 拆单序号，从 1 起（一对多） */
  splitNo: number;
  materialId: string;
  /** 下达数量：同一上游行的同类型合计不超过 `suggestedQty` */
  qty: number;
  /** 计划订单建议量（数量控制上限，随行的落库便于对账） */
  suggestedQty: number;
  supplierId: string | null;
  demandDate: string;
  latestOrderDate: string;
  /** 拆分依据口径文本；配额数值属供应商档案（PRD 5.3.3），本轮不落库 */
  splitBasis: string;
  status: 'pending' | 'written-back';
  createdBy: string;
  createdAt: string;
}

/** doc 88 · 投放生成链单据四态（唯一一份在领域层；四态无回退边） */
export type DischargeDocStatus = 'open' | 'confirmed' | 'closed' | 'cancelled';

/** doc 88 §2.2 采购申请（个人版最小单据：一对一挂下推行） */
export interface PurchaseRequisitionRecord {
  reqId: string;
  orgId: string;
  /** 单据编号（CGSQ+YYYYMMDD+流水；组织内唯一） */
  reqNo: string;
  /** 一对一来源下推行 */
  dischargeId: string;
  supplierId: string | null;
  materialId: string;
  qty: number;
  unit: string;
  demandDate: string;
  /** 冗余计划订单标识（列表免 join） */
  sourcePlanId: string;
  status: DischargeDocStatus;
  confirmedQty: number | null;
  createdBy: string;
  createdAt: string;
  note: string | null;
}

/** doc 88 §2.3 生产订单（同构；completedQty 为 P2 完工回写预留） */
export interface ProductionOrderRecord {
  moId: string;
  orgId: string;
  moNo: string;
  dischargeId: string;
  materialId: string;
  qty: number;
  unit: string;
  demandDate: string;
  sourcePlanId: string;
  status: DischargeDocStatus;
  completedQty: number | null;
  createdBy: string;
  createdAt: string;
  note: string | null;
}

/** 单据写通道的合法流转（四态无回退边；closed/cancelled 为终态） */
export type DischargeDocAction = 'confirm' | 'close' | 'cancel';

/** doc 88 · 两张投放生成单据的仓储端口（listByOrg 供列表屏与编号推导；status 过滤供筛选） */
export interface DischargeDocRepo {
  /**
   * doc 88 · 投放生成链的反向快链：投放事务内把新单据 id 回写到
   * `plan_discharge.req_id / mo_id`（与下推行同事务；单事务失败整体回滚）。
   */
  linkDischarges(links: readonly { dischargeId: string; reqId?: string; moId?: string }[]): void;
  readonly requisitions: {
    append(row: PurchaseRequisitionRecord): void;
    listByOrg(orgId: string, filter?: { status?: DischargeDocStatus }): PurchaseRequisitionRecord[];
    findById(reqId: string, orgId: string): PurchaseRequisitionRecord | undefined;
    updateStatus(reqId: string, orgId: string, status: DischargeDocStatus, confirmedQty?: number | null): number;
    /** doc 91-①：cancel 原因落库（note 列承载用户输入，审计同时留痕） */
    updateNote(reqId: string, orgId: string, note: string): number;
  };
  readonly productionOrders: {
    append(row: ProductionOrderRecord): void;
    listByOrg(orgId: string, filter?: { status?: DischargeDocStatus }): ProductionOrderRecord[];
    findById(moId: string, orgId: string): ProductionOrderRecord | undefined;
    /**
     * 批31 · P1-5：生产订单**完工实绩**登记（completed_qty；与采购确认数量语义分离——
     * 采购确认 = 数量确认 confirmed_qty，生产确认 = 完工实绩 completed_qty）。
     * 缺省（undefined）= 不改动既有实绩列。
     */
    updateStatus(moId: string, orgId: string, status: DischargeDocStatus, completedQty?: number | null): number;
  };
}

export interface DischargeRepo {
  append(rows: readonly PlanDischargeRecord[]): Promise<void>;
  listByPlan(planId: string): Promise<PlanDischargeRecord[]>;
  listByRun(runId: string): Promise<PlanDischargeRecord[]>;
  /** 已拆合计（数量控制：合计不超过建议量） */
  sumByPlanType(planId: string, dischargeType: DischargeType): Promise<number>;
}

/**
 * ERP 出向回写记录（PRD 3.6 出向两行 + 6.2 第五条）。
 * **本轮只是队列行**：真实外呼属 M4 适配器，`writtenBackAt` / `errorCode` 留给 M4 填，
 * 本轮只产生 `pending` —— 不得假装「已回写 ERP」。
 */
export interface ErpOutboundQueueRecord {
  recordId: string;
  orgId: string;
  runId: string;
  /** PRD 3.6 出向只有两类对象：计划订单、请购建议（**不含采购订单**） */
  sourceType: 'plan-order' | 'purchase-requisition';
  sourceId: string;
  materialId: string;
  /** 回写数量 = 投放数量（PRD 6.2 第五条「一对一」） */
  qty: number;
  /** ERP 侧对象名（字段映射属 M4，本轮只登记口径） */
  erpObject: string;
  status: 'pending' | 'written-back' | 'failed';
  errorCode: string | null;
  writtenBackAt: string | null;
  createdBy: string;
  createdAt: string;
}

export interface ErpOutboundRepo {
  /** 入队；同一来源只允许一条（PRD 6.2「一对一」），重复投放幂等 */
  enqueue(row: ErpOutboundQueueRecord): Promise<void>;
  listPending(orgId: string): Promise<ErpOutboundQueueRecord[]>;
  listByRun(runId: string): Promise<ErpOutboundQueueRecord[]>;
  findBySource(
    sourceType: ErpOutboundQueueRecord['sourceType'],
    sourceId: string,
  ): Promise<ErpOutboundQueueRecord | null>;
}


/* ───────────── AI 建议（PRD 5.8.1；迁移 0015） ───────────── */

export interface AiSuggestionRecord {
  readonly suggestionId: string;
  readonly suggestionKey: string;
  readonly orgId: string;
  readonly runId: string;
  readonly suggestionType: AiSuggestionType;
  readonly priority: AiSuggestionPriority;
  readonly materialId: string;
  readonly materialCode: string;
  readonly materialName: string;
  readonly suggestedQty: number | null;
  readonly suggestedOrderDate: string | null;
  readonly sourceDocNo: string;
  readonly calculationProcess: string;
  readonly evidenceText: string;
  readonly adoptStatus: AiSuggestionStatus;
  readonly linkedPlanId: string | null;
  readonly adoptionMode: AiSuggestionAdoptionMode | null;
  readonly dispositionBy: string | null;
  readonly dispositionAt: string | null;
  readonly dispositionReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AiSuggestionEvidenceRecord {
  readonly evidenceId: string;
  readonly suggestionId: string;
  readonly orgId: string;
  readonly runId: string;
  readonly sequence: number;
  readonly evidenceType: string;
  readonly title: string;
  readonly content: string;
  readonly sourceRef: string | null;
  readonly createdAt: string;
}

export interface AiSuggestionFilters {
  readonly runId?: string;
  readonly status?: AiSuggestionStatus;
  readonly type?: AiSuggestionType;
  readonly priority?: AiSuggestionPriority;
  readonly materialId?: string;
  readonly materialCode?: string;
}

/** AI 建议仓储端口（幂等键 = 组织 + 运算 + 建议键；驳回终态不复活由写入幂等保证） */
export interface AiSuggestionRepo {
  /** 按优先级（高→中→低）、类型、物料、建议键稳定排序 */
  list(orgId: string, filters?: AiSuggestionFilters): Promise<AiSuggestionRecord[]>;
  findById(orgId: string, suggestionId: string): Promise<AiSuggestionRecord | null>;
  findByKey(orgId: string, runId: string, suggestionKey: string): Promise<AiSuggestionRecord | null>;
  /** 幂等插入：同一 (org, run, key) 已存在（含已驳回）时返回 false，不复活、不覆盖 */
  insert(suggestion: AiSuggestionRecord): Promise<boolean>;
  appendEvidence(evidence: readonly AiSuggestionEvidenceRecord[]): Promise<void>;
  listEvidence(suggestionId: string): Promise<AiSuggestionEvidenceRecord[]>;
  /** 仅允许从 pending 处置（WHERE adopt_status='pending'）；返回实际受影响行数 */
  updateDisposition(
    orgId: string,
    suggestionId: string,
    patch: {
      readonly adoptStatus: AiSuggestionStatus;
      readonly adoptionMode: AiSuggestionAdoptionMode | null;
      readonly dispositionBy: string;
      readonly dispositionAt: string;
      readonly dispositionReason: string | null;
    },
  ): Promise<number>;
}

/* ───────────── MCP 调用日志（PRD 5.8.2；迁移 0015） ───────────── */

export interface McpCallLogRecord {
  readonly logId: string;
  readonly orgId: string;
  readonly caller: string;
  readonly operator: string;
  readonly toolName: string;
  readonly toolKind: McpToolKind;
  readonly paramsJson: string | null;
  readonly result: McpResult;
  readonly rowCount: number;
  readonly durationMs: number;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly occurredAt: string;
}

export interface McpCallLogFilters {
  readonly toolName?: string;
  readonly result?: McpResult;
  readonly caller?: string;
  readonly from?: string;
  readonly to?: string;
}

export interface McpCallLogRepo {
  insert(record: McpCallLogRecord): Promise<void>;
  /** 按发生时间倒序返回筛选后的全量日志（分页由接入层做，total 才是过滤后的总数） */
  list(orgId: string, filters?: McpCallLogFilters): Promise<McpCallLogRecord[]>;
  /** 保留期裁剪：删除本组织中早于 cutoff 的日志，返回删除条数（不是无条件清空） */
  deleteBefore(orgId: string, cutoffIso: string): Promise<number>;
  /** 本组织当前日志总数（清理后 remaining 用） */
  countAll(orgId: string): Promise<number>;
}

/* ───────────── Agent 会话 / 消息 / 工具调用 / 审批（item 46；迁移 0018） ───────────── */

export interface AgentSessionRecord {
  readonly sessionId: string;
  readonly orgId: string;
  /** 会话归属用户（组织 + 用户双重隔离；缺省取会话用户 id / 操作人） */
  readonly userId: string;
  readonly title: string;
  readonly status: AgentSessionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentMessageRecord {
  readonly messageId: string;
  readonly sessionId: string;
  readonly orgId: string;
  readonly userId: string;
  readonly sequence: number;
  readonly role: AgentMessageRole;
  readonly content: string;
  readonly intent: string | null;
  readonly status: AgentMessageStatus;
  readonly metadataJson: string | null;
  readonly createdAt: string;
}

export interface AgentToolCallRecord {
  readonly callId: string;
  readonly sessionId: string;
  readonly messageId: string | null;
  readonly orgId: string;
  readonly userId: string;
  readonly toolName: string;
  readonly toolKind: AgentToolKind;
  readonly paramsJson: string | null;
  readonly resultSummary: string | null;
  readonly resultRef: string | null;
  readonly resultJson: string | null;
  readonly status: AgentToolCallStatus;
  readonly durationMs: number;
  readonly errorMessage: string | null;
  readonly createdAt: string;
}

export interface AgentApprovalRecord {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly messageId: string | null;
  readonly orgId: string;
  readonly userId: string;
  readonly action: AgentApprovalAction;
  readonly toolName: string;
  readonly paramsJson: string | null;
  readonly previewJson: string;
  readonly status: AgentApprovalStatus;
  readonly decisionBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionIdempotencyKey: string | null;
  readonly decisionReason: string | null;
  readonly executionResultJson: string | null;
  readonly errorMessage: string | null;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AgentSessionRepo {
  create(record: AgentSessionRecord): Promise<void>;
  findById(sessionId: string): Promise<AgentSessionRecord | null>;
  /** 当前组织 + 用户可见的会话历史，按最近更新倒序 */
  listByUser(orgId: string, userId: string): Promise<AgentSessionRecord[]>;
  /** 仅当归属匹配时更新 updated_at；返回实际影响行数（0 = 不存在 / 非本人） */
  touch(orgId: string, userId: string, sessionId: string, updatedAt: string): Promise<number>;
}

export interface AgentMessageRepo {
  append(record: AgentMessageRecord): Promise<void>;
  /** 占位消息落库后定稿（写入最终回答 / 状态 / 意图 / 元数据）；返回受影响行数 */
  finalizeMessage(input: {
    readonly messageId: string;
    readonly sessionId: string;
    readonly orgId: string;
    readonly content: string;
    readonly status: AgentMessageStatus;
    readonly intent: string | null;
    readonly metadataJson: string | null;
  }): Promise<number>;
  listBySession(sessionId: string): Promise<AgentMessageRecord[]>;
  /** 会话内下一条消息序号（从 1 起，保证同一会话内严格递增） */
  nextSequence(sessionId: string): Promise<number>;
}

export interface AgentToolCallRepo {
  append(record: AgentToolCallRecord): Promise<void>;
  listBySession(sessionId: string): Promise<AgentToolCallRecord[]>;
}

export interface AgentApprovalRepo {
  insert(record: AgentApprovalRecord): Promise<void>;
  /** 按组织 + 用户 + 会话 + 审批号读取；不匹配返回 null（不泄露存在性） */
  findById(orgId: string, userId: string, sessionId: string, approvalId: string): Promise<AgentApprovalRecord | null>;
  listBySession(sessionId: string): Promise<AgentApprovalRecord[]>;
  /**
   * 仅从 pending 发起状态流转（条件 UPDATE，返回受影响行数）：
   * 用于拒绝 / 过期 / 校验失败 / 批准执行的抢占（并发下只有一方能拿到 1 行）。
   */
  decidePending(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly approvalId: string;
    readonly status: AgentApprovalStatus;
    readonly decisionBy: string;
    readonly decidedAt: string;
    readonly idempotencyKey: string | null;
    readonly reason: string | null;
    readonly errorMessage: string | null;
    readonly updatedAt: string;
  }): Promise<number>;
  /** 批准执行后的结果 / 失败回写（按组织 + 用户 + 会话 + 审批号） */
  updateExecution(input: {
    readonly orgId: string;
    readonly userId: string;
    readonly sessionId: string;
    readonly approvalId: string;
    readonly status: AgentApprovalStatus;
    readonly executionResultJson: string | null;
    readonly errorMessage: string | null;
    readonly updatedAt: string;
  }): Promise<number>;
}

/* ───────────── 引导 ───────────── */

export interface SetupTaskRecord {
  taskId: string;
  orgId: string;
  taskType: 'sample-data-load' | 'erp-sync' | 'run';
  relatedStep: string | null;
  status: 'queued' | 'running' | 'succeeded' | 'partially-succeeded' | 'failed';
  progress: number;
  totalCount: number;
  doneCount: number;
  idempotencyKey: string | null;
  errorCode: string | null;
  errorDetail: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface SetupRepo {
  getProgress(orgId: string): Promise<SetupProgressState | null>;
  saveProgress(progress: SetupProgressState): Promise<void>;
  createTask(task: SetupTaskRecord): Promise<void>;
  updateTask(task: SetupTaskRecord): Promise<void>;
  listTasks(orgId: string): Promise<SetupTaskRecord[]>;
  findTaskByIdempotencyKey(orgId: string, key: string): Promise<SetupTaskRecord | null>;
  /**
   * 批32 · 跨端契约：引导**个人进度**（用户 × 组织 × 引导版本；0030 伴表）。
   * 可选能力——未实现（旧装配）时用例端点如实报「未装配」，不冒充已支持。
   */
  getUserProgress?(orgId: string, userId: string): Promise<SetupUserProgressState | null>;
  saveUserProgress?(record: SetupUserProgressState): Promise<void>;
}

/** 批32 · 引导个人进度（用户 × 组织 × 引导版本；组织就绪状态仍在 SetupProgressState 单独管理） */
export interface SetupUserProgressState {
  readonly orgId: string;
  readonly userId: string;
  readonly setupVersion: string;
  readonly phase: string;
  readonly currentStep: string;
  readonly updatedAt: string;
}

/* ───────────── 审计 ───────────── */

export interface AuditRecord {
  auditId: string;
  orgId: string;
  operator: string;
  objectType: string;
  objectId: string;
  beforeValue: string | null;
  afterValue: string | null;
  occurredAt: string;
}

export interface AuditRepo {
  append(record: AuditRecord): Promise<void>;
}

/* ───────────── 基础设施 ───────────── */

export interface Clock {
  now(): Date;
}

export interface IdGenerator {
  /** 全局唯一 32 位十六进制（PRD 8.3） */
  next(prefix?: string): string;
}

/**
 * 计划状态流转的审计输入（`UnitOfWork.changePlanStatus` 的载荷）。
 *
 * 状态流转 + 版本递增 + 审计留痕是**同一件事**（PRD 6.1 / 6.4 / 09），
 * 必须在同一事务里完成；`beforeValue` / `afterValue` 由实现按实际读到的行组装
 * （不信任调用方手填的 status/version，避免「审计写的是想象值」）。
 */
export interface PlanStatusChangeInput {
  readonly planId: string;
  readonly orgId: string;
  readonly status: PlanOrderRecord['status'];
  readonly operator: string;
  readonly auditId: string;
  /** 审计对象类型，沿用既有 `plan-<动作>` 命名（如 plan-submit / plan-force-close） */
  readonly objectType: string;
  readonly occurredAt: string;
  /** 合并进 beforeValue 的动作专属字段（如 sourceSuggestionId） */
  readonly beforeExtra?: Readonly<Record<string, unknown>>;
  /** 合并进 afterValue 的动作专属字段（如 reason / confirmedQty / dischargeCount） */
  readonly afterExtra?: Readonly<Record<string, unknown>>;
  /**
   * 批30 · A-03：乐观锁期望版本（读前值时的 `version`）。给出时状态流转必须是
   * `version = 期望值` 的原子 CAS（并发同旧版本仅一次成功），否则实现抛 CONFLICT。
   */
  readonly expectVersion?: number;
}

export interface UnitOfWork {
  /** 事务边界：确认与状态流转同事务，运算按阶段提交 */
  transaction<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * 计划状态流转的**唯一**实现：读前值 → 状态流转（`plan_order.changeStatus` 内版本 +1）
   * → 读后值 → 审计留痕，同一事务（PRD 6.1 / 6.4 / 09）。
   * 调用方已处于事务内时复用外层事务（不重复开事务、不丢回滚语义）。
   */
  changePlanStatus(input: PlanStatusChangeInput): Promise<void>;
}
