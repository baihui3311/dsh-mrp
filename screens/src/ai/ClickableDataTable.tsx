/**
 * AI / MCP 两屏共用的只读记录表包装（基于 `@mrp/ui` 的 `DataTable`）。
 *
 * 为什么需要这层包装（vendor 只读，不改 `packages/ui/src/vendor/**`）：
 *  ① vendor `DataTable` 没有行点击回调，勾选列 `onSelectionChange` 是标准列表→抽屉入口
 *     （同 `kevinui-purchase-list`）；这里同时把「操作 · 查看」列与整行单元格点击映射为 `onOpenRow`；
 *  ② vendor `DataTable` 内部维护 `useState(initialRows)`，prop 更新不会自动同步 →
 *     用 `resetKey + 行内容签名` 作为 React `key`，翻页 / 筛选 / 处置刷新后重挂载拿到新行；
 *  ③ vendor `DataTable` 点表头排序只改内部 `view` 顺序：这里用**同一套比较器**受控预排序，
 *     保证 `data-cell="r-c"` 的行号在排序后仍能准确映射回 `viewRows[r]`，不会开错详情。
 *
 * 单元格只传 `string | number`（vendor `Value` 对 ReactNode 返回 `null`），
 * 状态色经 `tagTones` + `overrides.css` 映射到 `--aui-*` 语义令牌（danger / warning / neutral / success）。
 */
import type { MouseEvent } from 'react';
import { DataTable, type DataColumn, type DataRow, type TagTone } from '@mrp/ui';

export interface DataTableSort {
  readonly key: string;
  readonly dir: 'asc' | 'desc';
}

type TargetLike = {
  closest?: (selector: string) => Element | null;
};

function cellText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

/** 与 vendor `DataTable` 的 `view` 排序逐字同口径（空值沉底、number 按数值、其余 `localeCompare` numeric） */
export function sortTableRows(
  rows: readonly DataRow[],
  columns: readonly DataColumn[],
  sort: DataTableSort | null,
): DataRow[] {
  if (!sort) return [...rows];
  const col = columns.find((c) => c.key === sort.key);
  const dir = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = a[sort.key];
    const y = b[sort.key];
    if (cellText(x) === '') return 1;
    if (cellText(y) === '') return -1;
    if (col?.type === 'number') return (Number(x) - Number(y)) * dir;
    return cellText(x).localeCompare(cellText(y), undefined, { numeric: true }) * dir;
  });
}

/** 与 vendor `toggleSort` 同一循环：新列 asc → 同列 desc → 取消排序 */
export function nextTableSort(current: DataTableSort | null, key: string): DataTableSort | null {
  if (current?.key !== key) return { key, dir: 'asc' };
  return current.dir === 'asc' ? { key, dir: 'desc' } : null;
}

/** 行内容签名：任一单元格文本变化即改变 `key`，强制 vendor 表格重挂载读取新 `rows` */
export function tableRowsSignature(rows: readonly DataRow[], columns: readonly DataColumn[]): string {
  return rows
    .map((row) => `${row.id}=${columns.map((c) => cellText(row[c.key])).join('~')}`)
    .join('|');
}

export type TableTargetHit =
  | { readonly kind: 'sort'; readonly key: string }
  | { readonly kind: 'row'; readonly id: string };

/** 纯函数：从事件目标解析「点的是表头排序」还是「点的是某行数据格」（Node 测试可直调） */
export function resolveTableTarget(
  target: unknown,
  columns: readonly DataColumn[],
  viewRows: readonly DataRow[],
): TableTargetHit | null {
  const el = target as TargetLike | null;
  if (!el || typeof el.closest !== 'function') return null;

  const thButton = el.closest('.ui-dt__th');
  if (thButton) {
    const th = thButton.closest('th');
    const headRow = th?.parentElement;
    if (!th || !headRow) return null;
    const colIndex = Array.prototype.indexOf.call(headRow.children, th) - 1;
    const col = columns[colIndex];
    return col ? { kind: 'sort', key: col.key } : null;
  }

  const cell = el.closest('td[data-cell]');
  if (cell) {
    const raw = cell.getAttribute('data-cell') ?? '';
    const r = Number(raw.split('-')[0]);
    const row = Number.isInteger(r) && r >= 0 ? viewRows[r] : undefined;
    return row ? { kind: 'row', id: row.id } : null;
  }
  return null;
}

export interface ClickableDataTableProps {
  readonly title: string;
  readonly columns: readonly DataColumn[];
  readonly rows: readonly DataRow[];
  readonly tagTones?: Record<string, TagTone>;
  /** 筛选 / 分页 / 刷新标识：变化时重置表格内部勾选与排序 */
  readonly resetKey: string;
  readonly sort: DataTableSort | null;
  readonly onSortChange: (sort: DataTableSort | null) => void;
  readonly onOpenRow: (id: string) => void;
  readonly className?: string;
}

/** 无 hook 纯展示组件：SSR 与元素树直调 `onClick` / `onClickCapture` 均可测 */
export function ClickableDataTable(props: ClickableDataTableProps) {
  const { title, columns, rows, tagTones, resetKey, sort, onSortChange, onOpenRow, className } = props;
  const viewRows = sortTableRows(rows, columns, sort);
  const signature = tableRowsSignature(rows, columns);

  const handleClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    const hit = resolveTableTarget(event.target, columns, viewRows);
    if (hit?.kind === 'sort') onSortChange(nextTableSort(sort, hit.key));
  };

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const hit = resolveTableTarget(event.target, columns, viewRows);
    if (hit?.kind === 'row') onOpenRow(hit.id);
  };

  return (
    <div
      className={['mrp-ai-table', className].filter(Boolean).join(' ')}
      onClickCapture={handleClickCapture}
      onClick={handleClick}
    >
      <DataTable
        key={`${resetKey}::${signature}`}
        title={title}
        columns={[...columns]}
        rows={viewRows}
        tagTones={tagTones}
        editable={false}
        onSelectionChange={(ids) => {
          const last = ids[ids.length - 1];
          if (last !== undefined) onOpenRow(last);
        }}
      />
    </div>
  );
}
