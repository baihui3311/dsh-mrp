import { useEffect, useMemo, useRef, useState } from "react";
import { DataTable, type DataColumn, type DataRow, type TagTone } from "./data-table";
import { Button } from "./button";
import { EmptyState } from "./empty-state";
import { KevinuiScreenShell } from "./kevinui-screen-shell";
import { KevinuiFilterBar } from "./kevinui-filter-bar";
import { KevinuiPanel } from "./kevinui-panel";
import { KevinuiDetailDrawer } from "./kevinui-detail-drawer";

export type MrpDemandRecord = {
  id: string;
  run_id: string;
  material: string;
  demand_period: string;
  gross: number;
  on_hand: number;
  valid_in_transit: number;
  safety_stock: number;
  net: number;
  suggest_qty: number;
  demand_date: string;
  suggest_order_date: string;
  action: string;
};

const STYLE = `
.klist { --klist-accent: var(--aui-info, #0070d6); display: grid; gap: 12px; min-width: 0; }
.klist__empty { padding: 26px 12px; }
:where(.klist)[data-look="classic"] { --klist-accent: color-mix(in srgb, var(--aui-info, #0070d6) 58%, var(--aui-muted, rgba(0,0,0,.45))); }
:where(.klist)[data-look="clean"] { --klist-accent: var(--aui-info, #0070d6); }
@media (prefers-reduced-motion: reduce) { .klist *, .klist *::before, .klist *::after { animation: none !important; transition: none !important; } }
`;

const STATUS_TONES: Record<string, TagTone> = { 建议采购: "blue", 建议生产: "amber", 满足: "green", 缺料: "amber" };

const SAMPLE: MrpDemandRecord[] = [
  { id: "MRP-DMD-0001", run_id: "MRP-20260302-01", material: "MAT-100231 · 中控主板 KX-300", demand_period: "2026-03-02 ~ 2026-03-08", gross: 480, on_hand: 160, valid_in_transit: 120, safety_stock: 80, net: 280, suggest_qty: 300, demand_date: "2026-03-08", suggest_order_date: "2026-02-26", action: "建议采购" },
  { id: "MRP-DMD-0002", run_id: "MRP-20260302-01", material: "MAT-100245 · 电源模块 PW-5", demand_period: "2026-03-02 ~ 2026-03-08", gross: 320, on_hand: 90, valid_in_transit: 60, safety_stock: 60, net: 230, suggest_qty: 240, demand_date: "2026-03-06", suggest_order_date: "2026-03-01", action: "建议生产" },
  { id: "MRP-DMD-0003", run_id: "MRP-20260302-01", material: "MAT-100118 · 显示模组 DM-7", demand_period: "2026-03-02 ~ 2026-03-08", gross: 180, on_hand: 140, valid_in_transit: 20, safety_stock: 30, net: 50, suggest_qty: 60, demand_date: "2026-03-05", suggest_order_date: "2026-02-27", action: "建议采购" },
  { id: "MRP-DMD-0004", run_id: "MRP-20260302-01", material: "MAT-100302 · 线束总成 HN-11", demand_period: "2026-03-09 ~ 2026-03-15", gross: 240, on_hand: 120, valid_in_transit: 40, safety_stock: 30, net: 110, suggest_qty: 120, demand_date: "2026-03-12", suggest_order_date: "2026-03-04", action: "缺料" },
  { id: "MRP-DMD-0005", run_id: "MRP-20260302-01", material: "MAT-100087 · 控制器总成 KC-12", demand_period: "2026-03-09 ~ 2026-03-15", gross: 100, on_hand: 90, valid_in_transit: 30, safety_stock: 20, net: 0, suggest_qty: 0, demand_date: "2026-03-10", suggest_order_date: "2026-03-10", action: "满足" },
  { id: "MRP-DMD-0006", run_id: "MRP-20260302-01", material: "MAT-100416 · 传感组件 SN-2", demand_period: "2026-03-09 ~ 2026-03-15", gross: 600, on_hand: 150, valid_in_transit: 100, safety_stock: 120, net: 470, suggest_qty: 480, demand_date: "2026-03-14", suggest_order_date: "2026-03-02", action: "建议生产" },
  { id: "MRP-DMD-0007", run_id: "MRP-20260303-01", material: "MAT-100520 · 边缘采集盒 EC-4", demand_period: "2026-03-16 ~ 2026-03-22", gross: 90, on_hand: 60, valid_in_transit: 20, safety_stock: 30, net: 40, suggest_qty: 40, demand_date: "2026-03-18", suggest_order_date: "2026-03-10", action: "缺料" },
  { id: "MRP-DMD-0008", run_id: "MRP-20260303-01", material: "MAT-100633 · 人机界面 HMI-5", demand_period: "2026-03-16 ~ 2026-03-22", gross: 150, on_hand: 140, valid_in_transit: 40, safety_stock: 30, net: 0, suggest_qty: 0, demand_date: "2026-03-20", suggest_order_date: "2026-03-20", action: "满足" },
  { id: "MRP-DMD-0009", run_id: "MRP-20260303-01", material: "MAT-100709 · 专用夹具 FG-2", demand_period: "2026-03-16 ~ 2026-03-22", gross: 40, on_hand: 12, valid_in_transit: 8, safety_stock: 10, net: 30, suggest_qty: 30, demand_date: "2026-03-17", suggest_order_date: "2026-03-06", action: "建议采购" },
  { id: "MRP-DMD-0010", run_id: "MRP-20260303-01", material: "MAT-100812 · 网关模块 GW-8", demand_period: "2026-03-16 ~ 2026-03-22", gross: 260, on_hand: 80, valid_in_transit: 50, safety_stock: 60, net: 190, suggest_qty: 200, demand_date: "2026-03-21", suggest_order_date: "2026-03-05", action: "建议生产" },
];

export function KevinuiMrpDemandList({ className }: { className?: string }) {
  const rootEl = useRef<HTMLDivElement | null>(null);
  const [look, setLook] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  /* classic / clean 由外层决定：壳层要把 data-look 透传到自己的根节点 */
  useEffect(() => {
    setLook(rootEl.current?.closest("[data-look]")?.getAttribute("data-look") ?? null);
  }, []);

  const columns = useMemo<DataColumn[]>(() => [
    { key: "run_id", label: "运算批次", width: "150px" },
    { key: "material", label: "物料", type: "title", width: "240px" },
    { key: "demand_period", label: "需求期间", width: "190px" },
    { key: "gross", label: "毛需求", type: "number", width: "100px" },
    { key: "on_hand", label: "可用库存", type: "number", width: "110px" },
    { key: "valid_in_transit", label: "有效在途", type: "number", width: "110px" },
    { key: "safety_stock", label: "安全库存", type: "number", width: "110px" },
    { key: "net", label: "净需求", type: "number", width: "100px" },
    { key: "suggest_qty", label: "建议数量", type: "number", width: "110px" },
    { key: "demand_date", label: "需求日期", width: "120px" },
    { key: "suggest_order_date", label: "建议下单日", width: "130px" },
    { key: "action", label: "建议行动", type: "tag", width: "120px" },
  ], []);

  /* 单元格只给 string / number —— ReactNode 会被上游 text() 当成空值，整列不显示 */
  const rows = useMemo<DataRow[]>(() =>
    SAMPLE.map((r) => ({
      id: r.id,
      run_id: r.run_id,
      material: r.material,
      demand_period: r.demand_period,
      gross: r.gross,
      on_hand: r.on_hand,
      valid_in_transit: r.valid_in_transit,
      safety_stock: r.safety_stock,
      net: r.net,
      suggest_qty: r.suggest_qty,
      demand_date: r.demand_date,
      suggest_order_date: r.suggest_order_date,
      action: r.action,
    })),
    [],
  );

  const open = openId ? SAMPLE.find((r) => r.id === openId) ?? null : null;

  return (
    <KevinuiScreenShell
      rootRef={rootEl}
      className={["klist", className].filter(Boolean).join(" ")}
      look={look}
      title="MRP 运算结果列表"
      subtitle="按运算批次查看物料毛需求、库存与在途，识别净需求并形成采购或生产建议。"
      actions={<Button variant="primary" size="sm">运行运算</Button>}
      filters={<KevinuiFilterBar fields={[]} actions={null} />}
      footer={<span>共 {SAMPLE.length.toLocaleString("zh-CN")} 条</span>}
    >
      <style href="kevinui-mrp-demand-list" precedence="default">{STYLE}</style>

      {/* 面板不写 title —— 表头标题由 DataTable 给，避免两个同名标题。
          空态：面板的 empty 只在没有 children 时出现，所以空结果要把 children 传 null。 */}
      <KevinuiPanel
        toolbar={
          <>
            <span>已选 {(openId ? 1 : 0).toLocaleString("zh-CN")} 条</span>
            <Button variant="secondary" size="sm">生成采购申请</Button>
            <Button variant="secondary" size="sm">生成生产工单</Button>
            <Button variant="ghost" size="sm">导出</Button>
          </>
        }
        empty={
          <div className="klist__empty">
            <EmptyState title="暂无 MRP 运算结果" text="运行运算后，需求明细会显示在这里" />
          </div>
        }
      >
        {rows.length === 0 ? null : (
          <DataTable
            title="MRP 需求明细"
            columns={columns}
            rows={rows}
            tagTones={STATUS_TONES}
            onSelectionChange={(ids) => setOpenId(ids.length === 1 ? ids[0] : null)}
          />
        )}
      </KevinuiPanel>

      <KevinuiDetailDrawer
        open={open !== null}
        title={open ? open.material : ""}
        subtitle={open ? open.run_id : ""}
        items={
          open
            ? [
                { label: "运算批次", value: open.run_id },
                { label: "物料", value: open.material },
                { label: "需求期间", value: open.demand_period },
                { label: "毛需求", value: open.gross.toLocaleString("zh-CN") },
                { label: "可用库存", value: open.on_hand.toLocaleString("zh-CN") },
                { label: "有效在途", value: open.valid_in_transit.toLocaleString("zh-CN") },
                { label: "安全库存", value: open.safety_stock.toLocaleString("zh-CN") },
                { label: "净需求", value: open.net.toLocaleString("zh-CN") },
                { label: "建议数量", value: open.suggest_qty.toLocaleString("zh-CN") },
                { label: "需求日期", value: open.demand_date },
                { label: "建议下单日", value: open.suggest_order_date },
                { label: "建议行动", value: open.action },
              ]
            : []
        }
        onClose={() => setOpenId(null)}
      />
    </KevinuiScreenShell>
  );
}
