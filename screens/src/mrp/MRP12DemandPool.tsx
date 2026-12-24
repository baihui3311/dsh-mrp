/**
 * MRP-12 · 需求池（`04` §MRP-12-demand-pool，PRD 5.4.3 / 8.4.8；item 26 主数据维护面）。
 * 每张订单能看出被哪个预测、哪一周冲掉多少；未冲销行可识别且全额参与运算。
 *
 * Q1（产品定稿）：本页**只读** + 跳转维护销售订单 / 预测批次的入口（不提供写入口）。
 * 冲销明细只追加；需求维护在 MRP-10 / MRP-11。
 */
import { Card, CardContent, CardHeader, DataState, DataTable, PageHeader, useResource, type DataColumn, type DataRow } from '@mrp/ui';
import { createApiClient } from '@mrp/api-client';
import { formatOrgDateTime, useOrgTimeZone } from './orgTimeZone';
import { NavEntry } from './masterDataUi';
import { materialLabel, MASTER_MATERIALS_PATH } from './masterDataModel';

const client = createApiClient();
const DETAIL_COLUMNS: DataColumn[] = [
  { key: 'orderLine', label: '订单行', type: 'title' },
  { key: 'forecastLine', label: '预测行', type: 'text' },
  { key: 'qty', label: '冲销数量', type: 'number' },
  { key: 'sequence', label: '冲销顺序', type: 'number' },
  { key: 'offsetAt', label: '冲销时间', type: 'text' },
];
const ORDER_COLUMNS: DataColumn[] = [
  { key: 'orderNo', label: '订单号', type: 'title' },
  { key: 'lineNo', label: '行号', type: 'number' },
  { key: 'material', label: '物料标识', type: 'text' },
  { key: 'qty', label: '订单数量', type: 'number' },
  { key: 'offsetQty', label: '已冲销', type: 'number' },
  { key: 'remainingQty', label: '剩余量', type: 'number' },
  { key: 'offsetStatus', label: '冲销状态', type: 'tag' },
];

interface PoolData {
  details: { items: { detailId: string; orderLineId: string; forecastLineId: string; qty: number; sequence: number; offsetAt: string }[]; total: number };
  orders: { items: { lineId: string; orderNo: string; lineNo: number; materialId?: string; qty: number; offsetQty: number; remainingQty: number }[]; total: number };
}
interface MaterialsData {
  items: { materialId: string; code: string; name: string }[];
}

function offsetStatus(qty: number, offset: number): string {
  if (offset <= 0) return '未冲销';
  if (offset >= qty) return '已冲销';
  return '部分冲销';
}

export interface MRP12DemandPoolProps {
  readonly timeZone?: string | null;
  /** SPA 跳转回调（装配层传 `navigate`；缺省渲染普通链接） */
  readonly onNavigate?: (to: string) => void;
}

export function MRP12DemandPool({ timeZone, onNavigate }: MRP12DemandPoolProps = {}) {
  const res = useResource<PoolData>(() => client.request('/api/v1/demand/pool?page=1&pageSize=200'), []);
  const materialsRes = useResource<MaterialsData>(
    () => client.request(`${MASTER_MATERIALS_PATH}?page=1&pageSize=200`),
    [],
  );
  const materials = materialsRes.data?.items ?? [];
  const sessionTimeZone = useOrgTimeZone();
  const tz = timeZone ?? sessionTimeZone;
  const orderLineLabel = (lineId: string): string => {
    const hit = (res.data?.orders.items ?? []).find((order) => order.lineId === lineId);
    return hit ? `${hit.orderNo} 第 ${hit.lineNo} 行` : '已关联订单行';
  };
  return (
    <div className="mrp-page">
      <PageHeader title="需求池" subtitle="每张订单能看出被哪个预测、哪一周冲掉多少；未冲销行全额参与运算。" />
      <Card>
        <CardHeader
          title="维护入口"
          description="本页为只读视图：订单行请到「销售订单」维护，预测批次与行请到「预测批次与行」维护。"
        />
        <CardContent>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
            <NavEntry to="/demand/orders" label="维护销售订单" onNavigate={onNavigate} />
            <NavEntry to="/demand/forecasts" label="维护预测批次" onNavigate={onNavigate} />
          </div>
          <span className="mrp-readonly-hint">需求池只读展示，不提供写入口；冲销明细只追加。</span>
        </CardContent>
      </Card>
      <Card>
        <CardHeader title="订单行" description="冲销状态：未冲销 / 部分冲销 / 已冲销。" />
        <CardContent>
          <DataState state={res} hasData={(d) => d.orders.items.length > 0} emptyTitle="暂无需求" emptyText="当前组织没有销售订单行。">
            {(data) => (
              <DataTable
                title="订单行"
                editable={false}
                columns={ORDER_COLUMNS}
                rows={data.orders.items.map((o): DataRow => ({
                  id: o.lineId, orderNo: o.orderNo, lineNo: o.lineNo,
                  material: o.materialId ? materialLabel(o.materialId, materials) : '—',
                  qty: o.qty,
                  offsetQty: o.offsetQty, remainingQty: o.remainingQty,
                  offsetStatus: offsetStatus(o.qty, o.offsetQty),
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
      <Card>
        <CardHeader title="冲销明细" description="只读；快照只追加。" />
        <CardContent>
          <DataState state={res} hasData={(d) => d.details.items.length > 0} emptyTitle="暂无冲销明细" emptyText="当前没有冲销记录。">
            {(data) => (
              <DataTable
                title="冲销明细"
                editable={false}
                columns={DETAIL_COLUMNS}
                rows={data.details.items.map((d): DataRow => ({
                  id: d.detailId,
                  orderLine: orderLineLabel(d.orderLineId),
                  forecastLine: d.forecastLineId ? '已关联预测行' : '—',
                  qty: d.qty,
                  sequence: d.sequence,
                  offsetAt: formatOrgDateTime(d.offsetAt, tz ?? undefined),
                }))}
              />
            )}
          </DataState>
        </CardContent>
      </Card>
    </div>
  );
}
