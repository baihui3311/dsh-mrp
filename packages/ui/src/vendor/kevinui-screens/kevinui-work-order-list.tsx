/**
 * 生产工单与报工列表 · 单文件业务屏（KevinUI 合规基线）
 *
 * 契约：kevinui-work-order-list / work_order
 *   字段  product · plan_qty（计划数量 / 已报工数量）· issued_qty · stocked_qty · workshop
 *         kitting_rate · plan_start（计划开工 / 完工日期）· actual_start_date · actual_end_date
 *   状态  计划 / 已下达 / 生产中 / 已完工 / 已关闭（关闭即作废，不再参与报工与齐套统计）
 *   操作  下达 / 报工 / 完工 / 关闭 / 导出 —— 报工是本屏唯一主操作
 *   筛选  契约未定义筛选项，筛选区留空
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { DataTable, type DataColumn, type DataRow, type TagTone } from "./data-table";
import { Button } from "./button";
import { EmptyState } from "./empty-state";
import { KevinuiScreenShell } from "./kevinui-screen-shell";
import { KevinuiFilterBar } from "./kevinui-filter-bar";
import { KevinuiPanel } from "./kevinui-panel";
import { KevinuiDetailDrawer } from "./kevinui-detail-drawer";

export type WorkOrderRecord = {
  id: string;
  product: string;
  status: string;
  plan_qty: number;
  reported_qty: number;
  issued_qty: number;
  stocked_qty: number;
  workshop: string;
  kitting_rate: number;
  plan_start: string;
  actual_start_date: string;
  actual_end_date: string;
};

const STYLE = `
.klist { --klist-accent: var(--aui-info, #0070d6); display: grid; gap: 12px; min-width: 0; }
.klist__empty { padding: 26px 12px; }
:where(.klist)[data-look="classic"] { --klist-accent: color-mix(in srgb, var(--aui-info, #0070d6) 58%, var(--aui-muted, rgba(0,0,0,.45))); }
:where(.klist)[data-look="clean"] { --klist-accent: var(--aui-info, #0070d6); }
@media (prefers-reduced-motion: reduce) { .klist *, .klist *::before, .klist *::after { animation: none !important; transition: none !important; } }
`;

const STATUS_TONES: Record<string, TagTone> = { 计划: "gray", 已下达: "amber", 生产中: "blue", 已完工: "green", 已关闭: "gray" };

const SAMPLE: WorkOrderRecord[] = [
  { id: "WO-2026-0301", product: "中控主机 KX-300", status: "生产中", plan_qty: 1200, reported_qty: 860, issued_qty: 1200, stocked_qty: 0, workshop: "总装一车间 / A 线", kitting_rate: 100, plan_start: "03-02 ~ 03-08", actual_start_date: "03-02", actual_end_date: "未完工" },
  { id: "WO-2026-0302", product: "网关模块 GW-8", status: "已完工", plan_qty: 2400, reported_qty: 2400, issued_qty: 2400, stocked_qty: 2400, workshop: "电装车间 / 贴片一线", kitting_rate: 100, plan_start: "02-24 ~ 03-01", actual_start_date: "02-24", actual_end_date: "03-01" },
  { id: "WO-2026-0303", product: "电源板 PW-5", status: "计划", plan_qty: 3000, reported_qty: 0, issued_qty: 0, stocked_qty: 0, workshop: "电装车间 / 贴片二线", kitting_rate: 62.5, plan_start: "03-09 ~ 03-14", actual_start_date: "未开工", actual_end_date: "未完工" },
  { id: "WO-2026-0304", product: "传感组件 SN-2", status: "已下达", plan_qty: 1800, reported_qty: 0, issued_qty: 900, stocked_qty: 0, workshop: "电装车间 / 插件线", kitting_rate: 85, plan_start: "03-05 ~ 03-10", actual_start_date: "未开工", actual_end_date: "未完工" },
  { id: "WO-2026-0305", product: "显示模组 DM-7", status: "生产中", plan_qty: 960, reported_qty: 420, issued_qty: 960, stocked_qty: 0, workshop: "总装二车间 / B 线", kitting_rate: 100, plan_start: "03-03 ~ 03-07", actual_start_date: "03-03", actual_end_date: "未完工" },
  { id: "WO-2026-0306", product: "控制器总成 KC-12", status: "已完工", plan_qty: 600, reported_qty: 600, issued_qty: 600, stocked_qty: 540, workshop: "总装一车间 / A 线", kitting_rate: 100, plan_start: "02-20 ~ 02-27", actual_start_date: "02-20", actual_end_date: "02-27" },
  { id: "WO-2026-0307", product: "线束总成 HN-11", status: "计划", plan_qty: 1500, reported_qty: 0, issued_qty: 0, stocked_qty: 0, workshop: "线束车间 / 裁压线", kitting_rate: 45, plan_start: "03-11 ~ 03-16", actual_start_date: "未开工", actual_end_date: "未完工" },
  { id: "WO-2026-0308", product: "人机界面 HMI-5", status: "已关闭", plan_qty: 480, reported_qty: 480, issued_qty: 480, stocked_qty: 480, workshop: "总装二车间 / B 线", kitting_rate: 100, plan_start: "02-16 ~ 02-22", actual_start_date: "02-16", actual_end_date: "02-22" },
  { id: "WO-2026-0309", product: "边缘采集盒 EC-4", status: "生产中", plan_qty: 800, reported_qty: 130, issued_qty: 800, stocked_qty: 0, workshop: "总装一车间 / C 线", kitting_rate: 100, plan_start: "03-04 ~ 03-11", actual_start_date: "03-04", actual_end_date: "未完工" },
  { id: "WO-2026-0310", product: "专用夹具 FG-2", status: "已关闭", plan_qty: 60, reported_qty: 60, issued_qty: 60, stocked_qty: 60, workshop: "装备车间 / 机加线", kitting_rate: 100, plan_start: "02-10 ~ 02-14", actual_start_date: "02-10", actual_end_date: "02-14" },
  { id: "WO-2026-0311", product: "伺服驱动板 SD-6", status: "已下达", plan_qty: 1200, reported_qty: 0, issued_qty: 1200, stocked_qty: 0, workshop: "电装车间 / 贴片一线", kitting_rate: 100, plan_start: "03-06 ~ 03-12", actual_start_date: "未开工", actual_end_date: "未完工" },
  { id: "WO-2026-0312", product: "冷却风扇模组 CF-3", status: "已完工", plan_qty: 2000, reported_qty: 2000, issued_qty: 2000, stocked_qty: 1850, workshop: "总装二车间 / C 线", kitting_rate: 100, plan_start: "02-18 ~ 02-25", actual_start_date: "02-18", actual_end_date: "02-25" },
];

export function KevinuiWorkOrderList({ className }: { className?: string }) {
  const rootEl = useRef<HTMLDivElement | null>(null);
  const [look, setLook] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  /* classic / clean 由外层决定：壳层要把 data-look 透传到自己的根节点 */
  useEffect(() => {
    setLook(rootEl.current?.closest("[data-look]")?.getAttribute("data-look") ?? null);
  }, []);

  const columns = useMemo<DataColumn[]>(() => [
    { key: "product", label: "产品", type: "title" },
    { key: "status", label: "状态", type: "tag" },
    { key: "plan_qty", label: "计划数量 / 已报工数量", width: "150px" },
    { key: "issued_qty", label: "已领数量", type: "number", width: "110px" },
    { key: "stocked_qty", label: "已入库数量", type: "number", width: "110px" },
    { key: "workshop", label: "车间 / 产线" },
    { key: "kitting_rate", label: "齐套率", width: "96px" },
    { key: "plan_start", label: "计划开工 / 完工日期", width: "150px" },
    { key: "actual_start_date", label: "实际开工日期", width: "120px" },
    { key: "actual_end_date", label: "实际完工日期", width: "120px" },
  ], []);

  /* 单元格只给 string / number —— ReactNode 会被上游 text() 当成空值，整列不显示 */
  const rows = useMemo<DataRow[]>(() =>
    SAMPLE.map((r) => ({
      id: r.id,
      product: r.product,
      status: r.status,
      plan_qty: `${r.plan_qty.toLocaleString("zh-CN")} / ${r.reported_qty.toLocaleString("zh-CN")}`,
      issued_qty: r.issued_qty,
      stocked_qty: r.stocked_qty,
      workshop: r.workshop,
      kitting_rate: `${r.kitting_rate.toFixed(1)}%`,
      plan_start: r.plan_start,
      actual_start_date: r.actual_start_date,
      actual_end_date: r.actual_end_date,
    })),
  []);

  const totals = useMemo(
    () => SAMPLE.reduce((acc, r) => ({ plan: acc.plan + r.plan_qty, reported: acc.reported + r.reported_qty }), { plan: 0, reported: 0 }),
    [],
  );

  const open = openId ? SAMPLE.find((r) => r.id === openId) ?? null : null;

  return (
    <KevinuiScreenShell
      rootRef={rootEl}
      className={["klist", className].filter(Boolean).join(" ")}
      look={look}
      title="生产工单与报工列表"
      subtitle="按车间与产线跟踪工单的下达、领料、报工与完工入库进度；已关闭的工单不再参与报工与齐套统计。"
      actions={
        <>
          <Button variant="secondary" size="sm">下达</Button>
          <Button variant="primary" size="sm">报工</Button>
          <Button variant="secondary" size="sm">完工</Button>
          <Button variant="secondary" size="sm">关闭</Button>
          <Button variant="ghost" size="sm">导出</Button>
        </>
      }
      filters={<KevinuiFilterBar fields={[]} actions={null} />}
      footer={<span>共 {SAMPLE.length} 条 · 计划数量合计 {totals.plan.toLocaleString("zh-CN")} · 已报工合计 {totals.reported.toLocaleString("zh-CN")}</span>}
    >
      <style href="kevinui-work-order-list" precedence="default">{STYLE}</style>

      {/* 面板不写 title —— 表头标题由 DataTable 给，避免两个同名标题。
          空态：面板的 empty 只在没有 children 时出现，所以空结果要把 children 传 null。 */}
      <KevinuiPanel
        toolbar={<span>已选 {openId ? 1 : 0} 条</span>}
        empty={
          <div className="klist__empty">
            <EmptyState title="暂无工单" text="工单下达后会出现在这里" />
          </div>
        }
      >
        {rows.length === 0 ? null : (
          <DataTable
            title="工单清单"
            columns={columns}
            rows={rows}
            tagTones={STATUS_TONES}
            onSelectionChange={(ids) => setOpenId(ids.length === 1 ? ids[0] : null)}
          />
        )}
      </KevinuiPanel>

      <KevinuiDetailDrawer
        open={open !== null}
        title={open ? open.product : ""}
        subtitle={open ? open.id : ""}
        items={
          open
            ? [
                { label: "工单号", value: open.id },
                { label: "产品", value: open.product },
                { label: "状态", value: open.status },
                { label: "计划数量 / 已报工数量", value: `${open.plan_qty.toLocaleString("zh-CN")} / ${open.reported_qty.toLocaleString("zh-CN")}` },
                { label: "已领数量", value: open.issued_qty.toLocaleString("zh-CN") },
                { label: "已入库数量", value: open.stocked_qty.toLocaleString("zh-CN") },
                { label: "车间 / 产线", value: open.workshop },
                { label: "齐套率", value: `${open.kitting_rate.toFixed(1)}%` },
                { label: "计划开工 / 完工日期", value: open.plan_start },
                { label: "实际开工日期", value: open.actual_start_date },
                { label: "实际完工日期", value: open.actual_end_date },
              ]
            : []
        }
        onClose={() => setOpenId(null)}
      />
    </KevinuiScreenShell>
  );
}
