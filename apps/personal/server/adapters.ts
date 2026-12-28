/**
 * 组合根适配器 —— 把 `@mrp/data` 的仓储适配到 `@mrp/core` 应用层端口。
 *
 * 为什么需要：数据层仓储是**同步**的、按实体分仓的；应用层端口是**异步**的、按用例聚合的。
 * 适配器只做形状与同步/异步转换，**不含业务规则**。
 * 领域层与应用层不感知具体数据库。
 */
import { DischargeDocRepositories, type BusinessRepositories, type SqliteConnection } from '@mrp/data';
import { applyPlanStatusChange, type PlanStatusChangeInput } from '@mrp/core';
import type {
  AuditRecord,
  AuditRepo,
  AgentApprovalRecord,
  AgentApprovalRepo,
  AgentMessageRecord,
  AgentMessageRepo,
  AgentSessionRecord,
  AgentSessionRepo,
  AgentToolCallRecord,
  AgentToolCallRepo,
  AiSuggestionEvidenceRecord,
  AiSuggestionRecord,
  AiSuggestionRepo,
  BomLine,
  BomRepo,
  BomVersion,
  CalendarException,
  CalendarRepo,
  Customer,
  CustomerRepo,
  DemandRepo,
  /* docs/91 · M2 · A-6：下推单据与 ERP 出向回写队列（PRD 6.2 / 3.6） */
  DischargeDocRepo,
  DischargeRepo,
  DischargeType,
  ErpOutboundQueueRecord,
  ErpOutboundRepo,
  ExplosionPathRecord,
  ForecastBatch,
  ForecastLine,
  IdGenerator,
  InventoryPosition,
  InventorySnapshotLine,
  IssueRecord,
  KittingResultRecord,
  Material,
  MaterialRepo,
  McpCallLogRecord,
  McpCallLogRepo,
  OffsetDetail,
  PlanOrderRecord,
  PlanDischargeRecord,
  PlanRepo,
  PlanAllocationSourceRecord,
  PlanSourceRecord,
  RunParametersRecord,
  RunParametersRepo,
  RunRepo,
  SalesOrderLine,
  SetupRepo,
  SetupTaskRecord,
  SnapshotHeader,
  SnapshotRepo,
  Supplier,
  SupplierRepo,
  SupplyBatchRecord,
  SupplyRepo,
  UnitOfWork,
} from '@mrp/core';
import type { SetupProgressState } from '@mrp/core';

export interface AdaptedDeps {
  readonly materialRepo: MaterialRepo;
  readonly bomRepo: BomRepo;
  readonly supplierRepo: SupplierRepo;
  readonly customerRepo: CustomerRepo;
  readonly calendarRepo: CalendarRepo;
  readonly demandRepo: DemandRepo;
  readonly supplyRepo: SupplyRepo;
  readonly snapshotRepo: SnapshotRepo;
  readonly paramsRepo: RunParametersRepo;
  readonly runRepo: RunRepo;
  readonly planRepo: PlanRepo;
  /* docs/91 · M2 · A-6：下推单据与 ERP 出向回写队列（PRD 6.2 / 3.6） */
  readonly dischargeRepo: DischargeRepo;
  readonly docRepo: DischargeDocRepo;
  readonly erpOutboundRepo: ErpOutboundRepo;
  readonly setupRepo: SetupRepo;
  readonly auditRepo: AuditRepo;
  /* docs/96 · M3：AI 建议 / 证据链 / MCP 调用日志（迁移 0015） */
  readonly aiSuggestionRepo: AiSuggestionRepo;
  readonly mcpCallLogRepo: McpCallLogRepo;
  /* item 46 · AI 原生 R1：Agent 会话 / 消息 / 工具调用 / 审批（迁移 0018） */
  readonly agentSessionRepo: AgentSessionRepo;
  readonly agentMessageRepo: AgentMessageRepo;
  readonly agentToolCallRepo: AgentToolCallRepo;
  readonly agentApprovalRepo: AgentApprovalRepo;
  readonly unitOfWork: UnitOfWork;
}

export function createAdapters(
  repos: BusinessRepositories,
  connection: SqliteConnection,
): AdaptedDeps {
  const materialRepo: MaterialRepo = {
    async listByOrg(orgId): Promise<Material[]> {
      return repos.material.listByOrg(orgId);
    },
    async findById(_orgId, materialId) {
      return repos.material.findById(materialId) ?? null;
    },
    async findByCode(orgId, code) {
      return repos.material.findByCode(orgId, code) ?? null;
    },
    async upsert(material) {
      repos.material.save(material);
    },
    /* A-15 停用通道（docs/92 · 第 4 项收敛为软删）：组织范围由数据层写进 WHERE，返回实际受影响行数 */
    async disable(orgId, materialId) {
      return repos.material.disable(orgId, materialId);
    },
  };

  const bomRepo: BomRepo = {
    async listVersions(orgId): Promise<BomVersion[]> {
      return repos.bomVersion.listByOrg(orgId);
    },
    async listLines(orgId): Promise<BomLine[]> {
      const versions = repos.bomVersion.listByOrg(orgId);
      return versions.flatMap((version) => repos.bomLine.listByVersion(version.versionId));
    },
    async upsertVersion(version) {
      repos.bomVersion.save(version);
    },
    async upsertLine(line) {
      repos.bomLine.save(line);
    },
    /* A-15 停用（docs/92 · 第 4 项）：停版本连带停该版本的行（数据层做，不留「版本停用、行还生效」的半截结构） */
    async voidVersion(orgId, versionId) {
      return repos.bomVersion.void(orgId, versionId);
    },
    async voidLine(lineId) {
      return repos.bomLine.void(lineId);
    },
  };

  const supplierRepo: SupplierRepo = {
    async listByOrg(orgId): Promise<Supplier[]> {
      return repos.supplier.listByOrg(orgId);
    },
    async upsert(supplier) {
      repos.supplier.save(supplier);
    },
    async disable(orgId, supplierId) {
      return repos.supplier.disable(orgId, supplierId);
    },
  };

  const customerRepo: CustomerRepo = {
    async listByOrg(orgId): Promise<Customer[]> {
      return repos.customer.listByOrg(orgId);
    },
    async upsert(customer) {
      repos.customer.save(customer);
    },
    async void(orgId, customerId) {
      return repos.customer.void(orgId, customerId);
    },
  };

  const calendarRepo: CalendarRepo = {
    async listCalendars(orgId) {
      return repos.workCalendar.listByOrg(orgId);
    },
    async listExceptions(calendarId): Promise<CalendarException[]> {
      return repos.calendarException.listByCalendar(calendarId);
    },
    async upsertCalendar(calendar) {
      repos.workCalendar.save(calendar);
    },
    async upsertException(exception) {
      repos.calendarException.save(exception);
    },
    /* A-15 停用（docs/92 · 第 4 项）：停日历连带停该日历下的例外日（数据层做） */
    async voidCalendar(orgId, calendarId) {
      return repos.workCalendar.void(orgId, calendarId);
    },
    async voidException(exceptionId) {
      return repos.calendarException.void(exceptionId);
    },
  };

  const demandRepo: DemandRepo = {
    async listOrders(orgId): Promise<SalesOrderLine[]> {
      return repos.salesOrderLine.listByOrg(orgId);
    },
    /** 批31 · P1-6：按「组织 + 单号 + 行号」查行（含 voided 占号行） */
    async findByOrderAndLineNo(orgId, orderNo, lineNo) {
      return repos.salesOrderLine.findByOrderAndLineNo(orgId, orderNo, lineNo) ?? null;
    },
    async listForecasts(orgId): Promise<ForecastLine[]> {
      return repos.forecastLine.listByOrg(orgId);
    },
    async listForecastBatches(orgId): Promise<ForecastBatch[]> {
      return repos.forecastBatch.listByOrg(orgId);
    },
    async appendOffsetDetails(details: readonly OffsetDetail[]) {
      for (const detail of details) repos.offsetDetail.append(detail);
    },
    async listOffsetDetails(orgId) {
      return repos.offsetDetail.listOffsetDetailsByOrg(orgId);
    },
    async saveOffsetResult(orders, forecasts) {
      for (const order of orders) repos.salesOrderLine.save(order);
      for (const forecast of forecasts) repos.forecastLine.save(forecast);
    },
    /* ── A-15（docs/91 · M2）录入 / 编辑 / 停用（docs/92 · 第 4 项收敛为软删） ──
       数据层的 `findById` 不带组织范围，这里**按 organization_id 过滤后再返回**：
       不过滤就能拿着别组织的 line_id 读到别人的订单行 / 预测行。
       ⚠️ 数据层的 `findById` 同时已过滤 `voided = 0`，所以「已停用」在这里一律呈现为 `null`
       → 接入层判 404 / 400，与「不存在」不可区分（这正是软删要对调用方做到的）。 */
    async findForecastBatch(orgId, batchId) {
      const row = repos.forecastBatch.findById(batchId);
      return row !== undefined && row.orgId === orgId ? row : null;
    },
    async findForecastLine(orgId, lineId) {
      const row = repos.forecastLine.findById(lineId);
      return row !== undefined && row.orgId === orgId ? row : null;
    },
    async findOrderLine(orgId, lineId) {
      const row = repos.salesOrderLine.findById(lineId);
      return row !== undefined && row.orgId === orgId ? row : null;
    },
    async saveForecastBatch(batch) {
      repos.forecastBatch.save(batch);
    },
    async saveForecastLine(line) {
      repos.forecastLine.save(line);
    },
    async saveOrderLine(line) {
      repos.salesOrderLine.save(line);
    },
    /* item 6 · Q2：预测批次停用只读预查询 + 连带停用无冲销行（有冲销记录的行保留；2026-12-16 覆盖旧口径） */
    async forecastBatchVoidImpact(orgId, batchId) {
      return repos.forecastBatch.voidImpact(orgId, batchId);
    },
    async voidForecastBatch(orgId, batchId) {
      return repos.forecastBatch.void(orgId, batchId);
    },
    async voidForecastLine(orgId, lineId) {
      return repos.forecastLine.void(orgId, lineId);
    },
    async voidOrderLine(orgId, lineId) {
      return repos.salesOrderLine.void(orgId, lineId);
    },
  };

  const supplyRepo: SupplyRepo = {
    async listInventory(_orgId, snapshotNo): Promise<Map<string, InventoryPosition>> {
      return repos.inventorySnapshot.positionsOf(snapshotNo);
    },
    async listSupplyBatches(orgId): Promise<SupplyBatchRecord[]> {
      return repos.supplyBatch.listByOrg(orgId);
    },
    async listInTransit(orgId) {
      return repos.inTransitLedger.listByOrg(orgId).map((row) => ({
        materialId: row.materialId,
        qty: row.inTransitQty,
        expectedDate: row.expectedArrivalDate,
      }));
    },
    async listWip(orgId) {
      return repos.wipLedger.listByOrg(orgId).map((row) => ({
        materialId: row.materialId,
        qty: row.wipQty,
        expectedDate: row.expectedCompletionDate,
      }));
    },
    /* A-15（docs/91 · M2）供应批次的录入 / 编辑 / 停用（docs/92 · 第 4 项收敛为软删） */
    async findSupplyBatch(orgId, batchId) {
      return repos.supplyBatch.findById(orgId, batchId) ?? null;
    },
    async saveSupplyBatch(record) {
      repos.supplyBatch.save(record);
    },
    async voidSupplyBatch(orgId, batchId) {
      return repos.supplyBatch.void(orgId, batchId);
    },
  };

  const snapshotRepo: SnapshotRepo = {
    async append(header: SnapshotHeader) {
      repos.snapshotHeader.append({
        snapshotNo: header.snapshotNo,
        organizationId: header.organizationId,
        snapshotDate: header.snapshotDate,
        inputHash: header.inputHash,
        frozenInput: header.frozenInput,
        createdAt: header.createdAt,
      });
    },
    /** doc 54 · O8a：库存快照行写入（只追加；端口记录与数据层记录字段逐一同名映射，机检见 §3 注） */
    async appendInventoryLines(lines: readonly InventorySnapshotLine[]) {
      for (const line of lines) {
        repos.inventorySnapshot.append({
          lineId: line.lineId,
          snapshotNo: line.snapshotNo,
          organizationId: line.orgId,
          materialId: line.materialId,
          onHand: line.onHand,
          inTransit: line.inTransit,
          allocated: line.allocated,
          isSample: line.isSample,
        });
      }
    },
    async listInventoryLines(orgId, snapshotNo) {
      return repos.inventorySnapshot.listBySnapshotAndOrg(orgId, snapshotNo).map((line) => ({
        lineId: line.lineId,
        snapshotNo: line.snapshotNo,
        orgId: line.organizationId,
        materialId: line.materialId,
        onHand: line.onHand,
        inTransit: line.inTransit,
        allocated: line.allocated,
        isSample: line.isSample,
      }));
    },
    /** doc 59 · 必须修 #2：来源候选（含「整份是否示例」标记），排序规则只在数据层那一份 SQL 里 */
    async listInventorySnapshotSources(orgId) {
      return repos.inventorySnapshot.snapshotSourcesWithLines(orgId);
    },
    /** doc 60 · 裁决③：留存裁剪候选（只数不判，判定在 `pruneSnapshotRetention`） */
    async listSnapshotsForRetention(orgId) {
      return repos.snapshotHeader.retentionCandidates(orgId);
    },
    /**
     * 归档并删除一份快照（头 + 行同一张归档 NDJSON 文件，两次 `archive()` 各自按表开许可）。
     * 组织校验放在这里：数据层那两个 `archiveSnapshot` 只认号，跨组织删别人的快照必须是端口层面就挡掉的事。
     */
    async archiveSnapshot({ orgId, snapshotNo, archiveFile, deferFileWrite }) {
      const header = repos.snapshotHeader.findById(snapshotNo);
      if (header === undefined || header.organizationId !== orgId) {
        return { archivedHeader: 0, archivedLines: 0, deletedHeader: 0, deletedLines: 0, archiveFile };
      }
      // doc 81 · O9 必须修 #4：defer 模式下两段各在许可内删除、NDJSON 段在内存拼接，**不写盘**；
      // 行段在前、头段在后（与旧文件里「先行后头」的次序一致，恢复侧按段内 table 字段区分）。
      const lines = repos.inventorySnapshot.archiveSnapshot(snapshotNo, archiveFile, deferFileWrite === true);
      const head = repos.snapshotHeader.archiveSnapshot(snapshotNo, archiveFile, deferFileWrite === true);
      const content =
        deferFileWrite === true ? `${lines.content ?? ''}${head.content ?? ''}` || undefined : undefined;
      return {
        archivedHeader: head.archived,
        archivedLines: lines.archived,
        deletedHeader: head.deleted,
        deletedLines: lines.deleted,
        archiveFile,
        content,
      };
    },
    async writeArchiveFile(input) {
      repos.snapshotHeader.appendArchiveFile(input.archiveFile, input.content);
    },
    async findByNo(snapshotNo) {
      const row = repos.snapshotHeader.findById(snapshotNo);
      return row
        ? {
            snapshotNo: row.snapshotNo,
            organizationId: row.organizationId,
            snapshotDate: row.snapshotDate,
            inputHash: row.inputHash,
            frozenInput: row.frozenInput,
            createdAt: row.createdAt,
          }
        : null;
    },
    async listByOrg(orgId) {
      return repos.snapshotHeader.listByOrg(orgId).map((row) => ({
        snapshotNo: row.snapshotNo,
        organizationId: row.organizationId,
        snapshotDate: row.snapshotDate,
        inputHash: row.inputHash,
        createdAt: row.createdAt,
      }));
    },
  };

  /**
   * 库行 → 端口记录。`get`（取最新）与 `findByVersion`（按版本取历史，PRD 6.4/7.4）
   * 共用一份映射，避免两处口径漂移。
   * 库里 `lot_sizing_rule` / `substitute_strategy` 存的是**展示串**（示例数据即如此），
   * 这里只做**类型断言**不改值：归一与校验统一交给 `domain/plan/runParameters` 的
   * `normalize*` / `parseRunParameters`（断言是历史口径，见改造前代码，本轮未改判定）。
   */
  const mapParams = (latest: {
    organizationId: string;
    horizon: number;
    planLevels: number;
    lotSizingRule: string;
    substituteStrategy: string;
    includeScrap: boolean;
    calendarId: string;
    offsetBackwardDays?: number;
    offsetForwardDays?: number;
    periodLotBasis?: string;
    parameterVersion: string;
  }): RunParametersRecord => ({
    orgId: latest.organizationId,
    horizonWeeks: latest.horizon,
    planLevel: latest.planLevels === 0 ? 'mps' : 'mrp',
    lotSizingRule: latest.lotSizingRule as RunParametersRecord['lotSizingRule'],
    substituteStrategy: latest.substituteStrategy as RunParametersRecord['substituteStrategy'],
    includeScrap: latest.includeScrap,
    calendarId: latest.calendarId,
    offsetBackwardDays: latest.offsetBackwardDays ?? 0,
    offsetForwardDays: latest.offsetForwardDays ?? 0,
    periodLotBasis: latest.periodLotBasis ?? 'off',
    parameterVersion: latest.parameterVersion,
  });

  const paramsRepo: RunParametersRepo = {
    async get(orgId): Promise<RunParametersRecord> {
      const list = repos.runParameters.listByOrg(orgId);
      const latest = list[0];
      if (latest) {
        return mapParams(latest);
      }
      const defaults: RunParametersRecord = {
        orgId,
        horizonWeeks: 8,
        planLevel: 'mrp',
        lotSizingRule: 'lot-for-lot',
        substituteStrategy: 'none',
        includeScrap: true,
        calendarId: 'CAL-STD',
        offsetBackwardDays: 0,
        offsetForwardDays: 0,
        periodLotBasis: 'off',
        parameterVersion: 'PV-DEFAULT',
      };
      await this.save(defaults);
      return defaults;
    },
    /** 按参数版本取历史参数（7.4 重放判定）；取不到返回 `null`，由用例显式告警 */
    async findByVersion(orgId, parameterVersion) {
      const row = repos.runParameters.findByVersion(orgId, parameterVersion);
      return row ? mapParams(row) : null;
    },
    async save(params) {
      repos.runParameters.save({
        parameterId: `PRM-${params.orgId}-${params.parameterVersion}`,
        organizationId: params.orgId,
        parameterVersion: params.parameterVersion,
        horizon: params.horizonWeeks,
        planLevels: params.planLevel === 'mps' ? 0 : 1,
        lotSizingRule: params.lotSizingRule,
        substituteStrategy: params.substituteStrategy,
        includeScrap: params.includeScrap,
        calendarId: params.calendarId,
        offsetBackwardDays: params.offsetBackwardDays ?? 0,
        offsetForwardDays: params.offsetForwardDays ?? 0,
        periodLotBasis: params.periodLotBasis ?? 'off',
        createdAt: new Date().toISOString(),
      });
    },
  };

  const runRepo: RunRepo = {
    async create(task) {
      repos.runTask.save(task);
    },
    async update(task) {
      repos.runTask.save(task);
    },
    async findById(runId) {
      return repos.runTask.findById(runId) ?? null;
    },
    async listByOrg(orgId) {
      return repos.runTask.listByOrg(orgId);
    },
    async findRunning(orgId) {
      return repos.runTask.findActive(orgId) ?? null;
    },
    async appendStageEvent(event) {
      repos.stageEvent.save(event);
    },
    async listStageEvents(runId) {
      return repos.stageEvent.listByRun(runId);
    },
  };

  const planRepo: PlanRepo = {
    async appendOrders(orders: readonly PlanOrderRecord[]) {
      for (const order of orders) repos.planOrder.insert(order);
    },
    async appendSources(sources: readonly PlanSourceRecord[]) {
      for (const source of sources) repos.planSource.append(source);
    },
    /** doc 53 · O7b（迁移 0025）：逐单占用登记，只追加；同轮重复登记撞唯一索引直接失败 */
    async appendAllocationSources(rows: readonly PlanAllocationSourceRecord[]) {
      for (const row of rows) repos.planAllocationSource.append(row);
    },
    async listAllocationSources(planId) {
      return repos.planAllocationSource.listByPlan(planId);
    },
    async appendPaths(paths: readonly ExplosionPathRecord[]) {
      for (const path of paths) repos.explosionPath.append(path);
    },
    async appendKitting(rows: readonly KittingResultRecord[]) {
      for (const row of rows) repos.kittingResult.append(row);
    },
    async appendIssues(issues: readonly IssueRecord[]) {
      for (const issue of issues) repos.issue.save(issue);
    },
    async listOrders(runId, planType) {
      const all = repos.planOrder.listByRun(runId);
      return planType ? all.filter((order) => order.planType === planType) : all;
    },
    async findOrder(planId) {
      return repos.planOrder.findById(planId) ?? null;
    },
    async listSources(planId) {
      return repos.planSource.listByPlan(planId);
    },
    async listPaths(runId) {
      return repos.explosionPath.listByRun(runId);
    },
    async listKitting(runId) {
      return repos.kittingResult.listByRun(runId);
    },
    async listIssues(runId) {
      return repos.issue.listByRun(runId);
    },
    /* ── docs/91 · M2 · A-4：作废与变更的落库口（迁移 0013 补列后才落得下去） ── */
    /** 作废落库：标记 + 原因 + 操作人 + 时间；仓储侧**不提供撤销口**（PRD 6.4 不可恢复） */
    async voidOrder(planId, patch) {
      repos.planOrder.voidOrder(planId, patch);
    },
    /** 旧版被新版本取代：只打标记不删行（PRD 6.4「保留旧版本」），重复调用幂等 */
    async markSuperseded(planId, newPlanId) {
      repos.planOrder.markSuperseded(planId, newPlanId);
    },
    /** 版本链（同运算同物料的全部版本，旧版在前）——「保留旧版本」的读取口 */
    async listRevisions(runId, materialId) {
      return repos.planOrder.listRevisions(runId, materialId);
    },
    /** 锁定 / 解锁落库（doc 41 · A-5）：只改 `locked` 布尔，返回受影响行数 */
    async setLock(planId, orgId, locked) {
      return repos.planOrder.setLock(planId, orgId, locked);
    },
    /** 批30 · A-03：审批确认数量持久化（随计划版本；与状态流转同一事务） */
    async saveConfirmedQty(planId, confirmedQty) {
      repos.planOrder.saveConfirmedQty(planId, confirmedQty);
    },
  };

  /* ───────────── docs/91 · M2 · A-6：下推单据与 ERP 出向回写队列 ───────────── */

  // doc 88 · 投放生成链（个人版单据化）：采购申请 / 生产订单仓储（同连接同事务边界）
  const docRepo: DischargeDocRepo = new DischargeDocRepositories(connection);

  const dischargeRepo: DischargeRepo = {
    async append(rows: readonly PlanDischargeRecord[]) {
      for (const row of rows) repos.planDischarge.insert(row);
    },
    async listByPlan(planId) {
      return repos.planDischarge.listByPlan(planId);
    },
    async listByRun(runId) {
      return repos.planDischarge.listByRun(runId);
    },
    async sumByPlanType(planId, dischargeType: DischargeType) {
      return repos.planDischarge.sumByPlanType(planId, dischargeType);
    },
  };

  const erpOutboundRepo: ErpOutboundRepo = {
    async enqueue(row: ErpOutboundQueueRecord) {
      repos.erpOutboundRecord.insert(row);
    },
    async listPending(orgId) {
      return repos.erpOutboundRecord.listPending(orgId);
    },
    async listByRun(runId) {
      return repos.erpOutboundRecord.listByRun(runId);
    },
    async findBySource(sourceType, sourceId) {
      return repos.erpOutboundRecord.findBySource(sourceType, sourceId) ?? null;
    },
  };

  const setupRepo: SetupRepo = {
    async getProgress(orgId): Promise<SetupProgressState | null> {
      const row = repos.setupProgress.findByOrg(orgId);
      if (!row) return null;
      return {
        orgId: row.orgId,
        setupVersion: row.setupVersion,
        phase: row.phase,
        currentStep: row.currentStep,
        steps: row.steps,
        sampleDataLoaded: row.sampleDataLoaded,
        startedAt: row.startedAt,
        updatedAt: row.updatedAt,
        completedAt: row.completedAt,
        operator: row.operator,
      };
    },
    async saveProgress(progress) {
      repos.setupProgress.save({
        orgId: progress.orgId,
        setupVersion: progress.setupVersion,
        phase: progress.phase,
        currentStep: progress.currentStep,
        steps: progress.steps,
        sampleDataLoaded: progress.sampleDataLoaded,
        startedAt: progress.startedAt,
        updatedAt: progress.updatedAt,
        completedAt: progress.completedAt,
        operator: progress.operator,
      });
    },
    async createTask(task: SetupTaskRecord) {
      repos.setupTask.save(task);
    },
    async updateTask(task) {
      repos.setupTask.save(task);
    },
    async listTasks(orgId) {
      return repos.setupTask.listByOrg(orgId);
    },
    async findTaskByIdempotencyKey(orgId, key) {
      return repos.setupTask.findByIdempotencyKey(orgId, key) ?? null;
    },
  /** 批32 · 跨端契约：引导个人进度（用户 × 组织；0030 伴表） */
  async getUserProgress(orgId: string, userId: string) {
    return (await Promise.resolve(repos.setupUserProgress.findByOrgUser(orgId, userId))) ?? null;
  },
  async saveUserProgress(record: {
    orgId: string;
    userId: string;
    setupVersion: string;
    phase: string;
    currentStep: string;
    updatedAt: string;
  }): Promise<void> {
    repos.setupUserProgress.save(record);
  },
  };

  const auditRepo: AuditRepo = {
    async append(record: AuditRecord) {
      repos.auditLog.append({
        auditId: record.auditId,
        orgId: record.orgId,
        operator: record.operator,
        objectType: record.objectType,
        objectId: record.objectId,
        beforeValue: record.beforeValue,
        afterValue: record.afterValue,
        operatedAt: record.occurredAt,
      });
    },
  };

  /* ───────────── docs/96 · M3：AI 建议 / 证据链 / MCP 调用日志 ───────────── */

  const aiSuggestionRepo: AiSuggestionRepo = {
    async list(orgId, filters) {
      return repos.aiSuggestion.list(orgId, filters);
    },
    async findById(orgId, suggestionId) {
      return repos.aiSuggestion.findById(orgId, suggestionId) ?? null;
    },
    async findByKey(orgId, runId, suggestionKey) {
      return repos.aiSuggestion.findByKey(orgId, runId, suggestionKey) ?? null;
    },
    async insert(suggestion: AiSuggestionRecord) {
      return repos.aiSuggestion.insert(suggestion);
    },
    async appendEvidence(rows: readonly AiSuggestionEvidenceRecord[]) {
      repos.aiSuggestion.appendEvidence(rows);
    },
    async listEvidence(suggestionId) {
      return repos.aiSuggestion.listEvidence(suggestionId);
    },
    async updateDisposition(orgId, suggestionId, patch) {
      return repos.aiSuggestion.updateDisposition(orgId, suggestionId, patch);
    },
  };

  const mcpCallLogRepo: McpCallLogRepo = {
    async insert(record: McpCallLogRecord) {
      repos.mcpCallLog.insert(record);
    },
    async list(orgId, filters) {
      return repos.mcpCallLog.list(orgId, filters);
    },
    async deleteBefore(orgId, cutoffIso) {
      return repos.mcpCallLog.deleteBefore(orgId, cutoffIso);
    },
    async countAll(orgId) {
      return repos.mcpCallLog.countAll(orgId);
    },
  };

  /* ───────────── item 46 · AI 原生 R1：Agent 会话运行时（迁移 0018） ───────────── */

  const agentSessionRepo: AgentSessionRepo = {
    async create(record: AgentSessionRecord) {
      repos.agentSession.create(record);
    },
    async findById(sessionId) {
      return repos.agentSession.findById(sessionId) ?? null;
    },
    async listByUser(orgId, userId) {
      return repos.agentSession.listByUser(orgId, userId);
    },
    async touch(orgId, userId, sessionId, updatedAt) {
      return repos.agentSession.touch(orgId, userId, sessionId, updatedAt);
    },
  };

  const agentMessageRepo: AgentMessageRepo = {
    async append(record: AgentMessageRecord) {
      repos.agentMessage.append(record);
    },
    async finalizeMessage(input) {
      return repos.agentMessage.finalizeMessage(input);
    },
    async listBySession(sessionId) {
      return repos.agentMessage.listBySession(sessionId);
    },
    async nextSequence(sessionId) {
      return repos.agentMessage.nextSequence(sessionId);
    },
  };

  const agentToolCallRepo: AgentToolCallRepo = {
    async append(record: AgentToolCallRecord) {
      repos.agentToolCall.append(record);
    },
    async listBySession(sessionId) {
      return repos.agentToolCall.listBySession(sessionId);
    },
  };

  const agentApprovalRepo: AgentApprovalRepo = {
    async insert(record: AgentApprovalRecord) {
      repos.agentApproval.insert(record);
    },
    async findById(orgId, userId, sessionId, approvalId) {
      return repos.agentApproval.findById(orgId, userId, sessionId, approvalId) ?? null;
    },
    async listBySession(sessionId) {
      return repos.agentApproval.listBySession(sessionId);
    },
    async decidePending(input) {
      return repos.agentApproval.decidePending(input);
    },
    async updateExecution(input) {
      return repos.agentApproval.updateExecution(input);
    },
  };

  /**
   * 事务边界（docs/97 · M3）：支持嵌套（内层用 SAVEPOINT），否则 `executePlanAction`
   * 的外层事务里再调 `changePlanStatus` 会重复 BEGIN 报错。`depth` 同时给
   * `changePlanStatus` 判断「已在调用方事务内」，复用外层事务而非另开一个。
   */
  let transactionDepth = 0;
  const transaction = async <T>(fn: () => Promise<T>): Promise<T> => {
    const savepoint = `mrp_sp_${String(transactionDepth)}`;
    if (transactionDepth === 0) connection.exec('BEGIN IMMEDIATE');
    else connection.exec(`SAVEPOINT ${savepoint}`);
    transactionDepth += 1;
    try {
      const result = await fn();
      transactionDepth -= 1;
      if (transactionDepth === 0) connection.exec('COMMIT');
      else connection.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      transactionDepth -= 1;
      if (transactionDepth === 0) {
        connection.exec('ROLLBACK');
      } else {
        connection.exec(`ROLLBACK TO ${savepoint}`);
        connection.exec(`RELEASE ${savepoint}`);
      }
      throw error;
    }
  };

  const unitOfWork: UnitOfWork = {
    transaction,
    /**
     * docs/97 · M3（T-2 / A-11）：计划状态流转的唯一落库口 —— 状态 + 版本递增（`changeStatus`
     * 唯一 SQL）+ 审计留痕。已在 `executePlanAction` 的事务内时复用外层事务；
     * 独立调用时自己开事务。任一步（含审计写失败）抛错由事务整体回滚。
     */
    async changePlanStatus(input: PlanStatusChangeInput): Promise<void> {
      const apply = (): void => {
        applyPlanStatusChange(
          {
            find: (planId) => repos.planOrder.findById(planId),
            changeStatus: (planId, status, expectVersion) => repos.planOrder.changeStatus(planId, status, expectVersion),
            appendAudit: (record) =>
              repos.auditLog.append({
                auditId: record.auditId,
                orgId: record.orgId,
                operator: record.operator,
                objectType: record.objectType,
                objectId: record.objectId,
                beforeValue: record.beforeValue,
                afterValue: record.afterValue,
                operatedAt: record.occurredAt,
              }),
          },
          input,
        );
      };
      if (transactionDepth > 0) {
        apply();
        return;
      }
      await transaction(async () => {
        apply();
      });
    },
  };

  return {
    materialRepo,
    bomRepo,
    supplierRepo,
    customerRepo,
    calendarRepo,
    demandRepo,
    supplyRepo,
    snapshotRepo,
    paramsRepo,
    runRepo,
    planRepo,
    dischargeRepo,
    docRepo,
    erpOutboundRepo,
    setupRepo,
    auditRepo,
    aiSuggestionRepo,
    mcpCallLogRepo,
    agentSessionRepo,
    agentMessageRepo,
    agentToolCallRepo,
    agentApprovalRepo,
    unitOfWork,
  };
}

/** 全局唯一 32 位十六进制（PRD 8.3） */
export function createIdGenerator(): IdGenerator {
  return {
    next(prefix = 'ID') {
      const bytes = new Uint8Array(16);
      globalThis.crypto.getRandomValues(bytes);
      const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
      return `${prefix}-${hex}`;
    },
  };
}
