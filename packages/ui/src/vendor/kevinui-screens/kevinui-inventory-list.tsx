/**
 * 库存台账与出入库列表 · 单文件业务屏（KevinUI 合规基线）
 *
 * 壳层用规范基座四件：kevinui-screen-shell / kevinui-filter-bar / kevinui-panel / data-table，
 * 详情用 kevinui-detail-drawer（portal 到 body，Esc / 遮罩关闭）。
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

export type InventoryRecord = {
  id: string;
  warehouse: string;
  location: string;
  batch: string;
  status: string;
  on_hand: number;
  reserved_qty: number;
  locked_qty: number;
  in_transit_qty: number;
  available_qty: number;
  safety_stock: number;
  inventory_age: number;
};

const STYLE = `
.klist { --klist-accent: var(--aui-info, #0070d6); display: grid; gap: 12px; min-width: 0; }
.klist__empty { padding: 26px 12px; }
:where(.klist)[data-look="classic"] { --klist-accent: color-mix(in srgb, var(--aui-info, #0070d6) 58%, var(--aui-muted, rgba(0,0,0,.45))); }
:where(.klist)[data-look="clean"] { --klist-accent: var(--aui-info, #0070d6); }
@media (prefers-reduced-motion: reduce) { .klist *, .klist *::before, .klist *::after { animation: none !important; transition: none !important; } }
`;

const STATUS_TONES: Record<string, TagTone> = { 草稿: "gray", 已过账: "green", 已作废: "amber" };

const SAMPLE: InventoryRecord[] = [
  { id: "INV-2026-0101", warehouse: "华东中心仓", location: "A-01-02", batch: "B261101-01", status: "已过账", on_hand: 1200, reserved_qty: 180, locked_qty: 60, in_transit_qty: 300, available_qty: 960, safety_stock: 500, inventory_age: 18 },
  { id: "INV-2026-0102", warehouse: "华南分仓", location: "B-02-05", batch: "B261102-02", status: "已过账", on_hand: 860, reserved_qty: 120, locked_qty: 40, in_transit_qty: 0, available_qty: 700, safety_stock: 400, inventory_age: 26 },
  { id: "INV-2026-0103", warehouse: "原料一仓", location: "C-01-08", batch: "B261103-03", status: "草稿", on_hand: 2400, reserved_qty: 0, locked_qty: 150, in_transit_qty: 600, available_qty: 2250, safety_stock: 1000, inventory_age: 9 },
  { id: "INV-2026-0104", warehouse: "成品二仓", location: "D-03-01", batch: "B261104-04", status: "已过账", on_hand: 520, reserved_qty: 200, locked_qty: 0, in_transit_qty: 120, available_qty: 320, safety_stock: 350, inventory_age: 41 },
  { id: "INV-2026-0105", warehouse: "华东中心仓", location: "A-02-11", batch: "B261105-05", status: "已过账", on_hand: 1500, reserved_qty: 260, locked_qty: 90, in_transit_qty: 0, available_qty: 1150, safety_stock: 600, inventory_age: 33 },
  { id: "INV-2026-0106", warehouse: "西南分仓", location: "E-01-04", batch: "B261106-06", status: "草稿", on_hand: 640, reserved_qty: 60, locked_qty: 20, in_transit_qty: 200, available_qty: 560, safety_stock: 300, inventory_age: 15 },
  { id: "INV-2026-0107", warehouse: "原料一仓", location: "C-02-03", batch: "B261107-07", status: "已过账", on_hand: 3200, reserved_qty: 400, locked_qty: 0, in_transit_qty: 800, available_qty: 2800, safety_stock: 1500, inventory_age: 6 },
  { id: "INV-2026-0108", warehouse: "成品二仓", location: "D-01-07", batch: "B261108-08", status: "已作废", on_hand: 280, reserved_qty: 0, locked_qty: 80, in_transit_qty: 0, available_qty: 200, safety_stock: 250, inventory_age: 58 },
  { id: "INV-2026-0109", warehouse: "华南分仓", location: "B-03-09", batch: "B261109-09", status: "已过账", on_hand: 1080, reserved_qty: 140, locked_qty: 30, in_transit_qty: 150, available_qty: 910, safety_stock: 450, inventory_age: 21 },
  { id: "INV-2026-0110", warehouse: "西南分仓", location: "E-02-06", batch: "B261110-10", status: "草稿", on_hand: 750, reserved_qty: 90, locked_qty: 0, in_transit_qty: 0, available_qty: 660, safety_stock: 320, inventory_age: 12 },
  { id: "INV-2026-0111", warehouse: "华东中心仓", location: "A-03-06", batch: "B261111-11", status: "已作废", on_hand: 430, reserved_qty: 30, locked_qty: 10, in_transit_qty: 60, available_qty: 390, safety_stock: 260, inventory_age: 47 },
];

const WAREHOUSES = ["全部", "华东中心仓", "华南分仓", "西南分仓", "原料一仓", "成品二仓"];
const LOCATIONS = ["全部", "A-01-02", "A-02-11", "A-03-06", "B-02-05", "B-03-09", "C-01-08", "C-02-03", "D-01-07", "D-03-01", "E-01-04", "E-02-06"];
const STATUSES = ["全部", "草稿", "已过账", "已作废"];

export function KevinuiInventoryList({ className }: { className?: string }) {
  const rootEl = useRef<HTMLDivElement | null>(null);
  const [look, setLook] = useState<string | null>(null);
  const [batch, setBatch] = useState("");
  const [warehouse, setWarehouse] = useState("全部");
  const [location, setLocation] = useState("全部");
  const [status, setStatus] = useState("全部");
  const [openId, setOpenId] = useState<string | null>(null);

  /* classic / clean 由外层决定：壳层要把 data-look 透传到自己的根节点 */
  useEffect(() => {
    setLook(rootEl.current?.closest("[data-look]")?.getAttribute("data-look") ?? null);
  }, []);

  const filtered = useMemo(
    () => SAMPLE.filter((r) =>
      (warehouse === "全部" || r.warehouse === warehouse) &&
      (location === "全部" || r.location === location) &&
      (status === "全部" || r.status === status) &&
      (batch.trim() === "" || r.batch.toLowerCase().includes(batch.trim().toLowerCase())),
    ),
    [batch, warehouse, location, status],
  );

  const columns = useMemo<DataColumn[]>(() => [
    { key: "warehouse", label: "仓库" },
    { key: "location", label: "库位" },
    { key: "batch", label: "批次", type: "title" },
    { key: "status", label: "状态", type: "tag" },
    { key: "on_hand", label: "现存量", type: "number", width: "100px" },
    { key: "reserved_qty", label: "预留量", type: "number", width: "100px" },
    { key: "locked_qty", label: "锁定量", type: "number", width: "100px" },
    { key: "in_transit_qty", label: "在途量", type: "number", width: "100px" },
    { key: "available_qty", label: "可用量", type: "number", width: "100px" },
    { key: "safety_stock", label: "安全库存", type: "number", width: "100px" },
    { key: "inventory_age", label: "库龄", type: "number", width: "80px" },
  ], []);

  /* 单元格只给 string / number —— ReactNode 会被上游 text() 当成空值，整列不显示 */
  const rows = useMemo<DataRow[]>(() =>
    filtered.map((r) => ({
      id: r.id,
      warehouse: r.warehouse,
      location: r.location,
      batch: r.batch,
      status: r.status,
      on_hand: r.on_hand,
      reserved_qty: r.reserved_qty,
      locked_qty: r.locked_qty,
      in_transit_qty: r.in_transit_qty,
      available_qty: r.available_qty,
      safety_stock: r.safety_stock,
      inventory_age: r.inventory_age,
    })),
    [filtered],
  );

  const open = openId ? SAMPLE.find((r) => r.id === openId) ?? null : null;

  return (
    <KevinuiScreenShell
      rootRef={rootEl}
      className={["klist", className].filter(Boolean).join(" ")}
      look={look}
      title="库存台账与出入库列表"
      subtitle="按仓库、库位与批次登记现存量、预留量、锁定量与在途量，可筛选仓库、库位、批次与状态。"
      actions={
        <>
          <Button variant="secondary" size="sm">过账</Button>
          <Button variant="secondary" size="sm">作废</Button>
          <Button variant="ghost" size="sm">盘点</Button>
          <Button variant="ghost" size="sm">导出</Button>
          <Button variant="primary" size="sm">新建</Button>
        </>
      }
      filters={
        <KevinuiFilterBar
          fields={[
            { label: "仓库", children: <Select options={WAREHOUSES.map((w) => ({ value: w, label: w }))} value={warehouse} onChange={(v) => setWarehouse(v)} /> },
            { label: "库位", children: <Select options={LOCATIONS.map((l) => ({ value: l, label: l }))} value={location} onChange={(v) => setLocation(v)} /> },
            { label: "批次", children: <TextField placeholder="批次号" value={batch} onChange={(e) => setBatch(e.target.value)} /> },
            { label: "状态", children: <Select options={STATUSES.map((s) => ({ value: s, label: s }))} value={status} onChange={(v) => setStatus(v)} /> },
          ]}
          actions={
            <Button variant="secondary" size="sm" onClick={() => { setBatch(""); setWarehouse("全部"); setLocation("全部"); setStatus("全部"); }}>重置</Button>
          }
        />
      }
      footer={<span>共 {filtered.length} 条</span>}
    >
      <style href="kevinui-inventory-list" precedence="default">{STYLE}</style>

      {/* 面板不写 title —— 表头标题由 DataTable 给，避免两个同名标题。
          空态：面板的 empty 只在没有 children 时出现，所以空结果要把 children 传 null。 */}
      <KevinuiPanel
        toolbar={<span>已选 {openId ? 1 : 0} 条</span>}
        empty={
          <div className="klist__empty">
            <EmptyState title="没有匹配的记录" text="换个批次或筛选条件再试" />
          </div>
        }
      >
        {filtered.length === 0 ? null : (
          <DataTable
            title="库存清单"
            columns={columns}
            rows={rows}
            tagTones={STATUS_TONES}
            onSelectionChange={(ids) => setOpenId(ids.length === 1 ? ids[0] : null)}
          />
        )}
      </KevinuiPanel>

      <KevinuiDetailDrawer
        open={open !== null}
        title={open ? open.batch : ""}
        subtitle={open ? open.id : ""}
        items={
          open
            ? [
                { label: "编号", value: open.id },
                { label: "仓库", value: open.warehouse },
                { label: "库位", value: open.location },
                { label: "批次", value: open.batch },
                { label: "状态", value: open.status },
                { label: "现存量", value: open.on_hand.toLocaleString("zh-CN") },
                { label: "预留量", value: open.reserved_qty.toLocaleString("zh-CN") },
                { label: "锁定量", value: open.locked_qty.toLocaleString("zh-CN") },
                { label: "在途量", value: open.in_transit_qty.toLocaleString("zh-CN") },
                { label: "可用量", value: open.available_qty.toLocaleString("zh-CN") },
                { label: "安全库存", value: open.safety_stock.toLocaleString("zh-CN") },
                { label: "库龄", value: `${open.inventory_age} 天` },
              ]
            : []
        }
        onClose={() => setOpenId(null)}
      />
    </KevinuiScreenShell>
  );
}
