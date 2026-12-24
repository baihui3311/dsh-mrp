/**
 * item 10 · M4 · Excel 导入与按视图导出 —— 屏侧共享纯逻辑（无 React / 无 hook，便于无 jsdom 单测）。
 *
 * 口径：
 *  - 导入 UI 复用 `masterDataModel` 的错误漏斗约定：400/409 且 `details.field` 命中已知字段 →
 *    字段红字；`details.errors[]`（确认接口整批拒绝时的行级错误）→ 行级错误表；
 *    403 四码 / 其它错误 → `CreateFormError` → `LicenseErrorState`；
 *  - 错误行存在时确认按钮禁用（服务端同样 400 且不写入任何数据）；
 *  - 导出 UI 前端先校验 from/to（真实日期 + from ≤ to），后端字段错误 `details.field` 落字段红字；
 *    下载走 base64→Blob（浏览器），不把令牌放进 URL。
 */
import {
  ApiError,
  EXCEL_IMPORT_PATHS,
  buildViewExportQuery,
  type ApiClient,
  type BomImportConfirmResult,
  type BomImportPreview,
  type ForecastImportConfirmResult,
  type ForecastImportPreview,
  type ImportKind,
  type ImportRowError,
  type InventoryImportConfirmResult,
  type InventoryImportPreview,
  type ImportTemplateResponse,
  type MaterialImportConfirmResult,
  type MaterialImportPreview,
  type ViewExportParams,
  type ViewExportResult,
} from '@mrp/api-client';
import { isRealDate, toApiError, type WriteOutcome } from './masterDataModel';

export type ApiRequester = Pick<ApiClient, 'request'>;

export const PERM_EXPORT = 'export';

export const IMPORT_KNOWN_FIELDS: readonly string[] = ['file', 'rows', 'body'];
export const EXPORT_KNOWN_FIELDS: readonly string[] = [
  'view',
  'runId',
  'from',
  'to',
  'granularity',
  'locale',
  'format',
];

export const FORECAST_CHANGE_LABEL: Readonly<Record<string, string>> = {
  added: '新增',
  increased: '增量',
  decreased: '减量',
  unchanged: '持平',
};

export const IMPORT_KIND_LABEL: Readonly<Record<ImportKind, string>> = {
  forecast: '预测',
  material: '物料',
  bom: 'BOM',
  inventory: '库存快照',
};

export const IMPORT_KIND_DESCRIPTION: Readonly<Record<ImportKind, string>> = {
  forecast: '仅支持 .xlsx；表头需与模板一致；期间开始必须是周一；存在错误行时整批拒绝。',
  material: '仅支持新增档案（重复编码会报错）；采购 / 委外提前期需大于 0，自制提前期不小于 0。',
  bom: '按「父件 + BOM 版本号」分组创建版本与行；循环引用会指出链路；已有同版本不覆盖。',
  // 与领域层同一口径（`INVENTORY_SNAPSHOT_NOTES` 是边界句的唯一来源，这里只说导入这条路的形状）
  inventory: '一次导入 = 生成一份新快照：物料编码须已在档案、即时库存必填可为 0、三列均不可为负；快照号由系统生成。',
};

/* ───────────── 文件读取 / base64 / 下载（浏览器侧，纯函数可注入测试） ───────────── */

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET[(triple >> 18) & 63]!;
    out += B64_ALPHABET[(triple >> 12) & 63]!;
    out += i + 1 < bytes.length ? B64_ALPHABET[(triple >> 6) & 63]! : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET[triple & 63]! : '=';
  }
  return out;
}

export function base64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const lookup = new Map<string, number>();
  for (let i = 0; i < B64_ALPHABET.length; i += 1) lookup.set(B64_ALPHABET[i]!, i);
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of cleaned) {
    if (ch === '=') break;
    const value = lookup.get(ch);
    if (value === undefined) throw new Error('base64 内容非法。');
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

export function base64ToBlob(base64: string, contentType: string): Blob {
  const bytes = base64ToBytes(base64);
  return new Blob([bytes as unknown as BlobPart], { type: contentType || 'application/octet-stream' });
}

interface DownloadAnchor {
  href: string;
  download: string;
  style?: Record<string, string>;
  click(): void;
  remove?(): void;
}

interface DownloadDocument {
  createElement(tag: string): DownloadAnchor;
  body?: { appendChild(node: unknown): void } | null;
}

export interface DownloadDeps {
  readonly createObjectURL?: (blob: Blob) => string;
  readonly revokeObjectURL?: (url: string) => void;
  readonly document?: DownloadDocument | null;
}

export function triggerBlobDownload(blob: Blob, fileName: string, deps: DownloadDeps = {}): boolean {
  const doc: DownloadDocument | null =
    deps.document === undefined
      ? typeof document === 'undefined'
        ? null
        : (document as unknown as DownloadDocument)
      : deps.document;
  const urlApi =
    deps.createObjectURL || deps.revokeObjectURL
      ? null
      : typeof URL === 'undefined'
        ? null
        : URL;
  const createObjectURL = deps.createObjectURL ?? (urlApi ? urlApi.createObjectURL.bind(urlApi) : null);
  const revokeObjectURL = deps.revokeObjectURL ?? (urlApi ? urlApi.revokeObjectURL.bind(urlApi) : null);
  if (!doc || !createObjectURL) return false;
  const url = createObjectURL(blob);
  const anchor = doc.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  if (anchor.style) anchor.style.display = 'none';
  doc.body?.appendChild(anchor);
  anchor.click();
  anchor.remove?.();
  revokeObjectURL?.(url);
  return true;
}

export function downloadBase64File(
  result: Pick<ViewExportResult, 'contentBase64' | 'contentType' | 'fileName'>,
  deps: DownloadDeps = {},
): boolean {
  return triggerBlobDownload(base64ToBlob(result.contentBase64, result.contentType), result.fileName, deps);
}

export function isXlsxFileName(fileName: string): boolean {
  return /\.xlsx$/i.test(fileName.trim());
}

export interface ImportFileLike {
  readonly name: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export async function readExcelFile(file: ImportFileLike): Promise<{ fileName: string; fileBase64: string }> {
  const fileName = (file.name ?? '').trim();
  if (!isXlsxFileName(fileName)) {
    throw new Error('仅支持 .xlsx 文件。');
  }
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (bytes.length === 0) throw new Error('文件内容为空。');
  if (bytes.length > 20 * 1024 * 1024) throw new Error('文件大小不得超过 20 MB。');
  return { fileName, fileBase64: bytesToBase64(bytes) };
}

/* ───────────── 导入 API 调用（无 hook，便于单测） ───────────── */

export type AnyImportPreview =
  | ForecastImportPreview
  | MaterialImportPreview
  | BomImportPreview
  | InventoryImportPreview;

export interface ImportConfirmResultMap {
  readonly forecast: ForecastImportConfirmResult;
  readonly material: MaterialImportConfirmResult;
  readonly bom: BomImportConfirmResult;
  readonly inventory: InventoryImportConfirmResult;
}

export function importPaths(kind: ImportKind) {
  return EXCEL_IMPORT_PATHS[kind];
}

export async function fetchImportTemplate(
  request: ApiRequester,
  kind: ImportKind,
): Promise<ImportTemplateResponse> {
  return request.request<ImportTemplateResponse>(importPaths(kind).template);
}

export async function previewImport(
  request: ApiRequester,
  kind: ImportKind,
  upload: { fileName: string; fileBase64: string },
): Promise<AnyImportPreview> {
  return request.request<AnyImportPreview>(importPaths(kind).preview, { method: 'POST', body: upload });
}

/**
 * doc 81 · O9 必须修 #1：库存快照导入确认的幂等键。
 * **按文件内容派生**（`SHA-256("inventory-import|<fileName>|<fileBase64>")` 全长 hex，≤128 与服务端口径一致）：
 * 同一份文件无论重传多少次、跨多少会话都得到同一个键 ⇒ 服务端「同键同内容复用既有快照」真正生效；
 * 换文件即换键 ⇒ 同键不同内容的 409 不会误伤正常上传。与 AUTH03 的 transferIdempotencyKey 同一手法（Web Crypto，零新增依赖）。
 */
export async function inventoryIdempotencyKey(fileName: string, fileBase64: string): Promise<string> {
  const input = `inventory-import|${fileName}|${fileBase64}`;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function confirmImport(
  request: ApiRequester,
  kind: ImportKind,
  upload: { fileName: string; fileBase64: string },
  /** doc 81 · O9 必须修 #1：库存快照确认必带（服务端缺键 400）；其它 kind 服务端不读该头，不传 */
  idempotencyKey?: string,
): Promise<ImportConfirmResultMap[ImportKind]> {
  const headers =
    kind === 'inventory' && idempotencyKey !== undefined && idempotencyKey !== ''
      ? { 'x-idempotency-key': idempotencyKey }
      : undefined;
  return request.request<ImportConfirmResultMap[ImportKind]>(importPaths(kind).confirm, {
    method: 'POST',
    body: upload,
    headers,
  });
}

/* ───────────── 错误映射 ───────────── */

export interface ImportErrorState {
  readonly fieldErrors: Record<string, string>;
  readonly globalError: ApiError | null;
  readonly rowErrors: readonly ImportRowError[];
}

function asRowErrors(raw: unknown): ImportRowError[] {
  if (!Array.isArray(raw)) return [];
  const out: ImportRowError[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    if (typeof record.message !== 'string') continue;
    out.push({
      row: typeof record.row === 'number' && Number.isFinite(record.row) ? record.row : null,
      field: typeof record.field === 'string' ? record.field : '',
      message: record.message,
      ...(typeof record.code === 'string' ? { code: record.code } : {}),
    });
  }
  return out;
}

/** 导入预览 / 确认错误 → 字段红字 / 行级错误 / 全局漏斗 */
export function mapImportApiError(error: unknown, path: string): ImportErrorState {
  const apiError = toApiError(error, path);
  const details = apiError.details;
  const rowErrors = asRowErrors(details?.['errors']);
  if (apiError.status === 400 || apiError.status === 409) {
    const field = details?.['field'];
    if (typeof field === 'string' && IMPORT_KNOWN_FIELDS.includes(field)) {
      return { fieldErrors: { [field]: apiError.message }, globalError: null, rowErrors };
    }
    if (rowErrors.length > 0) {
      return { fieldErrors: {}, globalError: null, rowErrors };
    }
  }
  return { fieldErrors: {}, globalError: apiError, rowErrors };
}

/** 视图导出错误映射：400/409 的已知参数错误落字段红字，其余（含 403 四码）走全局漏斗 */
export function mapViewExportError(error: unknown, path: string): WriteOutcome {
  const apiError = toApiError(error, path);
  if (apiError.status === 400 || apiError.status === 409) {
    const field = apiError.details?.['field'];
    if (typeof field === 'string' && EXPORT_KNOWN_FIELDS.includes(field)) {
      return { ok: false, fieldErrors: { [field]: apiError.message }, error: null };
    }
  }
  return { ok: false, fieldErrors: {}, error: apiError };
}

/* ───────────── 导出期间校验 ───────────── */

export interface ExportPeriodValues {
  readonly from: string;
  readonly to: string;
}

export function validateExportPeriod(values: ExportPeriodValues): Record<string, string> {
  const errors: Record<string, string> = {};
  const from = values.from.trim();
  const to = values.to.trim();
  if (from !== '' && !isRealDate(from)) {
    errors.from = '开始日期格式必须是 YYYY-MM-DD，且为真实日期。';
  }
  if (to !== '' && !isRealDate(to)) {
    errors.to = '结束日期格式必须是 YYYY-MM-DD，且为真实日期。';
  }
  if (!errors.from && !errors.to && from !== '' && to !== '' && from > to) {
    errors.from = '开始日期不得晚于结束日期。';
    errors.to = '结束日期不得早于开始日期。';
  }
  return errors;
}

export async function requestViewExport(
  request: ApiRequester,
  params: ViewExportParams,
): Promise<ViewExportResult> {
  return request.request<ViewExportResult>(buildViewExportQuery(params));
}

/* ───────────── 预览判定（UI 用） ───────────── */

export function previewHasErrors(preview: AnyImportPreview | null | undefined): boolean {
  if (!preview) return true;
  return preview.valid === false || preview.errors.length > 0;
}

export function previewSummaryText(preview: AnyImportPreview): string {
  return `共 ${preview.totalRows} 行：有效 ${preview.validRows} 行，错误 ${preview.errorRows} 行（${preview.errorCount} 处错误）`;
}

export function forecastComparisonSummaryText(preview: ForecastImportPreview): string {
  const s = preview.comparison.summary;
  return `对比上一批：新增 ${s.added} · 增量 ${s.increased} · 减量 ${s.decreased} · 持平 ${s.unchanged}`;
}

/** 供测试/类型检查用的别名（保持导出面清晰） */
export type { BomImportPreview, ForecastImportPreview, MaterialImportPreview, InventoryImportPreview };
