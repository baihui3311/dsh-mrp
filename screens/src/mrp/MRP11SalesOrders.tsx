/**
 * MRP-11 · 销售订单（`04` §MRP-11-sales-order，PRD 5.4.2 / 8.4.7；item 26 主数据维护面）。
 * 路由 `/demand/orders`。只有「已审核」参与运算；同一订单行可被多个预测周桶冲销。
 *
 * 写入口：`POST/PUT/DELETE /api/v1/demand/orders/lines[/{lineId}]`（DELETE = voided=1，
 * 从列表消失不可恢复）。权限位 `write-demand`。
 * e123 修正：物料标识列显示「编码 · 名称」；补「剩余量」列。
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
import {
  DEMAND_ORDERS_PATH,
  EMPTY_ORDER_LINE_FORM,
  MASTER_MATERIALS_PATH,
  MASTER_PARTNERS_PATH,
  ORDER_STATUSES,
  ORDER_STATUS_LABEL,
  PERM_WRITE_DEMAND,
  canWrite,
  materialLabel,
  materialOptions,
  orderLinePath,
  outcomeToError,
  approveOrderLine,
  closeOrderLine,
  downloadCsv,
  stopOrderLine,
  submitOrderLine,
  type ApiRequester,
  type CustomerRow,
  type MaterialRow,
  type OrderLineFormValues,
  type OrderLineRow,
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

export const ORDERS_READ_PATH = `${DEMAND_ORDERS_PATH}?page=1&pageSize=200`;
export const ORDERS_MATERIALS_READ_PATH = `${MASTER_MATERIALS_PATH}?page=1&pageSize=200`;
export const ORDERS_PARTNERS_READ_PATH = `${MASTER_PARTNERS_PATH}?page=1&pageSize=200`;

interface OrderData {
  items: OrderLineRow[];
  total: number;
}
interface MaterialsData {
  items: MaterialRow[];
}
interface PartnersData {
  customers: { items: CustomerRow[] };
}

export interface MRP11SalesOrdersProps {
  readonly permissions?: readonly string[];
  readonly readOnly?: boolean;
  readonly request?: ApiRequester;
  /** 路由导航（SPA）；缺省退化为整页跳转（SSR / 无 Router 上下文的宿主用） */
  readonly onNavigate?: (to: string) => void;
  /** 批35 · 任务 3：组织全名（容器透传给视图的可聚焦徽标） */
  readonly orgName?: string | null;
}

interface OrdersViewProps {
  readonly state: ResourceState<OrderData>;
  readonly canWrite: boolean;
  readonly readOnly?: boolean;
  readonly materials: readonly MaterialRow[];
  readonly notice: string | null;
  readonly onNavigate: (to: string) => void;
  readonly onOpenCreate: () => void;
  readonly onOpenEdit: (row: OrderLineRow) => void;
  readonly onOpenStop: (row: OrderLineRow) => void;
  /** doc 88 · UX 快赢批：CSV 导出（当前过滤结果） */
  readonly onExportCsv?: () => void;
  /** 批34 · 任务 4③：组织全名（容器注入；缺省显示「当前组织」）——可聚焦查看全名 */
  readonly orgName?: string | null;
  /** doc 88 · UX 快赢批：批量关闭（仅已审核行，宿主端逐行 :close + 审计）——确认弹窗由容器负责 */
  readonly onBulkClose?: (rows: readonly OrderLineRow[]) => void;
  /** doc 88 · UX 快赢批：批量审核（仅草稿行，PUT status=approved）——确认弹窗由容器负责 */
  readonly onBulkApprove?: (rows: readonly OrderLineRow[]) => void;
  readonly selected?: readonly OrderLineRow[];
  readonly onSelectedChange?: (rows: OrderLineRow[]) => void;
}

export function MRP11SalesOrdersView({
  state,
  canWrite: writable,
  orgName = null,
  readOnly = false,
  materials,
  notice,
  onOpenCreate,
  onOpenEdit,
  onOpenStop,
  onExportCsv,
  onBulkClose,
  onBulkApprove,
  selected = [],
  onSelectedChange,
}: OrdersViewProps) {
  const columns: DataColumn[] = [
    { key: 'orderNo', label: '订单号', type: 'title' },
    { key: 'lineNo', label: '行号', type: 'number' },
    { key: 'material', label: '物料标识', type: 'text' },
    { key: 'qty', label: '订单数量', type: 'number' },
    { key: 'remainingQty', label: '剩余量', type: 'number' },
    { key: 'deliveryDate', label: '交付日期', type: 'text' },
    { key: 'status', label: '订单状态', type: 'tag' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  return (
    <div className="mrp-page">
      <PageHeader title="销售订单" />
      <p className="text-muted" style={{ margin: '0 0 8px', fontSize: 'var(--aui-fs-sm, 13px)', color: 'var(--aui-text-muted)' }}>
        组织：
        <span tabIndex={0} title={orgName ?? '当前组织'} style={{ cursor: 'default', textDecoration: 'underline dotted' }}>
          {orgName ?? '当前组织'}
        </span>
      </p>
      <Card>
        <CardHeader
          title="订单行"
          description="物料标识按「编码 · 名称」显示；停用订单行从列表消失且不可恢复。"
          action={
            writable ? (
              <Button variant="primary" onClick={onOpenCreate}>
                新增订单行
              </Button>
            ) : null
          }
        />
        {writable && onExportCsv !== undefined ? (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}>
            <Button variant="secondary" onClick={() => onExportCsv()}>导出 CSV</Button>
            {onBulkClose !== undefined && selected.length > 0 ? (
              <Button variant="secondary" onClick={() => onBulkClose(selected)}>批量关闭（{String(selected.length)} 行已审核）</Button>
            ) : null}
            {onBulkApprove !== undefined && selected.length > 0 ? (
              <Button variant="secondary" onClick={() => onBulkApprove(selected)}>批量审核（{String(selected.length)} 行草稿）</Button>
            ) : null}
          </div>
        ) : null}
        <CardContent>
          {notice ? (
            <Badge tone="success" role="status">
              {notice}
            </Badge>
          ) : null}
          {!writable ? <PermissionHint permission={PERM_WRITE_DEMAND} readOnly={readOnly} /> : null}
          <DataState state={state} hasData={(d) => d.items.length > 0} emptyTitle="暂无销售订单" emptyText="当前组织没有销售订单行。">
            {(data) => (
              <DataTable
                title=""
                // 批34 · 任务 4①：单表题——卡题「订单行」已是唯一标题；内层题留空（title 必填但空串不渲染表头）
                editable={false}
                tagTones={{ 草稿: 'gray', 已审核: 'green', 已关闭: 'amber' }}
                columns={columns}
                rows={data.items.map((o): DataRow => ({
                  id: o.lineId,
                  orderNo: o.orderNo,
                  lineNo: o.lineNo,
                  material: materialLabel(o.materialId, materials),
                  qty: o.qty,
                  remainingQty: o.remainingQty,
                  deliveryDate: o.deliveryDate,
                  status: ORDER_STATUS_LABEL[o.status] ?? o.status,
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenEdit(o) },
                        {
                          key: 'pick',
                          label: selected.some((r) => r.lineId === o.lineId) ? '移出批量' : '选入批量',
                          onClick: () => {
                            const picked = selected.some((r) => r.lineId === o.lineId)
                              ? selected.filter((r) => r.lineId !== o.lineId)
                              : [...selected, o];
                            onSelectedChange?.(picked);
                          },
                        },
                        { key: 'stop', label: '停用', onClick: () => onOpenStop(o) },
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

export interface OrderLineFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: OrderLineFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly materials: readonly MaterialRow[];
  readonly customers: readonly CustomerRow[];
  readonly editingRow: OrderLineRow | null;
  readonly onChange: (field: keyof OrderLineFormValues, value: string | number | null) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function OrderLineFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  materials,
  customers,
  editingRow,
  onChange,
  onCancel,
  onSubmit,
}: OrderLineFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增销售订单行' : '编辑销售订单行'}
      submitLabel={mode === 'create' ? '创建订单行' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      {editingRow && editingRow.offsetQty > 0 ? (
        <WarningStrip>
          该订单行已被冲销 {editingRow.offsetQty}，不能改量；可调整其他字段或作废后重新录入。
        </WarningStrip>
      ) : null}
      <TextField
        label="订单号（必填，≤64）"
        value={values.orderNo}
        maxLength={64}
        error={fieldErrors.orderNo}
        aria-invalid={fieldErrors.orderNo ? true : undefined}
        onChange={(event) => onChange('orderNo', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <NumberInput
        label="行号（必填，整数 ≥1）"
        value={values.lineNo}
        min={1}
        step={1}
        error={fieldErrors.lineNo}
        onValueChange={(value) => onChange('lineNo', value)}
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
        label="客户（必填）"
        options={customers.map((c) => ({ value: c.customerId, label: `${c.code} · ${c.name}（优先级 ${c.priority}）` }))}
        value={values.customerId}
        placeholder="选择客户"
        error={fieldErrors.customerId}
        onChange={(value) => onChange('customerId', value)}
      />
      <NumberInput
        label="订单数量（必填，大于 0）"
        value={values.qty}
        min={0}
        step={1}
        error={fieldErrors.qty}
        onValueChange={(value) => onChange('qty', value)}
      />
      <TextField
        label="交付日期（YYYY-MM-DD，必填）"
        placeholder="2026-12-31"
        value={values.deliveryDate}
        error={fieldErrors.deliveryDate}
        aria-invalid={fieldErrors.deliveryDate ? true : undefined}
        onChange={(event) => onChange('deliveryDate', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <Select
        label="订单状态（必填）"
        options={ORDER_STATUSES.map((value) => ({ value, label: ORDER_STATUS_LABEL[value] ?? value }))}
        value={values.status}
        error={fieldErrors.status}
        onChange={(value) => onChange('status', value)}
      />
    </FormDialog>
  );
}

export function MRP11SalesOrders({ permissions, readOnly: readOnlyProp, request, onNavigate, orgName = null }: MRP11SalesOrdersProps = {}) {
  const readOnlyFromContext = useLicenseReadOnly();
  const readOnly = readOnlyProp ?? readOnlyFromContext;
  const requester: ApiRequester = request ?? client;
  const res = useResource<OrderData>(() => requester.request(ORDERS_READ_PATH), []);
  const materialsRes = useResource<MaterialsData>(() => requester.request(ORDERS_MATERIALS_READ_PATH), []);
  const partnersRes = useResource<PartnersData>(() => requester.request(ORDERS_PARTNERS_READ_PATH), []);
  const writable = canWrite(permissions, PERM_WRITE_DEMAND) && !readOnly;
  const materials = materialsRes.data?.items ?? [];
  const customers = partnersRes.data?.customers.items ?? [];

  const [editor, setEditor] = useState<{ mode: 'create' | 'edit'; row: OrderLineRow | null } | null>(null);
  // doc 88 · UX 快赢批：多选与批量确认（关闭/审核均为写操作，统一 AlertDialog 二次确认）
  const [selected, setSelected] = useState<OrderLineRow[]>([]);
  const [bulkTarget, setBulkTarget] = useState<{ kind: 'close' | 'approve'; rows: OrderLineRow[] } | null>(null);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [values, setValues] = useState<OrderLineFormValues>(EMPTY_ORDER_LINE_FORM);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<ApiError | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [stopTarget, setStopTarget] = useState<OrderLineRow | null>(null);
  const [stopError, setStopError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const navigate = (to: string): void => {
    if (onNavigate !== undefined) onNavigate(to);
    else window.location.assign(to);
  };

  function openCreate() {
    // doc 78 · UX 裁决④：新增走独立路由全页表单 `/demand/orders/new`（弹窗退役）。
    // 批30 · B-05：走内部 navigate（onNavigate 缺省回退 window 跳转）——可选链直调在
    // 宿主未传回调时静默无效（交接单第 8 项缺口）。
    navigate('/demand/orders/new');
  }
  function openEdit(row: OrderLineRow) {
    // doc 78：编辑跳全页路由（approved 行在全页页内拦截 + 一键反审核，doc 77）
    navigate(`/demand/orders/new?lineId=${encodeURIComponent(row.lineId)}`);
  }
  function closeEditor() {
    if (submitting) return;
    setEditor(null);
    setFieldErrors({});
    setSubmitError(null);
  }
  function changeField(field: keyof OrderLineFormValues, value: string | number | null) {
    setValues((v) => ({ ...v, [field]: value }));
    setFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submit() {
    if (!editor) return;
    setSubmitError(null);
    setSubmitting(true);
    const editingId = editor.mode === 'edit' && editor.row ? editor.row.lineId : null;
    const outcome = await submitOrderLine({
      request: requester,
      reload: res.reload,
      values,
      editingId,
      editingRow: editor.row,
      materials,
      customers,
    });
    setSubmitting(false);
    if (!outcome.ok) {
      setFieldErrors(outcome.fieldErrors);
      setSubmitError(outcome.error);
      return;
    }
    setFieldErrors({});
    setEditor(null);
    setNotice(editingId === null ? '销售订单行已创建，列表已刷新。' : '销售订单行已保存，列表已刷新。');
  }
  async function confirmStop() {
    if (!stopTarget) return;
    setStopError(null);
    const outcome = await stopOrderLine(requester, stopTarget.lineId, res.reload);
    if (!outcome.ok) {
      const error = outcomeToError(outcome, orderLinePath(stopTarget.lineId));
      setStopError(error);
      throw error;
    }
    setNotice('销售订单行已停用。');
    setStopTarget(null);
  }

  async function runBulk(kind: 'close' | 'approve', rows: OrderLineRow[]): Promise<void> {
    setBulkError(null);
    let done = 0;
    const failures: string[] = [];
    for (const row of rows) {
      try {
        if (kind === 'close') await closeOrderLine(requester, row.lineId, res.reload);
        else await approveOrderLine(requester, row.lineId, res.reload);
        done += 1;
      } catch (error) {
        failures.push(`${row.orderNo} 第 ${String(row.lineNo)} 行：${error instanceof Error ? error.message : '失败'}`);
      }
    }
    setBulkTarget(null);
    setSelected([]);
    if (failures.length > 0) {
      const message = `批量完成 ${String(done)} 行、失败 ${String(failures.length)} 行：${failures.slice(0, 3).join('；')}${failures.length > 3 ? '…' : ''}`;
      setBulkError(message);
      return;
    }
    setNotice(`批量${kind === 'close' ? '关闭' : '审核'}完成：${String(done)} 行。`);
  }

  function exportCsv(): void {
    const items = res.data?.items ?? [];
    const rows = items.map((o) => [
      o.orderNo, String(o.lineNo), materialLabel(o.materialId, materials), o.qty, o.remainingQty, o.deliveryDate,
      ORDER_STATUS_LABEL[o.status] ?? o.status,
    ]);
    downloadCsv('销售订单.csv', [['订单号', '行号', '物料', '订单数量', '剩余量', '请求交付日期', '状态'], ...rows]);
  }

  return (
    <>
      <MRP11SalesOrdersView
        orgName={orgName}
        state={res}
        canWrite={writable}
        readOnly={readOnly}
        materials={materials}
        notice={notice}
        onNavigate={(to) => navigate(to)}
        onOpenCreate={openCreate}
        onOpenEdit={openEdit}
        onExportCsv={() => exportCsv()}
        onBulkClose={(rows) => setBulkTarget({ kind: 'close', rows: [...rows] })}
        onBulkApprove={(rows) => setBulkTarget({ kind: 'approve', rows: [...rows] })}
        selected={selected}
        onSelectedChange={setSelected}
        onOpenStop={(row) => {
          setStopError(null);
          setStopTarget(row);
        }}
      />
      <OrderLineFormDialog
        open={editor !== null}
        mode={editor?.mode ?? 'create'}
        values={values}
        fieldErrors={fieldErrors}
        error={submitError}
        submitting={submitting}
        materials={materials}
        customers={customers}
        editingRow={editor?.row ?? null}
        onChange={changeField}
        onCancel={closeEditor}
        onSubmit={() => {
          void submit();
        }}
      />
      <StopConfirmDialog
        open={stopTarget !== null}
        title="停用销售订单行"
        description={`确认停用订单行「${stopTarget ? `${stopTarget.orderNo} 第 ${stopTarget.lineNo} 行` : ''}」？停用后该订单行从列表消失且不可恢复；已生成的冲销记录保留。`}
        confirmLabel="确认停用"
        danger
        error={stopError}
        onCancel={() => {
          setStopTarget(null);
          setStopError(null);
        }}
        onConfirm={confirmStop}
      />
        {bulkTarget !== null ? (
          <StopConfirmDialog
            open
            title={bulkTarget.kind === 'close' ? '批量关闭已审核订单行' : '批量审核草稿订单行'}
            description={`确认${bulkTarget.kind === 'close' ? '关闭' : '审核'}选中的 ${String(bulkTarget.rows.length)} 行？关闭后该行退出运算；审核后该行进入运算。逐行写审计留痕。${bulkError ? ` 上次失败：${bulkError}` : ''}`}
            confirmLabel={bulkTarget.kind === 'close' ? '确认关闭' : '确认审核'}
            onConfirm={() => void runBulk(bulkTarget.kind, bulkTarget.rows)}
            onCancel={() => setBulkTarget(null)}
            error={null}
          />
        ) : null}
    </>
  );
}
