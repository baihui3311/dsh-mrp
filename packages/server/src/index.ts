/**
 * @mrp/server 出口。
 * 接入层只做路由 / 鉴权 / 参数校验 / 限流，不含业务规则。
 */
export {
  Router,
  createServer,
  errorBody,
  isDriverErrorMessage,
  redactUnexpectedErrorMessage,
  redactInternalError,
  logInternalError,
  REDACTED_INTERNAL_MESSAGE,
  paginate,
  HttpError,
  coarseIpOf,
  coarseBucketOf,
  COARSE_BUCKET_PREFIX,
  positiveIntFromEnv,
  streamHandler,
  formatSseEvent,
  STREAM_HANDLER_MARKER,
} from './http/router';
export type {
  RequestContext,
  Handler,
  StreamHandler,
  StreamContext,
  RouterOptions,
  ErrorBody,
  PagedResult,
} from './http/router';
export { buildRouter } from './routes/index';
export { registerAiSuggestionRoutes, type AiSuggestionRoutesDeps } from './routes/aiSuggestions';
export { registerMcpRoutes, type McpRoutesDeps } from './routes/mcp';
export {
  registerAgentRoutes,
  serializeApproval,
  type AgentRoutesDeps,
} from './routes/agent';
export { executeMcpTool, requireRunInOrgForTool, runMrpForMcp, type McpToolExecutorDeps, type ExecuteOutcome } from './routes/mcpToolExecutor';
export {
  resolveAgentProviderConfig,
  requestAgentIntentPlan,
  defaultAgentSecretsPath,
  AgentModelError,
  DEFAULT_AGENT_MODEL_TIMEOUT_MS,
  type AgentModelConfig,
  type AgentModelErrorKind,
} from './agent/modelProvider';
export {
  runAgentTurn,
  serializeApprovalRequest,
  type AgentTurnDeps,
  type AgentTurnInput,
  type AgentTurnResult,
  type AgentSourceRef,
  type AgentEventEmitter,
} from './agent/orchestrator';
export { decideAgentApproval, type AgentApprovalExecutorDeps, type AgentApprovalDecisionInput, type AgentApprovalDecisionResult } from './agent/approvalExecutor';
export { AGENT_TOOL_SPECS, findAgentToolSpec, buildAgentCapabilityCatalog, type AgentToolSpec, type AgentCapabilityCatalog } from './agent/tools';
export {
  buildShortageListRows,
  buildShortageArtifact,
  SHORTAGE_LIST_COLUMNS,
  SHORTAGE_XLSX_CONTENT_TYPE,
  type ShortageListRow,
  type ShortageArtifact,
} from './agent/shortageArtifact';
export {
  compareCompletedRuns,
  type RunComparisonResult,
  type RunComparisonSummary,
  type RunComparisonChange,
  type RunComparisonFieldChange,
} from './agent/runComparison';
export { requireFeatureForHandler, type FeatureGateDeps } from './routes/featureGate';
export { createAuditTrail, auditTrailOf, appendAudit, writeAudited, writeAuditedIfEnabled, auditText, type AuditTrail, type AuditEntryInput, type AuditedWriteMeta } from './routes/audit';
export { createSessionResolver, type SessionRecord, type SessionResolver, type SessionResolverDeps } from './sessionResolver';
export { registerErpAdapterRoutes, type ErpAdapterConfigRecord, type ErpAdapterDeps } from './routes/erpAdapter';
export {
  registerOpenApiTokenRoutes,
  digestToken,
  tokenPrefixOf,
  type OpenApiTokenRecord,
  type OpenApiTokenDeps,
} from './routes/openApiTokens';
export { createErpCredentialVault, requireErpCredentialVaultFromEnv, type ErpCredentialVault } from './integration/erpCredentialVault';
export {
  registerExportBackupRoutes,
  toCsv,
  EXPORTABLE_TABLES,
  type ExportBackupDeps,
  type ExportFormat,
  type BackupResult,
} from './routes/exportBackup';
export type { ServerDeps, AccountStore, SampleDataService } from './routes/index';
export {
  registerExcelImportRoutes,
  buildImportTemplate,
  parseImportUpload,
  FORECAST_COLUMNS,
  MATERIAL_COLUMNS,
  BOM_COLUMNS,
  // doc 38 §1：模板版本与旧档位常量（测试与界面都要能引用同一份）
  BOM_TEMPLATE_LEGACY_VERSION,
  // doc 57 · item 10：库存快照模板同法导出（列集与档位号是契约面，不让测试自己重述一遍）
  INVENTORY_COLUMNS,
  INVENTORY_TEMPLATE_VERSION,
  IMPORT_TEMPLATE_PROFILES,
  IMPORT_TEMPLATE_VERSION,
  findBomCyclePath,
  findAnyBomCycle,
  type ExcelImportDeps,
  type ImportKind,
  type ImportRowError,
  type ImportTemplateResult,
  type ForecastImportPreview,
  type MaterialImportPreview,
  type BomImportPreview,
  type InventoryImportPreview,
  type InventoryImportRow,
} from './routes/excelImport';
export {
  registerViewExportRoutes,
  parseViewExportQuery,
  formatLocaleDate,
  formatLocaleNumber,
  viewExportHeaders,
  buildViewExportAoa,
  VIEW_EXPORT_VIEWS,
  VIEW_EXPORT_LOCALES,
  VIEW_EXPORT_GRANULARITIES,
  VIEW_EXPORT_COLUMNS,
  type ViewExportView,
  type ViewExportLocale,
  type ViewExportGranularity,
  type ViewExportQuery,
  type ViewExportDeps,
} from './routes/viewExport';
/**
 * docs/90 · C-6：账号 / 会话存储从 `apps/personal/server/accountStore.ts` **迁入包**。
 * 两版装配（个人版 / 企业版）与 dev 种子工具共用同一份实现，app 之间不再彼此直接 import。
 * 原路径保留为薄再导出壳，既有 import 路径不变。
 */
export {
  createAccountStore,
  hashPassword,
  DEFAULT_SESSION_TTL_MS,
  type AccountStoreExtras,
  type AccountStoreOptions,
} from './account/accountStore';
export {
  createLicenseGuard,
  matchLicenseRoute,
  BLOCKED_METHODS,
  DEFAULT_ALWAYS_ALLOW,
} from './middleware/licenseGuard';
/** docs/82：`roleGuard` 与 `licenseGuard` 共用的唯一路径匹配器（供机检与测试复用，禁止再各写一份） */
export { matchPath } from './middleware/pathMatch';
export type {
  LicenseGuard,
  LicenseGuardDecision,
  LicenseGuardOptions,
  LicenseGuardRequest,
  LicenseRouteRule,
} from './middleware/licenseGuard';
export { registerLicenseRoutes, LICENSE_EVENT_LIMIT, activationResponseToSnapshot } from './routes/licensing';
export type {
  LicensingDeps,
  LicenseReadPort,
  LicenseRowView,
  LicenseEntitlementView,
  LicenseEventView,
  LicenseFileView,
  MachineIdentity,
} from './routes/licensing';

export { createRoleGuard } from './middleware/roleGuard';
export type { RoleGuardOptions, RoleGuardRequest } from './middleware/roleGuard';

export { registerOrgRoutes } from './routes/orgs';
// P-04 用户 CRUD（docs/66）：个人版与企业版共用同一份实现
export { registerUserRoutes, type UserRoutesDeps } from './routes/accounts';
// 数量上限执行件（docs/59）
export { LICENSE_LIMIT_CODE, assertLicenseLimit, type EnforceableLimit } from './middleware/licenseLimits';
export type { OrgDeps, OrganizationRecord } from './routes/orgs';

export { registerAuditBackupRoutes, listBackupFiles } from './routes/auditBackup';
export type { AuditBackupDeps, AuditQuery, AuditQueryResult, AuditRow, BackupFileInfo } from './routes/auditBackup';
