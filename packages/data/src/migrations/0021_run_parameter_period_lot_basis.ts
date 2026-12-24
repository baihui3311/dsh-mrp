/**
 * 0021 —— `run_parameter` 补**期间批量基准** `period_lot_basis`
 * （报告 33 · A-2 / 差距 G-4；用户裁决 C-2 授权改写 PRD 7.4，2026-12-20 波 2）。
 *
 * ## 为什么必须新增这一支迁移（只增，不改 0001–0020）
 *
 * PRD 7.4 原本四条规则全是对**单笔数量**做 max / 向上取整，没有「时间型」批量，
 * 于是无法表达「按周合并下单」这一采购侧最常用的凑整节奏。本列把期间基准落进运算参数，
 * 供 `domain/engine/periodLotSizing.ts` 消费。改旧迁移会动校验和，故只追加。
 *
 * ## 存储表示
 *
 * 存**枚举码** `'off' | 'day' | 'week' | 'month'`，不存中文展示串：
 * 库里历史 `lot_sizing_rule` 存展示串造成的「归一三件套」成本（见 `runParameters.ts` 头注）
 * 不该在新列上重演。域侧归一唯一一份在 `normalizePeriodLotBasis`（认码也认中文，
 * 便于历史数据/外部录入，但**写库只写码**）。
 *
 * - 默认 `'off'` = **关闭期间批量**，`computePeriodLots` 退化为单组一次性凑整，
 *   与改造前逐值等值；`ALTER TABLE … NOT NULL DEFAULT` 让存量参数行自动落在关闭态；
 * - SQLite：`TEXT NOT NULL DEFAULT 'off'`；mssql：`nvarchar(16) NOT NULL DEFAULT 'off'`。
 *
 * 该列**参与 `PV-` 参数版本变更判定**（`RUN_PARAMETER_FIELDS`），所以「改了期间基准却不自知」
 * 不可能发生：下一次保存必升版本并随快照落库（PRD 6.4 / 7.4 重放判定第三元素）。
 */
import { quoteIdent, quoteLiteral } from '../dialect/types';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 新列名：期间批量基准 */
export const PERIOD_LOT_BASIS_COLUMN = 'period_lot_basis';

/** 存储默认值：关闭（与 `PERIOD_LOT_BASIS_LABELS.off` 同义，迁移测试钉住二者不漂移） */
export const PERIOD_LOT_BASIS_STORAGE_DEFAULT = 'off';

/** 按方言渲染补列语句 */
export function periodLotBasisStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  const table = quoteIdent('run_parameter');
  const column = quoteIdent(PERIOD_LOT_BASIS_COLUMN);
  const defaultValue = quoteLiteral(PERIOD_LOT_BASIS_STORAGE_DEFAULT);
  return [
    isMssql
      ? `ALTER TABLE ${table} ADD ${column} nvarchar(16) NOT NULL DEFAULT ${defaultValue}`
      : `ALTER TABLE ${table} ADD COLUMN ${column} TEXT NOT NULL DEFAULT ${defaultValue}`,
  ];
}

export const migration0021: MigrationDefinition = {
  version: 21,
  name: 'run_parameter_period_lot_basis',
  target: 'business',
  statements: (dialect) => periodLotBasisStatements(dialect),
};
