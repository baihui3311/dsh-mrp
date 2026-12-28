/**
 * MRP-11b · 销售订单**全页录入**（doc 77 / UX 裁决④：单据录入走独立路由全页表单，非弹窗）。
 *
 * ## 形状
 *  - 五分组节：基本信息 / 交付 / **商务（默认折叠）** / 组织与人员 / 备注；
 *  - 11 项必填逐字段 inline 校验（与 `validateOrderLineForm` 同口径）；
 *  - **单位三件带出（D-7）**：选物料带出档案基本单位（销售单位缺省同基本单位、换算率缺省 1）；
 *  - 底部固定操作条：取消 / **保存** / **保存并新增**；未保存离开用 `beforeunload` 兜底
 *    （BrowserRouter 形态无 useBlocker；路由内侧链确认随 UI 续批补）；
 *  - 已审核行编辑：拦截关键字段并给**一键反审核**入口（`POST :unapprove`，doc 77 · D-6）。
 *
 * 数据与契约：doc 76 §3（迁移 0026 / 11 必填 / PATCH 缺省回落原值）。
 */
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Badge, Button, NumberInput, PageHeader, Select, TextField, useResource } from '@mrp/ui';
import { createApiClient, type ApiClient } from '@mrp/api-client';
import {
  EMPTY_ORDER_LINE_FORM,
  MASTER_MATERIALS_PATH,
  MASTER_PARTNERS_PATH,
  PERM_WRITE_DEMAND,
  canWrite,
  materialOptions,
  resolveSaveOutcome,
  submitOrderLine,
  unapproveOrderLine,
  type MaterialRow,
  type OrderLineFormValues,
} from './masterDataModel';
import { PermissionHint } from './masterDataUi';

const client = createApiClient();

/** 与 masterDataModel 同形状的请求器（Pick request） */
type ApiRequester = Pick<ApiClient, 'request'>;

export const ORDER_ENTRY_PATH = '/demand/orders/new';

/** 反审核端点（doc 77 · D-6）：approved → draft */
export function orderUnapprovePath(lineId: string): string {
  return `/api/v1/demand/orders/lines/${encodeURIComponent(lineId)}:unapprove`;
}

/** 11 必填字段（doc 76 · O-1）：inline 校验逐字段点名 */
const REQUIRED_FIELDS: readonly { key: keyof OrderLineFormValues; label: string }[] = [
  { key: 'orderNo', label: '订单号' },
  { key: 'lineNo', label: '行号' },
  { key: 'materialId', label: '物料' },
  { key: 'customerId', label: '客户' },
  { key: 'qty', label: '订单数量' },
  { key: 'deliveryDate', label: '请求交付日期' },
  { key: 'orderDate', label: '订单日期' },
  { key: 'salesUnit', label: '销售单位' },
  { key: 'baseUnit', label: '基本单位' },
  { key: 'conversionRate', label: '换算率' },
  { key: 'status', label: '订单状态' },
];

export interface MRP11OrderEntryProps {
  readonly permissions?: readonly string[];
  readonly readOnly?: boolean;
  /** 编辑既有行的 lineId；缺省 = 新建 */
  readonly lineId?: string | null;
  /** 编辑模式的状态初值（SSR / 测试预取口径；运行时以详情拉取为准） */
  readonly initialStatus?: string | null;
  readonly request?: Pick<ApiClient, 'request'>;
}

export function MRP11OrderEntry({
  permissions,
  readOnly = false,
  lineId = null,
  initialStatus: initialStatusProp = null,
  request,
}: MRP11OrderEntryProps) {
  const navigate = useNavigate();
  const requester: ApiRequester = request ?? client;
  const canEdit = canWrite(permissions, PERM_WRITE_DEMAND) && !readOnly;

  const materialsRes = useResource<MaterialRow[]>(() =>
    requester.request(`${MASTER_MATERIALS_PATH}?page=1&pageSize=200`).then((r: unknown) => {
      const body = r as { items?: MaterialRow[] };
      return body.items ?? [];
    }),
  );
  const partnersRes = useResource<{ customers: { items: { customerId: string }[] } }>(() =>
    requester.request(`${MASTER_PARTNERS_PATH}?page=1&pageSize=200`).then((r: unknown): { customers: { items: { customerId: string }[] } } => {
      const body = r as { customers?: { items: { customerId: string }[] } };
      return { customers: body.customers ?? { items: [] } };
    }),
  );

  const [values, setValues] = useState<OrderLineFormValues>(() =>
    lineId && initialStatusProp ? { ...EMPTY_ORDER_LINE_FORM, status: initialStatusProp } : EMPTY_ORDER_LINE_FORM,
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNote, setSavedNote] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [existingStatus, setExistingStatus] = useState<string | null>(
    lineId ? initialStatusProp : null,
  );
  const [unapproveBusy, setUnapproveBusy] = useState(false);
  const [unapproveNote, setUnapproveNote] = useState<string | null>(null);
  /**
   * 批30 · B-05：编辑模式**读取失败**标记（原行不存在 / 网络失败）。
   * 置位后禁止提交——否则用户在空表单上改字段提交会被当**新建**（POST）处理，
   * 与编辑意图相悖（交接单第 8 项「原行不存在或读取失败禁止转成新建」）。
   */
  const [loadFailed, setLoadFailed] = useState(false);
  const [commerceOpen, setCommerceOpen] = useState(false);

  // 编辑模式：拉既有行回填
  useEffect(() => {
    if (lineId === null || lineId === '') return;
    let alive = true;
    void requester
      .request(`/api/v1/demand/orders/lines/${encodeURIComponent(lineId)}`)
      .then((row: unknown) => {
        if (!alive) return;
        const line = row as Record<string, unknown>;
        setValues({
          ...EMPTY_ORDER_LINE_FORM,
          orderNo: String(line.orderNo ?? ''),
          lineNo: Number(line.lineNo ?? 1),
          materialId: String(line.materialId ?? ''),
          qty: Number(line.qty ?? 0),
          deliveryDate: String(line.deliveryDate ?? ''),
          customerId: String(line.customerId ?? ''),
          status: String(line.order_status ?? line.status ?? 'draft'),
          orderDate: line.orderDate === null || line.orderDate === undefined ? '' : String(line.orderDate),
          salesUnit: line.salesUnit === null || line.salesUnit === undefined ? '' : String(line.salesUnit),
          baseUnit: line.baseUnit === null || line.baseUnit === undefined ? '' : String(line.baseUnit),
          conversionRate:
            line.conversionRate === null || line.conversionRate === undefined ? null : Number(line.conversionRate),
          customerPoNo: line.customerPoNo === null || line.customerPoNo === undefined ? '' : String(line.customerPoNo),
          promisedDeliveryDate:
            line.promisedDeliveryDate === null || line.promisedDeliveryDate === undefined
              ? ''
              : String(line.promisedDeliveryDate),
          note: line.note === null || line.note === undefined ? '' : String(line.note),
        });
        setExistingStatus(String(line.order_status ?? line.status ?? 'draft'));
      })
      .catch(() => {
        if (!alive) return;
        setExistingStatus(null);
        setLoadFailed(true);
        setSaveError('读取销售订单行失败，请返回列表后重试（该页不会转成新建）。');
      });
    return () => {
      alive = false;
    };
  }, [lineId, requester]);

  // D-7 单位带出：选物料 ⇒ base/sales 带档案基本单位、换算率缺省 1（不覆盖用户已改值）
  useEffect(() => {
    if (values.materialId === '') return;
    const material = (materialsRes.data ?? []).find((m) => m.materialId === values.materialId);
    if (material === undefined) return;
    setValues((prev) => {
      const next = { ...prev, baseUnit: prev.baseUnit || material.baseUnit, salesUnit: prev.salesUnit || material.baseUnit };
      if (prev.conversionRate === null || prev.conversionRate === undefined) next.conversionRate = 1;
      return next;
    });
  }, [values.materialId, materialsRes.data]);

  // 未保存离开兜底（beforeunload；BrowserRouter 形态无 useBlocker）
  useEffect(() => {
    if (!dirty) return undefined;
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [dirty]);

  const setField = (key: keyof OrderLineFormValues, value: unknown): void => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setDirty(true);
    setErrors((prev) => {
      if (prev[key as string] === undefined) return prev;
      const next = { ...prev };
      delete next[key as string];
      return next;
    });
  };

  const inlineValidate = (): Record<string, string> => {
    const next: Record<string, string> = {};
    for (const field of REQUIRED_FIELDS) {
      const value = values[field.key];
      const empty = value === null || value === undefined || String(value).trim() === '';
      if (empty) next[field.key as string] = `${field.label}必填。`;
    }
    if (values.conversionRate !== null && values.conversionRate !== undefined && values.conversionRate <= 0) {
      next.conversionRate = '换算率必须大于 0。';
    }
    if ((values.promisedDeliveryDate ?? '') !== '') {
      const parsed = new Date(values.promisedDeliveryDate ?? '');
      if (Number.isNaN(parsed.getTime())) next.promisedDeliveryDate = '承诺交付日期格式不正确。';
    }
    return next;
  };

  const materialOptionsList = useMemo(() => materialOptions(materialsRes.data ?? []), [materialsRes.data]);
  const customerOptions = useMemo(
    () => (partnersRes.data?.customers.items ?? []).map((c) => ({ value: c.customerId, label: c.customerId })),
    [partnersRes.data],
  );

  const save = async (thenAddAnother: boolean): Promise<void> => {
    if (saving) return; // 批30 · A-04：提交期间防重复点击（按钮 disabled 之外的卫语句）
    if (loadFailed) {
      // 批30 · B-05：原行读取失败 ⇒ 禁止提交（不得把编辑意图转成新建）
      setSaveError('原行读取失败，已禁止提交——请返回列表后重新进入编辑。');
      return;
    }
    const nextErrors = inlineValidate();
    setErrors(nextErrors);
    setTouched(Object.fromEntries(REQUIRED_FIELDS.map((field) => [field.key as string, true])));
    if (Object.keys(nextErrors).length > 0) {
      setSaveError('请先修正标红的必填字段。');
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      /**
       * 批30 · A-04：`submitOrderLine` 失败时**正常 resolve** `{ ok: false }`（不抛异常）——
       * 必须按处置决策执行，失败分支保留输入与未保存状态（不跳转、不显成功、不清表单）；
       * 字段错误定位首个出错项，其余错误并入横幅可见。
       */
      const outcome = await submitOrderLine({
        request: requester,
        reload: () => undefined,
        values,
        editingId: lineId ?? null,
        materials: materialsRes.data ?? [],
        customers: (partnersRes.data?.customers.items ?? []).map((c) => ({ customerId: String(c.customerId) })) as never,
      });
      const disposition = resolveSaveOutcome(outcome, thenAddAnother);
      if (disposition.kind === 'fail') {
        if (Object.keys(disposition.fieldErrors).length > 0) {
          setErrors((prev) => ({ ...prev, ...disposition.fieldErrors }));
          setTouched((prev) => ({
            ...prev,
            ...Object.fromEntries(Object.keys(disposition.fieldErrors).map((key) => [key, true])),
          }));
        }
        setSaveError(disposition.message);
        return;
      }
      if (disposition.kind === 'reset') {
        setValues({ ...EMPTY_ORDER_LINE_FORM, orderNo: values.orderNo, orderDate: values.orderDate });
        setTouched({});
        setErrors({});
        setDirty(false);
        setSavedNote(disposition.note);
      } else {
        navigate('/demand/orders');
      }
    } catch (error) {
      setSaveError((error as { message?: string }).message ?? '保存失败，请稍后重试。');
    } finally {
      setSaving(false);
    }
  };

  const unapprove = async (): Promise<void> => {
    setUnapproveBusy(true);
    try {
      await unapproveOrderLine(requester, lineId ?? '');
      setExistingStatus('draft');
      setUnapproveNote('已反审核回草稿：该行已移出需求池与下一轮运算；修改后请重新审核。');
    } catch (error) {
      setUnapproveNote((error as { message?: string }).message ?? '反审核失败，请稍后重试。');
    } finally {
      setUnapproveBusy(false);
    }
  };

  const isApproved = existingStatus === 'approved' && lineId !== null && lineId !== '';
  const fieldError = (key: keyof OrderLineFormValues): string | undefined =>
    touched[key as string] === true ? errors[key as string] : undefined;

  if (!canEdit) {
    return (
      <div style={{ padding: 24 }}>
        <PageHeader title="销售订单 · 全页录入" />
        <PermissionHint permission={PERM_WRITE_DEMAND} />
      </div>
    );
  }

  return (
    <div className="mrp11-order-entry" data-testid="order-entry-page">
      <PageHeader
        title={lineId ? '销售订单行 · 编辑' : '销售订单 · 全页录入'}
       
      />
      {unapproveNote ? (
        <p role="status" data-testid="order-entry-unapprove-note">
          {unapproveNote}
        </p>
      ) : null}
      {saveError ? (
        <p role="alert" data-testid="order-entry-error">
          {saveError}
        </p>
      ) : null}
      {savedNote ? (
        <p role="status" data-testid="order-entry-saved">
          {savedNote}
        </p>
      ) : null}
      {isApproved ? (
        <p className="mrp11-order-entry-approved" data-testid="order-entry-approved-strip">
          本行已审核。改动数量 / 交付日期 / 物料前需先反审核。
          <button
            type="button"
            onClick={() => void unapprove()}
            disabled={unapproveBusy}
            data-testid="order-entry-unapprove"
          >
            一键反审核
          </button>
        </p>
      ) : null}

      <section aria-label="基本信息">
        <h2>基本信息</h2>
        <TextField label="订单号" value={values.orderNo} onChange={(event) => setField('orderNo', event.target.value)} error={fieldError('orderNo')} required />
        <NumberInput
          label="行号"
          value={values.lineNo}
          onValueChange={(v) => setField('lineNo', v)}
          error={fieldError('lineNo')}
          required
        />
        <Select label="物料" value={values.materialId} options={materialOptionsList} onChange={(v: string) => setField('materialId', v)} error={fieldError('materialId')} required />
        <Select label="客户" value={values.customerId} options={customerOptions} onChange={(v: string) => setField('customerId', v)} error={fieldError('customerId')} required />
        <TextField label="客户 PO 号" value={values.customerPoNo ?? ''} onChange={(event) => setField('customerPoNo', event.target.value)} />
        <TextField label="订单日期" value={values.orderDate ?? ''} onChange={(event) => setField('orderDate', event.target.value)} error={fieldError('orderDate')} required />
        <TextField label="订单状态" value={values.status} onChange={(event) => setField('status', event.target.value)} error={fieldError('status')} required />
      </section>

      <section aria-label="交付">
        <h2>交付</h2>
        <TextField label="请求交付日期" value={values.deliveryDate} onChange={(event) => setField('deliveryDate', event.target.value)} error={fieldError('deliveryDate')} required />
        <TextField
          label="承诺交付日期（人工回复，不参与运算）"
          value={values.promisedDeliveryDate ?? ''}
          onChange={(event) => setField('promisedDeliveryDate', event.target.value)}
          error={fieldError('promisedDeliveryDate')}
        />
        <NumberInput label="订单数量" value={values.qty} onValueChange={(v) => setField('qty', v)} error={fieldError('qty')} required />
        <TextField label="销售单位" value={values.salesUnit ?? ''} onChange={(event) => setField('salesUnit', event.target.value)} error={fieldError('salesUnit')} required />
        <TextField label="基本单位" value={values.baseUnit ?? ''} onChange={(event) => setField('baseUnit', event.target.value)} error={fieldError('baseUnit')} required />
        <NumberInput label="换算率" value={values.conversionRate} onValueChange={(v) => setField('conversionRate', v)} error={fieldError('conversionRate')} required />
        <TextField label="优先级" value={values.priority ?? ''} onChange={(event) => setField('priority', event.target.value)} />
      </section>

      <section aria-label="商务（默认折叠）">
        <button
          type="button"
          aria-expanded={commerceOpen}
          onClick={() => setCommerceOpen((open) => !open)}
          data-testid="order-entry-commerce-toggle"
        >
          {commerceOpen ? '收起商务信息' : '展开商务信息（金额三件套，只存录入值，不参与运算）'}
        </button>
        {commerceOpen ? (
          <>
            <NumberInput label="无税金额" value={values.amountExclTax} onValueChange={(v) => setField('amountExclTax', v)} />
            <NumberInput label="税额" value={values.taxAmount} onValueChange={(v) => setField('taxAmount', v)} />
            <NumberInput label="价税合计" value={values.amountInclTax} onValueChange={(v) => setField('amountInclTax', v)} />
            <Badge tone="neutral">金额只存录入值，不做价税分离、不参与运算</Badge>
          </>
        ) : null}
      </section>

      <section aria-label="组织与人员">
        <h2>组织与人员</h2>
        <TextField label="销售部门" value={values.salesDept ?? ''} onChange={(event) => setField('salesDept', event.target.value)} />
        <TextField label="销售员" value={values.salesperson ?? ''} onChange={(event) => setField('salesperson', event.target.value)} />
        <TextField label="关闭原因" value={values.closeReason ?? ''} onChange={(event) => setField('closeReason', event.target.value)} />
      </section>

      <section aria-label="备注">
        <h2>备注</h2>
        <TextField label="备注" value={values.note ?? ''} onChange={(event) => setField('note', event.target.value)} />
      </section>

      <div className="mrp11-order-entry-actions" data-testid="order-entry-actions">
        <Button variant="ghost" onClick={() => navigate('/demand/orders')}>
          取消
        </Button>
        <Button variant="primary" disabled={saving} onClick={() => void save(false)} data-testid="order-entry-save">
          保存
        </Button>
        <Button variant="secondary" disabled={saving} onClick={() => void save(true)} data-testid="order-entry-save-and-add">
          保存并新增
        </Button>
      </div>
    </div>
  );
}
