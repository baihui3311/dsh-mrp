/**
 * 质检任务列表 · 单文件业务屏（KevinUI 合规基线）
 *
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
 *   C06 浮层 createPortal(document.body) + 宿主根类名 + data-look + 特异度 0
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

export type QualityCheckRecord = {
  id: string;
  product: string;
  inspection_type: string;
  batch: string;
  characteristic: string;
  standard_range: string;
  measured_value: number | null;
  judgement: string;
  status: string;
  inspector: string;
  updatedAt: string;
};

const STYLE = `
.klist { --klist-accent: var(--aui-info, #0070d6); display: grid; gap: 12px; min-width: 0; }
.klist__empty { padding: 26px 12px; }
:where(.klist)[data-look="classic"] { --klist-accent: color-mix(in srgb, var(--aui-info, #0070d6) 58%, var(--aui-muted, rgba(0,0,0,.45))); }
:where(.klist)[data-look="clean"] { --klist-accent: var(--aui-info, #0070d6); }
@media (prefers-reduced-motion: reduce) { .klist *, .klist *::before, .klist *::after { animation: none !important; transition: none !important; } }
`;

const STATUS_TONES: Record<string, TagTone> = {
  待检验: "gray",
  检验中: "blue",
  已完成: "green",
  合格: "green",
  不合格: "amber",
  待判定: "amber",
};

const SAMPLE: QualityCheckRecord[] = [
  { id: "QC-2026-0301", product: "中控主机 KX-300", inspection_type: "来料检验", batch: "B2603-01", characteristic: "主板供电电压", standard_range: "24.0 ± 0.5 V", measured_value: 24.1, judgement: "合格", status: "已完成", inspector: "王建国", updatedAt: "03-12" },
  { id: "QC-2026-0302", product: "网关模块 GW-8", inspection_type: "过程检验", batch: "B2603-02", characteristic: "焊点外观", standard_range: "无虚焊、无桥连", measured_value: null, judgement: "待判定", status: "检验中", inspector: "李静", updatedAt: "03-12" },
  { id: "QC-2026-0303", product: "电源板 PW-5", inspection_type: "来料检验", batch: "B2603-03", characteristic: "输出纹波", standard_range: "≤ 50 mV", measured_value: 62, judgement: "不合格", status: "已完成", inspector: "周明", updatedAt: "03-11" },
  { id: "QC-2026-0304", product: "显示模组 DM-7", inspection_type: "成品检验", batch: "B2603-04", characteristic: "亮度均匀度", standard_range: "≥ 90 %", measured_value: 92.5, judgement: "合格", status: "已完成", inspector: "孙倩", updatedAt: "03-11" },
  { id: "QC-2026-0305", product: "传感组件 SN-2", inspection_type: "过程检验", batch: "B2603-05", characteristic: "零点漂移", standard_range: "≤ 0.2 %", measured_value: null, judgement: "待判定", status: "检验中", inspector: "陈晨", updatedAt: "03-10" },
  { id: "QC-2026-0306", product: "控制器总成 KC-12", inspection_type: "成品检验", batch: "B2603-06", characteristic: "绝缘电阻", standard_range: "≥ 100 MΩ", measured_value: null, judgement: "待判定", status: "待检验", inspector: "张伟", updatedAt: "03-10" },
  { id: "QC-2026-0307", product: "线束总成 HN-11", inspection_type: "来料检验", batch: "B2603-07", characteristic: "导通电阻", standard_range: "≤ 0.05 Ω", measured_value: 0.03, judgement: "合格", status: "已完成", inspector: "吴强", updatedAt: "03-09" },
  { id: "QC-2026-0308", product: "人机界面 HMI-5", inspection_type: "成品检验", batch: "B2603-08", characteristic: "触控响应时间", standard_range: "≤ 80 ms", measured_value: 86, judgement: "不合格", status: "已完成", inspector: "刘芳", updatedAt: "03-09" },
  { id: "QC-2026-0309", product: "边缘采集盒 EC-4", inspection_type: "过程检验", batch: "B2603-09", characteristic: "壳体配合间隙", standard_range: "≤ 0.30 mm", measured_value: 0.24, judgement: "待判定", status: "检验中", inspector: "赵磊", updatedAt: "03-08" },
  { id: "QC-2026-0310", product: "专用夹具 FG-2", inspection_type: "来料检验", batch: "B2603-10", characteristic: "定位精度", standard_range: "± 0.02 mm", measured_value: null, judgement: "待判定", status: "待检验", inspector: "郑涛", updatedAt: "03-07" },
];

const INSPECTION_TYPES = ["全部", "来料检验", "过程检验", "成品检验"];
const STATUSES = ["全部", "待检验", "检验中", "已完成"];

export function KevinuiQualityCheckList({ className }: { className?: string }) {
  const rootEl = useRef<HTMLDivElement | null>(null);
  const [look, setLook] = useState<string | null>(null);
  const [keyword, setKeyword] = useState("");
  const [inspectionType, setInspectionType] = useState("全部");
  const [status, setStatus] = useState("全部");
  const [openId, setOpenId] = useState<string | null>(null);

  /* classic / clean 由外层决定：壳层要把 data-look 透传到自己的根节点 */
  useEffect(() => {
    setLook(rootEl.current?.closest("[data-look]")?.getAttribute("data-look") ?? null);
  }, []);

  const filtered = useMemo(
    () => SAMPLE.filter((r) =>
      (inspectionType === "全部" || r.inspection_type === inspectionType) &&
      (status === "全部" || r.status === status) &&
      (keyword.trim() === "" || `${r.id} ${r.product} ${r.batch} ${r.inspector}`.toLowerCase().includes(keyword.trim().toLowerCase())),
    ),
    [keyword, inspectionType, status],
  );

  const columns = useMemo<DataColumn[]>(() => [
    { key: "product", label: "产品 / 物料", type: "title" },
    { key: "inspection_type", label: "检验类型" },
    { key: "batch", label: "批次" },
    { key: "characteristic", label: "检验特性" },
    { key: "standard_range", label: "标准范围" },
    { key: "measured_value", label: "实测值", type: "number", width: "110px" },
    { key: "judgement", label: "判定", type: "tag" },
    { key: "status", label: "状态", type: "tag" },
    { key: "inspector", label: "检验员" },
    { key: "updatedAt", label: "更新时间", width: "110px" },
  ], []);

  /* 单元格只给 string / number —— ReactNode 会被上游 text() 当成空值，整列不显示；
     未录入的实测值用「—」占位，不能把 null 直接塞进单元格 */
  const rows = useMemo<DataRow[]>(() =>
    filtered.map((r) => ({
      id: r.id,
      product: r.product,
      inspection_type: r.inspection_type,
      batch: r.batch,
      characteristic: r.characteristic,
      standard_range: r.standard_range,
      measured_value: r.measured_value === null ? "—" : r.measured_value,
      judgement: r.judgement,
      status: r.status,
      inspector: r.inspector,
      updatedAt: r.updatedAt,
    })),
    [filtered],
  );

  const open = openId ? SAMPLE.find((r) => r.id === openId) ?? null : null;

  return (
    <KevinuiScreenShell
      rootRef={rootEl}
      className={["klist", className].filter(Boolean).join(" ")}
      look={look}
      title="质检任务列表"
      subtitle="按批次登记的来料、过程与成品检验任务，可筛选检验类型与状态。"
      actions={
        <>
          <Button variant="secondary" size="sm">导出</Button>
          <Button variant="primary" size="sm">录入实测值</Button>
        </>
      }
      filters={
        <KevinuiFilterBar
          fields={[
            { label: "关键词", children: <TextField placeholder="编号 / 产品 / 批次 / 检验员" value={keyword} onChange={(e) => setKeyword(e.target.value)} /> },
            { label: "检验类型", children: <Select options={INSPECTION_TYPES.map((c) => ({ value: c, label: c }))} value={inspectionType} onChange={(v) => setInspectionType(v)} /> },
            { label: "状态", children: <Select options={STATUSES.map((s) => ({ value: s, label: s }))} value={status} onChange={(v) => setStatus(v)} /> },
          ]}
          actions={
            <Button variant="secondary" size="sm" onClick={() => { setKeyword(""); setInspectionType("全部"); setStatus("全部"); }}>重置</Button>
          }
        />
      }
      footer={<span>共 {filtered.length} 条 · 不合格 {filtered.filter((r) => r.judgement === "不合格").length} 条</span>}
    >
      <style href="kevinui-quality-check-list" precedence="default">{STYLE}</style>

      {/* 面板不写 title —— 表头标题由 DataTable 给，避免两个同名标题。
          空态：面板的 empty 只在没有 children 时出现，所以空结果要把 children 传 null。 */}
      <KevinuiPanel
        toolbar={
          <>
            <span>已选 {openId ? 1 : 0} 条</span>
            <Button variant="secondary" size="sm">判定</Button>
            <Button variant="secondary" size="sm">生成 NCR</Button>
          </>
        }
        empty={
          <div className="klist__empty">
            <EmptyState title="没有匹配的记录" text="换个关键词或筛选条件再试" />
          </div>
        }
      >
        {filtered.length === 0 ? null : (
          <DataTable
            title="检验任务清单"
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
                { label: "编号", value: open.id },
                { label: "产品 / 物料", value: open.product },
                { label: "检验类型", value: open.inspection_type },
                { label: "批次", value: open.batch },
                { label: "检验特性", value: open.characteristic },
                { label: "标准范围", value: open.standard_range },
                { label: "实测值", value: open.measured_value === null ? "未录入" : open.measured_value.toLocaleString("zh-CN") },
                { label: "判定", value: open.judgement },
                { label: "状态", value: open.status },
                { label: "检验员", value: open.inspector },
                { label: "更新时间", value: open.updatedAt },
              ]
            : []
        }
        onClose={() => setOpenId(null)}
      />
    </KevinuiScreenShell>
  );
}
