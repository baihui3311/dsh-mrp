/**
 * 采购订单列表 · 单文件业务屏骨架（KevinUI 合规基线）
 *
 * 契约：slug=kevinui-purchase-list / object=purchase / screen=list
 * 壳层用规范基座四件，不要自己搓标题区（C11 会查「业务屏必须用统一壳」）：
 *   kevinui-screen-shell   页面壳：标题区 / 筛选区 / 内容区 / 底部汇总
 *   kevinui-filter-bar     筛选区：标签 + 控件成对，占列数用 span（1 / 2 / 3）
 *   kevinui-panel          数据面板：标题 / 说明 / 工具条 / 内容 / 空态 / 底部
 *   kevinui-detail-drawer  详情抽屉：portal 到 body，Esc / 遮罩关闭
 *
 * 本屏逐条对应 packages/conformance 的断言：
 *   C01 颜色只写 var(--aui-*, <fallback>)，没有裸 hex
 *   C02 每个 var() 要么是 --aui-*，要么本文件声明，要么带 fallback
 *   C03 不用 <table>、原生 <select>、min-height:100vh、无限动效
 *   C04 缓动统一 cubic-bezier(.22,1,.36,1)，并给 prefers-reduced-motion 降级
 *   C05 暗色用 :where(.dark,[data-theme="dark"])
 *   C07 DataTable 单元格只给 string / number（ReactNode 会渲染成空白列）
 *   C08 不声明遮蔽全局的标识符（样式常量叫 STYLE，不叫 CSS）
 *   C10 CSS 里定义的类名都要在 JSX 里用到
 *   C11 业务屏必须用 kevinui-screen-shell（统一壳）
 *
 * 注：这里的 import 面向复制到 components/ui/ 之后的位置（./data-table 等）。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { DataTable, type DataColumn, type DataRow, type TagTone } from "./data-table";
import { TextField } from "./text-field";
import { Select } from "./select";
import { Button } from "./button";
import { EmptyState } from "./empty-state";
import { KevinuiScreenShell } from "./kevinui-screen-shell";
import { KevinuiFilterBar } from "./kevinui-filter-bar";
import { KevinuiPanel } from "./kevinui-panel";
import { KevinuiDetailDrawer } from "./kevinui-detail-drawer";

export type PurchaseOrder = {
  id: string;
  supplier: string;
  material: string;
  status: string;
  order_qty: number;
  unit_price: number;
  delivery_date: string;
  split_delivery: boolean;
  received_qty: number;
  remaining_qty: number;
  in_transit_qty: number;
  applicant: string;
  biz_date: string;
  currency: string;
  amount_total: number;
};

const STYLE = `
.klist { --klist-accent: var(--aui-info, #0070d6); display: grid; gap: 12px; min-width: 0; }
.klist__empty { padding: 26px 12px; }
:where(.klist)[data-look="classic"] { --klist-accent: color-mix(in srgb, var(--aui-info, #0070d6) 58%, var(--aui-muted, rgba(0,0,0,.45))); }
:where(.klist)[data-look="clean"] { --klist-accent: var(--aui-info, #0070d6); }
@media (prefers-reduced-motion: reduce) { .klist *, .klist *::before, .klist *::after { animation: none !important; transition: none !important; } }
`;

const STATUS_TONES: Record<string, TagTone> = { 草稿: "gray", 审批中: "amber", 已下单: "blue", 部分到货: "amber", 已到货: "green", 已关闭: "gray" };

const formatMoney = (n: number) => `¥${n.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const SAMPLE: PurchaseOrder[] = [
  { id: "PO-2026-0301", supplier: "苏州精工传动有限公司", material: "伺服电机 750W", status: "已下单", order_qty: 120, unit_price: 1850, delivery_date: "2026-03-20", split_delivery: true, received_qty: 0, remaining_qty: 120, in_transit_qty: 60, applicant: "王建国 / 采购部", biz_date: "2026-03-02", currency: "CNY / 13% / 含税", amount_total: 222000 },
  { id: "PO-2026-0302", supplier: "宁波海达电子有限公司", material: "编码器模块 EN-12", status: "审批中", order_qty: 500, unit_price: 68, delivery_date: "2026-03-26", split_delivery: false, received_qty: 0, remaining_qty: 500, in_transit_qty: 0, applicant: "李静 / 供应链管理部", biz_date: "2026-03-05", currency: "CNY / 13% / 含税", amount_total: 34000 },
  { id: "PO-2026-0303", supplier: "深圳华芯微电子有限公司", material: "控制器主板 PCB-A2", status: "部分到货", order_qty: 2000, unit_price: 42.5, delivery_date: "2026-03-18", split_delivery: true, received_qty: 1200, remaining_qty: 800, in_transit_qty: 400, applicant: "周明 / 生产计划部", biz_date: "2026-02-26", currency: "CNY / 13% / 不含税", amount_total: 85000 },
  { id: "PO-2026-0304", supplier: "无锡恒泰新材料有限公司", material: "铝合金外壳 AL-6", status: "已到货", order_qty: 800, unit_price: 96, delivery_date: "2026-03-10", split_delivery: false, received_qty: 800, remaining_qty: 0, in_transit_qty: 0, applicant: "孙倩 / 设备工程部", biz_date: "2026-02-20", currency: "CNY / 13% / 含税", amount_total: 76800 },
  { id: "PO-2026-0305", supplier: "东莞捷讯精密有限公司", material: "减速机 RV-40", status: "草稿", order_qty: 60, unit_price: 2380, delivery_date: "2026-04-08", split_delivery: false, received_qty: 0, remaining_qty: 60, in_transit_qty: 0, applicant: "陈晨 / 研发部", biz_date: "2026-03-09", currency: "CNY / 13% / 含税", amount_total: 142800 },
  { id: "PO-2026-0306", supplier: "合肥晶控光电有限公司", material: "触摸屏 10 寸", status: "部分到货", order_qty: 300, unit_price: 415, delivery_date: "2026-03-22", split_delivery: true, received_qty: 180, remaining_qty: 120, in_transit_qty: 60, applicant: "张伟 / 采购部", biz_date: "2026-02-28", currency: "CNY / 13% / 不含税", amount_total: 124500 },
  { id: "PO-2026-0307", supplier: "常州博远机电有限公司", material: "工业电源 24V", status: "已下单", order_qty: 450, unit_price: 128, delivery_date: "2026-03-28", split_delivery: false, received_qty: 0, remaining_qty: 450, in_transit_qty: 150, applicant: "吴强 / 仓储物流部", biz_date: "2026-03-06", currency: "CNY / 13% / 含税", amount_total: 57600 },
  { id: "PO-2026-0308", supplier: "青岛海川工业有限公司", material: "不锈钢紧固件 M6", status: "已关闭", order_qty: 5000, unit_price: 1.2, delivery_date: "2026-02-25", split_delivery: false, received_qty: 3200, remaining_qty: 1800, in_transit_qty: 0, applicant: "刘芳 / 质量部", biz_date: "2026-02-10", currency: "CNY / 13% / 含税", amount_total: 6000 },
  { id: "PO-2026-0309", supplier: "天津瑞通线缆有限公司", material: "屏蔽电缆 RVVP-4", status: "已到货", order_qty: 3000, unit_price: 8.6, delivery_date: "2026-03-06", split_delivery: false, received_qty: 3000, remaining_qty: 0, in_transit_qty: 0, applicant: "赵磊 / 采购部", biz_date: "2026-02-18", currency: "CNY / 13% / 含税", amount_total: 25800 },
  { id: "PO-2026-0310", supplier: "成都天宇软件有限公司", material: "MES 接口授权", status: "审批中", order_qty: 12, unit_price: 3200, delivery_date: "2026-04-02", split_delivery: false, received_qty: 0, remaining_qty: 12, in_transit_qty: 0, applicant: "何婷 / 供应链管理部", biz_date: "2026-03-10", currency: "CNY / 6% / 含税", amount_total: 38400 },
];

const STATUSES = ["全部", "草稿", "审批中", "已下单", "部分到货", "已到货", "已关闭"];
const SUPPLIERS = ["全部", ...SAMPLE.map((r) => r.supplier)];

export function KevinuiPurchaseList({ className }: { className?: string }) {
  const rootEl = useRef<HTMLDivElement | null>(null);
  const [look, setLook] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [status, setStatus] = useState("全部");
  const [supplier, setSupplier] = useState("全部");
  const [openId, setOpenId] = useState<string | null>(null);

  /* classic / clean 由外层决定：壳层要把 data-look 透传到自己的根节点 */
  useEffect(() => {
    setLook(rootEl.current?.closest("[data-look]")?.getAttribute("data-look") ?? null);
  }, []);

  const filtered = useMemo(
    () => SAMPLE.filter((r) =>
      (status === "全部" || r.status === status) &&
      (supplier === "全部" || r.supplier === supplier) &&
      (keyword.trim() === "" || `${r.id} ${r.supplier} ${r.material} ${r.applicant}`.toLowerCase().includes(keyword.trim().toLowerCase())),
    ),
    [keyword, status, supplier],
  );

  const totalAmount = useMemo(() => filtered.reduce((sum, r) => sum + r.amount_total, 0), [filtered]);

  const columns = useMemo<DataColumn[]>(() => [
    { key: "supplier", label: "供应商", type: "title" },
    { key: "material", label: "物料" },
    { key: "status", label: "状态", type: "tag" },
    { key: "order_qty", label: "订单数量", type: "number", width: "110px" },
    { key: "unit_price", label: "单价", type: "number", width: "120px" },
    { key: "amount_total", label: "金额合计", type: "number", width: "130px" },
    { key: "delivery_date", label: "交货日期", width: "110px" },
    { key: "split_delivery", label: "分批到货", width: "90px" },
    { key: "received_qty", label: "已收数量", type: "number", width: "110px" },
    { key: "remaining_qty", label: "剩余数量", type: "number", width: "110px" },
    { key: "in_transit_qty", label: "在途数量", type: "number", width: "110px" },
    { key: "applicant", label: "申请人 / 部门" },
    { key: "biz_date", label: "业务日期", width: "110px" },
    { key: "currency", label: "币种 / 税率 / 含税", width: "150px" },
  ], []);

  /* 单元格只给 string / number —— ReactNode 会被上游 text() 当成空值，整列不显示 */
  const rows = useMemo<DataRow[]>(() =>
    filtered.map((r) => ({
      id: r.id,
      supplier: r.supplier,
      material: r.material,
      status: r.status,
      order_qty: r.order_qty,
      unit_price: r.unit_price,
      amount_total: r.amount_total,
      delivery_date: r.delivery_date,
      split_delivery: r.split_delivery ? "是" : "否",
      received_qty: r.received_qty,
      remaining_qty: r.remaining_qty,
      in_transit_qty: r.in_transit_qty,
      applicant: r.applicant,
      biz_date: r.biz_date,
      currency: r.currency,
    })),
    [filtered],
  );

  const open = openId ? SAMPLE.find((r) => r.id === openId) ?? null : null;

  return (
    <KevinuiScreenShell
      rootRef={rootEl}
      className={["klist", className].filter(Boolean).join(" ")}
      look={look}
      title="采购订单列表"
      subtitle="按供应商与物料登记的采购订单，可跟踪审批、下单、分批到货与收货进度。"
      actions={
        <>
          <Button variant="primary" size="sm">新建</Button>
          <Button variant="secondary" size="sm">导出</Button>
        </>
      }
      filters={
        <KevinuiFilterBar
          fields={[
            { label: "关键词", children: <TextField placeholder="订单号 / 供应商 / 物料 / 申请人" value={keyword} onChange={(e) => setKeyword(e.target.value)} /> },
            { label: "状态", children: <Select options={STATUSES.map((s) => ({ value: s, label: s }))} value={status} onChange={(v) => setStatus(v)} /> },
            { label: "供应商", children: <Select options={SUPPLIERS.map((s) => ({ value: s, label: s }))} value={supplier} onChange={(v) => setSupplier(v)} /> },
          ]}
          actions={
            <Button variant="secondary" size="sm" onClick={() => { setKeyword(""); setStatus("全部"); setSupplier("全部"); }}>重置</Button>
          }
        />
      }
      footer={<span>共 {filtered.length} 条 · 金额合计 {formatMoney(totalAmount)}</span>}
    >
      <style href="kevinui-purchase-list" precedence="default">{STYLE}</style>

      {/* 面板不写 title —— 表头标题由 DataTable 给，避免两个同名标题。
          空态：面板的 empty 只在没有 children 时出现，所以空结果要把 children 传 null。 */}
      <KevinuiPanel
        toolbar={
          <>
            <span>已选 {openId ? 1 : 0} 条</span>
            <Button variant="secondary" size="sm">提交</Button>
            <Button variant="secondary" size="sm">审批</Button>
            <Button variant="secondary" size="sm">下单</Button>
            <Button variant="secondary" size="sm">收货</Button>
            <Button variant="secondary" size="sm">关闭</Button>
            <Button variant="ghost" size="sm">作废</Button>
          </>
        }
        empty={
          <div className="klist__empty">
            <EmptyState title="没有匹配的采购订单" text="换个关键词或筛选条件再试" />
          </div>
        }
      >
        {filtered.length === 0 ? null : (
          <DataTable
            title="采购订单明细"
            columns={columns}
            rows={rows}
            tagTones={STATUS_TONES}
            onSelectionChange={(ids) => setOpenId(ids.length === 1 ? ids[0] : null)}
          />
        )}
      </KevinuiPanel>

      <KevinuiDetailDrawer
        open={open !== null}
        title={open ? open.supplier : ""}
        subtitle={open ? open.id : ""}
        items={
          open
            ? [
                { label: "订单编号", value: open.id },
                { label: "供应商", value: open.supplier },
                { label: "物料", value: open.material },
                { label: "状态", value: open.status },
                { label: "订单数量", value: open.order_qty.toLocaleString("zh-CN") },
                { label: "单价", value: formatMoney(open.unit_price) },
                { label: "金额合计", value: formatMoney(open.amount_total) },
                { label: "交货日期", value: open.delivery_date },
                { label: "分批到货", value: open.split_delivery ? "是" : "否" },
                { label: "已收数量", value: open.received_qty.toLocaleString("zh-CN") },
                { label: "剩余数量", value: open.remaining_qty.toLocaleString("zh-CN") },
                { label: "在途数量", value: open.in_transit_qty.toLocaleString("zh-CN") },
                { label: "申请人 / 部门", value: open.applicant },
                { label: "业务日期", value: open.biz_date },
                { label: "币种 / 税率 / 含税", value: open.currency },
              ]
            : []
        }
        onClose={() => setOpenId(null)}
      />
    </KevinuiScreenShell>
  );
}
