/**
 * 仓储装配 —— 一个连接对应一组仓储。
 */
import type { SqliteConnection } from '../connection';
import {
  BomLineRepository,
  BomVersionRepository,
  CalendarExceptionRepository,
  CustomerRepository,
  MaterialRepository,
  OrganizationRepository,
  SupplierRepository,
  WorkCalendarRepository,
} from './masterdata';
import {
  DemandPoolComponentRepository,
  ForecastBatchRepository,
  ForecastLineRepository,
  OffsetDetailRepository,
  SalesOrderLineRepository,
} from './demand';
import {
  InTransitLedgerRepository,
  InventorySnapshotRepository,
  SnapshotHeaderRepository,
  SupplyBatchRepository,
  WipLedgerRepository,
} from './supply';
import { RunParametersRepository, RunTaskRepository, StageEventRepository } from './run';
import {
  ExplosionPathRepository,
  IssueRepository,
  KittingResultRepository,
  PlanAllocationSourceRepository,
  PlanOrderRepository,
  PlanSourceRepository,
} from './plan';
import { DischargeDocRepositories } from './dischargeDocs';
import { ErpOutboundRecordRepository, PlanDischargeRepository } from './planDischarge';
import { AiSuggestionRepository, McpCallLogRepository } from './ai';
import {
  AgentApprovalRepository,
  AgentMessageRepository,
  AgentSessionRepository,
  AgentToolCallRepository,
} from './agent';
import {
  AuditLogRepository,
  PurgeRecordRepository,
  SetupProgressRepository,
  SetupUserProgressRepository,
  SetupTaskRepository,
} from './setup';
import {
  LicenseEntitlementRepository,
  LicenseEventRepository,
  LicenseFileRepository,
  LicenseRepository,
} from './license';

export interface BusinessRepositories {
  readonly organization: OrganizationRepository;
  readonly material: MaterialRepository;
  readonly bomVersion: BomVersionRepository;
  readonly bomLine: BomLineRepository;
  readonly supplier: SupplierRepository;
  readonly customer: CustomerRepository;
  readonly workCalendar: WorkCalendarRepository;
  readonly calendarException: CalendarExceptionRepository;
  readonly forecastBatch: ForecastBatchRepository;
  readonly forecastLine: ForecastLineRepository;
  readonly salesOrderLine: SalesOrderLineRepository;
  readonly offsetDetail: OffsetDetailRepository;
  readonly demandPoolComponent: DemandPoolComponentRepository;
  readonly inventorySnapshot: InventorySnapshotRepository;
  readonly wipLedger: WipLedgerRepository;
  readonly inTransitLedger: InTransitLedgerRepository;
  readonly supplyBatch: SupplyBatchRepository;
  readonly snapshotHeader: SnapshotHeaderRepository;
  readonly dischargeDocs: DischargeDocRepositories;
  readonly runTask: RunTaskRepository;
  readonly stageEvent: StageEventRepository;
  readonly runParameters: RunParametersRepository;
  readonly planOrder: PlanOrderRepository;
  readonly planSource: PlanSourceRepository;
  /** 0025 / doc 53 · O7b：逐单占用登记（只追加 ledger） */
  readonly planAllocationSource: PlanAllocationSourceRepository;
  readonly explosionPath: ExplosionPathRepository;
  readonly kittingResult: KittingResultRepository;
  readonly issue: IssueRepository;
  /** docs/91 · M2：PRD 6.2 下推单据（请购建议 / 生产计划 / 委外计划） */
  readonly planDischarge: PlanDischargeRepository;
  /** docs/91 · M2：PRD 3.6 ERP 出向回写队列（本轮只落 pending） */
  readonly erpOutboundRecord: ErpOutboundRecordRepository;
  readonly setupProgress: SetupProgressRepository;
  readonly setupUserProgress: SetupUserProgressRepository;
  readonly setupTask: SetupTaskRepository;
  readonly purgeRecord: PurgeRecordRepository;
  readonly auditLog: AuditLogRepository;
  /** docs/96 · M3：AI 建议 / 证据链 / MCP 调用日志 */
  readonly aiSuggestion: AiSuggestionRepository;
  readonly mcpCallLog: McpCallLogRepository;
  /** item 46 · AI 原生 R1：Agent 会话 / 消息 / 工具调用 / 审批（迁移 0018） */
  readonly agentSession: AgentSessionRepository;
  readonly agentMessage: AgentMessageRepository;
  readonly agentToolCall: AgentToolCallRepository;
  readonly agentApproval: AgentApprovalRepository;
}

export interface LicenseRepositories {
  readonly license: LicenseRepository;
  readonly licenseEntitlement: LicenseEntitlementRepository;
  readonly licenseEvent: LicenseEventRepository;
  readonly licenseFile: LicenseFileRepository;
}

export function createBusinessRepositories(connection: SqliteConnection): BusinessRepositories {
  return {
    organization: new OrganizationRepository(connection),
    material: new MaterialRepository(connection),
    bomVersion: new BomVersionRepository(connection),
    bomLine: new BomLineRepository(connection),
    supplier: new SupplierRepository(connection),
    customer: new CustomerRepository(connection),
    workCalendar: new WorkCalendarRepository(connection),
    calendarException: new CalendarExceptionRepository(connection),
    forecastBatch: new ForecastBatchRepository(connection),
    forecastLine: new ForecastLineRepository(connection),
    salesOrderLine: new SalesOrderLineRepository(connection),
    offsetDetail: new OffsetDetailRepository(connection),
    demandPoolComponent: new DemandPoolComponentRepository(connection),
    inventorySnapshot: new InventorySnapshotRepository(connection),
    wipLedger: new WipLedgerRepository(connection),
    inTransitLedger: new InTransitLedgerRepository(connection),
    supplyBatch: new SupplyBatchRepository(connection),
    snapshotHeader: new SnapshotHeaderRepository(connection),
    dischargeDocs: new DischargeDocRepositories(connection),
    runTask: new RunTaskRepository(connection),
    stageEvent: new StageEventRepository(connection),
    runParameters: new RunParametersRepository(connection),
    planOrder: new PlanOrderRepository(connection),
    planSource: new PlanSourceRepository(connection),
    planAllocationSource: new PlanAllocationSourceRepository(connection),
    explosionPath: new ExplosionPathRepository(connection),
    kittingResult: new KittingResultRepository(connection),
    issue: new IssueRepository(connection),
    planDischarge: new PlanDischargeRepository(connection),
    erpOutboundRecord: new ErpOutboundRecordRepository(connection),
    setupProgress: new SetupProgressRepository(connection),
    setupUserProgress: new SetupUserProgressRepository(connection),
    setupTask: new SetupTaskRepository(connection),
    purgeRecord: new PurgeRecordRepository(connection),
    auditLog: new AuditLogRepository(connection),
    aiSuggestion: new AiSuggestionRepository(connection),
    mcpCallLog: new McpCallLogRepository(connection),
    agentSession: new AgentSessionRepository(connection),
    agentMessage: new AgentMessageRepository(connection),
    agentToolCall: new AgentToolCallRepository(connection),
    agentApproval: new AgentApprovalRepository(connection),
  };
}

export function createLicenseRepositories(connection: SqliteConnection): LicenseRepositories {
  return {
    license: new LicenseRepository(connection),
    licenseEntitlement: new LicenseEntitlementRepository(connection),
    licenseEvent: new LicenseEventRepository(connection),
    licenseFile: new LicenseFileRepository(connection),
  };
}

export * from './base';
export * from './masterdata';
export * from './demand';
export * from './supply';
export * from './run';
export * from './plan';
export * from './planDischarge';
export * from './setup';
export * from './license';
export * from './ai';
export * from './agent';
