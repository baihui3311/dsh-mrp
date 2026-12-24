/**
 * MRP-10 · 预测批次与行（`04` §MRP-10-forecast，PRD 5.4.1 / 8.4.5–8.4.6；item 26 主数据维护面）。
 * 路由 `/demand/forecasts`。周一起始周桶；确认导入后写入有效预测池，源批次不被改动。
 *
 * 写入口：批次 `POST/PUT/DELETE /api/v1/demand/forecasts/batches[/{batchId}]`；
 * 行 `POST/PUT/DELETE /api/v1/demand/forecasts/lines[/{lineId}]`。权限位 `write-demand`。
 * Q2：停用批次先调 `GET .../batches/{batchId}/void-impact` 显示「将停用 N 条未冲销预测行、保留 M 条已冲销行」，
 *     然后**只调一次** DELETE（服务端同事务连带停用未冲销活动行）；impact 失败诚实回退、不编造 N/M。
 * Q4：预测行周桶必须周一（前端拦截 + 服务端 400 `details.field='weekBucketStart'` 字段红字）。
 * e123 修正：页内标题「预测批次与行」；物料标识列显示「编码 · 名称」。
 */
import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  DataState,
  DataTable,
  NumberInput,
  PageHeader,
  Select,
  TextField,
  useResource,
  type DataColumn,
  type DataRow,
  type ResourceState,
} from '@mrp/ui';
import { ApiError, createApiClient, type ForecastImportConfirmResult } from '@mrp/api-client';
import {
  DEMAND_FORECASTS_PATH,
  EMPTY_FORECAST_BATCH_FORM,
  EMPTY_FORECAST_LINE_FORM,
  FORECAST_SOURCES,
  FORECAST_SOURCE_LABEL,
  MASTER_MATERIALS_PATH,
  PERM_WRITE_DEMAND,
  canWrite,
  forecastBatchPath,
  forecastBatchToFormValues,
  forecastLinePath,
  forecastLineToFormValues,
  materialLabel,
  materialOptions,
  outcomeToError,
  prefetchForecastBatchVoidImpact,
  stopForecastBatch,
  stopForecastLine,
  submitForecastBatch,
  submitForecastLine,
  type ApiRequester,
  type ForecastBatchFormValues,
  type ForecastBatchRow,
  type ForecastBatchVoidImpact,
  type ForecastLineFormValues,
  type ForecastLineRow,
  type MaterialRow,
} from './masterDataModel';
import {
  FormDialog,
  PermissionHint,
  RowActions,
  StopConfirmDialog,
  WarningStrip,
} from './masterDataUi';
import { ExcelImportDialog, useExcelImportController, useLicenseReadOnly } from './excelImportUi';

const client = createApiClient();

export const FORECASTS_READ_PATH = `${DEMAND_FORECASTS_PATH}?page=1&pageSize=200`;
export const FORECASTS_MATERIALS_READ_PATH = `${MASTER_MATERIALS_PATH}?page=1&pageSize=200`;

interface ForecastData {
  batches: { items: ForecastBatchRow[]; total: number };
  lines: { items: ForecastLineRow[]; total: number };
}
interface MaterialsData {
  items: MaterialRow[];
}

export interface MRP10ForecastsProps {
  readonly permissions?: readonly string[];
  readonly readOnly?: boolean;
  readonly request?: ApiRequester;
}

interface ForecastsViewProps {
  readonly state: ResourceState<ForecastData>;
  readonly canWrite: boolean;
  readonly readOnly?: boolean;
  readonly materials: readonly MaterialRow[];
  readonly notice: string | null;
  readonly onOpenImport?: () => void;
  readonly onOpenBatchCreate: () => void;
  readonly onOpenBatchEdit: (row: ForecastBatchRow) => void;
  readonly onOpenBatchStop: (row: ForecastBatchRow) => void;
  readonly onOpenLineCreate: () => void;
  readonly onOpenLineEdit: (row: ForecastLineRow) => void;
  readonly onOpenLineStop: (row: ForecastLineRow) => void;
}

export function MRP10ForecastsView({
  state,
  canWrite: writable,
  readOnly = false,
  materials,
  notice,
  onOpenImport,
  onOpenBatchCreate,
  onOpenBatchEdit,
  onOpenBatchStop,
  onOpenLineCreate,
  onOpenLineEdit,
  onOpenLineStop,
}: ForecastsViewProps) {
  const batchColumns: DataColumn[] = [
    { key: 'batchNo', label: '批次号', type: 'title' },
    { key: 'source', label: '来源', type: 'tag' },
    { key: 'sourceBatch', label: '来源批次', type: 'text' },
    { key: 'operator', label: '操作人', type: 'text' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  const lineColumns: DataColumn[] = [
    { key: 'material', label: '物料标识', type: 'title' },
    { key: 'weekBucketStart', label: '周桶起始日', type: 'text' },
    { key: 'qty', label: '预测数量', type: 'number' },
    { key: 'offsetQty', label: '已冲销', type: 'number' },
    { key: 'remainingQty', label: '剩余', type: 'number' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  return (
    <div className="mrp-page">
      <PageHeader title="预测批次与行" subtitle="周一起始周桶；确认导入后写入有效预测池，源批次不被改动。" />
      {notice ? (
        <Badge tone="success" role="status">
          {notice}
        </Badge>
      ) : null}
      {!writable ? <PermissionHint permission={PERM_WRITE_DEMAND} readOnly={readOnly} /> : null}
      <Card>
        <CardHeader
          title="预测批次"
          description="停用批次时会同时停用未冲销的预测行，有冲销记录的行保留。"
          action={
            writable ? (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {!readOnly && onOpenImport ? (
                  <Button variant="secondary" onClick={onOpenImport}>
                    Excel 导入
                  </Button>
                ) : null}
                <Button variant="primary" onClick={onOpenBatchCreate}>
                  新增预测批次
                </Button>
              </div>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.batches.items.length > 0} emptyTitle="暂无预测批次" emptyText="当前组织没有预测批次。">
            {(data) => (
              <DataTable
                title="预测批次"
                editable={false}
                columns={batchColumns}
                rows={data.batches.items.map((b): DataRow => ({
                  id: b.batchId,
                  batchNo: b.batchNo,
                  source: FORECAST_SOURCE_LABEL[b.source] ?? b.source,
                  sourceBatch: b.sourceBatch ?? '—',
                  operator: b.operator ?? '—',
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenBatchEdit(b) },
                        { key: 'stop', label: '停用', onClick: () => onOpenBatchStop(b) },
                      ]}
                    />
                  ) : null,
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
      <Card>
        <CardHeader
          title="预测行"
          description="周桶起始日必须是周一；物料按「编码 · 名称」显示。"
          action={
            writable ? (
              <Button variant="secondary" onClick={onOpenLineCreate}>
                新增预测行
              </Button>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.lines.items.length > 0} emptyTitle="暂无预测行" emptyText="当前没有预测行。">
            {(data) => (
              <DataTable
                title="预测行"
                editable={false}
                columns={lineColumns}
                rows={data.lines.items.map((l): DataRow => ({
                  id: l.lineId,
                  material: materialLabel(l.materialId, materials),
                  weekBucketStart: l.weekBucketStart,
                  qty: l.qty,
                  offsetQty: l.offsetQty,
                  remainingQty: l.remainingQty,
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenLineEdit(l) },
                        { key: 'stop', label: '停用', onClick: () => onOpenLineStop(l) },
                      ]}
                    />
                  ) : null,
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}

export interface ForecastBatchFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: ForecastBatchFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly onChange: (field: keyof ForecastBatchFormValues, value: string) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function ForecastBatchFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  onChange,
  onCancel,
  onSubmit,
}: ForecastBatchFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增预测批次' : '编辑预测批次'}
      description="批次号组织内唯一且不超过 64 个字符；来源批次为 Excel / ERP 外部批次追溯依据。"
      submitLabel={mode === 'create' ? '创建批次' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      <TextField
        label="预测批次号（必填，组织内唯一，≤64）"
        value={values.batchNo}
        maxLength={64}
        error={fieldErrors.batchNo}
        aria-invalid={fieldErrors.batchNo ? true : undefined}
        onChange={(event) => onChange('batchNo', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <Select
        label="来源（必填）"
        options={FORECAST_SOURCES.map((value) => ({ value, label: FORECAST_SOURCE_LABEL[value] ?? value }))}
        value={values.source}
        error={fieldErrors.source}
        onChange={(value) => onChange('source', value)}
      />
      <TextField
        label="来源批次（可选，≤64）"
        placeholder="ERP 同步时填写外部批次号"
        value={values.sourceBatch}
        maxLength={64}
        error={fieldErrors.sourceBatch}
        onChange={(event) => onChange('sourceBatch', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
    </FormDialog>
  );
}

export interface ForecastBatchStopDialogProps {
  readonly open: boolean;
  readonly batch: ForecastBatchRow | null;
  readonly impactLoading: boolean;
  readonly impact: ForecastBatchVoidImpact | null;
  readonly impactError: string | null;
  readonly error: ApiError | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void | Promise<unknown>;
}

/** Q2 停用预测批次确认弹窗：预取 void-impact 显示 N/M；失败诚实回退不编造数字 */
export function ForecastBatchStopDialog({
  open,
  batch,
  impactLoading,
  impact,
  impactError,
  error,
  onCancel,
  onConfirm,
}: ForecastBatchStopDialogProps) {
  return (
    <StopConfirmDialog
      open={open}
      title="停用预测批次"
      description={`确认停用预测批次「${batch?.batchNo ?? ''}」？批次从列表消失且不可恢复；同时会停用未冲销的预测行，有冲销记录的行保留。`}
      confirmLabel="确认停用"
      danger
      error={error}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      {impactLoading ? (
        <p role="status" data-impact-loading="true">
          正在计算停用影响…
        </p>
      ) : impact ? (
        <p role="status" data-will-void={impact.willVoidCount} data-retain={impact.retainCount}>
          将停用 {impact.willVoidCount} 条未冲销预测行、保留 {impact.retainCount} 条已冲销行。
        </p>
      ) : (
        <p role="status" data-impact-fallback="true">
          未能取得停用影响{impactError ? `（${impactError}）` : ''}：无法给出具体停用 / 保留行数；确认后系统会同时停用未冲销的预测行，有冲销记录的行保留。
        </p>
      )}
    </StopConfirmDialog>
  );
}

export interface ForecastLineFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: ForecastLineFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly batches: readonly ForecastBatchRow[];
  readonly materials: readonly MaterialRow[];
  readonly editingRow: ForecastLineRow | null;
  readonly onChange: (field: keyof ForecastLineFormValues, value: string | number | null) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function ForecastLineFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  batches,
  materials,
  editingRow,
  onChange,
  onCancel,
  onSubmit,
}: ForecastLineFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增预测行' : '编辑预测行'}
      description="周桶起始日必须是周一（YYYY-MM-DD）；预测数量必须大于 0。"
      submitLabel={mode === 'create' ? '创建预测行' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      {editingRow && editingRow.offsetQty > 0 ? (
        <WarningStrip>
          该预测行已被冲销 {editingRow.offsetQty}，不能改量；可调整批次 / 物料 / 周桶或作废后重新录入。
        </WarningStrip>
      ) : null}
      <Select
        label="预测批次（必填）"
        options={batches.map((b) => ({ value: b.batchId, label: b.batchNo }))}
        value={values.batchId}
        placeholder="选择预测批次"
        error={fieldErrors.batchId}
        onChange={(value) => onChange('batchId', value)}
      />
      <Select
        label="物料（必填）"
        options={materialOptions(materials)}
        value={values.materialId}
        placeholder="选择物料"
        error={fieldErrors.materialId}
        onChange={(value) => onChange('materialId', value)}
      />
      <TextField
        label="周桶起始日（YYYY-MM-DD，必须是周一）"
        placeholder="2026-12-14"
        value={values.weekBucketStart}
        hint="周桶必须从周一开始"
        error={fieldErrors.weekBucketStart}
        aria-invalid={fieldErrors.weekBucketStart ? true : undefined}
        onChange={(event) => onChange('weekBucketStart', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <NumberInput
        label="预测数量（必填，大于 0）"
        value={values.qty}
        min={0}
        step={1}
        error={fieldErrors.qty}
        onValueChange={(value) => onChange('qty', value)}
      />
    </FormDialog>
  );
}

export function MRP10Forecasts({ permissions, readOnly: readOnlyProp, request }: MRP10ForecastsProps = {}) {
  const readOnlyFromContext = useLicenseReadOnly();
  const readOnly = readOnlyProp ?? readOnlyFromContext;
  const requester: ApiRequester = request ?? client;
  const res = useResource<ForecastData>(() => requester.request(FORECASTS_READ_PATH), []);
  const materialsRes = useResource<MaterialsData>(() => requester.request(FORECASTS_MATERIALS_READ_PATH), []);
  const writable = canWrite(permissions, PERM_WRITE_DEMAND) && !readOnly;
  const batches = res.data?.batches.items ?? [];
  const materials = materialsRes.data?.items ?? [];

  const [batchEditor, setBatchEditor] = useState<{ mode: 'create' | 'edit'; row: ForecastBatchRow | null } | null>(null);
  const [batchValues, setBatchValues] = useState<ForecastBatchFormValues>(EMPTY_FORECAST_BATCH_FORM);
  const [batchFieldErrors, setBatchFieldErrors] = useState<Record<string, string>>({});
  const [batchError, setBatchError] = useState<ApiError | null>(null);
  const [batchSubmitting, setBatchSubmitting] = useState(false);

  const [lineEditor, setLineEditor] = useState<{ mode: 'create' | 'edit'; row: ForecastLineRow | null } | null>(null);
  const [lineValues, setLineValues] = useState<ForecastLineFormValues>(EMPTY_FORECAST_LINE_FORM);
  const [lineFieldErrors, setLineFieldErrors] = useState<Record<string, string>>({});
  const [lineError, setLineError] = useState<ApiError | null>(null);
  const [lineSubmitting, setLineSubmitting] = useState(false);

  const [batchStop, setBatchStop] = useState<{
    batch: ForecastBatchRow;
    impactLoading: boolean;
    impact: ForecastBatchVoidImpact | null;
    impactError: string | null;
  } | null>(null);
  const [batchStopError, setBatchStopError] = useState<ApiError | null>(null);
  const [lineStop, setLineStop] = useState<ForecastLineRow | null>(null);
  const [lineStopError, setLineStopError] = useState<ApiError | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const importCtl = useExcelImportController({
    kind: 'forecast',
    request: requester,
    onImported: (result) => {
      const created = result as ForecastImportConfirmResult;
      res.reload();
      setNotice(`已生成预测批次 ${created.batchNo}（${created.lineCount} 行），列表已刷新。`);
    },
  });

  function openBatchCreate() {
    setBatchValues(EMPTY_FORECAST_BATCH_FORM);
    setBatchFieldErrors({});
    setBatchError(null);
    setBatchEditor({ mode: 'create', row: null });
  }
  function openBatchEdit(row: ForecastBatchRow) {
    setBatchValues(forecastBatchToFormValues(row));
    setBatchFieldErrors({});
    setBatchError(null);
    setBatchEditor({ mode: 'edit', row });
  }
  function closeBatchEditor() {
    if (batchSubmitting) return;
    setBatchEditor(null);
    setBatchFieldErrors({});
    setBatchError(null);
  }
  function changeBatchField(field: keyof ForecastBatchFormValues, value: string) {
    setBatchValues((v) => ({ ...v, [field]: value }));
    setBatchFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submitBatch() {
    if (!batchEditor) return;
    setBatchError(null);
    setBatchSubmitting(true);
    const editingId = batchEditor.mode === 'edit' && batchEditor.row ? batchEditor.row.batchId : null;
    const outcome = await submitForecastBatch({
      request: requester,
      reload: res.reload,
      values: batchValues,
      editingId,
      editingRow: batchEditor.row,
      batches,
    });
    setBatchSubmitting(false);
    if (!outcome.ok) {
      setBatchFieldErrors(outcome.fieldErrors);
      setBatchError(outcome.error);
      return;
    }
    setBatchFieldErrors({});
    setBatchEditor(null);
    setNotice(editingId === null ? '预测批次已创建，列表已刷新。' : '预测批次已保存，列表已刷新。');
  }

  function openLineCreate() {
    setLineValues({ ...EMPTY_FORECAST_LINE_FORM, batchId: batches[0]?.batchId ?? '' });
    setLineFieldErrors({});
    setLineError(null);
    setLineEditor({ mode: 'create', row: null });
  }
  function openLineEdit(row: ForecastLineRow) {
    setLineValues(forecastLineToFormValues(row));
    setLineFieldErrors({});
    setLineError(null);
    setLineEditor({ mode: 'edit', row });
  }
  function closeLineEditor() {
    if (lineSubmitting) return;
    setLineEditor(null);
    setLineFieldErrors({});
    setLineError(null);
  }
  function changeLineField(field: keyof ForecastLineFormValues, value: string | number | null) {
    setLineValues((v) => ({ ...v, [field]: value }));
    setLineFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submitLine() {
    if (!lineEditor) return;
    setLineError(null);
    setLineSubmitting(true);
    const editingId = lineEditor.mode === 'edit' && lineEditor.row ? lineEditor.row.lineId : null;
    const outcome = await submitForecastLine({
      request: requester,
      reload: res.reload,
      values: lineValues,
      editingId,
      editingRow: lineEditor.row,
      batches,
      materials,
    });
    setLineSubmitting(false);
    if (!outcome.ok) {
      setLineFieldErrors(outcome.fieldErrors);
      setLineError(outcome.error);
      return;
    }
    setLineFieldErrors({});
    setLineEditor(null);
    setNotice(editingId === null ? '预测行已创建，列表已刷新。' : '预测行已保存，列表已刷新。');
  }

  function openBatchStop(batch: ForecastBatchRow) {
    setBatchStopError(null);
    setBatchStop({ batch, impactLoading: true, impact: null, impactError: null });
    void prefetchForecastBatchVoidImpact(requester, batch.batchId).then((prefetch) => {
      setBatchStop((current) => {
        if (!current || current.batch.batchId !== batch.batchId) return current;
        return {
          ...current,
          impactLoading: false,
          impact: prefetch.impact,
          impactError: prefetch.impactError,
        };
      });
    });
  }
  function closeBatchStop() {
    setBatchStop(null);
    setBatchStopError(null);
  }
  async function confirmBatchStop() {
    if (!batchStop) return;
    if (batchStop.impactLoading) {
      // 影响尚未取回：保持弹窗打开（AlertDialog 捕获 rejection 后不关闭）
      await Promise.reject(new Error('停用影响仍在计算中。'));
      return;
    }
    setBatchStopError(null);
    const outcome = await stopForecastBatch({
      request: requester,
      batchId: batchStop.batch.batchId,
      reload: res.reload,
    });
    if (!outcome.ok) {
      const error = outcomeToError(outcome, forecastBatchPath(batchStop.batch.batchId));
      setBatchStopError(error);
      throw error;
    }
    setNotice('预测批次已停用，未冲销的预测行已同时停用。');
    setBatchStop(null);
  }

  async function confirmLineStop() {
    if (!lineStop) return;
    setLineStopError(null);
    const outcome = await stopForecastLine(requester, lineStop.lineId, res.reload);
    if (!outcome.ok) {
      const error = outcomeToError(outcome, forecastLinePath(lineStop.lineId));
      setLineStopError(error);
      throw error;
    }
    setNotice('预测行已停用。');
    setLineStop(null);
  }

  return (
    <>
      <MRP10ForecastsView
        state={res}
        canWrite={writable}
        readOnly={readOnly}
        materials={materials}
        notice={notice}
        onOpenImport={importCtl.openDialog}
        onOpenBatchCreate={openBatchCreate}
        onOpenBatchEdit={openBatchEdit}
        onOpenBatchStop={openBatchStop}
        onOpenLineCreate={openLineCreate}
        onOpenLineEdit={openLineEdit}
        onOpenLineStop={(row) => {
          setLineStopError(null);
          setLineStop(row);
        }}
      />
      <ForecastBatchFormDialog
        open={batchEditor !== null}
        mode={batchEditor?.mode ?? 'create'}
        values={batchValues}
        fieldErrors={batchFieldErrors}
        error={batchError}
        submitting={batchSubmitting}
        onChange={changeBatchField}
        onCancel={closeBatchEditor}
        onSubmit={() => {
          void submitBatch();
        }}
      />
      <ForecastBatchStopDialog
        open={batchStop !== null}
        batch={batchStop?.batch ?? null}
        impactLoading={batchStop?.impactLoading ?? false}
        impact={batchStop?.impact ?? null}
        impactError={batchStop?.impactError ?? null}
        error={batchStopError}
        onCancel={closeBatchStop}
        onConfirm={confirmBatchStop}
      />
      <ForecastLineFormDialog
        open={lineEditor !== null}
        mode={lineEditor?.mode ?? 'create'}
        values={lineValues}
        fieldErrors={lineFieldErrors}
        error={lineError}
        submitting={lineSubmitting}
        batches={batches}
        materials={materials}
        editingRow={lineEditor?.row ?? null}
        onChange={changeLineField}
        onCancel={closeLineEditor}
        onSubmit={() => {
          void submitLine();
        }}
      />
      <StopConfirmDialog
        open={lineStop !== null}
        title="停用预测行"
        description={`确认停用预测行「${lineStop ? materialLabel(lineStop.materialId, materials) : ''} / ${lineStop?.weekBucketStart ?? ''}」？停用后该预测行从列表消失且不可恢复。`}
        confirmLabel="确认停用"
        danger
        error={lineStopError}
        onCancel={() => {
          setLineStop(null);
          setLineStopError(null);
        }}
        onConfirm={confirmLineStop}
      />
      <ExcelImportDialog
        open={importCtl.open}
        kind="forecast"
        fileName={importCtl.fileName}
        reading={importCtl.reading}
        templateBusy={importCtl.templateBusy}
        templateNotice={importCtl.templateNotice}
        preview={importCtl.preview}
        errors={importCtl.errors}
        fieldErrors={importCtl.fieldErrors}
        globalError={importCtl.globalError}
        confirming={importCtl.confirming}
        onDownloadTemplate={() => {
          void importCtl.downloadTemplate();
        }}
        onFileSelected={(file) => {
          void importCtl.selectFile(file);
        }}
        onConfirm={() => {
          void importCtl.confirm();
        }}
        onClose={importCtl.closeDialog}
      />
    </>
  );
}
