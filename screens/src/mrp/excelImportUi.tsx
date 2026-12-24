/**
 * item 10 · M4 · Excel 导入弹窗 + MRP-04 按视图导出条（无 hook 纯展示组件，便于 SSR / 元素树测试）。
 *
 * 约束：
 *  - 只消费 `@mrp/ui` 组件与 `var(--aui-*)` 令牌（经 masterDataUi 的 FieldError / WarningStrip），
 *    零新增 hex；零 `@mrp/core` 导入；
 *  - 有错误行时确认按钮禁用（父组件同样在无预览 / 有错误时不发起确认请求）；
 *  - 错误统一经 `CreateFormError` → `LicenseErrorState` 漏斗 + 字段红字；
 *  - 无导入权限 / 无导出权限时**不渲染入口**（入口显隐在父组件按权限 + 只读态控制）。
 */
import { createContext, useContext, useState, type ChangeEvent, type ReactNode } from 'react';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  DataTable,
  Dialog,
  Select,
  TextField,
  type DataColumn,
  type DataRow,
} from '@mrp/ui';
import type {
  ApiError,
  BomImportPreview,
  ForecastImportPreview,
  GridBucket,
  ImportKind,
  ImportRowError,
  MaterialImportPreview,
  PlanTabKey,
  ViewExportLocale,
} from '@mrp/api-client';
import { CreateFormError } from './createForms';
import { FieldError, WarningStrip } from './masterDataUi';
import {
  FORECAST_CHANGE_LABEL,
  IMPORT_KIND_DESCRIPTION,
  IMPORT_KIND_LABEL,
  confirmImport,
  inventoryIdempotencyKey,
  downloadBase64File,
  fetchImportTemplate,
  forecastComparisonSummaryText,
  importPaths,
  mapImportApiError,
  previewHasErrors,
  previewImport,
  previewSummaryText,
  readExcelFile,
  type AnyImportPreview,
  type InventoryImportPreview,
  type ApiRequester,
  type ImportConfirmResultMap,
} from './excelImportModel';

export interface ExcelImportDialogProps {
  readonly open: boolean;
  readonly kind: ImportKind;
  readonly fileName: string | null;
  readonly reading: boolean;
  readonly templateBusy?: boolean;
  readonly templateNotice?: string | null;
  readonly preview: AnyImportPreview | null;
  /** 额外行级错误（例如确认接口 400 返回的 errors）；与 preview.errors 合并展示 */
  readonly errors?: readonly ImportRowError[];
  readonly fieldErrors: Record<string, string>;
  readonly globalError: ApiError | null;
  readonly confirming: boolean;
  readonly onDownloadTemplate: () => void;
  readonly onFileSelected: (file: File) => void;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

const ERROR_COLUMNS: DataColumn[] = [
  { key: 'row', label: '行号', type: 'text' },
  { key: 'field', label: '字段', type: 'text' },
  { key: 'message', label: '原因', type: 'text' },
];

function previewTable(preview: AnyImportPreview): { title: string; columns: DataColumn[]; rows: DataRow[] } {
  if (preview.kind === 'material') {
    const p = preview as MaterialImportPreview;
    return {
      title: '物料预览',
      columns: [
        { key: 'row', label: '行号', type: 'text' },
        { key: 'code', label: '物料编码', type: 'title' },
        { key: 'name', label: '物料名称', type: 'text' },
        { key: 'materialType', label: '物料类型', type: 'text' },
        { key: 'acquisition', label: '取得方式', type: 'text' },
        { key: 'baseUnit', label: '基本单位', type: 'text' },
        { key: 'purchaseLeadTimeDays', label: '采购提前期', type: 'number' },
        { key: 'manufacturingLeadTimeDays', label: '制造提前期', type: 'number' },
        { key: 'defaultSupplierCode', label: '默认供应商编码', type: 'text' },
      ],
      rows: p.rows.map((row): DataRow => ({
        id: `material-row-${row.row}`,
        row: row.row,
        code: row.code,
        name: row.name,
        materialType: row.materialType,
        acquisition: row.acquisition,
        baseUnit: row.baseUnit,
        purchaseLeadTimeDays: row.purchaseLeadTimeDays ?? '',
        manufacturingLeadTimeDays: row.manufacturingLeadTimeDays ?? '',
        defaultSupplierCode: row.defaultSupplierCode,
      })),
    };
  }
  if (preview.kind === 'bom') {
    const p = preview as BomImportPreview;
    const rows: DataRow[] = [];
    for (const group of p.groups) {
      for (const line of group.lines) {
        rows.push({
          id: `bom-row-${line.row}`,
          row: line.row,
          parentCode: group.parentCode,
          versionNo: group.versionNo,
          childCode: line.childCode,
          usage: line.usage ?? '',
          scrapRate: line.scrapRate,
          substituteCode: line.substituteCode,
        });
      }
    }
    return {
      title: 'BOM 预览（按父件 + BOM版本号分组）',
      columns: [
        { key: 'row', label: '行号', type: 'text' },
        { key: 'parentCode', label: '父件编码', type: 'title' },
        { key: 'versionNo', label: 'BOM版本号', type: 'text' },
        { key: 'childCode', label: '子件编码', type: 'text' },
        { key: 'usage', label: '用量', type: 'number' },
        { key: 'scrapRate', label: '损耗率', type: 'number' },
        // doc 38 §1：预览同列（旧模板无该列时解析为 0）
        { key: 'offsetDays', label: '偏置期(天)', type: 'number' },
        { key: 'substituteCode', label: '替代料编码', type: 'text' },
      ],
      rows,
    };
  }
  if (preview.kind === 'inventory') {
    const p = preview as InventoryImportPreview;
    return {
      // 快照日期 / 合计在下方提示行里给（表格只放逐行数据，守 ≤6 列）
      title: `库存快照预览（将生成快照日 ${p.snapshotDate}）`,
      columns: [
        { key: 'row', label: '行号', type: 'text' },
        { key: 'materialCode', label: '物料编码', type: 'title' },
        { key: 'materialId', label: '物料标识', type: 'text' },
        { key: 'onHand', label: '即时库存', type: 'number' },
        { key: 'inTransit', label: '在途数量', type: 'number' },
        { key: 'allocated', label: '已分配数量', type: 'number' },
      ],
      rows: p.rows.map((row): DataRow => ({
        id: `inventory-row-${row.row}`,
        row: row.row,
        materialCode: row.materialCode,
        materialId: row.materialId ?? '未匹配',
        onHand: row.onHand,
        inTransit: row.inTransit,
        allocated: row.allocated,
      })),
    };
  }
  const p = preview as ForecastImportPreview;
  return {
    title: '预测行预览',
    columns: [
      { key: 'row', label: '行号', type: 'text' },
      { key: 'materialCode', label: '物料编码', type: 'title' },
      { key: 'materialName', label: '物料名称', type: 'text' },
      { key: 'weekBucketStart', label: '期间开始', type: 'text' },
      { key: 'weekBucketEnd', label: '期间结束', type: 'text' },
      { key: 'qty', label: '数量', type: 'number' },
      { key: 'unit', label: '单位', type: 'text' },
      { key: 'version', label: '版本', type: 'text' },
    ],
    rows: p.rows.map((row): DataRow => ({
      id: `forecast-row-${row.row}`,
      row: row.row,
      materialCode: row.materialCode,
      materialName: row.materialName,
      weekBucketStart: row.weekBucketStart,
      weekBucketEnd: row.weekBucketEnd,
      qty: row.qty ?? '',
      unit: row.unit,
      version: row.version,
    })),
  };
}

export function ExcelImportDialog({
  open,
  kind,
  fileName,
  reading,
  templateBusy = false,
  templateNotice = null,
  preview,
  errors = [],
  fieldErrors,
  globalError,
  confirming,
  onDownloadTemplate,
  onFileSelected,
  onConfirm,
  onClose,
}: ExcelImportDialogProps) {
  const combinedErrors: readonly ImportRowError[] =
    errors.length > 0 ? errors : preview ? preview.errors : [];
  const hasErrors = preview !== null && (previewHasErrors(preview) || combinedErrors.length > 0);
  const confirmDisabled = confirming || reading || preview === null || hasErrors;
  const table = preview ? previewTable(preview) : null;

  function handleFileChange(event: ChangeEvent<HTMLInputElement>): void {
    const file = event.target.files?.[0];
    if (file) onFileSelected(file);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !confirming) onClose();
      }}
      title={`Excel 导入${IMPORT_KIND_LABEL[kind]}`}
      description={IMPORT_KIND_DESCRIPTION[kind]}
      size="lg"
      closeLabel="关闭"
      footer={
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button variant="secondary" onClick={onClose} disabled={confirming}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={confirming}
            disabled={confirmDisabled}
            onClick={confirmDisabled ? undefined : onConfirm}
          >
            确认导入
          </Button>
        </div>
      }
    >
      <div className="mrp-dialog-form" data-import-kind={kind}>
        <CreateFormError error={globalError} />

        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <Button variant="secondary" onClick={onDownloadTemplate} loading={templateBusy}>
            下载模板
          </Button>
          {templateNotice ? (
            <span role="status" className="mrp-readonly-hint">
              {templateNotice}
            </span>
          ) : null}
        </div>

        <div style={{ display: 'grid', gap: 4 }}>
          <label htmlFor={`excel-import-file-${kind}`} className="mrp-readonly-hint">
            选择 .xlsx 文件（上传后自动预览校验）
          </label>
          <input
            id={`excel-import-file-${kind}`}
            type="file"
            accept=".xlsx"
            aria-label="选择 Excel 文件"
            disabled={reading || confirming}
            onChange={handleFileChange}
          />
          {fileName ? (
            <span className="mrp-readonly-hint" data-file-name={fileName}>
              已选择：{fileName}
            </span>
          ) : null}
          <FieldError message={fieldErrors.file ?? fieldErrors.rows ?? fieldErrors.body} />
        </div>

        {reading ? (
          <p role="status" data-import-reading="true">
            正在读取并校验文件…
          </p>
        ) : null}

        {preview ? (
          <div style={{ display: 'grid', gap: 8 }}>
            <p role="status" data-import-valid={preview.valid ? 'true' : 'false'}>
              {previewSummaryText(preview)}
            </p>
            {preview.kind === 'forecast' ? (
              <div style={{ display: 'grid', gap: 4 }}>
                <p className="mrp-readonly-hint" data-previous-batch>
                  {preview.comparison.previousBatch
                    ? `对比上一批：${preview.comparison.previousBatch.batchNo}（${preview.comparison.previousBatch.source}，${preview.comparison.previousBatch.importedAt}）`
                    : '对比上一批：当前组织暂无已确认有效预测批次，全部按新增对比。'}
                </p>
                <p role="status" data-comparison-summary>
                  {forecastComparisonSummaryText(preview)}
                </p>
                <DataTable editable={false}
                  title="与上一批对比"
                  columns={[
                    { key: 'row', label: '行号', type: 'text' },
                    { key: 'materialCode', label: '物料编码', type: 'title' },
                    { key: 'weekBucketStart', label: '周桶起始日', type: 'text' },
                    { key: 'previousQty', label: '上一批数量', type: 'number' },
                    { key: 'currentQty', label: '本次数量', type: 'number' },
                    { key: 'delta', label: '变化量', type: 'number' },
                    { key: 'change', label: '对比结果', type: 'text' },
                  ]}
                  rows={preview.comparison.items.map((item): DataRow => ({
                    id: `compare-row-${item.row}`,
                    row: item.row,
                    materialCode: item.materialCode,
                    weekBucketStart: item.weekBucketStart,
                    previousQty: item.previousQty ?? '',
                    currentQty: item.currentQty,
                    delta: item.delta,
                    change: FORECAST_CHANGE_LABEL[item.changeType] ?? item.changeType,
                  }))}
                />
              </div>
            ) : null}

            {table ? <DataTable editable={false} title={table.title} columns={table.columns} rows={table.rows} /> : null}

            {hasErrors ? (
              <WarningStrip>
                存在 {combinedErrors.length} 处错误：整批拒绝，不会写入任何数据；请修正后重新上传（不支持跳过错误行）。
              </WarningStrip>
            ) : (
              <p role="status" data-can-confirm="true">
                校验通过，可确认导入。
              </p>
            )}

            {combinedErrors.length > 0 ? (
              <DataTable editable={false}
                title="行级错误"
                columns={ERROR_COLUMNS}
                rows={combinedErrors.map((error, index): DataRow => ({
                  id: `error-${index}`,
                  row: error.row === null ? '全局' : error.row,
                  field: error.field,
                  message: error.message,
                }))}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
}

/* ───────────── 许可只读态上下文（装配层注入；屏内缺省 false 保持既有测试口径） ───────────── */

const LicenseReadOnlyContext = createContext(false);

export function LicenseReadOnlyProvider({
  value,
  children,
}: {
  readonly value: boolean;
  readonly children: ReactNode;
}) {
  return <LicenseReadOnlyContext.Provider value={value}>{children}</LicenseReadOnlyContext.Provider>;
}

export function useLicenseReadOnly(): boolean {
  return useContext(LicenseReadOnlyContext);
}

/* ───────────── 导入控制器（hook；供 3 个主数据屏复用，纯逻辑仍可单测） ───────────── */

export interface ExcelImportController {
  readonly open: boolean;
  readonly kind: ImportKind;
  readonly fileName: string | null;
  readonly reading: boolean;
  readonly templateBusy: boolean;
  readonly templateNotice: string | null;
  readonly preview: AnyImportPreview | null;
  readonly errors: readonly ImportRowError[];
  readonly fieldErrors: Record<string, string>;
  readonly globalError: ApiError | null;
  readonly confirming: boolean;
  openDialog(): void;
  closeDialog(): void;
  downloadTemplate(): Promise<void>;
  selectFile(file: File): Promise<void>;
  confirm(): Promise<void>;
}

export function useExcelImportController(options: {
  readonly kind: ImportKind;
  readonly request: ApiRequester;
  readonly onImported: (result: ImportConfirmResultMap[ImportKind]) => void;
}): ExcelImportController {
  const { kind, request, onImported } = options;
  const [open, setOpen] = useState(false);
  const [fileName, setFileName] = useState<string | null>(null);
  const [upload, setUpload] = useState<{ fileName: string; fileBase64: string } | null>(null);
  const [reading, setReading] = useState(false);
  const [templateBusy, setTemplateBusy] = useState(false);
  const [templateNotice, setTemplateNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<AnyImportPreview | null>(null);
  const [errors, setErrors] = useState<readonly ImportRowError[]>([]);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [globalError, setGlobalError] = useState<ApiError | null>(null);
  const [confirming, setConfirming] = useState(false);

  function resetDialog(): void {
    setFileName(null);
    setUpload(null);
    setReading(false);
    setTemplateBusy(false);
    setTemplateNotice(null);
    setPreview(null);
    setErrors([]);
    setFieldErrors({});
    setGlobalError(null);
    setConfirming(false);
  }

  function openDialog(): void {
    resetDialog();
    setOpen(true);
  }

  function closeDialog(): void {
    if (confirming || reading) return;
    setOpen(false);
  }

  async function downloadTemplate(): Promise<void> {
    setTemplateBusy(true);
    setTemplateNotice(null);
    setFieldErrors({});
    setGlobalError(null);
    setErrors([]);
    try {
      const template = await fetchImportTemplate(request, kind);
      const downloaded = downloadBase64File(template);
      setTemplateNotice(downloaded ? `模板已下载：${template.fileName}` : `模板已获取：${template.fileName}`);
    } catch (error) {
      const mapped = mapImportApiError(error, importPaths(kind).template);
      setFieldErrors(mapped.fieldErrors);
      setGlobalError(mapped.globalError);
      setErrors(mapped.rowErrors);
    } finally {
      setTemplateBusy(false);
    }
  }

  async function selectFile(file: File): Promise<void> {
    setFileName(file.name);
    setPreview(null);
    setUpload(null);
    setErrors([]);
    setFieldErrors({});
    setGlobalError(null);
    setTemplateNotice(null);
    setReading(true);
    let parsed: { fileName: string; fileBase64: string };
    try {
      parsed = await readExcelFile(file);
    } catch (error) {
      setFieldErrors({ file: error instanceof Error ? error.message : '读取文件失败。' });
      setReading(false);
      return;
    }
    setUpload(parsed);
    try {
      const result = await previewImport(request, kind, parsed);
      setPreview(result);
      setErrors(result.errors);
    } catch (error) {
      const mapped = mapImportApiError(error, importPaths(kind).preview);
      setFieldErrors(mapped.fieldErrors);
      setGlobalError(mapped.globalError);
      setErrors(mapped.rowErrors);
    } finally {
      setReading(false);
    }
  }

  async function confirm(): Promise<void> {
    if (!upload || confirming) return;
    setConfirming(true);
    setFieldErrors({});
    setGlobalError(null);
    try {
      // doc 81 · O9 必须修 #1：库存快照确认必带幂等键（按文件内容派生，重试同键；预览不带头是服务端口径）
      const idempotencyKey = kind === 'inventory' ? await inventoryIdempotencyKey(upload.fileName, upload.fileBase64) : undefined;
      const result = await confirmImport(request, kind, upload, idempotencyKey);
      setOpen(false);
      onImported(result);
    } catch (error) {
      const mapped = mapImportApiError(error, importPaths(kind).confirm);
      setFieldErrors(mapped.fieldErrors);
      setGlobalError(mapped.globalError);
      if (mapped.rowErrors.length > 0) setErrors(mapped.rowErrors);
    } finally {
      setConfirming(false);
    }
  }

  return {
    open,
    kind,
    fileName,
    reading,
    templateBusy,
    templateNotice,
    preview,
    errors,
    fieldErrors,
    globalError,
    confirming,
    openDialog,
    closeDialog,
    downloadTemplate,
    selectFile,
    confirm,
  };
}

/* ───────────── MRP-04 · 五页签导出条 ───────────── */

export interface ViewExportBarProps {
  readonly view: PlanTabKey;
  readonly runId: string;
  readonly locale: ViewExportLocale;
  readonly from: string;
  readonly to: string;
  readonly granularity: GridBucket;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly notice: string | null;
  readonly exporting: boolean;
  readonly canExport: boolean;
  readonly onFromChange: (value: string) => void;
  readonly onToChange: (value: string) => void;
  readonly onGranularityChange: (value: GridBucket) => void;
  readonly onExport: () => void;
}

export function ViewExportBar({
  view,
  runId,
  locale,
  from,
  to,
  granularity,
  fieldErrors,
  error,
  notice,
  exporting,
  canExport,
  onFromChange,
  onToChange,
  onGranularityChange,
  onExport,
}: ViewExportBarProps) {
  if (!canExport) {
    return (
      <span className="mrp-readonly-hint" data-export-permission="export">
        当前账号没有导出权限，导出入口不显示；请联系管理员为你的角色开通。
      </span>
    );
  }
  return (
    <Card data-export-view={view} data-export-locale={locale} data-run-id={runId}>
      <CardHeader
        title="导出 Excel"
        description="按当前视图与日期范围导出；未填写的字段保持为空。"
      />
      <CardContent>
        <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <TextField
            label="开始日期（可选，YYYY-MM-DD）"
            size="sm"
            value={from}
            placeholder="2026-12-01"
            error={fieldErrors.from}
            aria-invalid={fieldErrors.from ? true : undefined}
            onChange={(event) => onFromChange(event.target.value)}
          />
          <TextField
            label="结束日期（可选，YYYY-MM-DD）"
            size="sm"
            value={to}
            placeholder="2026-12-31"
            error={fieldErrors.to}
            aria-invalid={fieldErrors.to ? true : undefined}
            onChange={(event) => onToChange(event.target.value)}
          />
          {view === 'grid' ? (
            <Select
              label="粒度"
              size="sm"
              options={[
                { value: 'day', label: '日' },
                { value: 'week', label: '周' },
                { value: 'month', label: '月' },
              ]}
              value={granularity}
              error={fieldErrors.granularity}
              onChange={(value) => onGranularityChange(value as GridBucket)}
            />
          ) : null}
          <Button variant="secondary" onClick={onExport} disabled={exporting} loading={exporting}>
            导出 Excel
          </Button>
        </div>
        <FieldError message={fieldErrors.view ?? fieldErrors.runId ?? fieldErrors.locale ?? fieldErrors.format} />
        <CreateFormError error={error} />
        {notice ? (
          <p role="status" className="mrp-readonly-hint">
            {notice}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

export type { ForecastImportPreview };
