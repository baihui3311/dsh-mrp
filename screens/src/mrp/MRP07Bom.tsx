/**
 * MRP-07 · BOM 版本与行（`04` §MRP-07-bom，PRD 5.3.2 / 8.4.3–8.4.4；item 26 主数据维护面）。
 * 路由 `/master/bom`。按快照日取生效版本；校验无循环引用。
 *
 * 写入口：版本 `POST/PUT/DELETE /api/v1/master/bom/versions[/{versionId}]`；
 * 行 `POST/PUT/DELETE /api/v1/master/bom/lines[/{lineId}]`（DELETE = voided=1，从列表消失不可恢复）。
 * 权限位 `write-masterdata`。Q5：前端拦「子件=父件」「替代料=子件」；版本号同父件下唯一。
 * e123 修正：页内标题「BOM 版本与行」；BOM 行补「所属版本 / 父件」列；原生 select 换 `@mrp/ui` `Select`。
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
import { ApiError, createApiClient, type BomImportConfirmResult } from '@mrp/api-client';
import {
  BOM_OFFSET_DAYS_RANGE,
  EMPTY_BOM_LINE_FORM,
  EMPTY_BOM_VERSION_FORM,
  MASTER_BOM_PATH,
  MASTER_MATERIALS_PATH,
  PERM_WRITE_MASTERDATA,
  bomLinePath,
  bomLineToFormValues,
  bomVersionPath,
  bomVersionToFormValues,
  BOM_WHERE_USED_PATH,
  canWrite,
  materialLabel,
  materialOptions,
  outcomeToError,
  stopBomLine,
  stopBomVersion,
  submitBomLine,
  submitBomVersion,
  type ApiRequester,
  type BomLineFormValues,
  type BomLineRow,
  type BomVersionFormValues,
  type BomVersionRow,
  type MaterialRef,
  type MaterialRow,
} from './masterDataModel';
import { FormDialog, PermissionHint, RowActions, StopConfirmDialog } from './masterDataUi';
import { ExcelImportDialog, useExcelImportController, useLicenseReadOnly } from './excelImportUi';

const client = createApiClient();

import { WhereUsedPanel } from './whereUsedPanel';
import type { BomWhereUsed } from '@mrp/api-client';
export const BOM_READ_PATH = `${MASTER_BOM_PATH}?page=1&pageSize=200`;
export const BOM_MATERIALS_READ_PATH = `${MASTER_MATERIALS_PATH}?page=1&pageSize=200`;

interface BomData {
  versions: { items: BomVersionRow[]; total: number };
  lines: { items: BomLineRow[]; total: number };
}
interface MaterialsData {
  items: MaterialRow[];
}

export interface MRP07BomProps {
  readonly permissions?: readonly string[];
  readonly readOnly?: boolean;
  readonly request?: ApiRequester;
}

interface BomViewProps {
  readonly state: ResourceState<BomData>;
  readonly canWrite: boolean;
  readonly readOnly?: boolean;
  readonly materials: readonly MaterialRef[];
  readonly notice: string | null;
  readonly onOpenImport?: () => void;
  readonly onOpenVersionCreate: () => void;
  readonly onOpenVersionEdit: (row: BomVersionRow) => void;
  readonly onOpenVersionStop: (row: BomVersionRow) => void;
  readonly onOpenLineCreate: () => void;
  readonly onOpenLineEdit: (row: BomLineRow) => void;
  readonly onOpenLineStop: (row: BomLineRow) => void;
  /** doc 50 · A-9：向上反查的取数口（容器注入，便于脱离 DOM 直测） */
  readonly loadWhereUsed?: (materialId: string, asOfDate?: string) => Promise<BomWhereUsed>;
}

export function MRP07BomView({
  state,
  canWrite: writable,
  readOnly = false,
  materials,
  notice,
  onOpenImport,
  onOpenVersionCreate,
  onOpenVersionEdit,
  onOpenVersionStop,
  onOpenLineCreate,
  onOpenLineEdit,
  onOpenLineStop,
  loadWhereUsed,
}: BomViewProps) {
  const versionColumns: DataColumn[] = [
    { key: 'parent', label: '父件物料', type: 'title' },
    { key: 'versionNo', label: '版本号', type: 'text' },
    { key: 'effectiveFrom', label: '生效起', type: 'text' },
    { key: 'effectiveTo', label: '生效止', type: 'text' },
    { key: 'isSample', label: '示例数据', type: 'tag' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  const lineColumns: DataColumn[] = [
    { key: 'versionNo', label: '所属版本', type: 'text' },
    { key: 'parent', label: '父件', type: 'text' },
    { key: 'child', label: '子件', type: 'title' },
    { key: 'usage', label: '用量', type: 'number' },
    { key: 'scrapRate', label: '损耗率', type: 'number' },
    // PRD 5.3.2 · doc 33 A-1：行级偏置期（天）。0 = 不启用（沿用自身需求日口径）
    { key: 'offsetDays', label: '偏置期(天)', type: 'number' },
    { key: 'substitute', label: '替代料', type: 'text' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  return (
    <div className="mrp-page">
      <PageHeader title="BOM 版本与行" subtitle="按快照日取生效版本；出现循环引用时导入被拒绝并指出链路。" />
      {notice ? (
        <Badge tone="success" role="status">
          {notice}
        </Badge>
      ) : null}
      {!writable ? <PermissionHint permission={PERM_WRITE_MASTERDATA} readOnly={readOnly} /> : null}
      <Card>
        <CardHeader
          title="BOM 版本"
          description="版本号在同一父件下唯一；生效止留空表示长期有效。"
          action={
            writable ? (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {!readOnly && onOpenImport ? (
                  <Button variant="secondary" onClick={onOpenImport}>
                    Excel 导入
                  </Button>
                ) : null}
                <Button variant="primary" onClick={onOpenVersionCreate}>
                  新增 BOM 版本
                </Button>
              </div>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.versions.items.length > 0} emptyTitle="暂无 BOM 版本" emptyText="当前组织没有 BOM 版本。">
            {(data) => (
              <DataTable
                title="BOM 版本"
                editable={false}
                columns={versionColumns}
                rows={data.versions.items.map((v): DataRow => ({
                  id: v.versionId,
                  parent: materialLabel(v.parentMaterialId, materials),
                  versionNo: v.versionNo,
                  effectiveFrom: v.effectiveFrom,
                  effectiveTo: v.effectiveTo ?? '长期有效',
                  isSample: v.isSample ? '是' : '否',
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenVersionEdit(v) },
                        { key: 'stop', label: '停用', onClick: () => onOpenVersionStop(v) },
                      ]}
                    />
                  ) : null,
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
      {loadWhereUsed ? (
        <WhereUsedPanel materials={materialOptions(materials)} load={loadWhereUsed} />
      ) : null}
      <Card>
        <CardHeader
          title="BOM 行"
          description="用量必须大于 0；子件不能等于父件，替代料不能等于子件。"
          action={
            writable ? (
              <Button variant="secondary" onClick={onOpenLineCreate}>
                新增 BOM 行
              </Button>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.lines.items.length > 0} emptyTitle="暂无 BOM 行" emptyText="当前组织没有 BOM 行。">
            {(data) => {
              const versionById = new Map(data.versions.items.map((v) => [v.versionId, v] as const));
              return (
                <DataTable
                  title="BOM 行"
                  editable={false}
                  columns={lineColumns}
                  rows={data.lines.items.map((l): DataRow => {
                    const version = versionById.get(l.versionId);
                    return {
                      id: l.lineId,
                      versionNo: version?.versionNo ?? '—',
                      parent: version ? materialLabel(version.parentMaterialId, materials) : '—',
                      child: materialLabel(l.childMaterialId, materials),
                      usage: l.usage,
                      scrapRate: l.scrapRate,
                      offsetDays: l.offsetDays ?? 0,
                      substitute: l.substituteMaterialId
                        ? materialLabel(l.substituteMaterialId, materials)
                        : '—',
                      actions: writable ? (
                        <RowActions
                          actions={[
                            { key: 'edit', label: '编辑', onClick: () => onOpenLineEdit(l) },
                            { key: 'stop', label: '停用', onClick: () => onOpenLineStop(l) },
                          ]}
                        />
                      ) : null,
                    };
                  })}
                />
              );
            }}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}

export interface BomVersionFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: BomVersionFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly materials: readonly MaterialRef[];
  readonly onChange: (field: keyof BomVersionFormValues, value: string) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function BomVersionFormDialog({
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
}: BomVersionFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增 BOM 版本' : '编辑 BOM 版本'}
      description="版本号在同一父件下唯一；生效止留空表示长期有效。父件创建后不可修改。"
      submitLabel={mode === 'create' ? '创建版本' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      <Select
        label="父件物料（必填，创建后不可改）"
        options={materialOptions(materials)}
        value={values.parentMaterialId}
        disabled={mode === 'edit'}
        placeholder="选择父件物料"
        error={fieldErrors.parentMaterialId}
        onChange={(value) => onChange('parentMaterialId', value)}
      />
      <TextField
        label="版本号（必填，同一父件下唯一，≤64）"
        value={values.versionNo}
        maxLength={64}
        error={fieldErrors.versionNo}
        aria-invalid={fieldErrors.versionNo ? true : undefined}
        onChange={(event) => onChange('versionNo', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <TextField
        label="生效起（YYYY-MM-DD，必填）"
        placeholder="2026-01-01"
        value={values.effectiveFrom}
        error={fieldErrors.effectiveFrom}
        aria-invalid={fieldErrors.effectiveFrom ? true : undefined}
        onChange={(event) => onChange('effectiveFrom', event.target.value)}
        autoComplete="off"
      />
      <TextField
        label="生效止（YYYY-MM-DD，可选，留空长期有效）"
        placeholder="留空表示长期有效"
        value={values.effectiveTo}
        error={fieldErrors.effectiveTo}
        aria-invalid={fieldErrors.effectiveTo ? true : undefined}
        onChange={(event) => onChange('effectiveTo', event.target.value)}
        autoComplete="off"
      />
    </FormDialog>
  );
}

export interface BomLineFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: BomLineFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly versions: readonly BomVersionRow[];
  readonly materials: readonly MaterialRef[];
  readonly onChange: (field: keyof BomLineFormValues, value: string | number | null) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function BomLineFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  versions,
  materials,
  onChange,
  onCancel,
  onSubmit,
}: BomLineFormDialogProps) {
  const versionOptions = versions.map((v) => ({
    value: v.versionId,
    label: `${materialLabel(v.parentMaterialId, materials)} · ${v.versionNo}`,
  }));
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增 BOM 行' : '编辑 BOM 行'}
      description="用量必须大于 0；子件不能等于父件，替代料不能等于子件；多层循环引用会在运算时校验。"
      submitLabel={mode === 'create' ? '创建 BOM 行' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      <Select
        label="所属 BOM 版本（必填）"
        options={versionOptions}
        value={values.versionId}
        placeholder="选择 BOM 版本"
        error={fieldErrors.versionId}
        onChange={(value) => onChange('versionId', value)}
      />
      <Select
        label="子件物料（必填）"
        options={materialOptions(materials)}
        value={values.childMaterialId}
        placeholder="选择子件物料"
        error={fieldErrors.childMaterialId}
        onChange={(value) => onChange('childMaterialId', value)}
      />
      <NumberInput
        label="用量（必填，大于 0）"
        value={values.usage}
        step={1}
        error={fieldErrors.usage}
        onValueChange={(value) => onChange('usage', value)}
      />
      <NumberInput
        label="损耗率（≥0）"
        value={values.scrapRate}
        min={0}
        step={0.01}
        error={fieldErrors.scrapRate}
        onValueChange={(value) => onChange('scrapRate', value)}
      />
      <NumberInput
        label="偏置期（天，可正可负；0=不启用）"
        value={values.offsetDays ?? 0}
        step={1}
        min={BOM_OFFSET_DAYS_RANGE.min}
        max={BOM_OFFSET_DAYS_RANGE.max}
        hint="子件需求日 = 父件开工日 + 偏置期（日历天）；0 表示本行不参与偏置推算"
        error={fieldErrors.offsetDays}
        onValueChange={(value) => onChange('offsetDays', value)}
      />
      <Select
        label="替代料（可选）"
        options={[{ value: '', label: '（不指定）' }, ...materialOptions(materials)]}
        value={values.substituteMaterialId}
        hint="替代料不能与子件物料相同"
        error={fieldErrors.substituteMaterialId}
        onChange={(value) => onChange('substituteMaterialId', value)}
      />
      <NumberInput
        label="替代料比例（可选，≥0）"
        value={values.substituteRatio}
        min={0}
        step={0.01}
        error={fieldErrors.substituteRatio}
        onValueChange={(value) => onChange('substituteRatio', value)}
      />
    </FormDialog>
  );
}

export interface BomStopDialogProps {
  readonly open: boolean;
  readonly kind: 'version' | 'line';
  readonly version?: BomVersionRow | null;
  readonly line?: BomLineRow | null;
  readonly versions?: readonly BomVersionRow[];
  readonly materials?: readonly MaterialRef[];
  readonly error: ApiError | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void | Promise<unknown>;
}

export function BomStopDialog({
  open,
  kind,
  version = null,
  line = null,
  versions = [],
  materials = [],
  error,
  onCancel,
  onConfirm,
}: BomStopDialogProps) {
  let description = '';
  if (kind === 'version' && version) {
    description = `确认停用 BOM 版本「${materialLabel(version.parentMaterialId, materials)} · ${version.versionNo}」？停用后该版本及其 BOM 行将从列表消失且不可恢复。`;
  } else if (kind === 'line' && line) {
    const parent = versions.find((v) => v.versionId === line.versionId);
    const versionText = parent ? `${materialLabel(parent.parentMaterialId, materials)} · ${parent.versionNo}` : line.versionId;
    description = `确认停用 BOM 行「${versionText} / 子件 ${materialLabel(line.childMaterialId, materials)}」？停用后该行从列表消失且不可恢复。`;
  }
  return (
    <StopConfirmDialog
      open={open}
      title={kind === 'version' ? '停用 BOM 版本' : '停用 BOM 行'}
      description={description}
      confirmLabel="确认停用"
      danger
      error={error}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

export function MRP07Bom({ permissions, readOnly: readOnlyProp, request }: MRP07BomProps = {}) {
  const readOnlyFromContext = useLicenseReadOnly();
  const readOnly = readOnlyProp ?? readOnlyFromContext;
  const requester: ApiRequester = request ?? client;
  const res = useResource<BomData>(() => requester.request(BOM_READ_PATH), []);
  const materialsRes = useResource<MaterialsData>(() => requester.request(BOM_MATERIALS_READ_PATH), []);
  const writable = canWrite(permissions, PERM_WRITE_MASTERDATA) && !readOnly;
  const materials = materialsRes.data?.items ?? [];
  const versions = res.data?.versions.items ?? [];

  const [versionEditor, setVersionEditor] = useState<{ mode: 'create' | 'edit'; row: BomVersionRow | null } | null>(null);
  const [versionValues, setVersionValues] = useState<BomVersionFormValues>(EMPTY_BOM_VERSION_FORM);
  const [versionFieldErrors, setVersionFieldErrors] = useState<Record<string, string>>({});
  const [versionError, setVersionError] = useState<ApiError | null>(null);
  const [versionSubmitting, setVersionSubmitting] = useState(false);

  const [lineEditor, setLineEditor] = useState<{ mode: 'create' | 'edit'; row: BomLineRow | null } | null>(null);
  const [lineValues, setLineValues] = useState<BomLineFormValues>(EMPTY_BOM_LINE_FORM);
  const [lineFieldErrors, setLineFieldErrors] = useState<Record<string, string>>({});
  const [lineError, setLineError] = useState<ApiError | null>(null);
  const [lineSubmitting, setLineSubmitting] = useState(false);

  const [stopTarget, setStopTarget] = useState<
    { kind: 'version'; row: BomVersionRow } | { kind: 'line'; row: BomLineRow } | null
  >(null);
  const [stopError, setStopError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const importCtl = useExcelImportController({
    kind: 'bom',
    request: requester,
    onImported: (result) => {
      const created = result as BomImportConfirmResult;
      res.reload();
      setNotice(`已导入 ${created.versionCount} 个 BOM 版本、${created.lineCount} 条 BOM 行，列表已刷新。`);
    },
  });

  function openVersionCreate() {
    setVersionValues(EMPTY_BOM_VERSION_FORM);
    setVersionFieldErrors({});
    setVersionError(null);
    setVersionEditor({ mode: 'create', row: null });
  }
  function openVersionEdit(row: BomVersionRow) {
    setVersionValues(bomVersionToFormValues(row));
    setVersionFieldErrors({});
    setVersionError(null);
    setVersionEditor({ mode: 'edit', row });
  }
  function closeVersionEditor() {
    if (versionSubmitting) return;
    setVersionEditor(null);
    setVersionFieldErrors({});
    setVersionError(null);
  }
  function changeVersionField(field: keyof BomVersionFormValues, value: string) {
    setVersionValues((v) => ({ ...v, [field]: value }));
    setVersionFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submitVersion() {
    if (!versionEditor) return;
    setVersionError(null);
    setVersionSubmitting(true);
    const editingId = versionEditor.mode === 'edit' && versionEditor.row ? versionEditor.row.versionId : null;
    const outcome = await submitBomVersion({
      request: requester,
      reload: res.reload,
      values: versionValues,
      editingId,
      editingRow: versionEditor.row,
      versions,
      materials,
    });
    setVersionSubmitting(false);
    if (!outcome.ok) {
      setVersionFieldErrors(outcome.fieldErrors);
      setVersionError(outcome.error);
      return;
    }
    setVersionFieldErrors({});
    setVersionEditor(null);
    setNotice(editingId === null ? 'BOM 版本已创建，列表已刷新。' : 'BOM 版本已保存，列表已刷新。');
  }

  function openLineCreate() {
    setLineValues({ ...EMPTY_BOM_LINE_FORM, versionId: versions[0]?.versionId ?? '' });
    setLineFieldErrors({});
    setLineError(null);
    setLineEditor({ mode: 'create', row: null });
  }
  function openLineEdit(row: BomLineRow) {
    setLineValues(bomLineToFormValues(row));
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
  function changeLineField(field: keyof BomLineFormValues, value: string | number | null) {
    setLineValues((v) => ({ ...v, [field]: value }));
    setLineFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submitLine() {
    if (!lineEditor) return;
    setLineError(null);
    setLineSubmitting(true);
    const editingId = lineEditor.mode === 'edit' && lineEditor.row ? lineEditor.row.lineId : null;
    const outcome = await submitBomLine({
      request: requester,
      reload: res.reload,
      values: lineValues,
      editingId,
      editingRow: lineEditor.row,
      versions,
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
    setNotice(editingId === null ? 'BOM 行已创建，列表已刷新。' : 'BOM 行已保存，列表已刷新。');
  }

  async function confirmStop() {
    if (!stopTarget) return;
    setStopError(null);
    const outcome =
      stopTarget.kind === 'version'
        ? await stopBomVersion(requester, stopTarget.row.versionId, res.reload)
        : await stopBomLine(requester, stopTarget.row.lineId, res.reload);
    if (!outcome.ok) {
      const error = outcomeToError(
        outcome,
        stopTarget.kind === 'version'
          ? bomVersionPath(stopTarget.row.versionId)
          : bomLinePath(stopTarget.row.lineId),
      );
      setStopError(error);
      throw error;
    }
    setNotice(stopTarget.kind === 'version' ? 'BOM 版本已停用。' : 'BOM 行已停用。');
    setStopTarget(null);
  }

  return (
    <>
      <MRP07BomView
        state={res}
        canWrite={writable}
        readOnly={readOnly}
        materials={materials}
        notice={notice}
        /* doc 50 · A-9：向上反查是只读能力，**只读态与无写权限时同样可用**（不挂在 writable 下） */
        loadWhereUsed={(materialId, asOfDate) =>
          requester.request<BomWhereUsed>(
            `${BOM_WHERE_USED_PATH}?materialId=${materialId}${asOfDate ? `&asOfDate=${asOfDate}` : ''}`,
          )
        }
        onOpenImport={importCtl.openDialog}
        onOpenVersionCreate={openVersionCreate}
        onOpenVersionEdit={openVersionEdit}
        onOpenVersionStop={(row) => {
          setStopError(null);
          setStopTarget({ kind: 'version', row });
        }}
        onOpenLineCreate={openLineCreate}
        onOpenLineEdit={openLineEdit}
        onOpenLineStop={(row) => {
          setStopError(null);
          setStopTarget({ kind: 'line', row });
        }}
      />
      <BomVersionFormDialog
        open={versionEditor !== null}
        mode={versionEditor?.mode ?? 'create'}
        values={versionValues}
        fieldErrors={versionFieldErrors}
        error={versionError}
        submitting={versionSubmitting}
        materials={materials}
        onChange={changeVersionField}
        onCancel={closeVersionEditor}
        onSubmit={() => {
          void submitVersion();
        }}
      />
      <BomLineFormDialog
        open={lineEditor !== null}
        mode={lineEditor?.mode ?? 'create'}
        values={lineValues}
        fieldErrors={lineFieldErrors}
        error={lineError}
        submitting={lineSubmitting}
        versions={versions}
        materials={materials}
        onChange={changeLineField}
        onCancel={closeLineEditor}
        onSubmit={() => {
          void submitLine();
        }}
      />
      <BomStopDialog
        open={stopTarget !== null}
        kind={stopTarget?.kind ?? 'version'}
        version={stopTarget?.kind === 'version' ? stopTarget.row : null}
        line={stopTarget?.kind === 'line' ? stopTarget.row : null}
        versions={versions}
        materials={materials}
        error={stopError}
        onCancel={() => {
          setStopTarget(null);
          setStopError(null);
        }}
        onConfirm={confirmStop}
      />
      <ExcelImportDialog
        open={importCtl.open}
        kind="bom"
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
