/**
 * item 10 · M4 · A-8 按视图 / 期间导出 API 契约 —— 纯增量。
 *
 * 服务端：`GET /api/v1/export/view`（`packages/server/src/routes/viewExport.ts`）。
 * 响应沿用既有 `/api/v1/export` 的 JSON base64 模式；前端用 base64→Blob 触发下载。
 */
import type { ApiClient } from './client';
import type { GridBucket, PlanTabKey } from './mrp';

export type ViewExportLocale = 'zh-CN' | 'zh-TW' | 'en-US';
export type ViewExportGranularity = GridBucket;

export interface ViewExportParams {
  readonly view: PlanTabKey;
  readonly runId: string;
  readonly from?: string | null;
  readonly to?: string | null;
  /** 仅 grid 使用，缺省 week；其它视图传了会被服务端忽略 */
  readonly granularity?: ViewExportGranularity | null;
  readonly locale?: ViewExportLocale | null;
  readonly format?: 'xlsx';
}

export interface ViewExportResult {
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly contentBase64: string;
  readonly rowCount: number;
  readonly view: PlanTabKey;
  readonly runId: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly granularity: ViewExportGranularity | null;
  readonly locale: ViewExportLocale;
  readonly format: 'xlsx';
  readonly sheetName: string;
  readonly columns: readonly string[];
  readonly meta: {
    readonly view: PlanTabKey;
    readonly runId: string;
    readonly from: string | null;
    readonly to: string | null;
    readonly granularity: ViewExportGranularity | null;
    readonly locale: ViewExportLocale;
    readonly format: 'xlsx';
    readonly rowCount: number;
    readonly fileName: string;
  };
}

export const VIEW_EXPORT_PATH = '/api/v1/export/view';

/** 拼查询串（纯函数，便于单测；空值不发送，format 固定 xlsx） */
export function buildViewExportQuery(params: ViewExportParams): string {
  const search = new URLSearchParams();
  search.set('view', params.view);
  search.set('runId', params.runId);
  const from = params.from?.trim() ?? '';
  const to = params.to?.trim() ?? '';
  if (from !== '') search.set('from', from);
  if (to !== '') search.set('to', to);
  if (params.view === 'grid' && params.granularity) search.set('granularity', params.granularity);
  if (params.locale) search.set('locale', params.locale);
  search.set('format', params.format ?? 'xlsx');
  return `${VIEW_EXPORT_PATH}?${search.toString()}`;
}

export interface ViewExportApi {
  exportView(params: ViewExportParams): Promise<ViewExportResult>;
}

export function createViewExportApi(client: ApiClient): ViewExportApi {
  return {
    exportView: (params) => client.request<ViewExportResult>(buildViewExportQuery(params)),
  };
}
