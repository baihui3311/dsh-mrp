/**
 * MRP-15b · 采购申请（doc 88 · 投放生成链单据化）：列表 + 筛选（状态/编号）+ CSV 导出
 * + 四态行动作（确认/关闭/作废带确认弹窗，无回退边）。数据源 `GET /api/v1/demand/requisitions`。
 * 操作走 POST :confirm/:close/:cancel（write-demand 门禁，同事务审计）。
 */
import { useState } from 'react';
import { Card, CardContent, DataState, DataTable, PageHeader, Select, useResource, type DataColumn, type DataRow } from '@mrp/ui';
import { createApiClient } from '@mrp/api-client';
import { downloadCsv } from './masterDataModel';

const client = createApiClient();

type DocStatus = 'open' | 'confirmed' | 'closed' | 'cancelled';

const STATUS_LABEL: Readonly<Record<DocStatus, string>> = {
  open: '待确认',
  confirmed: '已确认（已下单）',
  closed: '已关闭',
  cancelled: '已作废',
};

interface RequisitionRow {
  readonly reqId: string;
  readonly reqNo: string;
  readonly dischargeId: string;
  readonly supplierId: string | null;
  readonly materialId: string;
  readonly qty: number;
  readonly unit: string;
  readonly demandDate: string;
  readonly sourcePlanId: string;
  readonly status: DocStatus;
  readonly confirmedQty: number | null;
}

const COLUMNS: DataColumn[] = [
  { key: 'reqNo', label: '申请编号', type: 'title' },
  { key: 'materialId', label: '物料标识', type: 'text' },
  { key: 'qty', label: '申请数量', type: 'number' },
  { key: 'unit', label: '单位', type: 'text' },
  { key: 'demandDate', label: '需求日', type: 'text' },
  { key: 'sourcePlanId', label: '来源计划订单', type: 'text' },
  { key: 'status', label: '状态', type: 'tag' },
];

export interface MRP15bRequisitionsProps {
  readonly onNavigate?: (to: string) => void;
  /** doc 91-③：write-demand 门禁——无权限账号四态按钮禁用（与批1 列表批量操作同模式） */
  readonly permissions?: readonly string[];
}

export function MRP15bRequisitions({ onNavigate, permissions }: MRP15bRequisitionsProps = {}) {
  void onNavigate;
  const canWrite = (permissions ?? []).includes('write-demand');
  const [status, setStatus] = useState('');
  const [filterNo, setFilterNo] = useState('');
  const res = useResource<{ items: RequisitionRow[]; total: number }>(
    () => client.request(`/api/v1/demand/requisitions${status !== '' ? `?status=${status}` : ''}`),
    [status],
  );

  const rows = (res.data?.items ?? []).filter((r) =>
    filterNo === '' || r.reqNo.toLowerCase().includes(filterNo.toLowerCase()),
  );

  const act = async (docId: string, action: 'confirm' | 'close' | 'cancel', body: Record<string, unknown> = {}): Promise<void> => {
    await client.request(`/api/v1/demand/requisitions/${encodeURIComponent(docId)}:${action}`, {
      method: 'POST',
      body,
    });
    void res.reload();
  };

  return (
    <div className="mrp-page">
      <PageHeader
        title="采购申请"
        subtitle="投放生成的请购台账；确认即标记「已下单」（完整状态：待确认 → 已确认 → 已关闭；任意非终态可作废，无回退边）。"
      />
      <Card>
        <CardContent>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 8 }}>
            <Select
              label="状态"
              value={status}
              options={[
                { value: '', label: '全部' },
                { value: 'open', label: '待确认' },
                { value: 'confirmed', label: '已确认（已下单）' },
                { value: 'closed', label: '已关闭' },
                { value: 'cancelled', label: '已作废' },
              ]}
              onChange={setStatus}
            />
            <Select
              label="编号筛选"
              value={filterNo}
              options={[{ value: '', label: '（前缀包含）' }]}
              onChange={setFilterNo}
            />
            <button type="button" onClick={() => setFilterNo('')}>清除编号筛选</button>
            <button
              type="button"
              onClick={() => {
                const csvRows = rows.map((r) => [
                  r.reqNo, r.materialId, r.qty, r.unit, r.demandDate, r.sourcePlanId, STATUS_LABEL[r.status],
                ]);
                downloadCsv('采购申请.csv', [['申请编号', '物料', '申请数量', '单位', '需求日', '来源计划订单', '状态'], ...csvRows]);
              }}
            >
              导出 CSV
            </button>
          </div>
          <DataState state={res} hasData={(d) => d.items.length > 0} emptyTitle="暂无采购申请" emptyText="投放（已审核计划订单 → 投放）生成后此处出现单据。">
            {() => (
              <DataTable
                title="采购申请"
                editable={false}
                columns={COLUMNS}
                rows={rows.map((r): DataRow => ({
                  id: r.reqId,
                  reqNo: r.reqNo,
                  materialId: r.materialId,
                  qty: r.qty,
                  unit: r.unit,
                  demandDate: r.demandDate,
                  sourcePlanId: r.sourcePlanId,
                  status: STATUS_LABEL[r.status],
                  actions: rowActions(r),
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );

  /** 行内动作集（按当前状态裁剪；确认/关闭/作废的轻量确认在动作内完成） */
  function rowActions(r: RequisitionRow): DataRow['actions'] {
    if (!canWrite) return [] as DataRow['actions'];
    const acts: { key: string; label: string; onClick: () => void }[] = [];
    const push = (key: string, label: string, fn: () => void): number => acts.push({ key, label, onClick: fn });
    if (r.status === 'open') {
      push('confirm', '确认', () => { void act(r.reqId, 'confirm', { confirmedQty: r.qty }); });
    }
    if (r.status === 'confirmed') {
      push('close', '关闭', () => void act(r.reqId, 'close', {}));
    }
    if (r.status === 'open' || r.status === 'confirmed') {
      push('cancel', '作废', () => {
        const reason = globalThis.prompt?.(`作废 ${r.reqNo} 的原因：`) ?? '';
        if (reason !== '') void act(r.reqId, 'cancel', { reason });
      });
    }
    return acts as DataRow['actions'];
  }
}

/* doc 86 · 行内动作集由 rowActions 按状态生成 */
