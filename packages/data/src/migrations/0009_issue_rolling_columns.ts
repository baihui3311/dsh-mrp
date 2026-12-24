/**
 * 0009 —— 共用表 `issue` 补滚动线两列（滚动 PRD 8.4.18）。
 *
 * 起因（第二轮实测）：滚动 8.4.18「问题」有 `期间` 与 `残差数量` 两个字段，
 * 而共用表 `issue` 只有 `demand_qty`（十进制，方言默认加 `>= 0` 的 CHECK）与 `path`。
 * 归因残差**可正可负**，装不进 `demand_qty`；第二轮只能落绝对值 + 把带符号原文塞进 `message`，
 * `期间` 塞进 `path` —— 权宜之计，口径不干净。
 *
 * 本迁移补两列，让带符号残差与期间各归各位：
 *
 * | 列 | 逻辑类型 | 可空 | 说明 |
 * |---|---|---|---|
 * | `residual_qty` | 十进制(18,4) | 是 | 归因残差，**可为负**（显式 `nonNegative: false`） |
 * | `period` | 日期 | 是 | 与期间相关时填写（归因残差等） |
 *
 * 授权范围：**只追加本迁移文件**；不改 0001–0008，不改 `issue` 的既有列。
 *
 * 用 `statements` 通道（第三轮新增）按方言渲染，企业版（mssql）同样拿得到 DDL。
 * 幂等由执行器按版本号跳过保证。
 */
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 补入的两列：逻辑定义 */
export const ISSUE_ROLLING_COLUMNS: readonly {
  readonly name: string;
  readonly sqliteType: string;
  readonly mssqlType: string;
  readonly comment: string;
}[] = [
  {
    name: 'residual_qty',
    // 可为负 → 不加 DEFAULT、不加 CHECK；负值由应用层按带符号残差写入
    sqliteType: 'REAL',
    mssqlType: 'decimal(18,4)',
    comment: '归因残差（滚动 8.4.18 残差数量），可为负',
  },
  {
    name: 'period',
    sqliteType: 'TEXT',
    mssqlType: 'date',
    comment: '期间（滚动 8.4.18 期间），与期间相关时填写',
  },
];

/** 按方言渲染补列语句（两列都可空，不带 DEFAULT） */
export function issueRollingColumnStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  return ISSUE_ROLLING_COLUMNS.map((c) => {
    const type = isMssql ? c.mssqlType : c.sqliteType;
    return isMssql
      ? `ALTER TABLE issue ADD ${c.name} ${type} NULL`
      : `ALTER TABLE issue ADD COLUMN ${c.name} ${type} NULL`;
  });
}

export const migration0009: MigrationDefinition = {
  version: 9,
  name: 'issue_rolling_columns',
  target: 'business',
  statements: (dialect) => issueRollingColumnStatements(dialect),
};
