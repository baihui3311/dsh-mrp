/**
 * 十进制工具 —— PRD 8.4 物理类型映射：SQLite 存 REAL，「业务侧按精度取整」。
 * 数量字段统一 4 位小数，用量与损耗率 6 位小数。
 */

export const QTY_SCALE = 4;
export const RATIO_SCALE = 6;

function round(value: number, scale: number): number {
  if (!Number.isFinite(value)) {
    throw new RangeError(`数值非法：${String(value)}`);
  }
  const factor = 10 ** scale;
  // 先做极小量修正，避免 0.1+0.2 类二进制误差在取整边界上翻转
  return Math.round((value + Number.EPSILON * Math.sign(value)) * factor) / factor;
}

/** 数量取整到 4 位小数 */
export function q4(value: number): number {
  return round(value, QTY_SCALE);
}

/** 用量 / 损耗率取整到 6 位小数 */
export function q6(value: number): number {
  return round(value, RATIO_SCALE);
}

/** 金额与数量不允许负值（PRD 8.4 约束） */
export function assertNonNegative(value: number, field: string): number {
  if (value < 0) {
    throw new RangeError(`${field} 不允许为负：${value}`);
  }
  return value;
}

/** 下限 0：净需求与齐套缺口由应用层保证（PRD 8.4） */
export function floorZero(value: number): number {
  return value > 0 ? value : 0;
}

/** 向上取整到倍数 */
export function ceilToMultiple(value: number, multiple: number): number {
  if (multiple <= 0) return value;
  // 按数量精度整数化，不能先舍入商，否则略高于整批的需求会少订一批。
  const scale = 10 ** QTY_SCALE;
  const units = BigInt(Math.round(q4(value) * scale));
  const batch = BigInt(Math.round(q4(multiple) * scale));
  if (!batch) return value;
  const count = units / batch + (units % batch > 0n ? 1n : 0n);
  return Number(count * batch) / scale;
}
