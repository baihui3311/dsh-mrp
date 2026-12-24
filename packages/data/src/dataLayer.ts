/**
 * 数据层装配 —— 建两个库（`business.db` + `license.db`），跑迁移，暴露仓储。
 *
 * D-AUTH-01：两个文件必须不同；许可表只落 `license.db`。
 */
import { assertDistinctDatabases, type DataConfig } from './config';
import { SqliteConnection } from './connection';
import { BUSINESS_MIGRATIONS, LICENSE_MIGRATIONS } from './migrations/registry';
import { runMigrations } from './migrations/runner';
import type { MigrationRunResult } from './migrations/types';
import {
  createBusinessRepositories,
  createLicenseRepositories,
  type BusinessRepositories,
  type LicenseRepositories,
} from './repositories';
import { UnitOfWork } from './unitOfWork';

export interface DataLayer {
  readonly business: SqliteConnection;
  readonly license: SqliteConnection;
  readonly repositories: BusinessRepositories;
  readonly licenseRepositories: LicenseRepositories;
  readonly unitOfWork: UnitOfWork;
  readonly businessMigrations: MigrationRunResult;
  readonly licenseMigrations: MigrationRunResult;

  /* 便捷别名（与既有调用方约定保持一致） */
  readonly materialRepo: BusinessRepositories['material'];
  readonly bomRepo: BusinessRepositories['bomVersion'];
  readonly bomLineRepo: BusinessRepositories['bomLine'];
  readonly supplierRepo: BusinessRepositories['supplier'];
  readonly customerRepo: BusinessRepositories['customer'];
  readonly calendarRepo: BusinessRepositories['workCalendar'];
  readonly demandRepo: BusinessRepositories['salesOrderLine'];
  readonly supplyRepo: BusinessRepositories['supplyBatch'];
  readonly snapshotRepo: BusinessRepositories['snapshotHeader'];
  readonly runRepo: BusinessRepositories['runTask'];
  readonly planRepo: BusinessRepositories['planOrder'];
  readonly setupRepo: BusinessRepositories['setupProgress'];
  readonly auditRepo: BusinessRepositories['auditLog'];
  readonly aiSuggestionRepo: BusinessRepositories['aiSuggestion'];
  readonly mcpCallLogRepo: BusinessRepositories['mcpCallLog'];
  readonly agentSessionRepo: BusinessRepositories['agentSession'];
  readonly agentMessageRepo: BusinessRepositories['agentMessage'];
  readonly agentToolCallRepo: BusinessRepositories['agentToolCall'];
  readonly agentApprovalRepo: BusinessRepositories['agentApproval'];
  readonly licenseRepo: LicenseRepositories['license'];

  close(): void;
}

export function createDataLayer(
  businessDbPath: string,
  licenseDbPath: string,
  config?: Partial<DataConfig>,
): DataLayer {
  const resolved: DataConfig = {
    businessDbPath,
    licenseDbPath,
    ...config,
  };
  assertDistinctDatabases(resolved);

  const business = SqliteConnection.open(resolved.businessDbPath);
  const license = SqliteConnection.open(resolved.licenseDbPath);

  const businessMigrations = runMigrations(business, BUSINESS_MIGRATIONS, { target: 'business' });
  const licenseMigrations = runMigrations(license, LICENSE_MIGRATIONS, { target: 'license' });

  const repositories = createBusinessRepositories(business);
  const licenseRepositories = createLicenseRepositories(license);
  const unitOfWork = new UnitOfWork(business, repositories);

  return {
    business,
    license,
    repositories,
    licenseRepositories,
    unitOfWork,
    businessMigrations,
    licenseMigrations,
    materialRepo: repositories.material,
    bomRepo: repositories.bomVersion,
    bomLineRepo: repositories.bomLine,
    supplierRepo: repositories.supplier,
    customerRepo: repositories.customer,
    calendarRepo: repositories.workCalendar,
    demandRepo: repositories.salesOrderLine,
    supplyRepo: repositories.supplyBatch,
    snapshotRepo: repositories.snapshotHeader,
    runRepo: repositories.runTask,
    planRepo: repositories.planOrder,
    setupRepo: repositories.setupProgress,
    auditRepo: repositories.auditLog,
    aiSuggestionRepo: repositories.aiSuggestion,
    mcpCallLogRepo: repositories.mcpCallLog,
    agentSessionRepo: repositories.agentSession,
    agentMessageRepo: repositories.agentMessage,
    agentToolCallRepo: repositories.agentToolCall,
    agentApprovalRepo: repositories.agentApproval,
    licenseRepo: licenseRepositories.license,
    close(): void {
      business.close();
      license.close();
    },
  };
}
