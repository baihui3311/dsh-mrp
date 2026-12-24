/**
 * item 10 · M4 · Excel 导入 / 按视图导出屏侧测试（Node 无 jsdom）。
 *
 * 覆盖：纯模型（期间校验 / base64↔Blob / 文件读取 / 错误漏斗 / 预览判定 / API 路径与查询串）；
 * 无 hook 展示件 SSR + 元素树回调（导入弹窗：模板下载/文件选择/确认禁用与回调/对比表/环链路错误；
 * 导出条：权限显隐、五视图、grid 粒度、错误漏斗）；三屏导入入口权限显隐与只读许可上下文；
 * MRP-04 五页签导出接入与 source 机检（含反向探针）。
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Fragment, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  buildViewExportQuery,
  type BomImportPreview,
  type ForecastImportPreview,
  type MaterialImportPreview,
} from '@mrp/api-client';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  DataTable,
  Dialog,
  Select,
  TextField,
} from '@mrp/ui';
import { MRP06Materials, MRP06MaterialsView } from '@mrp/screens/mrp/MRP06Materials';
import { MRP07Bom, MRP07BomView } from '@mrp/screens/mrp/MRP07Bom';
import { MRP10Forecasts, MRP10ForecastsView } from '@mrp/screens/mrp/MRP10Forecasts';
import { ExcelImportDialog, LicenseReadOnlyProvider, ViewExportBar } from '@mrp/screens/mrp/excelImportUi';
import {
  base64ToBlob,
  base64ToBytes,
  bytesToBase64,
  confirmImport,
  downloadBase64File,
  fetchImportTemplate,
  forecastComparisonSummaryText,
  inventoryIdempotencyKey,
  mapImportApiError,
  mapViewExportError,
  previewHasErrors,
  previewImport,
  previewSummaryText,
  readExcelFile,
  requestViewExport,
  validateExportPeriod,
  type ApiRequester,
} from '@mrp/screens/mrp/excelImportModel';
import type { ImportRowError, PlanTabKey } from '@mrp/api-client';

const MRP_DIR = resolve(import.meta.dirname, '../src/mrp');

function stripComments(source: string): string {
  const out: string[] = [];
  let inBlock = false;
  for (const rawLine of source.split('\n')) {
    let line = rawLine;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end === -1) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    if (/^\s*\/\*/.test(line)) {
      if (!line.includes('*/')) {
        inBlock = true;
        continue;
      }
      line = line.replace(/^\s*\/\*.*?\*\//, '');
    }
    line = line.replace(/\/\*[\s\S]*?\*\//g, '');
    if (/^\s*\/\//.test(line)) continue;
    const at = line.indexOf('//');
    if (at > 0 && line[at - 1] !== ':' && line[at - 1] !== '/') line = line.slice(0, at);
    out.push(line);
  }
  return out.join('\n');
}

function readSource(name: string): string {
  return readFileSync(resolve(MRP_DIR, name), 'utf8');
}

function render(component: unknown, props: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(createElement(component as never, props as never));
}

const HOOK_BOUNDARY: ReadonlySet<unknown> = new Set([
  Button,
  Dialog,
  Select,
  TextField,
  Card,
  CardHeader,
  CardContent,
  DataTable,
]);

function collectAll(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  out: ReactElement<Record<string, unknown>>[] = [],
): ReactElement<Record<string, unknown>>[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectAll(child, predicate, out);
    return out;
  }
  if (typeof node === 'string' || typeof node === 'number') return out;
  if (!isValidElement(node)) return out;
  const el = node as ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.type === Fragment) {
    collectAll(el.props.children as ReactNode, predicate, out);
    return out;
  }
  if (typeof el.type === 'function') {
    if (!HOOK_BOUNDARY.has(el.type)) {
      collectAll((el.type as (p: unknown) => ReactNode)(el.props), predicate, out);
      return out;
    }
  }
  collectAll(el.props.children as ReactNode, predicate, out);
  collectAll(el.props.footer as ReactNode, predicate, out);
  collectAll(el.props.action as ReactNode, predicate, out);
  return out;
}

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement(node)) return textOf((node.props as { children?: ReactNode }).children);
  return '';
}

function buttonsOf(root: ReactNode): ReactElement<Record<string, unknown>>[] {
  return collectAll(root, (el) => el.type === Button);
}

function buttonByLabel(root: ReactNode, label: string): ReactElement<Record<string, unknown>> {
  const found = buttonsOf(root).filter((b) => textOf(b.props.children as ReactNode).includes(label));
  if (found.length !== 1) {
    throw new Error(
      `期望 1 个「${label}」按钮，实际 ${found.length} 个（全部：${buttonsOf(root)
        .map((b) => textOf(b.props.children as ReactNode))
        .join('、')}）`,
    );
  }
  return found[0]!;
}

function fireClick(el: ReactElement<Record<string, unknown>>): void {
  (el.props.onClick as ((e?: unknown) => void) | undefined)?.({ preventDefault: () => undefined });
}

/* ───────────── 夹具 ───────────── */

const MATERIAL_PREVIEW_VALID: MaterialImportPreview = {
  kind: 'material',
  fileName: 'material.xlsx',
  totalRows: 1,
  validRows: 1,
  errorRows: 0,
  errorCount: 0,
  valid: true,
  rows: [
    {
      row: 2,
      code: 'MAT-1',
      name: '物料一',
      materialType: 'purchased',
      acquisition: 'purchase',
      baseUnit: '件',
      purchaseLeadTimeDays: 5,
      manufacturingLeadTimeDays: null,
      safetyStock: 0,
      minOrderQty: 0,
      packMultiple: 0,
      defaultSupplierCode: '',
      defaultSupplierId: null,
    },
  ],
  errors: [],
};

const MATERIAL_PREVIEW_ERROR: MaterialImportPreview = {
  ...MATERIAL_PREVIEW_VALID,
  valid: false,
  validRows: 0,
  errorRows: 1,
  errorCount: 1,
  errors: [{ row: 2, field: '采购提前期', message: '采购提前期必须大于 0。', code: 'NOT_POSITIVE' }],
};

const FORECAST_PREVIEW: ForecastImportPreview = {
  kind: 'forecast',
  fileName: 'forecast.xlsx',
  totalRows: 2,
  validRows: 2,
  errorRows: 0,
  errorCount: 0,
  valid: true,
  rows: [
    {
      row: 2,
      materialCode: 'FG-HEADLAMP-L',
      materialName: '前大灯',
      weekBucketStart: '2026-12-07',
      weekBucketEnd: '',
      qty: 100,
      unit: '台',
      version: 'V1',
      materialId: 'FG-HEADLAMP-L',
    },
    {
      row: 3,
      materialCode: 'FG-HEADLAMP-L',
      materialName: '前大灯',
      weekBucketStart: '2026-12-14',
      weekBucketEnd: '',
      qty: 100,
      unit: '台',
      version: 'V1',
      materialId: 'FG-HEADLAMP-L',
    },
  ],
  errors: [],
  comparison: {
    previousBatch: {
      batchId: 'FB-1',
      batchNo: 'EXCEL-20261204-01',
      source: 'excel',
      importedAt: '2026-12-04T01:00:00.000Z',
      operator: 'planner',
    },
    items: [
      {
        row: 2,
        materialCode: 'FG-HEADLAMP-L',
        materialName: '前大灯',
        weekBucketStart: '2026-12-07',
        previousQty: 80,
        currentQty: 100,
        delta: 20,
        changeType: 'increased',
      },
      {
        row: 3,
        materialCode: 'FG-HEADLAMP-L',
        materialName: '前大灯',
        weekBucketStart: '2026-12-14',
        previousQty: null,
        currentQty: 100,
        delta: 100,
        changeType: 'added',
      },
    ],
    summary: { added: 1, increased: 1, decreased: 0, unchanged: 0 },
  },
};

const BOM_PREVIEW_CYCLE: BomImportPreview = {
  kind: 'bom',
  fileName: 'bom.xlsx',
  totalRows: 1,
  validRows: 0,
  errorRows: 1,
  errorCount: 1,
  valid: false,
  groups: [
    {
      parentCode: 'FG-HEADLAMP-L',
      parentMaterialId: 'FG-HEADLAMP-L',
      versionNo: 'V-CYCLE',
      effectiveFrom: '2026-01-01',
      effectiveTo: null,
      rowCount: 1,
      rows: [2],
      lines: [
        {
          row: 2,
          childCode: 'SA-HEAD-DRV',
          childMaterialId: 'SA-HEAD-DRV',
          usage: 1,
          scrapRate: 0,
          substituteCode: '',
          substituteMaterialId: null,
        },
      ],
    },
  ],
  errors: [
    {
      row: 2,
      field: '子件编码',
      message: '检测到 BOM 循环引用：FG-HEADLAMP-L → SA-HEAD-DRV → FG-HEADLAMP-L。',
      code: 'CYCLE',
    },
  ],
};

/* ═══════════════════════ ① 纯逻辑 ═══════════════════════ */

describe('① 纯逻辑：期间校验 / base64↔Blob / 文件读取 / 错误映射 / 查询串', () => {
  it('validateExportPeriod：空可选 / 真实日期 / from>to 双字段错误', () => {
    expect(validateExportPeriod({ from: '', to: '' })).toEqual({});
    expect(validateExportPeriod({ from: '2026-12-01', to: '2026-12-31' })).toEqual({});
    expect(validateExportPeriod({ from: '2026-12-31', to: '2026-12-31' })).toEqual({});
    expect(validateExportPeriod({ from: '2026-02-30', to: '' }).from).toContain('YYYY-MM-DD');
    expect(validateExportPeriod({ from: '', to: '2026-13-01' }).to).toContain('YYYY-MM-DD');
    const reversed = validateExportPeriod({ from: '2026-12-31', to: '2026-12-01' });
    expect(reversed.from).toContain('不得晚于');
    expect(reversed.to).toContain('不得早于');
  });

  it('base64 编解码往返、Blob 类型/大小、下载走 Blob 且不在 URL 放令牌', async () => {
    const bytes = Uint8Array.from([0, 1, 2, 65, 66, 67, 250, 251, 252, 253]);
    const base64 = bytesToBase64(bytes);
    expect(Array.from(base64ToBytes(base64))).toEqual(Array.from(bytes));
    expect(() => base64ToBytes('***')).toThrow();
    const blob = base64ToBlob(base64, 'application/vnd.test');
    expect(blob.type).toBe('application/vnd.test');
    expect(blob.size).toBe(bytes.length);

    const created: Blob[] = [];
    const anchors: { href: string; download: string; clicked: number; appended: boolean }[] = [];
    const fakeDocument = {
      createElement: () => {
        const anchor = {
          href: '',
          download: '',
          style: {} as Record<string, string>,
          clicked: 0,
          appended: false,
          click() {
            this.clicked += 1;
          },
          remove() {
            this.removed = true;
          },
          removed: false,
        };
        anchors.push(anchor as never);
        return anchor;
      },
      body: {
        appendChild: (node: unknown) => {
          (node as { appended: boolean }).appended = true;
        },
      },
    };
    const ok = downloadBase64File(
      { contentBase64: base64, contentType: 'application/vnd.test', fileName: 'out.xlsx' },
      {
        createObjectURL: (value) => {
          created.push(value);
          return 'blob:test-url';
        },
        revokeObjectURL: () => undefined,
        document: fakeDocument as never,
      },
    );
    expect(ok).toBe(true);
    expect(created).toHaveLength(1);
    expect(anchors[0]!.href).toBe('blob:test-url');
    expect(anchors[0]!.download).toBe('out.xlsx');
    expect(anchors[0]!.clicked).toBe(1);
    expect(anchors[0]!.appended).toBe(true);
    expect(anchors[0]!.href).not.toContain('token');
  });

  it('readExcelFile：仅 .xlsx、空文件报错、正常文件转 base64', async () => {
    const bytes = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
    const file = { name: 'list.xlsx', arrayBuffer: async () => bytes.buffer.slice(0) as ArrayBuffer };
    const result = await readExcelFile(file);
    expect(result.fileName).toBe('list.xlsx');
    expect(result.fileBase64).toBe(bytesToBase64(bytes));
    await expect(readExcelFile({ name: 'list.csv', arrayBuffer: async () => new ArrayBuffer(4) })).rejects.toThrow(
      '仅支持 .xlsx',
    );
    await expect(readExcelFile({ name: 'empty.xlsx', arrayBuffer: async () => new ArrayBuffer(0) })).rejects.toThrow(
      '文件内容为空',
    );
  });

  it('mapImportApiError：400 field=file 字段红字；400 details.errors 行级错误；403 全局漏斗', () => {
    const fileError = new ApiError('/x', 400, 'VALIDATION_FAILED', '表头与模板不一致。', { field: 'file' });
    expect(mapImportApiError(fileError, '/x')).toEqual({
      fieldErrors: { file: '表头与模板不一致。' },
      globalError: null,
      rowErrors: [],
    });
    const rowErrors: ImportRowError[] = [
      { row: 2, field: '物料编码', message: '物料编码必填。', code: 'REQUIRED' },
    ];
    const rowsError = new ApiError('/x', 400, 'VALIDATION_FAILED', '导入校验失败', {
      field: '物料编码',
      errors: rowErrors,
      errorCount: 1,
    });
    const mapped = mapImportApiError(rowsError, '/x');
    expect(mapped.fieldErrors).toEqual({});
    expect(mapped.globalError).toBeNull();
    expect(mapped.rowErrors).toEqual(rowErrors);
    const forbidden = new ApiError('/x', 403, 'FORBIDDEN', '当前角色无 write-masterdata 权限。');
    expect(mapImportApiError(forbidden, '/x').globalError).toBe(forbidden);
  });

  it('mapViewExportError：400 details.field 命中已知参数 → 字段红字；403 → 全局错误', () => {
    const periodError = new ApiError('/api/v1/export/view', 400, 'VALIDATION_FAILED', 'from 非法', {
      field: 'from',
    });
    expect(mapViewExportError(periodError, '/api/v1/export/view')).toEqual({
      ok: false,
      fieldErrors: { from: 'from 非法' },
      error: null,
    });
    const other = new ApiError('/api/v1/export/view', 400, 'VALIDATION_FAILED', '未知参数', { field: 'x' });
    expect(mapViewExportError(other, '/api/v1/export/view').error).toBe(other);
    const forbidden = new ApiError('/api/v1/export/view', 403, 'FORBIDDEN', '无 export 权限');
    expect(mapViewExportError(forbidden, '/api/v1/export/view').error).toBe(forbidden);
  });

  it('预览判定 / 摘要文案 / 对比摘要', () => {
    expect(previewHasErrors(MATERIAL_PREVIEW_VALID)).toBe(false);
    expect(previewHasErrors(MATERIAL_PREVIEW_ERROR)).toBe(true);
    expect(previewHasErrors(null)).toBe(true);
    expect(previewSummaryText(MATERIAL_PREVIEW_VALID)).toBe('共 1 行：有效 1 行，错误 0 行（0 处错误）');
    expect(previewSummaryText(MATERIAL_PREVIEW_ERROR)).toContain('错误 1 行');
    expect(forecastComparisonSummaryText(FORECAST_PREVIEW)).toBe(
      '对比上一批：新增 1 · 增量 1 · 减量 0 · 持平 0',
    );
  });

  it('上传→预览→确认流程（mock requester）：合法文件三步依次成功；确认 400 行级错误经漏斗叠加', async () => {
    const calls: string[] = [];
    const requester: ApiRequester = {
      async request<T>(path: string, options?: { method?: string; body?: unknown; headers?: Record<string, string> }): Promise<T> {
        calls.push(`${options?.method ?? 'GET'} ${path}`);
        if (path.endsWith('/import/template')) {
          return { kind: 'material', fileName: '物料导入模板.xlsx', contentType: 'x', sizeBytes: 1, contentBase64: 'AA==', headers: ['物料编码'] } as T;
        }
        if (path.endsWith('/import/preview')) return MATERIAL_PREVIEW_VALID as T;
        if (path.endsWith('/import')) return { kind: 'material', importedCount: 1 } as T;
        return {} as T;
      },
    };
    const template = await fetchImportTemplate(requester, 'material');
    expect(template.fileName).toBe('物料导入模板.xlsx');
    const bytes = Uint8Array.from([0x50, 0x4b, 3, 4, 1, 2, 3]);
    const upload = await readExcelFile({
      name: 'material.xlsx',
      arrayBuffer: async () => bytes.buffer.slice(0) as ArrayBuffer,
    });
    const preview = await previewImport(requester, 'material', upload);
    expect(preview.kind).toBe('material');
    expect(previewHasErrors(preview)).toBe(false);
    const confirmed = await confirmImport(requester, 'material', upload);
    expect((confirmed as { importedCount: number }).importedCount).toBe(1);
    expect(calls).toEqual([
      'GET /api/v1/master/materials/import/template',
      'POST /api/v1/master/materials/import/preview',
      'POST /api/v1/master/materials/import',
    ]);

    // 确认接口 400（整批拒绝）→ details.errors 行级错误回填，对话框据此禁用确认
    const error = new ApiError('/api/v1/master/materials/import', 400, 'VALIDATION_FAILED', '导入校验失败：共 1 处错误', {
      field: '物料编码',
      errors: [{ row: 2, field: '物料编码', message: '物料编码已存在。', code: 'DUPLICATE_ORG' }],
      errorCount: 1,
    });
    const mapped = mapImportApiError(error, '/api/v1/master/materials/import');
    expect(mapped.globalError).toBeNull();
    expect(mapped.rowErrors).toHaveLength(1);
    const overlay = ExcelImportDialog({
      open: true,
      kind: 'material',
      fileName: 'material.xlsx',
      reading: false,
      templateBusy: false,
      templateNotice: null,
      preview: MATERIAL_PREVIEW_VALID,
      errors: mapped.rowErrors,
      fieldErrors: {},
      globalError: null,
      confirming: false,
      onDownloadTemplate: () => undefined,
      onFileSelected: () => undefined,
      onConfirm: () => undefined,
      onClose: () => undefined,
    }) as ReactElement;
    expect(buttonByLabel(overlay, '确认导入').props.disabled).toBe(true);
  });

  it('API 路径与查询串：模板/预览/确认 + 视图导出参数（grid 才带 granularity）', async () => {
    const calls: { path: string; options?: unknown }[] = [];
    const requester: ApiRequester = {
      async request<T>(path: string, options?: { method?: string; body?: unknown; headers?: Record<string, string> }): Promise<T> {
        calls.push({ path, options });
        if (path.endsWith('/import/template')) return { kind: 'material', fileName: 'm.xlsx' } as T;
        if (path.endsWith('/import/preview')) return MATERIAL_PREVIEW_VALID as T;
        if (path.endsWith('/export/view')) return { fileName: 'f.xlsx', contentBase64: '', contentType: '', sizeBytes: 0, rowCount: 0 } as T;
        return { importedCount: 1 } as T;
      },
    };
    await fetchImportTemplate(requester, 'material');
    await previewImport(requester, 'material', { fileName: 'm.xlsx', fileBase64: 'AAA=' });
    await confirmImport(requester, 'bom', { fileName: 'b.xlsx', fileBase64: 'BBB=' });
    expect(calls[0]).toEqual({ path: '/api/v1/master/materials/import/template', options: undefined });
    expect(calls[1]).toEqual({
      path: '/api/v1/master/materials/import/preview',
      options: { method: 'POST', body: { fileName: 'm.xlsx', fileBase64: 'AAA=' } },
    });
    expect(calls[2]).toEqual({
      path: '/api/v1/master/bom/import',
      options: { method: 'POST', body: { fileName: 'b.xlsx', fileBase64: 'BBB=' } },
    });
    await requestViewExport(requester, {
      view: 'grid',
      runId: 'RUN 1',
      from: '2026-12-01',
      to: '',
      granularity: 'month',
      locale: 'en-US',
    });
    const gridQuery = calls[3]!.path;
    expect(gridQuery).toContain('/api/v1/export/view?');
    const gridParams = new URL(gridQuery, 'http://example.test').searchParams;
    expect(gridParams.get('runId')).toBe('RUN 1');
    expect(gridParams.get('granularity')).toBe('month');
    expect(gridParams.get('locale')).toBe('en-US');
    expect(gridParams.get('from')).toBe('2026-12-01');
    expect(gridParams.get('format')).toBe('xlsx');
    expect(gridParams.has('to')).toBe(false);

    // 非 grid 不带 granularity（即使调用方传了）
    const plansQuery = decodeURIComponent(
      buildViewExportQuery({ view: 'plans', runId: 'RUN-1', granularity: 'month', locale: 'zh-TW' }),
    );
    expect(plansQuery).not.toContain('granularity');
    expect(plansQuery).toContain('locale=zh-TW');
  });
});

/* ═══════════════════════ ② 导入弹窗 ═══════════════════════ */

describe('② ExcelImportDialog：权限/流程/错误/对比表/环链路（SSR + 元素树）', () => {
  function dialogProps(overrides: Record<string, unknown> = {}) {
    return {
      open: true,
      kind: 'material' as const,
      fileName: null,
      reading: false,
      templateBusy: false,
      templateNotice: null,
      preview: null,
      errors: [],
      fieldErrors: {},
      globalError: null,
      confirming: false,
      onDownloadTemplate: () => undefined,
      onFileSelected: () => undefined,
      onConfirm: () => undefined,
      onClose: () => undefined,
      ...overrides,
    };
  }

  it('模板下载按钮 / 文件选择回调 / 预览有效时可确认 / 错误行整批拒绝禁用确认', () => {
    const onDownloadTemplate = vi.fn();
    const onFileSelected = vi.fn();
    const onConfirm = vi.fn();
    const validTree = ExcelImportDialog(
      dialogProps({
        preview: MATERIAL_PREVIEW_VALID,
        fileName: 'material.xlsx',
        onDownloadTemplate,
        onFileSelected,
        onConfirm,
      }),
    ) as ReactElement;
    fireClick(buttonByLabel(validTree, '下载模板'));
    expect(onDownloadTemplate).toHaveBeenCalledTimes(1);

    const confirmButton = buttonByLabel(validTree, '确认导入');
    expect(confirmButton.props.disabled).toBe(false);
    fireClick(confirmButton);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    const fileInput = collectAll(validTree, (el) => el.type === 'input')[0]!;
    expect(fileInput.props.accept).toBe('.xlsx');
    const fakeFile = { name: 'new.xlsx' } as unknown as File;
    (fileInput.props.onChange as (e: unknown) => void)({ target: { files: [fakeFile] } });
    expect(onFileSelected).toHaveBeenCalledWith(fakeFile);

    const errorTree = ExcelImportDialog(dialogProps({ preview: MATERIAL_PREVIEW_ERROR, fileName: 'material.xlsx' })) as ReactElement;
    const disabledConfirm = buttonByLabel(errorTree, '确认导入');
    expect(disabledConfirm.props.disabled).toBe(true);
    expect(disabledConfirm.props.onClick).toBeUndefined();
    const errorHtml = renderToStaticMarkup(errorTree);
    expect(errorHtml).toContain('采购提前期必须大于 0。');
    expect(errorHtml).toContain('整批拒绝');
    expect(errorHtml).toContain('行号');
    expect(errorHtml).toContain('原因');

    const noPreviewTree = ExcelImportDialog(dialogProps()) as ReactElement;
    expect(buttonByLabel(noPreviewTree, '确认导入').props.disabled).toBe(true);
  });

  it('预测弹窗渲染与上一批对比表（四类 / 上一批数量 / 变化量）与无上一批空态', () => {
    const html = renderToStaticMarkup(
      createElement(ExcelImportDialog, dialogProps({ kind: 'forecast', preview: FORECAST_PREVIEW })),
    );
    expect(html).toContain('Excel 导入预测');
    expect(html).toContain('与上一批对比');
    expect(html).toContain('EXCEL-20261204-01');
    expect(html).toContain('新增 1 · 增量 1 · 减量 0 · 持平 0');
    expect(html).toContain('上一批数量');
    expect(html).toContain('变化量');
    expect(html).toContain('增量');
    expect(html).toContain('新增');

    const noPrevHtml = renderToStaticMarkup(
      createElement(ExcelImportDialog, dialogProps({
        kind: 'forecast',
        preview: {
          ...FORECAST_PREVIEW,
          comparison: { ...FORECAST_PREVIEW.comparison, previousBatch: null },
        },
      })),
    );
    expect(noPrevHtml).toContain('暂无已确认有效预测批次');
    expect(noPrevHtml).toContain('全部按新增对比');
  });

  it('BOM 弹窗渲染分组表 + 环链路错误；全局/字段错误经漏斗；确认 400 行级错误可叠加展示', () => {
    const html = renderToStaticMarkup(
      createElement(ExcelImportDialog, dialogProps({ kind: 'bom', preview: BOM_PREVIEW_CYCLE })),
    );
    expect(html).toContain('BOM 预览（按父件 + BOM版本号分组）');
    expect(html).toContain('FG-HEADLAMP-L');
    expect(html).toContain('V-CYCLE');
    expect(html).toContain('检测到 BOM 循环引用：FG-HEADLAMP-L → SA-HEAD-DRV → FG-HEADLAMP-L。');
    expect(html).toContain('整批拒绝');

    const fieldHtml = renderToStaticMarkup(
      createElement(ExcelImportDialog, dialogProps({ fieldErrors: { file: '仅支持 .xlsx 文件。' } })),
    );
    expect(fieldHtml).toContain('仅支持 .xlsx 文件。');
    const globalError = new ApiError('/api/v1/master/materials/import', 403, 'FORBIDDEN', '当前角色无 write-masterdata 权限。');
    const globalHtml = renderToStaticMarkup(createElement(ExcelImportDialog, dialogProps({ globalError })));
    expect(globalHtml).toContain('role="alert"');
    expect(globalHtml).toContain('当前账号没有此操作权限');
    expect(globalHtml).toContain('所需权限：维护主数据');
    expect(globalHtml).not.toContain('缺少权限位');
    expect(globalHtml).not.toContain('write-masterdata');

    // 确认接口 400 返回的 errors 叠加到有效预览上 → 仍按有错处理（禁用确认）
    const overlay = ExcelImportDialog(
      dialogProps({
        preview: MATERIAL_PREVIEW_VALID,
        errors: [{ row: 2, field: '物料编码', message: '物料编码 MAT-1 在当前组织内已存在。' }],
      }),
    ) as ReactElement;
    expect(buttonByLabel(overlay, '确认导入').props.disabled).toBe(true);
    expect(renderToStaticMarkup(overlay)).toContain('已存在');
  });
});

/* ═══════════════════════ ③ 导出条 ═══════════════════════ */

describe('③ ViewExportBar：权限显隐 / 期间校验字段红字 / grid 粒度 / 五视图参数', () => {
  function barProps(overrides: Record<string, unknown> = {}) {
    return {
      view: 'plans' as PlanTabKey,
      runId: 'RUN-1',
      locale: 'zh-CN' as const,
      from: '',
      to: '',
      granularity: 'week' as const,
      fieldErrors: {},
      error: null,
      notice: null,
      exporting: false,
      canExport: true,
      onFromChange: () => undefined,
      onToChange: () => undefined,
      onGranularityChange: () => undefined,
      onExport: () => undefined,
      ...overrides,
    };
  }

  it('无 export 权限 → 不渲染导出入口 + 说明', () => {
    const html = renderToStaticMarkup(createElement(ViewExportBar, barProps({ canExport: false })));
    expect(html).toContain('当前账号没有导出权限，导出入口不显示');
    expect(html).not.toContain('导出 xlsx');
    expect(html).not.toContain('导出 Excel');
    expect(html).not.toContain('export 权限');
    const tree = ViewExportBar(barProps({ canExport: false })) as ReactElement;
    expect(buttonsOf(tree)).toEqual([]);
  });

  it('有权限 → 导出按钮/期间输入/grid 粒度/回调；字段错误与 403 漏斗可见', () => {
    const onExport = vi.fn();
    const onFromChange = vi.fn();
    const onToChange = vi.fn();
    const onGranularityChange = vi.fn();
    const tree = ViewExportBar(
      barProps({
        view: 'grid',
        from: '2026-12-01',
        to: '2026-12-31',
        granularity: 'month',
        onExport,
        onFromChange,
        onToChange,
        onGranularityChange,
      }),
    ) as ReactElement;
    fireClick(buttonByLabel(tree, '导出 Excel'));
    expect(onExport).toHaveBeenCalledTimes(1);
    const fromInput = collectAll(tree, (el) => el.type === TextField && String(el.props.label).includes('开始日期'))[0]!;
    (fromInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '2026-12-02' } });
    expect(onFromChange).toHaveBeenCalledWith('2026-12-02');
    const toInput = collectAll(tree, (el) => el.type === TextField && String(el.props.label).includes('结束日期'))[0]!;
    (toInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '2026-12-30' } });
    expect(onToChange).toHaveBeenCalledWith('2026-12-30');
    const granularitySelect = collectAll(tree, (el) => el.type === Select && el.props.label === '粒度')[0]!;
    (granularitySelect.props.onChange as (v: string) => void)('day');
    expect(onGranularityChange).toHaveBeenCalledWith('day');
    expect((granularitySelect.props.options as { value: string }[]).map((o) => o.value)).toEqual([
      'day',
      'week',
      'month',
    ]);

    const plansTree = ViewExportBar(barProps({ view: 'plans' })) as ReactElement;
    expect(collectAll(plansTree, (el) => el.type === Select && el.props.label === '粒度')).toEqual([]);

    const errorHtml = renderToStaticMarkup(
      createElement(ViewExportBar, barProps({
        fieldErrors: { from: '开始日期不得晚于结束日期。' },
        error: new ApiError('/api/v1/export/view', 403, 'FORBIDDEN', '当前角色无 export 权限。'),
        notice: '已导出 3 行：out.xlsx',
      })),
    );
    expect(errorHtml).toContain('开始日期不得晚于结束日期。');
    expect(errorHtml).toContain('当前账号没有此操作权限');
    expect(errorHtml).not.toContain('export 权限');
    expect(errorHtml).toContain('已导出 3 行：out.xlsx');
  });
});

/* ═══════════════════════ ④ 三屏入口与只读许可 ═══════════════════════ */

describe('④ MRP-06 / 07 / 10：Excel 导入入口权限显隐与只读许可态', () => {
  const ready = <T,>(data: T) => ({ data, loading: false, unavailable: false, error: null, reload: () => undefined });

  it('有写权限且非只读 → 渲染「Excel 导入」并触发回调；无权限 → 不渲染', () => {
    const onOpenImport = vi.fn();
    const materialTree = createElement(MRP06MaterialsView as never, {
      state: ready({ items: [], total: 0 }),
      canWrite: true,
      notice: null,
      onOpenCreate: () => undefined,
      onOpenImport,
      onOpenEdit: () => undefined,
      onOpenStop: () => undefined,
      onOpenEnable: () => undefined,
    } as never);
    expect(renderToStaticMarkup(materialTree)).toContain('Excel 导入');
    fireClick(buttonByLabel(materialTree, 'Excel 导入'));
    expect(onOpenImport).toHaveBeenCalledTimes(1);

    const noPerm = createElement(MRP06MaterialsView as never, {
      state: ready({ items: [], total: 0 }),
      canWrite: false,
      notice: null,
      onOpenCreate: () => undefined,
      onOpenImport,
      onOpenEdit: () => undefined,
      onOpenStop: () => undefined,
      onOpenEnable: () => undefined,
    } as never);
    expect(renderToStaticMarkup(noPerm)).not.toContain('Excel 导入');

    const bomOnImport = vi.fn();
    const bomTree = createElement(MRP07BomView as never, {
      state: ready({ versions: { items: [], total: 0 }, lines: { items: [], total: 0 } }),
      canWrite: true,
      materials: [],
      notice: null,
      onOpenImport: bomOnImport,
      onOpenVersionCreate: () => undefined,
      onOpenVersionEdit: () => undefined,
      onOpenVersionStop: () => undefined,
      onOpenLineCreate: () => undefined,
      onOpenLineEdit: () => undefined,
      onOpenLineStop: () => undefined,
    } as never);
    expect(renderToStaticMarkup(bomTree)).toContain('Excel 导入');
    fireClick(buttonByLabel(bomTree, 'Excel 导入'));
    expect(bomOnImport).toHaveBeenCalledTimes(1);

    const fcOnImport = vi.fn();
    const fcTree = createElement(MRP10ForecastsView as never, {
      state: ready({ batches: { items: [], total: 0 }, lines: { items: [], total: 0 } }),
      canWrite: true,
      materials: [],
      notice: null,
      onOpenImport: fcOnImport,
      onOpenBatchCreate: () => undefined,
      onOpenBatchEdit: () => undefined,
      onOpenBatchStop: () => undefined,
      onOpenLineCreate: () => undefined,
      onOpenLineEdit: () => undefined,
      onOpenLineStop: () => undefined,
    } as never);
    expect(renderToStaticMarkup(fcTree)).toContain('Excel 导入');
    fireClick(buttonByLabel(fcTree, 'Excel 导入'));
    expect(fcOnImport).toHaveBeenCalledTimes(1);
  });

  it('只读许可上下文（LicenseReadOnlyProvider=true）：三屏均不渲染 Excel 导入 / 新增入口', () => {
    const adminPerms = ['read', 'export', 'write-masterdata', 'write-demand', 'write-supply'];
    for (const [component, forbidden] of [
      [MRP06Materials, '新增物料'],
      [MRP07Bom, '新增 BOM 版本'],
      [MRP10Forecasts, '新增预测批次'],
    ] as const) {
      const tree = createElement(
        LicenseReadOnlyProvider as never,
        { value: true },
        createElement(component as never, { permissions: adminPerms } as never),
      );
      const html = renderToStaticMarkup(tree);
      expect(html, String(forbidden)).not.toContain('Excel 导入');
      expect(html, String(forbidden)).not.toContain(forbidden);
    }
  });

  it('无权限 / 未传 permissions 时三屏不渲染 Excel 导入入口', () => {
    for (const component of [MRP06Materials, MRP07Bom, MRP10Forecasts]) {
      const html = render(component, { permissions: ['read', 'export'] });
      expect(html).not.toContain('Excel 导入');
    }
  });
});

/* ═══════════════════════ ⑤ MRP-04 五页签导出接入 + 源码机检 + 反向探针 ═══════════════════════ */

describe('⑤ MRP-04 五页签导出接入与源码机检（含反向探针）', () => {
  const MRP04_SRC = readSource('MRP04Plans.tsx');
  const UI_SRC = readSource('excelImportUi.tsx');
  const MODEL_SRC = readSource('excelImportModel.ts');

  function mrp04Wired(src: string): boolean {
    const code = stripComments(src);
    const views: PlanTabKey[] = ['plans', 'grid', 'kitting', 'batches', 'issues'];
    if (!code.includes('exportBar(')) return false;
    for (const view of views) {
      if (!code.includes(`exportBar('${view}')`)) return false;
    }
    if (!code.includes('<ViewExportBar')) return false;
    if (!code.includes('validateExportPeriod({ from: exportFrom, to: exportTo })')) return false;
    if (!code.includes('exportFrom.trim()') || !code.includes('exportTo.trim()')) return false;
    if (!code.includes("view === 'grid' ? exportGranularity : null")) return false;
    if (!code.includes('locale: activeLocale')) return false;
    if (!code.includes('format: \'xlsx\'')) return false;
    if (!code.includes('mapViewExportError')) return false;
    if (!code.includes('downloadBase64File')) return false;
    if (!code.includes('useLocale()')) return false;
    if (!code.includes("(permissions ?? []).includes(PERM_EXPORT)")) return false;
    return true;
  }

  function screenImportWired(file: string, kind: string, component: string): boolean {
    const code = stripComments(readSource(file));
    return (
      code.includes('Excel 导入') &&
      code.includes('ExcelImportDialog') &&
      code.includes('useExcelImportController') &&
      code.includes(`kind: '${kind}'`) &&
      code.includes(`kind="${kind}"`) &&
      code.includes(component) &&
      code.includes('readOnly')
    );
  }

  it('MRP-04 五页签各接导出口（slug / runId / from-to / grid 粒度 / locale / 权限）', () => {
    expect(mrp04Wired(MRP04_SRC)).toBe(true);
    // 五个 slug 对应五个 exportBar 调用
    for (const view of ['plans', 'grid', 'kitting', 'batches', 'issues'] as const) {
      expect(MRP04_SRC).toContain(`exportBar('${view}')`);
    }
    // 原有能力保持
    expect(MRP04_SRC).toContain('plansApi.getContributions(detailPlan.planId)');
    expect(MRP04_SRC).toContain('<PlanSourceBreakdown');
    expect(MRP04_SRC).toContain('<CreateFormError error={actionError} />');
  });

  it('三屏（MRP-06 / 07 / 10）导入接线完整', () => {
    expect(screenImportWired('MRP06Materials.tsx', 'material', 'MRP06MaterialsView')).toBe(true);
    expect(screenImportWired('MRP07Bom.tsx', 'bom', 'MRP07BomView')).toBe(true);
    expect(screenImportWired('MRP10Forecasts.tsx', 'forecast', 'MRP10ForecastsView')).toBe(true);
  });

  it('共享模型/UI：零 @mrp/core 导入、零硬编码 hex、不各自实现 401 跳登录', () => {
    for (const [name, src] of [
      ['excelImportModel.ts', MODEL_SRC],
      ['excelImportUi.tsx', UI_SRC],
    ] as const) {
      const code = stripComments(src);
      expect(code, name).not.toMatch(/from\s+['"]@mrp\/core['"]/);
      expect(code, name).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(code, name).not.toContain('location.assign');
      expect(code, name).not.toContain("'/login'");
    }
    expect(UI_SRC).toContain('from \'./masterDataUi\'');
    for (const file of ['MRP06Materials.tsx', 'MRP07Bom.tsx', 'MRP10Forecasts.tsx']) {
      const code = stripComments(readSource(file));
      expect(code, file).not.toContain('location.assign');
      expect(code, file).not.toContain("'/login'");
      expect(code, file).not.toMatch(/<select\b/);
    }
  });

  it('反向探针：抹掉任一页签导出接入 / 去掉期间校验 / 去掉 grid 粒度参数 → 机检判红', () => {
    const noIssues = MRP04_SRC.replace("exportBar('issues')", 'null');
    expect(noIssues).not.toBe(MRP04_SRC);
    expect(mrp04Wired(noIssues)).toBe(false);

    const noValidate = MRP04_SRC.replace('validateExportPeriod({ from: exportFrom, to: exportTo })', '{}');
    expect(noValidate).not.toBe(MRP04_SRC);
    expect(mrp04Wired(noValidate)).toBe(false);

    const noGranularity = MRP04_SRC.replace("view === 'grid' ? exportGranularity : null", 'null');
    expect(noGranularity).not.toBe(MRP04_SRC);
    expect(mrp04Wired(noGranularity)).toBe(false);

    const noImportEntry = readSource('MRP07Bom.tsx').replace('Excel 导入', '导入');
    expect(noImportEntry).not.toBe(readSource('MRP07Bom.tsx'));
    expect(screenImportWired('MRP07Bom.tsx', 'bom', 'MRP07BomView')).toBe(true); // 原件通过；改坏件不通过
    // 直接用改坏文本检查：缺少「Excel 导入」必然失败
    expect(stripComments(noImportEntry).includes('Excel 导入')).toBe(false);
  });
});

/* ═══════════════════════ doc 81 · O9 必须修 #1：库存导入幂等键 ═══════════════════════ */

describe('③ 库存导入幂等键（doc 81）：确认带头、预览不带头、同文件同键', () => {
  it('inventory 确认携带 x-idempotency-key（内容派生、重试同键）；预览与非库存确认不带；源码机检防 hook 断链', async () => {
    const calls: { method: string; path: string; headers: Record<string, string> | undefined }[] = [];
    const requester: ApiRequester = {
      async request<T>(path: string, options?: { method?: string; body?: unknown; headers?: Record<string, string> }): Promise<T> {
        calls.push({ method: options?.method ?? 'GET', path, headers: options?.headers });
        return {} as T;
      },
    };
    const upload = { fileName: 'inventory.xlsx', fileBase64: 'UEsDBBQ=' };
    // 预览：不带头（服务端口径：预览路由不要求键）
    await previewImport(requester, 'inventory', upload);
    expect(calls[0]!.path.endsWith('/import/preview')).toBe(true);
    expect(calls[0]!.headers).toBeUndefined();
    // 确认：带头 = 内容派生键
    const key = await inventoryIdempotencyKey(upload.fileName, upload.fileBase64);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    await confirmImport(requester, 'inventory', upload, key);
    expect(calls[1]!.path.endsWith('/import')).toBe(true);
    expect(calls[1]!.headers?.['x-idempotency-key']).toBe(key);
    // 重试同键：同文件再派生一次必须同值；换文件换键
    expect(await inventoryIdempotencyKey(upload.fileName, upload.fileBase64)).toBe(key);
    expect(await inventoryIdempotencyKey('other.xlsx', upload.fileBase64)).not.toBe(key);
    // 非 inventory：confirmImport 不带键参数时连 headers 键都不发（服务端不读）
    await confirmImport(requester, 'material', upload);
    expect(calls[2]!.headers).toBeUndefined();

    // 源码机检（防回归，辅助行为真值）：hook 的 confirm() 必须对 inventory 派生键并传第 4 参；
    // client.buildInit 必须保留透传行（撤掉即必须修 #1 复发）
    const modelSrc = stripComments(readFileSync(join(MRP_DIR, 'excelImportModel.ts'), 'utf8'));
    expect(modelSrc).toContain("kind === 'inventory' && idempotencyKey !== undefined");
    const uiSrc = stripComments(readFileSync(join(MRP_DIR, 'excelImportUi.tsx'), 'utf8'));
    expect(uiSrc).toContain('inventoryIdempotencyKey(upload.fileName, upload.fileBase64)');
    const clientSrc = stripComments(
      readFileSync(join(import.meta.dirname, '../../packages/api-client/src/client.ts'), 'utf8'),
    );
    expect(clientSrc).toContain('...(reqOptions.headers ?? {})');
  });
});
