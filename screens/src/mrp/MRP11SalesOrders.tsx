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
}

export function MRP11SalesOrdersView({
  state,
  canWrite: writable,
  readOnly = false,
  materials,
  notice,
  onOpenCreate,
  onOpenEdit,
  onOpenStop,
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
      <PageHeader title="销售订单" subtitle="只有「已审核」参与运算；同一订单行可被多个预测周桶冲销。" />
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
                title="订单行"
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
      description="请按字段规则填写；只有「已审核」订单参与运算。"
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

export function MRP11SalesOrders({ permissions, readOnly: readOnlyProp, request, onNavigate }: MRP11SalesOrdersProps = {}) {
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
    onNavigate?.('/demand/orders/new');
  }
  function openEdit(row: OrderLineRow) {
    // doc 78：编辑跳全页路由（approved 行在全页页内拦截 + 一键反审核，doc 77）
    onNavigate?.(`/demand/orders/new?lineId=${encodeURIComponent(row.lineId)}`);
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

  return (
    <>
      <MRP11SalesOrdersView
        state={res}
        canWrite={writable}
        readOnly={readOnly}
        materials={materials}
        notice={notice}
        onNavigate={(to) => navigate(to)}
        onOpenCreate={openCreate}
        onOpenEdit={openEdit}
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
    </>
  );
}
