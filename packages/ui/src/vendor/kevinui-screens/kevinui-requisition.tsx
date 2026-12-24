/**
 * KevinUI · 物资领用申请（生成屏）
 * 契约 kevinui-requisition · 业务对象 requisition · 屏型 list · 字典 1.0.0
 * 由 KevinUI 生成服务产出：统一壳 + 筛选区 + 数据面板 + 表格。
 */
import { useMemo, useState } from "react";
import { DataTable, type DataColumn, type DataRow, type TagTone } from "./data-table";
import { TextField } from "./text-field";
import { Select } from "./select";
import { KevinuiScreenShell } from "./kevinui-screen-shell";
import { KevinuiFilterBar } from "./kevinui-filter-bar";
import { KevinuiPanel } from "./kevinui-panel";

export type KevinuiRequisitionProps = {
  /** 附加类名 */
  className?: string;
};

type Row = {
  id: string;
  code: string; title: string; status: string; qty: string | number; apply_date: string;
};

const SAMPLE_ROWS: Row[] = [
  { id: "row-1", code: "DOC202612-001", title: "物资领用申请·华东工厂1号", status: "草稿", qty: 1280, apply_date: "2026-12-01" },
  { id: "row-2", code: "DOC202612-002", title: "物资领用申请·华南工厂2号", status: "审批中", qty: 2560, apply_date: "2026-12-02" },
  { id: "row-3", code: "DOC202612-003", title: "物资领用申请·西南工厂3号", status: "已发放", qty: 3840, apply_date: "2026-12-03" },
  { id: "row-4", code: "DOC202612-004", title: "物资领用申请·总装车间4号", status: "已拒绝", qty: 5120, apply_date: "2026-12-04" },
  { id: "row-5", code: "DOC202612-005", title: "物资领用申请·机加车间5号", status: "草稿", qty: 6400, apply_date: "2026-12-05" },
  { id: "row-6", code: "DOC202612-006", title: "物资领用申请·注塑车间6号", status: "审批中", qty: 7680, apply_date: "2026-12-06" },
  { id: "row-7", code: "DOC202612-007", title: "物资领用申请·华东工厂7号", status: "已发放", qty: 8960, apply_date: "2026-12-07" },
  { id: "row-8", code: "DOC202612-008", title: "物资领用申请·华南工厂8号", status: "已拒绝", qty: 10240, apply_date: "2026-12-08" },
  { id: "row-9", code: "DOC202612-009", title: "物资领用申请·西南工厂9号", status: "草稿", qty: 11520, apply_date: "2026-12-09" },
  { id: "row-10", code: "DOC202612-010", title: "物资领用申请·总装车间10号", status: "审批中", qty: 12800, apply_date: "2026-12-10" },
];

const COLUMNS: DataColumn[] = [
  { key: "code", label: "单号", type: "text", editable: false },
  { key: "title", label: "名称", type: "title", editable: false },
  { key: "status", label: "状态", type: "tag", editable: false },
  { key: "qty", label: "数量", type: "number", editable: false },
  { key: "apply_date", label: "申请日期", type: "text", editable: false },
];

const TAG_TONES: Record<string, TagTone> = {
  "草稿": "gray",
  "审批中": "blue",
  "已发放": "green",
  "已拒绝": "pink",
};

const STATUS_OPTIONS = [{"value":"草稿","label":"草稿"},{"value":"审批中","label":"审批中"},{"value":"已发放","label":"已发放"},{"value":"已拒绝","label":"已拒绝"}];

const STYLE = `
.kx {
  --kx-ink: var(--aui-ink, rgba(0,0,0,.88));
  --kx-muted: var(--aui-muted, rgba(0,0,0,.45));
  --kx-line: var(--aui-border, rgba(0,0,0,.08));
  display: grid;
  gap: 10px;
  min-width: 0;
}
.kx__toolbar {
  display: flex;
  gap: 12px;
  align-items: baseline;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--kx-muted);
}
.kx__stat {
  display: inline-flex;
  gap: 6px;
  align-items: baseline;
}
.kx__stat b {
  font-size: 14px;
  font-weight: 600;
  color: var(--kx-ink);
  font-variant-numeric: tabular-nums;
}
.kx__foot {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
}
:where(.dark,[data-theme="dark"]) .kx {
  --kx-line: var(--aui-border, rgba(255,255,255,.12));
}
@media (prefers-reduced-motion: reduce) {
  .kx * {
    animation: none !important;
    transition: none !important;
  }
}
`;

export function KevinuiRequisition({ className }: KevinuiRequisitionProps) {
  const [keyword, setKeyword] = useState("");
  const [status, setStatus] = useState("");

  const filtered = useMemo<Row[]>(
    () =>
      SAMPLE_ROWS.filter(
        (row) =>
          (!status || row.status === status) &&
          (!keyword || row.title.includes(keyword) || row.code.includes(keyword)),
      ),
    [keyword, status],
  );

  const rows = useMemo<DataRow[]>(
    () =>
      filtered.map((row) => ({
        id: row.id,
        code: row.code,
        title: row.title,
        status: row.status,
        qty: row.qty,
        apply_date: row.apply_date,
      })),
    [filtered],
  );

  const pending = filtered.filter((row) => row.status === "草稿").length;

  return (
    <KevinuiScreenShell
      className={["kx", className].filter(Boolean).join(" ")}
      title="物资领用申请"
      subtitle="按业务字段字典落位：单号 → 名称 → 状态 → 关键数值 → 业务日期。"
      filters={
        <KevinuiFilterBar fields={[
            {
              label: "关键词",
              span: 2,
              children: (
                <TextField
                  size="sm"
                  clearable
                  placeholder="搜索物资领用申请 / 单号"
                  value={keyword}
                  onChange={(event) => setKeyword(event.target.value)}
                  aria-label="搜索关键字"
                />
              ),
            },
            {
              label: "状态",
              span: 1,
              children: (
                <Select
                  size="sm"
                  placeholder="请选择状态"
                  options={STATUS_OPTIONS}
                  value={status}
                  onChange={(value) => setStatus(value)}
                  aria-label="按状态筛选"
                />
              ),
            },
        ]} />
      }
      footer={
        <div className="kx__foot">
          <span>共 {filtered.length} 条</span>
          <span>首状态待办 {pending} 条</span>
        </div>
      }
    >
      <style href="kevinui-requisition" precedence="default">{STYLE}</style>

      <KevinuiPanel
        title="物资领用申请列表"
        subtitle="演示数据 10 条，字段与状态取自业务字段字典。"
        toolbar={
          <div className="kx__toolbar">
            <span className="kx__stat">
              <b>{filtered.length}</b>
              <span>条记录</span>
            </span>
            <span className="kx__stat">
              <b>{pending}</b>
              <span>条待办</span>
            </span>
          </div>
        }
      >
        <DataTable
          title="物资领用申请"
          columns={COLUMNS}
          rows={rows}
          tagTones={TAG_TONES}
          editable={false}
        />
      </KevinuiPanel>
    </KevinuiScreenShell>
  );
}

export default KevinuiRequisition;
