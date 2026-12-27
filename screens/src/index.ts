/** 本轮 9 张屏出口（MRP-01–05 + AUTH-01–04）。key-portal 的 KPT-01–07 是后半段，不在本轮。 */

export { MRP01Login, MRP01Setup, type MRP01LoginProps, type MRP01SetupProps } from './mrp/MRP01Login';
export { MRP02Setup, type MRP02SetupProps } from './mrp/MRP02Setup';
export { MRP03Runs, RUN_STAGE_LABEL, type MRP03RunsProps } from './mrp/MRP03Runs';
export {
  MRP04Plans,
  PLAN_TYPE_LABEL,
  PLAN_STATUS_LABEL,
  ISSUE_SEVERITY_LABEL,
  REQUIREMENT_ROW_LABEL,
  type MRP04PlansProps,
} from './mrp/MRP04Plans';
export {
  PlanSourceBreakdown,
  PLAN_SOURCE_COLUMNS,
  type PlanSourceBreakdownProps,
} from './mrp/PlanSourceBreakdown';
export {
  buildPlanSourceSections,
  PLAN_SOURCE_TYPE_LABEL,
  type PlanSourceRow,
  type PlanSourceSections,
  type PlanSourceSectionsInput,
} from './mrp/planSourcesModel';
export { MRP05AppShell, buildMrpNavItems, type MRP05AppShellProps } from './mrp/MRP05AppShell';

export { AUTH01Activate, ACTIVATION_ERROR_PRESENTATION, type AUTH01ActivateProps } from './auth/AUTH01Activate';
export { AUTH02LicenseStatus, LICENSE_EVENT_TYPE_LABEL, type AUTH02LicenseStatusProps } from './auth/AUTH02LicenseStatus';
export {
  AUTH03Transfer,
  TRANSFER_REASON_LABEL,
  TRANSFER_APPROVAL_MODE_LABEL,
  decideApprovalMode,
  transferIdempotencyKey,
  type AUTH03TransferProps,
} from './auth/AUTH03Transfer';
export {
  AUTH04LicenseImport,
  VERIFY_RESULT_LABEL,
  SUPPORTED_LIC_VERSION,
  runLocalChecks,
  type AUTH04LicenseImportProps,
} from './auth/AUTH04LicenseImport';

export { validateKeyFormat, checksumPair, crc32, BASE32_ALPHABET, KEY_FORMAT_ERROR_TEXT } from './auth/keyFormat';
export { parseJws, JWS_PARSE_ERROR_TEXT, SUPPORTED_BIND_MODES, UNSUPPORTED_BIND_MODES } from './auth/jws';

export { MRP06Materials, MRP06MaterialsView, MaterialFormDialog, MaterialStopDialog } from './mrp/MRP06Materials';
export {
  ExcelImportDialog,
  ViewExportBar,
  LicenseReadOnlyProvider,
  useLicenseReadOnly,
  useExcelImportController,
} from './mrp/excelImportUi';
export {
  IMPORT_KIND_LABEL,
  IMPORT_KIND_DESCRIPTION,
  FORECAST_CHANGE_LABEL,
  base64ToBlob,
  base64ToBytes,
  bytesToBase64,
  downloadBase64File,
  mapImportApiError,
  mapViewExportError,
  previewHasErrors,
  previewSummaryText,
  forecastComparisonSummaryText,
  readExcelFile,
  validateExportPeriod,
  requestViewExport,
} from './mrp/excelImportModel';
export { MRP07Bom } from './mrp/MRP07Bom';
export { MRP08Partners } from './mrp/MRP08Partners';
export { MRP09Calendar } from './mrp/MRP09Calendar';
export { MRP10Forecasts } from './mrp/MRP10Forecasts';
export { MRP11SalesOrders } from './mrp/MRP11SalesOrders';
export { MRP11OrderEntry, ORDER_ENTRY_PATH, orderUnapprovePath } from './mrp/MRP11OrderEntry';

export { MRP12DemandPool } from './mrp/MRP12DemandPool';
export { MRP13Inventory } from './mrp/MRP13Inventory';
export { MRP15bRequisitions } from './mrp/MRP15bRequisitions';
export { MRP16ProductionOrders } from './mrp/MRP16ProductionOrders';
export { MRP14SupplyBatch } from './mrp/MRP14SupplyBatch';
export { MRP15AISuggestions } from './mrp/MRP15AISuggestions';
export { MRP16Mcp } from './mrp/MRP16Mcp';
export {
  MRP17ErpAdapter,
  MRP17_ENTRY,
  loadErpAdapterData,
  type MRP17ErpAdapterProps,
} from './mrp/MRP17ErpAdapter';

export {
  MRP18OpenApi,
  MRP18_ENTRY,
  loadOpenApiData,
  type MRP18OpenApiProps,
} from './mrp/MRP18OpenApi';
/** 版本门禁的唯一清单与页内门禁视图（顶栏导航与页面共用，docs/58） */
export {
  EDITION_TAG_ENTERPRISE,
  EnterpriseGateNotice,
  MRP_ENTERPRISE_ONLY_ENTRIES,
  enterpriseGateHint,
  isEnterpriseOnlyApi,
  isEnterpriseOnlyRoute,
  type EnterpriseOnlyEntry,
} from './mrp/editionGate';
export { MRP19Organization } from './mrp/MRP19Organization';
export { MRP20Locale } from './mrp/MRP20Locale';
export { MRP21Users } from './mrp/MRP21Users';
export { MRP22Audit } from './mrp/MRP22Audit';
export { MRP23License } from './mrp/MRP23License';

/** item 40 · AI 原生前端第一批（新会话入口 / 会话壳 / 已安装 affectUI 组件出口） */
export * from './agent';
