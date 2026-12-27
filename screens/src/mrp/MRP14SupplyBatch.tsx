/**
 * MRP-14 · 供应批次（`04` §MRP-14-supply-batch，PRD 5.5.2 / 8.4.10；item 26 主数据维护面）。
 * 供应批次展开到批次级；在途与在制必填预计到货日与来源单号。
 *
 * 路由 `/supply/batches`。写入口 `POST/PUT/DELETE /api/v1/supply/batches[/{batchId}]`
 * （DELETE = voided=1，从列表消失不可恢复）。权限位 `write-supply`。
 * e123 修正：物料标识列显示「编码 · 名称」；在途 / 在制必填预计到货 / 完工日期与源单据号，现存批次不需要。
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
import { ApiError, createApiClient } from '@mrp/api-client';
import { formatOrgBusinessDate, useOrgTimeZone } from './orgTimeZone';
import {
  EMPTY_SUPPLY_BATCH_FORM,
  MASTER_MATERIALS_PATH,
  PERM_WRITE_SUPPLY,
  SUPPLY_EDITION_NOTE,
  SUPPLY_BATCHES_PATH,
  SUPPLY_TYPES,
  SUPPLY_TYPE_LABEL,
  canWrite,
  materialLabel,
  materialOptions,
  outcomeToError,
  stopSupplyBatch,
  submitSupplyBatch,
  supplyBatchPath,
  supplyBatchToFormValues,
  supplyNeedsSource,
  type ApiRequester,
  type MaterialRow,
  type SupplyBatchFormValues,
  type SupplyBatchRow,
} from './masterDataModel';
import {
  FormDialog,
  PermissionHint,
  RowActions,
  StopConfirmDialog,
  WarningStrip,
} from './masterDataUi';
import { useLicenseReadOnly } from './excelImportUi';

const client = createApiClient();

export const SUPPLY_BATCHES_READ_PATH = `${SUPPLY_BATCHES_PATH}?page=1&pageSize=200`;
export const SUPPLY_BATCHES_MATERIALS_READ_PATH = `${MASTER_MATERIALS_PATH}?page=1&pageSize=200`;

interface BatchData {
  batches: { items: SupplyBatchRow[]; total: number };
  wip: { items: { materialId: string; qty: number; expectedDate: string }[]; total: number };
}
interface MaterialsData {
  items: MaterialRow[];
}

export interface MRP14SupplyBatchProps {
  readonly permissions?: readonly string[];
  readonly readOnly?: boolean;
  readonly request?: ApiRequester;
  readonly timeZone?: string | null;
  /**
   * 批8（doc 98）：许可版本档位。`personal` ⇒ 屏头口径提示（菜单已撤入口、直链可达的兜底说明，
   * 文案 `SUPPLY_EDITION_NOTE` 与 PRD V2.29 同源）；企业版 / 未取到不渲染。
   */
  readonly edition?: 'personal' | 'enterprise' | null;
}

interface SupplyBatchViewProps {
  readonly state: ResourceState<BatchData>;
  readonly canWrite: boolean;
  readonly readOnly?: boolean;
  readonly materials: readonly MaterialRow[];
  readonly timeZone?: string;
  readonly notice: string | null;
  readonly onOpenCreate: () => void;
  readonly onOpenEdit: (row: SupplyBatchRow) => void;
  readonly onOpenStop: (row: SupplyBatchRow) => void;
  /** 批8（doc 98）：personal 直链兜底口径提示；空 = 不渲染（企业版 / 档位未知） */
  readonly editionNote?: string | null;
}

export function MRP14SupplyBatchView({
  state,
  canWrite: writable,
  readOnly = false,
  materials,
  timeZone,
  notice,
  onOpenCreate,
  onOpenEdit,
  onOpenStop,
  editionNote = null,
}: SupplyBatchViewProps) {
  const batchColumns: DataColumn[] = [
    { key: 'batchNo', label: '供应批次号', type: 'title' },
    { key: 'supplyType', label: '供应类型', type: 'tag' },
    { key: 'material', label: '物料标识', type: 'text' },
    { key: 'qty', label: '供应数量', type: 'number' },
    { key: 'expectedDate', label: '预计到货日', type: 'text' },
    { key: 'sourceDocNo', label: '来源单号', type: 'text' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  const wipColumns: DataColumn[] = [
    { key: 'material', label: '物料标识', type: 'title' },
    { key: 'qty', label: '在制数量', type: 'number' },
    { key: 'expectedDate', label: '预计完工日', type: 'text' },
  ];
  return (
    <div className="mrp-page">
      <PageHeader title="供应批次" subtitle="展开到批次级；在途与在制必填预计到货日与来源单号。" />
      {editionNote ? (
        <div className="mrp-edition-note" data-edition-note="personal" role="note">
          {editionNote}
        </div>
      ) : null}
      {notice ? (
        <Badge tone="success" role="status">
          {notice}
        </Badge>
      ) : null}
      {!writable ? <PermissionHint permission={PERM_WRITE_SUPPLY} readOnly={readOnly} /> : null}
      <Card>
        <CardHeader
          title="供应批次"
          description="物料标识按「编码 · 名称」显示；停用供应批次从列表消失且不可恢复。"
          action={
            writable ? (
              <Button variant="primary" onClick={onOpenCreate}>
                新增供应批次
              </Button>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.batches.items.length > 0} emptyTitle="暂无供应批次" emptyText="当前没有供应批次数据。">
            {(data) => (
              <DataTable
                title="供应批次"
                editable={false}
                columns={batchColumns}
                rows={data.batches.items.map((b): DataRow => ({
                  id: b.batchId,
                  batchNo: b.batchNo,
                  supplyType: SUPPLY_TYPE_LABEL[b.supplyType] ?? b.supplyType,
                  material: materialLabel(b.materialId, materials),
                  qty: b.qty,
                  expectedDate: b.expectedDate === null ? '—' : formatOrgBusinessDate(b.expectedDate, timeZone),
                  sourceDocNo: b.sourceDocNo ?? '—',
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenEdit(b) },
                        { key: 'stop', label: '停用', onClick: () => onOpenStop(b) },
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
        <CardHeader title="生产在制" />
        <CardContent>
          <DataState state={state} hasData={(d) => d.wip.items.length > 0} emptyTitle="暂无在制" emptyText="当前没有生产在制记录。">
            {(data) => (
              <DataTable
                title="生产在制"
                editable={false}
                columns={wipColumns}
                rows={data.wip.items.map((w, i): DataRow => ({
                  id: `${w.materialId}-${i}`,
                  material: materialLabel(w.materialId, materials),
                  qty: w.qty,
                  expectedDate: formatOrgBusinessDate(w.expectedDate, timeZone),
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}

export interface SupplyBatchFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: SupplyBatchFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly materials: readonly MaterialRow[];
  readonly onChange: (field: keyof SupplyBatchFormValues, value: string | number | null) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function SupplyBatchFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  materials,
  onChange,
  onCancel,
  onSubmit,
}: SupplyBatchFormDialogProps) {
  const needsSource = supplyNeedsSource(values.supplyType);
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增供应批次' : '编辑供应批次'}
      description="在途与在制批次必填预计到货 / 完工日期与源单据号；现存批次不需要。"
      submitLabel={mode === 'create' ? '创建供应批次' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      {needsSource ? (
        <WarningStrip>当前供应类型为在途 / 在制：预计到货 / 完工日期与源单据号必填。</WarningStrip>
      ) : null}
      <TextField
        label="供应批次号（必填，组织内唯一，≤64）"
        value={values.batchNo}
        maxLength={64}
        error={fieldErrors.batchNo}
        aria-invalid={fieldErrors.batchNo ? true : undefined}
        onChange={(event) => onChange('batchNo', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <Select
        label="物料（必填）"
        options={materialOptions(materials)}
        value={values.materialId}
        placeholder="选择物料"
        error={fieldErrors.materialId}
        onChange={(value) => onChange('materialId', value)}
      />
      <Select
        label="供应类型（必填）"
        options={SUPPLY_TYPES.map((value) => ({ value, label: SUPPLY_TYPE_LABEL[value] ?? '其他' }))}
        value={values.supplyType}
        error={fieldErrors.supplyType}
        onChange={(value) => onChange('supplyType', value)}
      />
      <NumberInput
        label="供应数量（必填，大于 0）"
        value={values.qty}
        min={0}
        step={1}
        error={fieldErrors.qty}
        onValueChange={(value) => onChange('qty', value)}
      />
      <TextField
        label={needsSource ? '预计到货 / 完工日期（必填，YYYY-MM-DD）' : '预计到货 / 完工日期（现存批次不需要，可选）'}
        placeholder="2027-01-15"
        value={values.expectedDate}
        error={fieldErrors.expectedDate}
        aria-invalid={fieldErrors.expectedDate ? true : undefined}
        onChange={(event) => onChange('expectedDate', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <TextField
        label={needsSource ? '源单据号（必填，≤64）' : '源单据号（现存批次不需要，可选）'}
        placeholder="例如 CGDD000031"
        value={values.sourceDocNo}
        maxLength={64}
        error={fieldErrors.sourceDocNo}
        aria-invalid={fieldErrors.sourceDocNo ? true : undefined}
        onChange={(event) => onChange('sourceDocNo', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
    </FormDialog>
  );
}

export function MRP14SupplyBatch({
  permissions,
  readOnly: readOnlyProp,
  request,
  timeZone,
  edition,
}: MRP14SupplyBatchProps = {}) {
  const readOnlyFromContext = useLicenseReadOnly();
  const readOnly = readOnlyProp ?? readOnlyFromContext;
  const requester: ApiRequester = request ?? client;
  const res = useResource<BatchData>(() => requester.request(SUPPLY_BATCHES_READ_PATH), []);
  const materialsRes = useResource<MaterialsData>(() => requester.request(SUPPLY_BATCHES_MATERIALS_READ_PATH), []);
  const sessionTimeZone = useOrgTimeZone();
  const tz = timeZone ?? sessionTimeZone;
  const writable = canWrite(permissions, PERM_WRITE_SUPPLY) && !readOnly;
  const materials = materialsRes.data?.items ?? [];
  const batches = res.data?.batches.items ?? [];

  const [editor, setEditor] = useState<{ mode: 'create' | 'edit'; row: SupplyBatchRow | null } | null>(null);
  const [values, setValues] = useState<SupplyBatchFormValues>(EMPTY_SUPPLY_BATCH_FORM);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<ApiError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [stopTarget, setStopTarget] = useState<SupplyBatchRow | null>(null);
  const [stopError, setStopError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function openCreate() {
    setValues(EMPTY_SUPPLY_BATCH_FORM);
    setFieldErrors({});
    setSubmitError(null);
    setEditor({ mode: 'create', row: null });
  }
  function openEdit(row: SupplyBatchRow) {
    setValues(supplyBatchToFormValues(row));
    setFieldErrors({});
    setSubmitError(null);
    setEditor({ mode: 'edit', row });
  }
  function closeEditor() {
    if (submitting) return;
    setEditor(null);
    setFieldErrors({});
    setSubmitError(null);
  }
  function changeField(field: keyof SupplyBatchFormValues, value: string | number | null) {
    setValues((v) => ({ ...v, [field]: value }));
    setFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submit() {
    if (!editor) return;
    setSubmitError(null);
    setSubmitting(true);
    const editingId = editor.mode === 'edit' && editor.row ? editor.row.batchId : null;
    const outcome = await submitSupplyBatch({
      request: requester,
      reload: res.reload,
      values,
      editingId,
      editingRow: editor.row,
      materials,
      batches,
    });
    setSubmitting(false);
    if (!outcome.ok) {
      setFieldErrors(outcome.fieldErrors);
      setSubmitError(outcome.error);
      return;
    }
    setFieldErrors({});
    setEditor(null);
    setNotice(editingId === null ? '供应批次已创建，列表已刷新。' : '供应批次已保存，列表已刷新。');
  }
  async function confirmStop() {
    if (!stopTarget) return;
    setStopError(null);
    const outcome = await stopSupplyBatch(requester, stopTarget.batchId, res.reload);
    if (!outcome.ok) {
      const error = outcomeToError(outcome, supplyBatchPath(stopTarget.batchId));
      setStopError(error);
      throw error;
    }
    setNotice('供应批次已停用。');
    setStopTarget(null);
  }

  return (
    <>
      <MRP14SupplyBatchView
        state={res}
        canWrite={writable}
        readOnly={readOnly}
        materials={materials}
        timeZone={tz ?? undefined}
        notice={notice}
        onOpenCreate={openCreate}
        onOpenEdit={openEdit}
        editionNote={edition === 'personal' ? SUPPLY_EDITION_NOTE : null}
        onOpenStop={(row) => {
          setStopError(null);
          setStopTarget(row);
        }}
      />
      <SupplyBatchFormDialog
        open={editor !== null}
        mode={editor?.mode ?? 'create'}
        values={values}
        fieldErrors={fieldErrors}
        error={submitError}
        submitting={submitting}
        materials={materials}
        onChange={changeField}
        onCancel={closeEditor}
        onSubmit={() => {
          void submit();
        }}
      />
      <StopConfirmDialog
        open={stopTarget !== null}
        title="停用供应批次"
        description={`确认停用供应批次「${stopTarget?.batchNo ?? ''}」？停用后该批次不参与运算，从列表消失且不可恢复。`}
        confirmLabel="确认停用"
        danger
        error={stopError}
        onCancel={() => {
          setStopTarget(null);
          setStopError(null);
        }}
        onConfirm={confirmStop}
      />
    </>
  );
}
