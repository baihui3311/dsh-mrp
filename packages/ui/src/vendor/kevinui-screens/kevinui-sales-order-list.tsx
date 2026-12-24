/**
 * 销售订单列表 · 单文件业务屏（KevinUI 合规基线）
 *
 * 契约：slug=kevinui-sales-order-list / screen=list / object=sales_order
 * 字段：客户、销售员、下单日期 / 交货日期、币种 / 金额合计、已发数量、已冲销预测数量、优先级
 * 状态：下单 → 审核 → 发货 → 开票 → 回款（逾期为异常态）
 * 操作：新建（唯一主操作）、审核、发货、导出；契约未声明筛选项，筛选区不放假控件
 *
 * 壳层用规范基座四件，不要自己搓标题区（C11 会查「业务屏必须用统一壳」）：
 *   kevinui-screen-shell   页面壳：标题区 / 筛选区 / 内容区 / 底部汇总
 *   kevinui-filter-bar     筛选区：标签 + 控件成对，占列数用 span（1 / 2 / 3）
 *   kevinui-panel          数据面板：标题 / 说明 / 工具条 / 内容 / 空态 / 底部
 *   kevinui-detail-drawer  详情抽屉：portal 到 body，Esc / 遮罩关闭
 *
 * 本文件逐条对应 packages/conformance 的断言：
 *   C01 颜色只写 var(--aui-*, <fallback>)，没有裸 hex
 *   C02 每个 var() 要么是 --aui-*，要么本文件声明，要么带 fallback
 *   C03 不用原生表格标签、原生下拉框、整屏最小高度、无限动效
 *   C04 缓动统一 cubic-bezier(.22,1,.36,1)，并给 prefers-reduced-motion 降级
 *   C05 暗色用 :where(.dark,[data-theme="dark"])
 *   C06 浮层 createPortal(document.body) + 宿主根类名 + data-look + 特异度 0
 *   C07 DataTable 单元格只给 string / number（ReactNode 会渲染成空白列）
 *   C08 不声明遮蔽全局的标识符（样式常量叫 STYLE，不叫 CSS）
 *   C10 CSS 里定义的类名都要在 JSX 里用到
 *   C11 业务屏必须用 kevinui-screen-shell（统一壳）
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { DataTable, type DataColumn, type DataRow, type TagTone } from "./data-table";
import { Button } from "./button";
import { EmptyState } from "./empty-state";
import { KevinuiScreenShell } from "./kevinui-screen-shell";
import { KevinuiFilterBar } from "./kevinui-filter-bar";
import { KevinuiPanel } from "./kevinui-panel";
import { KevinuiDetailDrawer } from "./kevinui-detail-drawer";

export type SalesOrderRecord = {
  id: string;
  customer: string;
  salesperson: string;
  orderDate: string;
  deliveryDate: string;
  currencyCode: string;
  amountTotal: number;
  shippedQty: number;
  reversedForecastQty: number;
  priority: string;
  status: string;
};

const STYLE = `
.klist { --klist-accent: var(--aui-info, #0070d6); display: grid; gap: 12px; min-width: 0; }
.klist__empty { padding: 26px 12px; }
:where(.klist)[data-look="classic"] { --klist-accent: color-mix(in srgb, var(--aui-info, #0070d6) 58%, var(--aui-muted, rgba(0,0,0,.45))); }
:where(.klist)[data-look="clean"] { --klist-accent: var(--aui-info, #0070d6); }
@media (prefers-reduced-motion: reduce) { .klist *, .klist *::before, .klist *::after { animation: none !important; transition: none !important; } }
`;

const STATUS_TONES: Record<string, TagTone> = { 下单: "gray", 审核: "amber", 发货: "blue", 开票: "blue", 回款: "green", 逾期: "amber" };

const SAMPLE: SalesOrderRecord[] = [
  { id: "SO-2026-0301", customer: "华东智造装备有限公司", salesperson: "王建国", orderDate: "2026-03-02", deliveryDate: "2026-03-20", currencyCode: "CNY", amountTotal: 1286000, shippedQty: 320, reversedForecastQty: 0, priority: "高", status: "发货" },
  { id: "SO-2026-0302", customer: "苏州精密传动科技", salesperson: "李静", orderDate: "2026-03-03", deliveryDate: "2026-03-25", currencyCode: "CNY", amountTotal: 458000, shippedQty: 0, reversedForecastQty: 0, priority: "中", status: "下单" },
  { id: "SO-2026-0303", customer: "深圳华星自动化设备", salesperson: "周明", orderDate: "2026-02-26", deliveryDate: "2026-03-14", currencyCode: "CNY", amountTotal: 2150000, shippedQty: 480, reversedForecastQty: 60, priority: "高", status: "开票" },
  { id: "SO-2026-0304", customer: "宁波海达机电股份", salesperson: "孙倩", orderDate: "2026-02-20", deliveryDate: "2026-03-10", currencyCode: "CNY", amountTotal: 736500, shippedQty: 210, reversedForecastQty: 0, priority: "中", status: "回款" },
  { id: "SO-2026-0305", customer: "青岛重工机械集团", salesperson: "陈晨", orderDate: "2026-01-28", deliveryDate: "2026-02-26", currencyCode: "CNY", amountTotal: 1920000, shippedQty: 150, reversedForecastQty: 120, priority: "高", status: "逾期" },
  { id: "SO-2026-0306", customer: "合肥晶控电子科技", salesperson: "张伟", orderDate: "2026-03-05", deliveryDate: "2026-03-28", currencyCode: "USD", amountTotal: 268000, shippedQty: 0, reversedForecastQty: 0, priority: "中", status: "审核" },
  { id: "SO-2026-0307", customer: "成都川仪智能装备", salesperson: "吴强", orderDate: "2026-02-18", deliveryDate: "2026-03-08", currencyCode: "CNY", amountTotal: 512000, shippedQty: 260, reversedForecastQty: 40, priority: "低", status: "回款" },
  { id: "SO-2026-0308", customer: "广州瑞科机器人有限公司", salesperson: "刘芳", orderDate: "2026-03-06", deliveryDate: "2026-04-02", currencyCode: "CNY", amountTotal: 3480000, shippedQty: 0, reversedForecastQty: 0, priority: "高", status: "审核" },
  { id: "SO-2026-0309", customer: "天津渤海数控机床", salesperson: "赵磊", orderDate: "2026-02-12", deliveryDate: "2026-03-04", currencyCode: "CNY", amountTotal: 864000, shippedQty: 120, reversedForecastQty: 0, priority: "中", status: "逾期" },
  { id: "SO-2026-0310", customer: "武汉光谷激光设备", salesperson: "王建国", orderDate: "2026-03-08", deliveryDate: "2026-03-30", currencyCode: "EUR", amountTotal: 145000, shippedQty: 0, reversedForecastQty: 0, priority: "低", status: "下单" },
  { id: "SO-2026-0311", customer: "杭州智汇物联技术", salesperson: "李静", orderDate: "2026-02-24", deliveryDate: "2026-03-18", currencyCode: "CNY", amountTotal: 629000, shippedQty: 180, reversedForecastQty: 30, priority: "中", status: "发货" },
  { id: "SO-2026-0312", customer: "西安航天精密仪器", salesperson: "周明", orderDate: "2026-03-09", deliveryDate: "2026-04-06", currencyCode: "CNY", amountTotal: 1105000, shippedQty: 0, reversedForecastQty: 0, priority: "高", status: "下单" },
];

export function KevinuiSalesOrderList({ className }: { className?: string }) {
  const rootEl = useRef<HTMLDivElement | null>(null);
  const [look, setLook] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  /* classic / clean 由外层决定：壳层要把 data-look 透传到自己的根节点 */
  useEffect(() => {
    setLook(rootEl.current?.closest("[data-look]")?.getAttribute("data-look") ?? null);
  }, []);

  /* 契约的 filters 为空：筛选区不放假控件，列表直接取全量订单 */
  const filtered = useMemo(() => SAMPLE, []);

  const columns = useMemo<DataColumn[]>(() => [
    { key: "customer", label: "客户", type: "title" },
    { key: "status", label: "状态", type: "tag" },
    { key: "salesperson", label: "销售员" },
    { key: "order_date", label: "下单日期 / 交货日期", width: "190px" },
    { key: "currency", label: "币种 / 金额合计", width: "160px" },
    { key: "shipped_qty", label: "已发数量", type: "number", width: "110px" },
    { key: "reversed_forecast_qty", label: "已冲销预测数量", type: "number", width: "140px" },
    { key: "priority", label: "优先级", width: "90px" },
  ], []);

  /* 单元格只给 string / number —— ReactNode 会被上游 text() 当成空值，整列不显示 */
  const rows = useMemo<DataRow[]>(() =>
    filtered.map((r) => ({
      id: r.id,
      customer: r.customer,
      status: r.status,
      salesperson: r.salesperson,
      order_date: `${r.orderDate} / ${r.deliveryDate}`,
      currency: `${r.currencyCode} ${r.amountTotal.toLocaleString("zh-CN")}`,
      shipped_qty: r.shippedQty,
      reversed_forecast_qty: r.reversedForecastQty,
      priority: r.priority,
    })),
    [filtered],
  );

  const open = openId ? SAMPLE.find((r) => r.id === openId) ?? null : null;

  return (
    <KevinuiScreenShell
      rootRef={rootEl}
      className={["klist", className].filter(Boolean).join(" ")}
      look={look}
      title="销售订单列表"
      subtitle="覆盖下单、审核、发货、开票到回款的订单台账，可查看交货日期、发货进度与冲销预测数量。"
      actions={<Button variant="primary" size="sm">新建</Button>}
      filters={
        <KevinuiFilterBar
          fields={[]}
          actions={<Button variant="secondary" size="sm">导出</Button>}
        />
      }
      footer={<span>共 {filtered.length} 条</span>}
    >
      <style href="kevinui-sales-order-list" precedence="default">{STYLE}</style>

      {/* 面板不写 title —— 表头标题由 DataTable 给，避免两个同名标题。
          空态：面板的 empty 只在没有 children 时出现，所以空结果要把 children 传 null。 */}
      <KevinuiPanel
        toolbar={
          <>
            <span>已选 {openId ? 1 : 0} 条</span>
            <Button variant="secondary" size="sm">审核</Button>
            <Button variant="secondary" size="sm">发货</Button>
          </>
        }
        empty={
          <div className="klist__empty">
            <EmptyState title="暂无销售订单" text="新建订单后会在这里显示" />
          </div>
        }
      >
        {filtered.length === 0 ? null : (
          <DataTable
            title="订单明细"
            columns={columns}
            rows={rows}
            tagTones={STATUS_TONES}
            onSelectionChange={(ids) => setOpenId(ids.length === 1 ? ids[0] : null)}
          />
        )}
      </KevinuiPanel>

      <KevinuiDetailDrawer
        open={open !== null}
        title={open ? open.customer : ""}
        subtitle={open ? open.id : ""}
        items={
          open
            ? [
                { label: "订单编号", value: open.id },
                { label: "客户", value: open.customer },
                { label: "销售员", value: open.salesperson },
                { label: "下单日期", value: open.orderDate },
                { label: "交货日期", value: open.deliveryDate },
                { label: "币种", value: open.currencyCode },
                { label: "金额合计", value: `${open.currencyCode} ${open.amountTotal.toLocaleString("zh-CN")}` },
                { label: "已发数量", value: open.shippedQty.toLocaleString("zh-CN") },
                { label: "已冲销预测数量", value: open.reversedForecastQty.toLocaleString("zh-CN") },
                { label: "优先级", value: open.priority },
                { label: "状态", value: open.status },
              ]
            : []
        }
        onClose={() => setOpenId(null)}
      />
    </KevinuiScreenShell>
  );
}
