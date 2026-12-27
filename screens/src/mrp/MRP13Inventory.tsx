/**
 * MRP-13 · 库存快照（`04` §MRP-13-inventory，PRD 5.5.1 / 8.4.9；item 26 主数据维护面）。
 * 路由 `/supply/inventory`。快照落库后不可修改，重算只能引用快照；页面不出现二次估算的数值。
 *
 * Q1（产品定稿）：本页**只读** + 内嵌「录入现存批次」弹窗（`POST /api/v1/supply/batches`，
 * `supplyType='on-hand'` 预选；仅需物料 / 批次号 / 数量）。权限位 `write-supply`；无权限不渲染入口 + 页内说明。
 * e123 修正：补快照日期 / 快照号列；物料标识列显示「编码 · 名称」。
 * item 9 联调：`/api/v1/supply/inventory` 纯增量返回本组织最新快照头 `snapshotNo`/`snapshotDate`
 * （顶层 + 每条现存批次行，来源 `snapshot_header`；无快照时为 null）。
 * 本屏按行读取这两个字段展示真实快照号 / 快照日期；字段缺失或 null 时仍诚实显示「—」。
 *
 * doc 57 · O8b1：补上 PRD 5.5.1 的**录入 / 导入**两条路（此前只有服务端通道，界面只能读）：
 *  - 「录入库存快照」→ `POST /api/v1/supply/inventory-snapshots`（生成一份新快照）；
 *  - 「Excel 导入」→ item 10 的 inventory 剖面（模板下载 + 预览校验 + 确认写入，同一份落库用例）；
 *  - 新增「已生成的库存快照」表（≤6 列）：计划员要能看见**哪一份会被下一轮选中**；
 *  - 「落库后不可编辑」这句话由服务端 `notes` 直发，屏侧不写第二份（也不出现任何改删入口）。
 * 既有「录入现存批次」弹窗按 Q1 口径**原样保留**——那是 `supply_batch`（现存批次），与库存快照是两件事。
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
  EMPTY_INVENTORY_SNAPSHOT_FORM,
  EMPTY_ON_HAND_BATCH_FORM,
  MASTER_MATERIALS_PATH,
  PERM_WRITE_SUPPLY,
  SUPPLY_EDITION_NOTE,
  SUPPLY_INVENTORY_PATH,
  SUPPLY_INVENTORY_SNAPSHOTS_PATH,
  SUPPLY_TYPES,
  SUPPLY_TYPE_LABEL,
  canWrite,
  emptyInventorySnapshotRow,
  materialLabel,
  materialOptions,
  submitInventorySnapshot,
  submitOnHandBatch,
  type ApiRequester,
  type InventorySnapshotFormValues,
  type InventorySnapshotRowForm,
  type MaterialRow,
  type OnHandBatchFormValues,
  type SupplyBatchRow,
} from './masterDataModel';
import { CreateFormError } from './createForms';
import { FormDialog, PermissionHint } from './masterDataUi';
import { ExcelImportDialog, useExcelImportController, useLicenseReadOnly } from './excelImportUi';

const client = createApiClient();

export const INVENTORY_READ_PATH = `${SUPPLY_INVENTORY_PATH}?page=1&pageSize=200`;
export const INVENTORY_MATERIALS_READ_PATH = `${MASTER_MATERIALS_PATH}?page=1&pageSize=200`;
export const INVENTORY_SNAPSHOTS_READ_PATH = SUPPLY_INVENTORY_SNAPSHOTS_PATH;

/** 一份快照的清单行（服务端把行数 / 合计 / 来源标记一起算好，屏侧只念不算） */
interface InventorySnapshotRow {
  snapshotNo: string;
  snapshotDate: string | null;
  lineCount: number;
  totals: { onHand: number; inTransit: number; allocated: number };
  sourceKind: 'manual' | 'sample' | 'mixed';
  /** 服务端按「真实优先 → 日期倒序 → 同日按号倒序」算出的结论（doc 59 · 必须修 #2） */
  willBeUsedByNextRun?: boolean;
  sampleOnly?: boolean;
}
interface SnapshotsData {
  snapshots: InventorySnapshotRow[];
  notes?: string[];
}
const SNAPSHOT_SOURCE_LABEL: Readonly<Record<InventorySnapshotRow['sourceKind'], string>> = {
  manual: '人工录入 / 导入',
  sample: '示例数据',
  mixed: '示例与人工混合',
};

interface OnHandBatchRow extends SupplyBatchRow {
  /** 可选：后端接口补上快照头字段后直接展示；当前缺失时显示「—」 */
  snapshotNo?: string | null;
  snapshotDate?: string | null;
}

/** 采购在途行：来自**供应批次**（doc 59 · 裁决① 同源），不再是只读历史台账的行 */
interface InTransitBatchRow {
  batchId: string;
  batchNo: string;
  materialId: string;
  qty: number;
  expectedDate: string | null;
  sourceDocNo: string | null;
  isSample?: boolean;
}
interface InvData {
  onHandBatches: { items: OnHandBatchRow[]; total: number };
  inTransit: { items: InTransitBatchRow[]; total: number };
  /** 权威合计（与列表同源，屏侧不再自己加一遍） */
  inTransitTotal?: number;
  /** 只读历史台账：明确标注不作权威数，与批次合计不一致时给出差异说明 */
  inTransitLedger?: {
    rows: number;
    totalQty: number;
    authoritative: boolean;
    consistent: boolean;
    note: string;
    warning?: string;
  };
}
interface MaterialsData {
  items: MaterialRow[];
}

export interface MRP13InventoryProps {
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

interface InventoryViewProps {
  readonly state: ResourceState<InvData>;
  readonly canWrite: boolean;
  readonly readOnly?: boolean;
  readonly materials: readonly MaterialRow[];
  readonly timeZone?: string;
  readonly notice: string | null;
  readonly onOpenCreate: () => void;
  /** doc 57 · O8b1：快照清单 + 两条入口 + 服务端直发的边界句 */
  readonly snapshots: ResourceState<SnapshotsData>;
  readonly onOpenCapture: () => void;
  readonly onOpenImport: () => void;
  /** 批8（doc 98）：personal 直链兜底口径提示；空 = 不渲染（企业版 / 档位未知） */
  readonly editionNote?: string | null;
}

export function MRP13InventoryView({
  state,
  canWrite: writable,
  readOnly = false,
  materials,
  timeZone,
  notice,
  onOpenCreate,
  snapshots,
  onOpenCapture,
  onOpenImport,
  editionNote = null,
}: InventoryViewProps) {
  const onHandColumns: DataColumn[] = [
    { key: 'snapshotNo', label: '快照号', type: 'text' },
    { key: 'snapshotDate', label: '快照日期', type: 'text' },
    { key: 'batchNo', label: '批次号', type: 'title' },
    { key: 'material', label: '物料标识', type: 'text' },
    { key: 'qty', label: '即时库存', type: 'number' },
  ];
  const snapshotColumns: DataColumn[] = [
    { key: 'snapshotNo', label: '快照号', type: 'title' },
    { key: 'snapshotDate', label: '快照日期', type: 'text' },
    { key: 'lineCount', label: '库存行数', type: 'number' },
    { key: 'onHand', label: '即时库存合计', type: 'number' },
    { key: 'allocated', label: '已分配合计', type: 'number' },
    { key: 'source', label: '数据来源', type: 'text' },
  ];
  // 同源后按批次级呈现（6 列封顶：批次号 / 物料 / 在途数量 / 预计到货日 / 来源单号 / 数据来源）
  const transitColumns: DataColumn[] = [
    { key: 'batchNo', label: '批次号', type: 'title' },
    { key: 'material', label: '物料标识', type: 'text' },
    { key: 'qty', label: '在途数量', type: 'number' },
    { key: 'expectedDate', label: '预计到货日', type: 'text' },
    { key: 'sourceDocNo', label: '来源单号', type: 'text' },
    { key: 'source', label: '数据来源', type: 'text' },
  ];
  return (
    <div className="mrp-page">
      <PageHeader title="库存快照" subtitle="快照落库后不可修改，重算只能引用快照；数值不做二次估算。" />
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
          title="库存快照（生成后不可编辑）"
          description={
            writable
              ? '一次录入或导入 = 生成一份新快照；重算只引用快照，要改库存就再生成一份。'
              : '只读展示：当前没有录入权限或处于只读状态，仍可查看全部已生成快照。'
          }
          action={
            writable ? (
              <>
                {/* 本屏唯一 primary 留给 Q1 定稿的主任务（录入现存批次）；快照两条入口作次级动作并列 */}
                <Button variant="secondary" onClick={onOpenCapture}>
                  录入库存快照
                </Button>
                <Button variant="secondary" onClick={onOpenImport}>
                  Excel 导入
                </Button>
              </>
            ) : null
          }
        />
        <CardContent>
          <DataState
            state={snapshots}
            hasData={(d) => d.snapshots.length > 0}
            emptyTitle="暂无库存快照"
            emptyText="还没有带库存行的快照；下一轮运算的即时库存会按 0 计。"
          >
            {(data) => (
              <>
                <DataTable
                  title="已生成的快照（按快照日倒序，最新一份供下一轮运算取数）"
                  editable={false}
                  columns={snapshotColumns}
                  rows={data.snapshots.map((s): DataRow => ({
                    id: s.snapshotNo,
                    // 「下一轮取数」直接标在号后面：用户最关心的是「我录的这份到底会不会被用上」
                    snapshotNo: s.willBeUsedByNextRun ? `${s.snapshotNo} · 下一轮取数` : s.snapshotNo,
                    snapshotDate: s.snapshotDate === null ? '—' : formatOrgBusinessDate(s.snapshotDate, timeZone),
                    lineCount: s.lineCount,
                    onHand: s.totals.onHand,
                    allocated: s.totals.allocated,
                    source: SNAPSHOT_SOURCE_LABEL[s.sourceKind] ?? '—',
                  }))}
                />
                {(data.notes ?? []).map((note) => (
                  <p key={note} className="mrp-readonly-hint">
                    {note}
                  </p>
                ))}
              </>
            )}
          </DataState>
        </CardContent>
      </Card>
      <Card>
        <CardHeader
          title="即时库存（现存批次）"
          description={
            writable
              ? '只读展示；可录入现存批次（供应类型固定为「现存」，仅需物料、批次号与数量）。'
              : '只读展示；当前没有录入权限或处于只读状态。'
          }
          action={
            writable ? (
              <Button variant="primary" onClick={onOpenCreate}>
                录入现存批次
              </Button>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.onHandBatches.items.length > 0} emptyTitle="暂无库存快照" emptyText="当前没有库存快照数据。">
            {(data) => (
              <DataTable
                title="即时库存"
                editable={false}
                columns={onHandColumns}
                rows={data.onHandBatches.items.map((b): DataRow => ({
                  id: b.batchId,
                  snapshotNo: b.snapshotNo ? '最近快照' : '—',
                  snapshotDate: b.snapshotDate ? formatOrgBusinessDate(b.snapshotDate, timeZone) : '—',
                  batchNo: b.batchNo,
                  material: materialLabel(b.materialId, materials),
                  qty: b.qty,
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
      <Card>
        <CardHeader
          title="采购在途（取供应批次）"
          description="权威数取供应批次里的采购在途（可在供应批次页录入 / 导入）；在途台账只有示例数据、不可维护，故不作本卡数据源。"
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.inTransit.items.length > 0} emptyTitle="暂无在途" emptyText="当前没有采购在途批次。">
            {(data) => (
              <>
                <DataTable
                  title="采购在途"
                  editable={false}
                  columns={transitColumns}
                  rows={data.inTransit.items.map((row): DataRow => ({
                    id: row.batchId,
                    batchNo: row.batchNo,
                    material: materialLabel(row.materialId, materials),
                    qty: row.qty,
                    expectedDate: row.expectedDate === null ? '—' : formatOrgBusinessDate(row.expectedDate, timeZone),
                    sourceDocNo: row.sourceDocNo === null || row.sourceDocNo === '' ? '—' : row.sourceDocNo,
                    source: row.isSample ? '示例数据' : '人工录入 / 导入',
                  }))}
                />
                <p className="mrp-readonly-hint">
                  在途合计{' '}
                  <strong>{data.inTransitTotal ?? data.inTransit.items.reduce((sum, row) => sum + row.qty, 0)}</strong>
                  （与上表同源）。
                </p>
                {data.inTransitLedger ? (
                  <p className="mrp-readonly-hint" role="note">
                    {data.inTransitLedger.note}
                    {data.inTransitLedger.consistent ? '' : ` ${data.inTransitLedger.warning ?? ''}`}
                  </p>
                ) : null}
              </>
            )}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}

export interface OnHandBatchFormDialogProps {
  readonly open: boolean;
  readonly values: OnHandBatchFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly materials: readonly MaterialRow[];
  readonly onChange: (field: keyof OnHandBatchFormValues, value: string | number | null) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

/** MRP-13 录入现存批次弹窗：供应类型固定预选 on-hand；仅物料 / 批次号 / 数量可填 */
export function OnHandBatchFormDialog({
  open,
  values,
  fieldErrors,
  error,
  submitting,
  materials,
  onChange,
  onCancel,
  onSubmit,
}: OnHandBatchFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title="录入现存批次"
      description="供应类型固定为「现存」，只需填写物料、批次号与数量。"
      submitLabel="保存现存批次"
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      <Select
        label="供应类型（固定为现存）"
        options={SUPPLY_TYPES.map((value) => ({ value, label: SUPPLY_TYPE_LABEL[value] ?? value }))}
        value="on-hand"
        disabled
        onChange={() => undefined}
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
        label="批次号（必填，组织内唯一，≤64）"
        value={values.batchNo}
        maxLength={64}
        error={fieldErrors.batchNo}
        aria-invalid={fieldErrors.batchNo ? true : undefined}
        onChange={(event) => onChange('batchNo', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <NumberInput
        label="数量（必填，大于 0）"
        value={values.qty}
        min={0}
        step={1}
        error={fieldErrors.qty}
        onValueChange={(value) => onChange('qty', value)}
      />
    </FormDialog>
  );
}

export interface InventorySnapshotFormDialogProps {
  readonly open: boolean;
  readonly values: InventorySnapshotFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly materials: readonly MaterialRow[];
  /** 边界句由服务端随快照清单下发；缺省时不自己编一句「可编辑」 */
  readonly notes?: readonly string[];
  readonly onDateChange: (value: string) => void;
  readonly onRowChange: (index: number, field: keyof Omit<InventorySnapshotRowForm, 'materialId'> | 'materialId', value: string | number | null) => void;
  readonly onAddRow: () => void;
  readonly onRemoveRow: (index: number) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

/**
 * MRP-13 录入库存快照弹窗：一行一颗料（物料 + 即时库存 + 在途 + 已分配），可加行 / 删行。
 * 提交 = **生成一份新快照**（不是改既有快照）：弹窗里没有任何「保存修改」形态的文案，
 * 数量留空与填 0 的区分由模型层把 null 原样带下去（PRD 5.5.1）。
 */
export function InventorySnapshotFormDialog({
  open,
  values,
  fieldErrors,
  error,
  submitting,
  materials,
  notes = [],
  onDateChange,
  onRowChange,
  onAddRow,
  onRemoveRow,
  onCancel,
  onSubmit,
}: InventorySnapshotFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title="录入库存快照"
      description="一次录入生成一份新快照；落库后不可修改，改库存的办法是再录入一份。"
      submitLabel="生成快照"
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      <CreateFormError error={error} />
      <TextField
        label="快照日期（YYYY-MM-DD，留空 = 按组织时区当日）"
        value={values.snapshotDate}
        maxLength={10}
        error={fieldErrors.snapshotDate}
        aria-invalid={fieldErrors.snapshotDate ? true : undefined}
        onChange={(event) => onDateChange(event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      {values.rows.map((row, index) => (
        <div key={index} style={{ display: 'grid', gap: 6, padding: '8px 0', borderTop: '1px solid var(--ui-crd-line)' }}>
          <div className="mrp-readonly-hint">{`第 ${String(index + 1)} 行`}</div>
          <Select
            label="物料（必填，须在档案内）"
            options={materialOptions(materials)}
            value={row.materialId}
            placeholder="选择物料"
            error={fieldErrors[`row${index}.materialId`]}
            onChange={(value) => onRowChange(index, 'materialId', value)}
          />
          <NumberInput
            label="即时库存（必填，可为 0，不可为负）"
            value={row.onHand}
            min={0}
            step={1}
            error={fieldErrors[`row${index}.onHand`]}
            onValueChange={(value) => onRowChange(index, 'onHand', value)}
          />
          <NumberInput
            label="在途数量（可不填，不填按 0；不可为负）"
            value={row.inTransit}
            min={0}
            step={1}
            error={fieldErrors[`row${index}.inTransit`]}
            onValueChange={(value) => onRowChange(index, 'inTransit', value)}
          />
          <NumberInput
            label="已分配数量（可不填，不填按 0；不可为负）"
            value={row.allocated}
            min={0}
            step={1}
            error={fieldErrors[`row${index}.allocated`]}
            onValueChange={(value) => onRowChange(index, 'allocated', value)}
          />
          {values.rows.length > 1 ? (
            <Button variant="secondary" onClick={() => onRemoveRow(index)} disabled={submitting}>
              移除这一行
            </Button>
          ) : null}
        </div>
      ))}
      <Button variant="secondary" onClick={onAddRow} disabled={submitting}>
        添加一行
      </Button>
      {notes.map((note) => (
        <p key={note} className="mrp-readonly-hint">
          {note}
        </p>
      ))}
    </FormDialog>
  );
}

export function MRP13Inventory({
  permissions,
  readOnly: readOnlyProp,
  request,
  timeZone,
  edition,
}: MRP13InventoryProps = {}) {
  const readOnlyFromContext = useLicenseReadOnly();
  const readOnly = readOnlyProp ?? readOnlyFromContext;
  const requester: ApiRequester = request ?? client;
  const res = useResource<InvData>(() => requester.request(INVENTORY_READ_PATH), []);
  const materialsRes = useResource<MaterialsData>(() => requester.request(INVENTORY_MATERIALS_READ_PATH), []);
  const snapshotsRes = useResource<SnapshotsData>(() => requester.request(INVENTORY_SNAPSHOTS_READ_PATH), []);
  const sessionTimeZone = useOrgTimeZone();
  const tz = timeZone ?? sessionTimeZone;
  const writable = canWrite(permissions, PERM_WRITE_SUPPLY) && !readOnly;
  const materials = materialsRes.data?.items ?? [];
  const onHandBatches = res.data?.onHandBatches.items ?? [];

  const [editorOpen, setEditorOpen] = useState(false);
  const [values, setValues] = useState<OnHandBatchFormValues>(EMPTY_ON_HAND_BATCH_FORM);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<ApiError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const [captureOpen, setCaptureOpen] = useState(false);
  const [captureValues, setCaptureValues] = useState<InventorySnapshotFormValues>(EMPTY_INVENTORY_SNAPSHOT_FORM);
  const [captureFieldErrors, setCaptureFieldErrors] = useState<Record<string, string>>({});
  const [captureError, setCaptureError] = useState<ApiError | null>(null);
  const [capturing, setCapturing] = useState(false);

  /** item 10 的库存快照剖面：模板下载 + 预览校验 + 确认写入，全部复用导入弹窗那一条管线 */
  const importCtl = useExcelImportController({
    kind: 'inventory',
    request: requester,
    onImported: (result) => {
      snapshotsRes.reload();
      res.reload();
      const snapshotNo = (result as { snapshotNo?: string }).snapshotNo ?? '';
      setNotice(`库存快照已生成${snapshotNo === '' ? '' : `（${snapshotNo}）`}，落库后不可修改。`);
    },
  });

  function openCreate() {
    setValues(EMPTY_ON_HAND_BATCH_FORM);
    setFieldErrors({});
    setSubmitError(null);
    setEditorOpen(true);
  }
  function closeEditor() {
    if (submitting) return;
    setEditorOpen(false);
    setFieldErrors({});
    setSubmitError(null);
  }
  function changeField(field: keyof OnHandBatchFormValues, value: string | number | null) {
    setValues((v) => ({ ...v, [field]: value }));
    setFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  function openCapture() {
    setCaptureValues({ snapshotDate: '', rows: [emptyInventorySnapshotRow()] });
    setCaptureFieldErrors({});
    setCaptureError(null);
    setCaptureOpen(true);
  }
  function closeCapture() {
    if (capturing) return;
    setCaptureOpen(false);
    setCaptureFieldErrors({});
    setCaptureError(null);
  }
  function changeCaptureDate(value: string) {
    setCaptureValues((current) => ({ ...current, snapshotDate: value }));
    setCaptureFieldErrors((errors) => ({ ...errors, snapshotDate: '' }));
  }
  function changeCaptureRow(
    index: number,
    field: keyof Omit<InventorySnapshotRowForm, 'materialId'> | 'materialId',
    value: string | number | null,
  ) {
    setCaptureValues((current) => ({
      ...current,
      rows: current.rows.map((row, i) => (i === index ? { ...row, [field]: value } : row)),
    }));
    setCaptureFieldErrors((errors) => ({ ...errors, [`row${index}.${field}`]: '' }));
  }
  function addCaptureRow() {
    setCaptureValues((current) => ({ ...current, rows: [...current.rows, emptyInventorySnapshotRow()] }));
  }
  function removeCaptureRow(index: number) {
    setCaptureValues((current) => ({ ...current, rows: current.rows.filter((_row, i) => i !== index) }));
  }
  async function submitCapture() {
    setCaptureError(null);
    setCapturing(true);
    const outcome = await submitInventorySnapshot({
      request: requester,
      reload: () => {
        snapshotsRes.reload();
        res.reload();
      },
      values: captureValues,
      materials,
    });
    setCapturing(false);
    if (!outcome.ok) {
      setCaptureFieldErrors(outcome.fieldErrors);
      setCaptureError(outcome.error);
      return;
    }
    setCaptureFieldErrors({});
    setCaptureOpen(false);
    const captured = outcome.captured;
    const snapshotNo = captured?.snapshotNo ?? '';
    const used = captured?.willBeUsedByNextRun === true;
    setNotice(
      `库存快照已生成${snapshotNo === '' ? '' : `（${snapshotNo}）`}，落库后不可修改；` +
        (used
          ? '下一轮运算按这一份取库存数。'
          : '但下一轮不会取这一份——本组织另有更优先的库存快照（真实数据优先，同类按快照日倒序）。') +
        (captured?.warning ? ` ${captured.warning}` : ''),
    );
  }

  async function submit() {
    setSubmitError(null);
    setSubmitting(true);
    const outcome = await submitOnHandBatch({
      request: requester,
      reload: res.reload,
      values,
      materials,
      onHandBatches,
    });
    setSubmitting(false);
    if (!outcome.ok) {
      setFieldErrors(outcome.fieldErrors);
      setSubmitError(outcome.error);
      return;
    }
    setFieldErrors({});
    setEditorOpen(false);
    setNotice('现存批次已录入，库存列表已刷新。');
  }

  return (
    <>
      <MRP13InventoryView
        state={res}
        canWrite={writable}
        readOnly={readOnly}
        materials={materials}
        timeZone={tz ?? undefined}
        notice={notice}
        onOpenCreate={openCreate}
        snapshots={snapshotsRes}
        onOpenCapture={openCapture}
        onOpenImport={importCtl.openDialog}
        editionNote={edition === 'personal' ? SUPPLY_EDITION_NOTE : null}
      />
      <InventorySnapshotFormDialog
        open={captureOpen}
        values={captureValues}
        fieldErrors={captureFieldErrors}
        error={captureError}
        submitting={capturing}
        materials={materials}
        notes={snapshotsRes.data?.notes ?? []}
        onDateChange={changeCaptureDate}
        onRowChange={changeCaptureRow}
        onAddRow={addCaptureRow}
        onRemoveRow={removeCaptureRow}
        onCancel={closeCapture}
        onSubmit={() => {
          void submitCapture();
        }}
      />
      <ExcelImportDialog
        open={importCtl.open}
        kind="inventory"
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
      <OnHandBatchFormDialog
        open={editorOpen}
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
    </>
  );
}
