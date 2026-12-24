/**
 * item 10 · M4 · Excel 导入 API 契约（模板下载 / 预览校验 / 确认写入）—— 纯增量。
 *
 * 服务端实现：`packages/server/src/routes/excelImport.ts`（挂载于 `buildRouter`）。
 * - 模板下载 GET，返回 JSON base64（与既有 `/api/v1/export` 同形）；
 * - 预览 POST 是纯校验（不写业务行、不写审计）；
 * - 确认 POST 重新完整校验，有错误行整批拒绝（400 + `details.errors[]`），全部通过才写入；
 * - 错误 `details.field` 为模板列名或 `file`（文件级），结构错误由界面按字段红字呈现。
 */
import type { ApiClient } from './client';

export type ImportKind = 'forecast' | 'material' | 'bom' | 'inventory';

export interface ExcelImportPaths {
  readonly template: string;
  readonly preview: string;
  readonly confirm: string;
}

export const EXCEL_IMPORT_PATHS: Readonly<Record<ImportKind, ExcelImportPaths>> = {
  forecast: {
    template: '/api/v1/demand/forecasts/import/template',
    preview: '/api/v1/demand/forecasts/import/preview',
    confirm: '/api/v1/demand/forecasts/import',
  },
  material: {
    template: '/api/v1/master/materials/import/template',
    preview: '/api/v1/master/materials/import/preview',
    confirm: '/api/v1/master/materials/import',
  },
  bom: {
    template: '/api/v1/master/bom/import/template',
    preview: '/api/v1/master/bom/import/preview',
    confirm: '/api/v1/master/bom/import',
  },
  // doc 57 · item 10：库存快照导入挂在快照资源前缀下（写侧权限位与录入口同为 `write-supply`）
  inventory: {
    template: '/api/v1/supply/inventory-snapshots/import/template',
    preview: '/api/v1/supply/inventory-snapshots/import/preview',
    confirm: '/api/v1/supply/inventory-snapshots/import',
  },
};

export interface ImportTemplateResponse {
  readonly kind: ImportKind;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly contentBase64: string;
  readonly headers: readonly string[];
}

export interface ImportRowError {
  /** Excel 行号（1 起始：表头第 1 行、首条数据第 2 行）；全局错误为 null */
  readonly row: number | null;
  /** 模板列名（中文）；文件级 / 全局错误为 file / BOM */
  readonly field: string;
  readonly message: string;
  readonly code?: string;
}

export interface ExcelUploadRequest {
  readonly fileBase64: string;
  readonly fileName?: string;
}

export type ForecastChangeType = 'added' | 'increased' | 'decreased' | 'unchanged';

export interface ForecastImportRow {
  readonly row: number;
  readonly materialCode: string;
  readonly materialName: string;
  readonly weekBucketStart: string;
  readonly weekBucketEnd: string;
  readonly qty: number | null;
  readonly unit: string;
  readonly version: string;
  readonly materialId: string | null;
}

export interface ForecastComparisonItem {
  readonly row: number;
  readonly materialCode: string;
  readonly materialName: string;
  readonly weekBucketStart: string;
  readonly previousQty: number | null;
  readonly currentQty: number;
  readonly delta: number;
  readonly changeType: ForecastChangeType;
}

export interface ForecastPreviousBatch {
  readonly batchId: string;
  readonly batchNo: string;
  readonly source: string;
  readonly importedAt: string;
  readonly operator: string;
}

export interface ForecastImportComparison {
  readonly previousBatch: ForecastPreviousBatch | null;
  readonly items: readonly ForecastComparisonItem[];
  readonly summary: Readonly<Record<ForecastChangeType, number>>;
}

export interface ForecastImportPreview {
  readonly kind: 'forecast';
  readonly fileName: string | null;
  readonly totalRows: number;
  readonly validRows: number;
  readonly errorRows: number;
  readonly errorCount: number;
  readonly valid: boolean;
  readonly rows: readonly ForecastImportRow[];
  readonly errors: readonly ImportRowError[];
  readonly comparison: ForecastImportComparison;
}

export interface ForecastImportConfirmResult {
  readonly kind: 'forecast';
  readonly fileName: string | null;
  readonly batch: {
    readonly batchId: string;
    readonly orgId: string;
    readonly batchNo: string;
    readonly source: string;
    readonly sourceBatch: string | null;
    readonly importedAt: string;
    readonly operator: string;
    readonly isSample: boolean;
  };
  readonly batchId: string;
  readonly batchNo: string;
  readonly lineCount: number;
  readonly rowCount: number;
  readonly comparison: ForecastImportComparison;
}

export interface MaterialImportRow {
  readonly row: number;
  readonly code: string;
  readonly name: string;
  readonly materialType: string;
  readonly acquisition: string;
  readonly baseUnit: string;
  readonly purchaseLeadTimeDays: number | null;
  readonly manufacturingLeadTimeDays: number | null;
  readonly safetyStock: number;
  readonly minOrderQty: number;
  readonly packMultiple: number;
  readonly defaultSupplierCode: string;
  readonly defaultSupplierId: string | null;
}

/* ───────────── 库存快照导入（doc 57 · item 10） ───────────── */

export interface InventoryImportRow {
  readonly row: number;
  readonly materialCode: string;
  readonly materialId: string | null;
  readonly onHand: number;
  readonly inTransit: number;
  readonly allocated: number;
}

export interface InventoryImportPreview {
  readonly kind: 'inventory';
  readonly fileName: string | null;
  readonly totalRows: number;
  readonly validRows: number;
  readonly errorRows: number;
  readonly errorCount: number;
  readonly valid: boolean;
  readonly templateVersion: string;
  /** 本次将生成的快照日期（服务端按组织时区当日；界面照念，不自己算今天） */
  readonly snapshotDate: string;
  readonly rows: readonly InventoryImportRow[];
  readonly totals: { readonly onHand: number; readonly inTransit: number; readonly allocated: number };
  readonly errors: readonly ImportRowError[];
  readonly notes: readonly string[];
}

export interface InventoryImportConfirmResult {
  readonly kind: 'inventory';
  readonly fileName: string | null;
  readonly templateVersion: string;
  readonly snapshotNo: string;
  readonly snapshotDate: string;
  readonly lineCount: number;
  readonly totals: { readonly onHand: number; readonly inTransit: number; readonly allocated: number };
  readonly notes: readonly string[];
  readonly operator: string;
  /** doc 59 · 裁决②：本次是否命中 `x-idempotency-key` 复用了既有快照（true = 一个字都没写） */
  readonly idempotent: boolean;
  /** doc 59 · 必须修 #2 修法 C：这份会不会被下一轮运算当作库存来源（与取数选择同一个判据） */
  readonly willBeUsedByNextRun: boolean;
  /** 整份都是示例数据时的告警句（正常为空串） */
  readonly warning: string;
}

export interface MaterialImportPreview {
  readonly kind: 'material';
  readonly fileName: string | null;
  readonly totalRows: number;
  readonly validRows: number;
  readonly errorRows: number;
  readonly errorCount: number;
  readonly valid: boolean;
  readonly rows: readonly MaterialImportRow[];
  readonly errors: readonly ImportRowError[];
}

export interface MaterialImportConfirmResult {
  readonly kind: 'material';
  readonly fileName: string | null;
  readonly importId: string;
  readonly rowCount: number;
  readonly importedCount: number;
  readonly materialIds: readonly string[];
  readonly materials: readonly Record<string, unknown>[];
}

export interface BomImportLineRow {
  readonly row: number;
  readonly childCode: string;
  readonly childMaterialId: string | null;
  readonly usage: number | null;
  readonly scrapRate: number;
  readonly substituteCode: string;
  readonly substituteMaterialId: string | null;
}

export interface BomImportGroup {
  readonly parentCode: string;
  readonly parentMaterialId: string | null;
  readonly versionNo: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly rowCount: number;
  readonly rows: readonly number[];
  readonly lines: readonly BomImportLineRow[];
}

export interface BomImportPreview {
  readonly kind: 'bom';
  readonly fileName: string | null;
  readonly totalRows: number;
  readonly validRows: number;
  readonly errorRows: number;
  readonly errorCount: number;
  readonly valid: boolean;
  readonly groups: readonly BomImportGroup[];
  readonly errors: readonly ImportRowError[];
}

export interface BomImportConfirmResult {
  readonly kind: 'bom';
  readonly fileName: string | null;
  readonly importId: string;
  readonly rowCount: number;
  readonly importedCount: number;
  readonly versionCount: number;
  readonly lineCount: number;
  readonly versionIds: readonly string[];
  readonly versions: readonly Record<string, unknown>[];
  readonly lines: readonly Record<string, unknown>[];
}

export interface ExcelImportApi {
  downloadTemplate(kind: ImportKind): Promise<ImportTemplateResponse>;
  previewForecast(payload: ExcelUploadRequest): Promise<ForecastImportPreview>;
  confirmForecast(payload: ExcelUploadRequest & { readonly sourceBatch?: string }): Promise<ForecastImportConfirmResult>;
  previewMaterials(payload: ExcelUploadRequest): Promise<MaterialImportPreview>;
  confirmMaterials(payload: ExcelUploadRequest): Promise<MaterialImportConfirmResult>;
  previewBom(payload: ExcelUploadRequest): Promise<BomImportPreview>;
  confirmBom(payload: ExcelUploadRequest): Promise<BomImportConfirmResult>;
}

export function createExcelImportApi(client: ApiClient): ExcelImportApi {
  return {
    downloadTemplate: (kind) => client.request<ImportTemplateResponse>(EXCEL_IMPORT_PATHS[kind].template),
    previewForecast: (payload) =>
      client.request<ForecastImportPreview>(EXCEL_IMPORT_PATHS.forecast.preview, { method: 'POST', body: payload }),
    confirmForecast: (payload) =>
      client.request<ForecastImportConfirmResult>(EXCEL_IMPORT_PATHS.forecast.confirm, {
        method: 'POST',
        body: payload,
      }),
    previewMaterials: (payload) =>
      client.request<MaterialImportPreview>(EXCEL_IMPORT_PATHS.material.preview, { method: 'POST', body: payload }),
    confirmMaterials: (payload) =>
      client.request<MaterialImportConfirmResult>(EXCEL_IMPORT_PATHS.material.confirm, {
        method: 'POST',
        body: payload,
      }),
    previewBom: (payload) =>
      client.request<BomImportPreview>(EXCEL_IMPORT_PATHS.bom.preview, { method: 'POST', body: payload }),
    confirmBom: (payload) =>
      client.request<BomImportConfirmResult>(EXCEL_IMPORT_PATHS.bom.confirm, { method: 'POST', body: payload }),
  };
}
