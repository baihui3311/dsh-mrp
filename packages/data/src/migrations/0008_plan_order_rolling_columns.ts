/**
 * 0008 —— `plan_order` 补滚动线 4 个字段（滚动 PRD 8.4.10）。
 *
 * 实测口径（第一轮）：MRP 线 `plan_order` 现有 20 列；滚动 8.4.10 共 16 个字段，
 * 其中 12 个已有、**4 个缺**：`日历例外命中天数` / `顺延标记` / `计划策略` / `是否冻结`。
 *
 * 授权范围：**只追加本迁移文件**；不改 0001–0007，不改 `plan_order` 的既有列。
 * `registry.ts` 追加一条清单项是让本迁移可达的唯一方式（所有消费方都读 `BUSINESS_MIGRATIONS`）。
 *
 * ## 为什么用 `statements` 通道
 *
 * 迁移执行器的 `tables` / `indexes` / `addForeignKeys` 三个结构化通道都只能「建新对象」，
 * 补列（`ALTER TABLE … ADD COLUMN`）表达不了。第二轮曾用 `data` 钩子落地，
 * 但 `data` **只在已建连的 SQLite 上执行**，企业版（mssql）拿不到任何 DDL。
 * 第三轮给框架加了 `statements?: (dialect) => readonly string[]` 裸语句通道，
 * 本迁移因此能**按方言渲染出正确 DDL**。
 *
 * ## 幂等
 *
 * 由执行器按版本号跳过保证：已应用 0008 的库不会重复执行。
 * 本迁移**不再做「列已存在则跳过」的运行期判断** —— SQL Server 与 SQLite 的
 * `ALTER TABLE … ADD COLUMN` 都不支持 `IF NOT EXISTS`，该判断只能写在 `data` 钩子里，
 * 而 `data` 钩子企业版拿不到。**如果某个库在应用 0008 之前已被手工补过这 4 列，
 * 迁移会显式失败（duplicate column），而不是静默跳过** —— 这是有意的：
 * 静默跳过会让企业版与个人版的列定义漂移且无人察觉。
 */
import { mssqlDialect } from '../dialect/mssql';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 滚动 8.4.10 补入的 4 列：逻辑定义 */
export const PLAN_ORDER_ROLLING_COLUMNS: readonly {
  readonly name: string;
  /** SQLite 物理类型 */
  readonly sqliteType: string;
  /** SQL Server 物理类型 */
  readonly mssqlType: string;
  /** 默认值字面量（两版通用） */
  readonly defaultLiteral: string;
  readonly comment: string;
}[] = [
  {
    name: 'calendar_exception_days',
    sqliteType: 'INTEGER',
    mssqlType: 'int',
    defaultLiteral: '0',
    comment: '日历例外命中天数：倒排过程中跳过的例外天数（周末不计入），默认 0',
  },
  {
    name: 'rolled_forward',
    sqliteType: 'INTEGER',
    mssqlType: 'bit',
    defaultLiteral: '0',
    comment: '顺延标记：到货日落在非工作日并已顺延，默认假',
  },
  {
    name: 'plan_strategy',
    sqliteType: 'TEXT',
    mssqlType: 'nvarchar(32)',
    defaultLiteral: `'short-lead-weekly'`,
    comment: '计划策略：长交期合并 / 短交期逐周，默认短交期逐周（8.4.10 默认值）',
  },
  {
    name: 'is_frozen',
    sqliteType: 'INTEGER',
    mssqlType: 'bit',
    defaultLiteral: '0',
    comment: '是否冻结：需求日落在冻结区间内，默认假',
  },
];

/** 按方言渲染补列语句 */
export function planOrderRollingColumnStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  return PLAN_ORDER_ROLLING_COLUMNS.map((c) => {
    const type = isMssql ? c.mssqlType : c.sqliteType;
    // SQL Server 的 ADD 不写 COLUMN 关键字更稳；SQLite 两种都接受，统一写 COLUMN
    return isMssql
      ? `ALTER TABLE plan_order ADD ${c.name} ${type} NOT NULL DEFAULT ${c.defaultLiteral}`
      : `ALTER TABLE plan_order ADD COLUMN ${c.name} ${type} NOT NULL DEFAULT ${c.defaultLiteral}`;
  });
}

export const migration0008: MigrationDefinition = {
  version: 8,
  name: 'plan_order_rolling_columns',
  target: 'business',
  // 唯一的执行通道：按方言渲染 4 条 ALTER。个人版（sqlite）与企业版（mssql）都拿得到，
  // 且语句参与 migrationChecksum（改 DDL 即改校验和，不会被悄悄改写）。
  statements: (dialect) => planOrderRollingColumnStatements(dialect),
};

/** 供单测与企业版部署脚本引用：mssql 侧应执行的 4 条语句 */
export const PLAN_ORDER_ROLLING_MSSQL_STATEMENTS: readonly string[] =
  planOrderRollingColumnStatements(mssqlDialect);
