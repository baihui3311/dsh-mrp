/**
 * 需求计算表 —— PRD 5.7.2 / R-07。
 *
 * 六条计算行：毛需求 / 减库存 / 减在途 / 加预计入库 / 加已分配 / 净需求；
 * 按日、按周或按月粒度展开；
 * 预测按周桶下发时在日视图按七天均摊；
 * 与计划清单同源同值。
 */
import { floorZero, q4 } from '../../shared/decimal';
import { addDays, weekBucketStart, type BusinessDate } from '../../shared/date';

export type GridBucket = 'day' | 'week' | 'month';

export type RequirementRowKey =
  | 'gross-requirement'
  | 'minus-on-hand'
  | 'minus-in-transit'
  | 'plus-expected-receipt'
  | 'plus-allocated'
  | 'net-requirement';

export const REQUIREMENT_ROWS: readonly RequirementRowKey[] = [
  'gross-requirement',
  'minus-on-hand',
  'minus-in-transit',
  'plus-expected-receipt',
  'plus-allocated',
  'net-requirement',
];

export interface GridSourceRow {
  /** 业务日期（需求日 / 交付日 / 周桶起始日） */
  readonly date: BusinessDate;
  /** 该行的毛需求贡献量 */
  readonly grossQty: number;
  readonly onHand?: number;
  readonly inTransit?: number;
  readonly allocated?: number;
}

export interface RequirementGridResult {
  readonly bucket: GridBucket;
  readonly columns: readonly BusinessDate[];
  readonly rows: Readonly<Record<RequirementRowKey, readonly number[]>>;
  readonly rowTotals: Readonly<Record<RequirementRowKey, number>>;
}

/**
 * 期间归集键（导出版）。
 *
 * 需求计算表的列宽与「期间批量」的合并结果必须用**同一个**归集函数落列，
 * 否则会出现「合并发生在周组、表格按周列却对不齐」的两套口径
 * （doc 37 · A-2 的本期合并量行就靠它把组映射到列）。
 */
export function gridBucketKey(date: BusinessDate, bucket: GridBucket): BusinessDate {
  if (bucket === 'day') return date;
  if (bucket === 'week') return weekBucketStart(date);
  return `${date.slice(0, 7)}-01`;
}

/** 预测按周桶下发时在日视图按七天均摊（PRD 5.7.2） */
export function spreadWeeklyForecast(weekStart: BusinessDate, qty: number): { date: BusinessDate; qty: number }[] {
  const perDay = q4(qty / 7);
  return Array.from({ length: 7 }, (_, index) => ({
    date: addDays(weekStart, index),
    qty: perDay,
  }));
}

export function buildRequirementGrid(
  sources: readonly GridSourceRow[],
  bucket: GridBucket,
): RequirementGridResult {
  const columnsSet = new Set<BusinessDate>();
  const cell = new Map<string, { gross: number; onHand: number; inTransit: number; allocated: number }>();

  const bump = (key: BusinessDate, patch: Partial<{ gross: number; onHand: number; inTransit: number; allocated: number }>) => {
    columnsSet.add(key);
    const current = cell.get(key) ?? { gross: 0, onHand: 0, inTransit: 0, allocated: 0 };
    cell.set(key, {
      gross: q4(current.gross + (patch.gross ?? 0)),
      onHand: q4(current.onHand + (patch.onHand ?? 0)),
      inTransit: q4(current.inTransit + (patch.inTransit ?? 0)),
      allocated: q4(current.allocated + (patch.allocated ?? 0)),
    });
  };

  for (const source of sources) {
    // 日视图下，周桶起始日的行按七天均摊
    if (bucket === 'day' && source.date === weekBucketStart(source.date)) {
      for (const day of spreadWeeklyForecast(source.date, source.grossQty)) {
        bump(day.date, { gross: day.qty });
      }
      bump(source.date, {
        onHand: source.onHand ?? 0,
        inTransit: source.inTransit ?? 0,
        allocated: source.allocated ?? 0,
      });
      continue;
    }
    bump(gridBucketKey(source.date, bucket), {
      gross: source.grossQty,
      onHand: source.onHand ?? 0,
      inTransit: source.inTransit ?? 0,
      allocated: source.allocated ?? 0,
    });
  }

  const columns = [...columnsSet].sort();
  const rows: Record<RequirementRowKey, number[]> = {
    'gross-requirement': [],
    'minus-on-hand': [],
    'minus-in-transit': [],
    'plus-expected-receipt': [],
    'plus-allocated': [],
    'net-requirement': [],
  };

  for (const column of columns) {
    const value = cell.get(column)!;
    rows['gross-requirement'].push(value.gross);
    rows['minus-on-hand'].push(value.onHand);
    rows['minus-in-transit'].push(value.inTransit);
    rows['plus-expected-receipt'].push(value.inTransit);
    rows['plus-allocated'].push(value.allocated);
    rows['net-requirement'].push(
      floorZero(q4(value.gross - value.onHand - value.inTransit + value.allocated)),
    );
  }

  const rowTotals = Object.fromEntries(
    REQUIREMENT_ROWS.map((key) => [key, q4(rows[key].reduce((a, b) => a + b, 0))]),
  ) as Record<RequirementRowKey, number>;

  return { bucket, columns, rows, rowTotals };
}
