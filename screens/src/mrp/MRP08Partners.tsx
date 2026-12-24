/**
 * MRP-08 · 供应商与客户（`04` §MRP-08-partner，PRD 5.3.3；item 26 主数据维护面）。
 * 路由 `/master/partners`。只有「合作中」可被建议；客户优先级参与冲销排序。
 *
 * 软删两类文案分开：
 *  - 供应商 DELETE 落 `status='suspended'`：**可逆**停用、留列表可启用；
 *  - 客户 DELETE 落 `voided=1`：从列表消失、**不可恢复**。
 * 权限位 `write-masterdata`；无权限不渲染写入口 + 页内说明。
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
  TextField,
  useResource,
  type DataColumn,
  type DataRow,
  type ResourceState,
} from '@mrp/ui';
import { ApiError, createApiClient } from '@mrp/api-client';
import {
  EMPTY_CUSTOMER_FORM,
  EMPTY_SUPPLIER_FORM,
  MASTER_PARTNERS_PATH,
  PERM_WRITE_MASTERDATA,
  SUPPLIER_STATUS_LABEL,
  canWrite,
  customerPath,
  customerToFormValues,
  enableSupplier,
  outcomeToError,
  stopCustomer,
  stopSupplier,
  submitCustomer,
  submitSupplier,
  supplierPath,
  supplierToFormValues,
  type ApiRequester,
  type CustomerFormValues,
  type CustomerRow,
  type SupplierFormValues,
  type SupplierRow,
} from './masterDataModel';
import { FormDialog, PermissionHint, RowActions, StopConfirmDialog } from './masterDataUi';
import { useLicenseReadOnly } from './excelImportUi';

const client = createApiClient();

export const PARTNERS_READ_PATH = `${MASTER_PARTNERS_PATH}?page=1&pageSize=200`;

interface PartnersData {
  suppliers: { items: SupplierRow[]; total: number };
  customers: { items: CustomerRow[]; total: number };
}

export interface MRP08PartnersProps {
  readonly permissions?: readonly string[];
  readonly readOnly?: boolean;
  readonly request?: ApiRequester;
}

interface PartnersViewProps {
  readonly state: ResourceState<PartnersData>;
  readonly canWrite: boolean;
  readonly readOnly?: boolean;
  readonly notice: string | null;
  readonly onOpenSupplierCreate: () => void;
  readonly onOpenSupplierEdit: (row: SupplierRow) => void;
  readonly onOpenSupplierStop: (row: SupplierRow) => void;
  readonly onOpenSupplierEnable: (row: SupplierRow) => void;
  readonly onOpenCustomerCreate: () => void;
  readonly onOpenCustomerEdit: (row: CustomerRow) => void;
  readonly onOpenCustomerStop: (row: CustomerRow) => void;
}

export function MRP08PartnersView({
  state,
  canWrite: writable,
  readOnly = false,
  notice,
  onOpenSupplierCreate,
  onOpenSupplierEdit,
  onOpenSupplierStop,
  onOpenSupplierEnable,
  onOpenCustomerCreate,
  onOpenCustomerEdit,
  onOpenCustomerStop,
}: PartnersViewProps) {
  const supplierColumns: DataColumn[] = [
    { key: 'code', label: '供应商编码', type: 'title' },
    { key: 'name', label: '供应商名称', type: 'text' },
    { key: 'status', label: '状态', type: 'tag' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  const customerColumns: DataColumn[] = [
    { key: 'code', label: '客户编码', type: 'title' },
    { key: 'name', label: '客户名称', type: 'text' },
    { key: 'priority', label: '优先级', type: 'number' },
    ...(writable ? [{ key: 'actions', label: '操作', type: 'text' as const }] : []),
  ];
  return (
    <div className="mrp-page">
      <PageHeader title="供应商与客户" subtitle="只有「合作中」的供应商可被建议；客户优先级参与冲销与缺料排序。" />
      {notice ? (
        <Badge tone="success" role="status">
          {notice}
        </Badge>
      ) : null}
      {!writable ? <PermissionHint permission={PERM_WRITE_MASTERDATA} readOnly={readOnly} /> : null}
      <Card>
        <CardHeader
          title="供应商"
          description="停用为可逆操作（落「暂停」状态）：档案保留在列表，可随时重新启用。"
          action={
            writable ? (
              <Button variant="primary" onClick={onOpenSupplierCreate}>
                新增供应商
              </Button>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.suppliers.items.length > 0} emptyTitle="暂无供应商" emptyText="当前组织没有供应商档案。">
            {(data) => (
              <DataTable
                title="供应商"
                editable={false}
                tagTones={{ 合作中: 'green', 暂停: 'amber', 黑名单: 'gray' }}
                columns={supplierColumns}
                rows={data.suppliers.items.map((s): DataRow => ({
                  id: s.supplierId,
                  code: s.code,
                  name: s.name,
                  status: SUPPLIER_STATUS_LABEL[s.status] ?? s.status,
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenSupplierEdit(s) },
                        ...(s.status === 'active'
                          ? [{ key: 'stop', label: '停用', onClick: () => onOpenSupplierStop(s) }]
                          : s.status === 'suspended'
                            ? [{ key: 'enable', label: '启用', onClick: () => onOpenSupplierEnable(s) }]
                            : []),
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
          title="客户"
          description="停用后客户从列表消失且不可恢复；历史订单行保留。"
          action={
            writable ? (
              <Button variant="secondary" onClick={onOpenCustomerCreate}>
                新增客户
              </Button>
            ) : null
          }
        />
        <CardContent>
          <DataState state={state} hasData={(d) => d.customers.items.length > 0} emptyTitle="暂无客户" emptyText="当前组织没有客户档案。">
            {(data) => (
              <DataTable
                title="客户"
                editable={false}
                columns={customerColumns}
                rows={data.customers.items.map((c): DataRow => ({
                  id: c.customerId,
                  code: c.code,
                  name: c.name,
                  priority: c.priority,
                  actions: writable ? (
                    <RowActions
                      actions={[
                        { key: 'edit', label: '编辑', onClick: () => onOpenCustomerEdit(c) },
                        { key: 'stop', label: '停用', onClick: () => onOpenCustomerStop(c) },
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

export interface SupplierFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: SupplierFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly onChange: (field: keyof SupplierFormValues, value: string) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function SupplierFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  onChange,
  onCancel,
  onSubmit,
}: SupplierFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增供应商' : '编辑供应商'}
      description="供应商编码组织内唯一且不超过 64 个字符；编辑不改动当前合作状态。"
      submitLabel={mode === 'create' ? '创建供应商' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      <TextField
        label="供应商编码（必填，组织内唯一，≤64）"
        value={values.code}
        maxLength={64}
        error={fieldErrors.code}
        aria-invalid={fieldErrors.code ? true : undefined}
        onChange={(event) => onChange('code', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <TextField
        label="供应商名称（必填）"
        value={values.name}
        error={fieldErrors.name}
        aria-invalid={fieldErrors.name ? true : undefined}
        onChange={(event) => onChange('name', event.target.value)}
      />
    </FormDialog>
  );
}

export interface CustomerFormDialogProps {
  readonly open: boolean;
  readonly mode: 'create' | 'edit';
  readonly values: CustomerFormValues;
  readonly fieldErrors: Record<string, string>;
  readonly error: ApiError | null;
  readonly submitting: boolean;
  readonly onChange: (field: keyof CustomerFormValues, value: string | number | null) => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}

export function CustomerFormDialog({
  open,
  mode,
  values,
  fieldErrors,
  error,
  submitting,
  onChange,
  onCancel,
  onSubmit,
}: CustomerFormDialogProps) {
  return (
    <FormDialog
      open={open}
      title={mode === 'create' ? '新增客户' : '编辑客户'}
      description="客户编码组织内唯一且不超过 64 个字符；优先级数值越小越优先（参与冲销与缺料排序）。"
      submitLabel={mode === 'create' ? '创建客户' : '保存修改'}
      submitting={submitting}
      error={error}
      onCancel={onCancel}
      onSubmit={onSubmit}
    >
      <TextField
        label="客户编码（必填，组织内唯一，≤64）"
        value={values.code}
        maxLength={64}
        error={fieldErrors.code}
        aria-invalid={fieldErrors.code ? true : undefined}
        onChange={(event) => onChange('code', event.target.value)}
        autoComplete="off"
        spellCheck={false}
      />
      <TextField
        label="客户名称（必填）"
        value={values.name}
        error={fieldErrors.name}
        aria-invalid={fieldErrors.name ? true : undefined}
        onChange={(event) => onChange('name', event.target.value)}
      />
      <NumberInput
        label="冲销优先级（必填，整数 ≥1，越小越优先）"
        value={values.priority}
        min={1}
        step={1}
        error={fieldErrors.priority}
        onValueChange={(value) => onChange('priority', value)}
      />
    </FormDialog>
  );
}

export interface PartnerStopDialogProps {
  readonly open: boolean;
  readonly kind: 'supplier-stop' | 'supplier-enable' | 'customer-stop';
  readonly supplier?: SupplierRow | null;
  readonly customer?: CustomerRow | null;
  readonly error: ApiError | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void | Promise<unknown>;
}

export function PartnerStopDialog({
  open,
  kind,
  supplier = null,
  customer = null,
  error,
  onCancel,
  onConfirm,
}: PartnerStopDialogProps) {
  if (kind === 'customer-stop') {
    return (
      <StopConfirmDialog
        open={open}
        title="停用客户"
        description={`确认停用客户「${customer ? `${customer.code} · ${customer.name}` : ''}」？停用后该客户从列表消失且不可恢复；历史订单行保留。`}
        confirmLabel="确认停用"
        danger
        error={error}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    );
  }
  const label = supplier ? `${supplier.code} · ${supplier.name}` : '';
  const stopping = kind === 'supplier-stop';
  return (
    <StopConfirmDialog
      open={open}
      title={stopping ? '停用供应商' : '启用供应商'}
      description={
        stopping
          ? `确认停用供应商「${label}」？停用后状态变为「暂停」（不再被建议），档案仍保留在供应商列表，可随时重新启用。`
          : `确认启用供应商「${label}」？启用后状态恢复为「合作中」，重新参与供应商建议。`
      }
      confirmLabel={stopping ? '确认停用' : '确认启用'}
      danger={false}
      error={error}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

export function MRP08Partners({ permissions, readOnly: readOnlyProp, request }: MRP08PartnersProps = {}) {
  const readOnlyFromContext = useLicenseReadOnly();
  const readOnly = readOnlyProp ?? readOnlyFromContext;
  const requester: ApiRequester = request ?? client;
  const res = useResource<PartnersData>(() => requester.request(PARTNERS_READ_PATH), []);
  const writable = canWrite(permissions, PERM_WRITE_MASTERDATA) && !readOnly;
  const suppliers = res.data?.suppliers.items ?? [];
  const customers = res.data?.customers.items ?? [];

  const [supplierEditor, setSupplierEditor] = useState<{ mode: 'create' | 'edit'; row: SupplierRow | null } | null>(null);
  const [supplierValues, setSupplierValues] = useState<SupplierFormValues>(EMPTY_SUPPLIER_FORM);
  const [supplierFieldErrors, setSupplierFieldErrors] = useState<Record<string, string>>({});
  const [supplierError, setSupplierError] = useState<ApiError | null>(null);
  const [supplierSubmitting, setSupplierSubmitting] = useState(false);

  const [customerEditor, setCustomerEditor] = useState<{ mode: 'create' | 'edit'; row: CustomerRow | null } | null>(null);
  const [customerValues, setCustomerValues] = useState<CustomerFormValues>(EMPTY_CUSTOMER_FORM);
  const [customerFieldErrors, setCustomerFieldErrors] = useState<Record<string, string>>({});
  const [customerError, setCustomerError] = useState<ApiError | null>(null);
  const [customerSubmitting, setCustomerSubmitting] = useState(false);

  const [stopTarget, setStopTarget] = useState<
    | { kind: 'supplier-stop'; supplier: SupplierRow }
    | { kind: 'supplier-enable'; supplier: SupplierRow }
    | { kind: 'customer-stop'; customer: CustomerRow }
    | null
  >(null);
  const [stopError, setStopError] = useState<ApiError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  function openSupplierCreate() {
    setSupplierValues(EMPTY_SUPPLIER_FORM);
    setSupplierFieldErrors({});
    setSupplierError(null);
    setSupplierEditor({ mode: 'create', row: null });
  }
  function openSupplierEdit(row: SupplierRow) {
    setSupplierValues(supplierToFormValues(row));
    setSupplierFieldErrors({});
    setSupplierError(null);
    setSupplierEditor({ mode: 'edit', row });
  }
  function closeSupplierEditor() {
    if (supplierSubmitting) return;
    setSupplierEditor(null);
    setSupplierFieldErrors({});
    setSupplierError(null);
  }
  function changeSupplierField(field: keyof SupplierFormValues, value: string) {
    setSupplierValues((v) => ({ ...v, [field]: value }));
    setSupplierFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submitSupplierForm() {
    if (!supplierEditor) return;
    setSupplierError(null);
    setSupplierSubmitting(true);
    const editingId = supplierEditor.mode === 'edit' && supplierEditor.row ? supplierEditor.row.supplierId : null;
    const outcome = await submitSupplier({
      request: requester,
      reload: res.reload,
      values: supplierValues,
      editingId,
      editingRow: supplierEditor.row,
      suppliers,
    });
    setSupplierSubmitting(false);
    if (!outcome.ok) {
      setSupplierFieldErrors(outcome.fieldErrors);
      setSupplierError(outcome.error);
      return;
    }
    setSupplierFieldErrors({});
    setSupplierEditor(null);
    setNotice(editingId === null ? '供应商已创建，列表已刷新。' : '供应商已保存，列表已刷新。');
  }

  function openCustomerCreate() {
    setCustomerValues(EMPTY_CUSTOMER_FORM);
    setCustomerFieldErrors({});
    setCustomerError(null);
    setCustomerEditor({ mode: 'create', row: null });
  }
  function openCustomerEdit(row: CustomerRow) {
    setCustomerValues(customerToFormValues(row));
    setCustomerFieldErrors({});
    setCustomerError(null);
    setCustomerEditor({ mode: 'edit', row });
  }
  function closeCustomerEditor() {
    if (customerSubmitting) return;
    setCustomerEditor(null);
    setCustomerFieldErrors({});
    setCustomerError(null);
  }
  function changeCustomerField(field: keyof CustomerFormValues, value: string | number | null) {
    setCustomerValues((v) => ({ ...v, [field]: value }));
    setCustomerFieldErrors((e) => ({ ...e, [field]: '' }));
  }
  async function submitCustomerForm() {
    if (!customerEditor) return;
    setCustomerError(null);
    setCustomerSubmitting(true);
    const editingId = customerEditor.mode === 'edit' && customerEditor.row ? customerEditor.row.customerId : null;
    const outcome = await submitCustomer({
      request: requester,
      reload: res.reload,
      values: customerValues,
      editingId,
      editingRow: customerEditor.row,
      customers,
    });
    setCustomerSubmitting(false);
    if (!outcome.ok) {
      setCustomerFieldErrors(outcome.fieldErrors);
      setCustomerError(outcome.error);
      return;
    }
    setCustomerFieldErrors({});
    setCustomerEditor(null);
    setNotice(editingId === null ? '客户已创建，列表已刷新。' : '客户已保存，列表已刷新。');
  }

  async function confirmStop() {
    if (!stopTarget) return;
    setStopError(null);
    const outcome =
      stopTarget.kind === 'supplier-stop'
        ? await stopSupplier(requester, stopTarget.supplier.supplierId, res.reload)
        : stopTarget.kind === 'supplier-enable'
          ? await enableSupplier(requester, stopTarget.supplier, res.reload)
          : await stopCustomer(requester, stopTarget.customer.customerId, res.reload);
    if (!outcome.ok) {
      const path =
        stopTarget.kind === 'customer-stop'
          ? customerPath(stopTarget.customer.customerId)
          : supplierPath(stopTarget.supplier.supplierId);
      const error = outcomeToError(outcome, path);
      setStopError(error);
      throw error;
    }
    setNotice(
      stopTarget.kind === 'supplier-stop'
        ? '供应商已停用（暂停），可在列表重新启用。'
        : stopTarget.kind === 'supplier-enable'
          ? '供应商已启用。'
          : '客户已停用。',
    );
    setStopTarget(null);
  }

  return (
    <>
      <MRP08PartnersView
        state={res}
        canWrite={writable}
        readOnly={readOnly}
        notice={notice}
        onOpenSupplierCreate={openSupplierCreate}
        onOpenSupplierEdit={openSupplierEdit}
        onOpenSupplierStop={(row) => {
          setStopError(null);
          setStopTarget({ kind: 'supplier-stop', supplier: row });
        }}
        onOpenSupplierEnable={(row) => {
          setStopError(null);
          setStopTarget({ kind: 'supplier-enable', supplier: row });
        }}
        onOpenCustomerCreate={openCustomerCreate}
        onOpenCustomerEdit={openCustomerEdit}
        onOpenCustomerStop={(row) => {
          setStopError(null);
          setStopTarget({ kind: 'customer-stop', customer: row });
        }}
      />
      <SupplierFormDialog
        open={supplierEditor !== null}
        mode={supplierEditor?.mode ?? 'create'}
        values={supplierValues}
        fieldErrors={supplierFieldErrors}
        error={supplierError}
        submitting={supplierSubmitting}
        onChange={changeSupplierField}
        onCancel={closeSupplierEditor}
        onSubmit={() => {
          void submitSupplierForm();
        }}
      />
      <CustomerFormDialog
        open={customerEditor !== null}
        mode={customerEditor?.mode ?? 'create'}
        values={customerValues}
        fieldErrors={customerFieldErrors}
        error={customerError}
        submitting={customerSubmitting}
        onChange={changeCustomerField}
        onCancel={closeCustomerEditor}
        onSubmit={() => {
          void submitCustomerForm();
        }}
      />
      <PartnerStopDialog
        open={stopTarget !== null}
        kind={stopTarget?.kind ?? 'supplier-stop'}
        supplier={stopTarget && stopTarget.kind !== 'customer-stop' ? stopTarget.supplier : null}
        customer={stopTarget?.kind === 'customer-stop' ? stopTarget.customer : null}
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
