/**
 * MRP-06 · 物料档案（`04` §MRP-06-material，PRD 5.3.1 / 8.4.2；item 26 主数据维护面）。
 * 路由 `/master/materials`。日期走组织时区；读真实接口，无数据渲染诚实空态。
 *
 * 写入口：`POST/PUT/DELETE /api/v1/master/materials[/{materialId}]`（DELETE = 停用 `status='disabled'`，
 * **可逆**、留列表可启用）。权限位 `write-masterdata`；无权限**不渲染**写入口 + 页内说明。
 * Q3：采购 / 委外物料「采购提前期」UI 必填 > 0；存量 0 天黄条提醒但不锁死其他字段保存。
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
import { ApiError, createApiClient, type MaterialImportConfirmResult } from '@mrp/api-client';
import {
  ACQUISITIONS,
  ACQUISITION_LABEL,
  EMPTY_MATERIAL_FORM,
  MASTER_MATERIALS_PATH,
  MATERIAL_TYPES,
  MATERIAL_TYPE_LABEL,
  MATERIAL_STATUS_LABEL,
  PERM_WRITE_MASTERDATA,
  canWrite,
  enableMaterial,
  legacyLeadTimeWarning,
  materialPath,
  materialToFormValues,
  outcomeToError,
  stopMaterial,
  submitMaterial,
  type ApiRequester,
  type MaterialFormValues,
  type MaterialRow,
  type SupplierRow,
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

/** 读接口路径（导出常量便于机检与测试） */
export const MATERIALS_READ_PATH = `${MASTER_MATERIALS_PATH}?page=1&pageSize=200`;
export const PARTNERS_READ_PATH = '/api/v1/master/partners?page=1&pageSize=200';

interface MaterialsData {
  items: MaterialRow[];
  total: number;
}
interface PartnersData {
  suppliers: { items: SupplierRow[] };
}

export interface MRP06MaterialsProps {
  /** 服务端会话权限位（`GET /api/v1/session`）；无 `write-masterdata` → 不渲染写入口 */
  readonly permissions?: readonly string[];
  /** 许可只读态：隐藏所有写入口（服务端仍 403 兜底） */
  readonly readOnly?: boolean;
  /** 请求注入（测试桩）；缺省走 `@mrp/api-client`（自动携带 `x-session`） */
  readonly request?: ApiRequester;
}

interface MaterialTableProps {
  readonly state: ResourceState<MaterialsData>;
  readonly canWrite: boolean;
  readonly readOnly?: boolean;
  readonly notice: string | null;
  readonly onOpenCreate: () => void;
  readonly onOpenImport?: () => void;
  readonly onOpenEdit: (row: MaterialRow) => void;
  readonly onOpenStop: (row: MaterialRow) => void;
  readonly onOpenEnable: (row: MaterialRow) => void;
}

/** 无 hook 列表视图（SSR / 元素树直测用） */
export function MRP06MaterialsView({
  state,
  canWrite: writable,
  readOnly = false,
  notice,
  onOpenCreate,
  onOpenImport,
  onOpenEdit,
  onOpenStop,
  onOpenEnable,
}: MaterialTableProps) {
  const columns: DataColumn[] = [
    { key: 'code', label: '物料编码', type: 'title' },
    { key: 'name', label: '物料名称', type: 'text' },
    { key: 'materialType', label: '物料类型', type: 'tag' },
    { key: 'acquisition', label: '取得方式', type: 'tag' },
    { key: 'baseUnit', label: '基本单位', type: 'text' },
    { key: 'leadTime', label: '提前期（工作日）', type: 'text' },
    { key: 'status', label: '状态', type: 'tag' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  return (
    <div className="mrp-page">
      <PageHeader title="物料档案" subtitle="编码唯一、单位一致、提前期非负；停用物料不参与运算。" />
      <Card>
        <CardHeader
          title="物料清单"
          description="停用为可逆操作：档案保留在列表，可随时重新启用。"
          action={
            writable ? (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {!readOnly && onOpenImport ? (
                  <Button variant="secondary" onClick={onOpenImport}>
                    Excel 导入
                  </Button>
                ) : null}
                <Button variant="primary" onClick={onOpenCreate}>
                  新增物料
                </Button>
              </div>
            ) : null
          }
        />
        <CardContent>
          {notice ? (
            <Badge tone="success" role="status">
              {notice}
            </Badge>
          ) : null}
          {!writable ? <PermissionHint permission={PERM_WRITE_MASTERDATA} readOnly={readOnly} /> : null}
          <DataState
            state={state}
            hasData={(d) => d.items.length > 0}
            emptyTitle="暂无物料"
            emptyText="当前组织没有物料档案。"
          >
            {(data) => (
              <DataTable
                title="物料清单"
                editable={false}
                tagTones={{ 启用: 'green', 停用: 'gray' }}
                columns={columns}
                rows={data.items.map((m): DataRow => ({
                  id: m.materialId,
                  code: m.code,
                  name: m.name,
                  materialType: MATERIAL_TYPE_LABEL[m.materialType] ?? m.materialType,
                  acquisition: ACQUISITION_LABEL[m.acquisition] ?? m.acquisition,
                  baseUnit: m.baseUnit,
                  leadTime:
                    m.acquisition === 'self-made'
                      ? m.manufacturingLeadTimeDays === null || m.manufacturingLeadTimeDays === undefined
                        ? '—'
                        : `${m.manufacturingLeadTimeDays} 天（制造）`
                      : m.purchaseLeadTimeDays === null || m.purchaseLeadTimeDays === undefined
                        ? '—'
                        : `${m.purchaseLeadTimeDays} 天（采购）`,
                  status: MATERIAL_STATUS_LABEL[m.status] ?? m.status,
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenEdit(m) },
                        m.status === 'enabled'
                          ? { key: 'stop', label: '停用', onClick: () => onOpenStop(m) }
                          : { key: 'enable', label: '启用', onClick: () => onOpenEnable(m) },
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

export interface MaterialFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: MaterialFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly suppliers: readonly SupplierRow[];
  readonly editingRow: MaterialRow | null;
  readonly onChange: (field: keyof MaterialFormValues, value: string | number | boolean | null) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

/** 新增 / 编辑物料表单弹窗（无 hook，供 SSR / 元素树直测） */
export function MaterialFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  suppliers,
  editingRow,
  onChange,
  onCancel,
  onSubmit,
}: MaterialFormDialogProps) {
  const warning = legacyLeadTimeWarning(values.acquisition, editingRow);
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增物料' : '编辑物料'}
      description="编码组织内唯一且不超过 64 个字符；采购 / 委外物料需填写大于 0 的采购提前期。"
      submitLabel={mode === 'create' ? '创建物料' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      {warning ? <WarningStrip>{warning}</WarningStrip> : null}
      <TextField
        label="物料编码（必填，组织内唯一，≤64）"
        value={values.code}
        maxLength={64}
        error={fieldErrors.code}
        aria-invalid={fieldErrors.code ? true : undefined}
        onChange={(event) => onChange('code', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <TextField
        label="物料名称（必填）"
        value={values.name}
        error={fieldErrors.name}
        aria-invalid={fieldErrors.name ? true : undefined}
        onChange={(event) => onChange('name', event.target.value)}
      />
      <Select
        label="物料类型（必填）"
        options={MATERIAL_TYPES.map((value) => ({ value, label: MATERIAL_TYPE_LABEL[value] ?? value }))}
        value={values.materialType}
        error={fieldErrors.materialType}
        onChange={(value) => onChange('materialType', value)}
      />
      <Select
        label="取得方式（必填）"
        options={ACQUISITIONS.map((value) => ({ value, label: ACQUISITION_LABEL[value] ?? value }))}
        value={values.acquisition}
        error={fieldErrors.acquisition}
        onChange={(value) => onChange('acquisition', value)}
      />
      <TextField
        label="基本单位（缺省 PC）"
        value={values.baseUnit}
        hint="运算一律按基本单位"
        error={fieldErrors.baseUnit}
        onChange={(event) => onChange('baseUnit', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      {values.acquisition === 'self-made' ? (
        <NumberInput
          label="制造提前期（工作日，必填）"
          value={values.manufacturingLeadTimeDays}
          min={0}
          step={1}
          error={fieldErrors.manufacturingLeadTimeDays}
          onValueChange={(value) => onChange('manufacturingLeadTimeDays', value)}
        />
      ) : (
        <NumberInput
          label="采购提前期（工作日，必填且大于 0）"
          value={values.purchaseLeadTimeDays}
          min={0}
          step={1}
          error={fieldErrors.purchaseLeadTimeDays}
          onValueChange={(value) => onChange('purchaseLeadTimeDays', value)}
        />
      )}
      <NumberInput
        label="安全库存"
        value={values.safetyStock}
        min={0}
        error={fieldErrors.safetyStock}
        onValueChange={(value) => onChange('safetyStock', value)}
      />
      <NumberInput
        label="最小起订量"
        value={values.minOrderQty}
        min={0}
        error={fieldErrors.minOrderQty}
        onValueChange={(value) => onChange('minOrderQty', value)}
      />
      <NumberInput
        label="包装倍数"
        value={values.packMultiple}
        min={0}
        error={fieldErrors.packMultiple}
        onValueChange={(value) => onChange('packMultiple', value)}
      />
      <NumberInput
        label="固定批量"
        value={values.fixedLot}
        min={0}
        error={fieldErrors.fixedLot}
        onValueChange={(value) => onChange('fixedLot', value)}
      />
      <Select
        label="默认供应商（可选）"
        options={[
          { value: '', label: '（不指定）' },
          ...suppliers.map((s) => ({ value: s.supplierId, label: `${s.code} · ${s.name}` })),
        ]}
        value={values.defaultSupplierId}
        error={fieldErrors.defaultSupplierId}
        onChange={(value) => onChange('defaultSupplierId', value)}
      />
    </FormDialog>
  );
}

export interface MaterialStopDialogProps {
  readonly open: boolean;
  readonly action: 'stop' | 'enable';
  readonly row: MaterialRow | null;
  readonly error: ApiError | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void | Promise<unknown>;
}

export function MaterialStopDialog({
  open,
  action,
  row,
  error,
  onCancel,
  onConfirm,
}: MaterialStopDialogProps) {
  const label = row ? `${row.code} · ${row.name}` : '';
  return (
    <StopConfirmDialog
      open={open}
      title={action === 'stop' ? '停用物料' : '启用物料'}
      description={
        action === 'stop'
          ? `确认停用物料「${label}」？停用后该物料不参与运算，档案仍保留在物料列表，可随时重新启用。`
          : `确认启用物料「${label}」？启用后该物料重新参与运算。`
      }
      confirmLabel={action === 'stop' ? '确认停用' : '确认启用'}
      danger={false}
      error={error}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

export function MRP06Materials({ permissions, readOnly: readOnlyProp, request }: MRP06MaterialsProps = {}) {
  const readOnlyFromContext = useLicenseReadOnly();
  const readOnly = readOnlyProp ?? readOnlyFromContext;
  const requester: ApiRequester = request ?? client;
  const res = useResource<MaterialsData>(() => requester.request(MATERIALS_READ_PATH), []);
  const partnersRes = useResource<PartnersData>(() => requester.request(PARTNERS_READ_PATH), []);
  const writable = canWrite(permissions, PERM_WRITE_MASTERDATA) && !readOnly;
  const materials = res.data?.items ?? [];
  const suppliers = partnersRes.data?.suppliers.items ?? [];

  const [editor, setEditor] = useState<{ mode: 'create' | 'edit'; row: MaterialRow | null } | null>(null);
  const [values, setValues] = useState<MaterialFormValues>(EMPTY_MATERIAL_FORM);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<ApiError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [stopTarget, setStopTarget] = useState<{ action: 'stop' | 'enable'; row: MaterialRow } | null>(null);
  const [stopError, setStopError] = useState<ApiError | null>(null);
  const importCtl = useExcelImportController({
    kind: 'material',
    request: requester,
    onImported: (result) => {
      const created = result as MaterialImportConfirmResult;
      res.reload();
      setNotice(`已导入 ${created.importedCount} 条物料，列表已刷新。`);
    },
  });

  function openCreate() {
    setValues(EMPTY_MATERIAL_FORM);
    setFieldErrors({});
    setSubmitError(null);
    setEditor({ mode: 'create', row: null });
  }
  function openEdit(row: MaterialRow) {
    setValues(materialToFormValues(row));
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
  function changeField(field: keyof MaterialFormValues, value: string | number | boolean | null) {
    setValues((v) => ({ ...v, [field]: value }));
    setFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submit() {
    if (!editor) return;
    setSubmitError(null);
    setSubmitting(true);
    const editingId = editor.mode === 'edit' && editor.row ? editor.row.materialId : null;
    const outcome = await submitMaterial({
      request: requester,
      reload: res.reload,
      values,
      editingId,
      editingRow: editor.row,
      materials,
      suppliers,
    });
    setSubmitting(false);
    if (!outcome.ok) {
      setFieldErrors(outcome.fieldErrors);
      setSubmitError(outcome.error);
      return;
    }
    setFieldErrors({});
    setEditor(null);
    setNotice(editingId === null ? '物料已创建，列表已刷新。' : '物料已保存，列表已刷新。');
  }
  function openStop(row: MaterialRow) {
    setStopError(null);
    setStopTarget({ action: 'stop', row });
  }
  function openEnable(row: MaterialRow) {
    setStopError(null);
    setStopTarget({ action: 'enable', row });
  }
  async function confirmStop() {
    if (!stopTarget) return;
    setStopError(null);
    const outcome =
      stopTarget.action === 'stop'
        ? await stopMaterial(requester, stopTarget.row.materialId, res.reload)
        : await enableMaterial(requester, stopTarget.row, res.reload);
    if (!outcome.ok) {
      const error = outcomeToError(outcome, materialPath(stopTarget.row.materialId));
      setStopError(error);
      throw error;
    }
    setNotice(stopTarget.action === 'stop' ? '物料已停用，可在列表重新启用。' : '物料已启用。');
    setStopTarget(null);
  }

  return (
    <>
      <MRP06MaterialsView
        state={res}
        canWrite={writable}
        readOnly={readOnly}
        notice={notice}
        onOpenCreate={openCreate}
        onOpenImport={importCtl.openDialog}
        onOpenEdit={openEdit}
        onOpenStop={openStop}
        onOpenEnable={openEnable}
      />
      <MaterialFormDialog
        open={editor !== null}
        mode={editor?.mode ?? 'create'}
        values={values}
        fieldErrors={fieldErrors}
        error={submitError}
        submitting={submitting}
        suppliers={suppliers}
        editingRow={editor?.row ?? null}
        onChange={changeField}
        onCancel={closeEditor}
        onSubmit={() => {
          void submit();
        }}
      />
      <MaterialStopDialog
        open={stopTarget !== null}
        action={stopTarget?.action ?? 'stop'}
        row={stopTarget?.row ?? null}
        error={stopError}
        onCancel={() => {
          setStopTarget(null);
          setStopError(null);
        }}
        onConfirm={confirmStop}
      />
      <ExcelImportDialog
        open={importCtl.open}
        kind="material"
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
