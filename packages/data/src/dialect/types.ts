/**
 * 方言抽象 —— PRD 8.4 章末「两版物理类型映射」的唯一落点。
 *
 * 逻辑类型 → 物理类型的映射是 PRD 定死的（不得自造）：
 *
 * | 逻辑类型    | SQLite                          | SQL Server                |
 * |---|---|---|
 * | 标识        | TEXT                            | uniqueidentifier 或 bigint |
 * | 文本(n)     | TEXT                            | nvarchar(n)               |
 * | 整数        | INTEGER                         | int                       |
 * | 十进制(p,s) | REAL（业务侧按精度取整）        | decimal(p,s)              |
 * | 布尔        | INTEGER（0 或 1）               | bit                       |
 * | 日期        | TEXT（YYYY-MM-DD）              | date                      |
 * | 时间        | TEXT（ISO8601 UTC）             | datetime2                 |
 * | 枚举        | TEXT                            | nvarchar(32)              |
 *
 * 约束差异：
 * - 企业版建物理外键；个人版不建（SQLite 外键强制关闭，引用完整性由应用层校验）。
 * - 两版主键非空且不可更新；金额与数量列不允许负值。
 */

export type DialectName = 'sqlite' | 'mssql';

/** 逻辑类型（PRD 8.4 字段表里的「逻辑类型」列） */
export type LogicalType =
  | { readonly kind: 'id' }
  | { readonly kind: 'text'; readonly length: number }
  | { readonly kind: 'int' }
  | { readonly kind: 'decimal'; readonly precision: number; readonly scale: number }
  | { readonly kind: 'bool' }
  | { readonly kind: 'date' }
  | { readonly kind: 'datetime' }
  | { readonly kind: 'enum'; readonly values?: readonly string[] };

/** 列默认值 */
export type ColumnDefault =
  | { readonly kind: 'value'; readonly value: string | number | boolean | null }
  | { readonly kind: 'currentTimestamp' };

export interface ColumnDef {
  readonly name: string;
  readonly type: LogicalType;
  readonly nullable: boolean;
  readonly default?: ColumnDefault;
  /**
   * 十进制列是否不允许负值。
   * PRD 8.4：金额与数量字段不允许负值；净需求与齐套缺口的下限 0 由应用层保证。
   */
  readonly nonNegative?: boolean;
  readonly comment?: string;
}

export type ReferentialAction = 'no action' | 'restrict' | 'cascade' | 'set null';

export interface ForeignKeyDef {
  readonly name: string;
  readonly columns: readonly string[];
  readonly referencesTable: string;
  readonly referencesColumns: readonly string[];
  readonly onDelete?: ReferentialAction;
  readonly onUpdate?: ReferentialAction;
}

export interface UniqueDef {
  readonly name: string;
  readonly columns: readonly string[];
}

export interface IndexDef {
  readonly name: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly unique?: boolean;
  /**
   * 过滤索引的谓词（不含 `WHERE` 关键字），两版通用：
   * SQLite 落「部分索引」，SQL Server 落「筛选唯一索引」。
   * 例：`activation_record` 的「同一 key 至多一条当前有效」：
   * `{ columns: ['key_id'], unique: true, where: 'is_current_valid = 1' }`。
   */
  readonly where?: string;
}

export interface TableDef {
  readonly name: string;
  readonly columns: readonly ColumnDef[];
  /** 主键列；PRD 8.4「所有表主键非空且不可更新」 */
  readonly primaryKey: readonly string[];
  readonly uniques?: readonly UniqueDef[];
  /** 仅企业版落地为物理外键；个人版忽略（应用层校验引用完整性） */
  readonly foreignKeys?: readonly ForeignKeyDef[];
  /**
   * 快照类表：只允许 INSERT，不允许 UPDATE / DELETE（PRD 09「快照不可修改」）。
   * 归档走 `archive` 通道，见 `repositories/base.ts`。
   */
  readonly appendOnly?: boolean;
  readonly comment?: string;
}

/** 方言：只负责「逻辑定义 → 语句」，不负责建连（本轮 mssql 不接驱动）。 */
export interface Dialect {
  readonly name: DialectName;

  /** 逻辑类型 → 物理类型 */
  physicalType(type: LogicalType): string;

  /** 建表（含主键、非空、默认值、非负 CHECK、主键不可更新触发器、只追加触发器） */
  createTable(table: TableDef): readonly string[];
  /** 分页语句（SQLite 用 LIMIT/OFFSET；SQL Server 用 OFFSET … FETCH NEXT） */
  paginate?(sql: string, page: number, pageSize: number): string;
  /** 行级锁领取（企业版多实例分派任务）；SQLite 单进程不需要 */
  claimWithRowLock?(table: string, whereClause: string): string;

  /** 唯一约束（以唯一索引落地，两版通用） */
  createUnique(table: string, unique: UniqueDef): string;

  /** 普通索引 */
  createIndex(index: IndexDef): string;

  /** 物理外键；个人版返回 null（不建物理外键） */
  foreignKey(table: string, fk: ForeignKeyDef): string | null;

  dropTable(table: string): string;

  /** `schema_migrations` 表（每个数据库文件独立一份） */
  createSchemaMigrationsTable(): readonly string[];
}

/** 逻辑类型构造糖 */
export const T = {
  id: (): LogicalType => ({ kind: 'id' }),
  text: (length: number): LogicalType => ({ kind: 'text', length }),
  int: (): LogicalType => ({ kind: 'int' }),
  decimal: (precision: number, scale: number): LogicalType => ({ kind: 'decimal', precision, scale }),
  bool: (): LogicalType => ({ kind: 'bool' }),
  date: (): LogicalType => ({ kind: 'date' }),
  datetime: (): LogicalType => ({ kind: 'datetime' }),
  enum: (values?: readonly string[]): LogicalType => ({ kind: 'enum', ...(values ? { values } : {}) }),
} as const;

/** 常用精度：数量 4 位小数、用量与损耗率 6 位小数（与 `@mrp/core` 的 QTY_SCALE / RATIO_SCALE 对齐） */
export const QTY = T.decimal(18, 4);
export const RATIO = T.decimal(18, 6);
export const RATE = T.decimal(9, 6);

export function column(
  name: string,
  type: LogicalType,
  nullable: boolean,
  options: { default?: ColumnDefault; nonNegative?: boolean; comment?: string } = {},
): ColumnDef {
  return {
    name,
    type,
    nullable,
    ...(options.default ? { default: options.default } : {}),
    ...(options.nonNegative === undefined ? {} : { nonNegative: options.nonNegative }),
    ...(options.comment ? { comment: options.comment } : {}),
  };
}

/** 布尔默认值 */
export const boolDefault = (value: boolean): ColumnDefault => ({ kind: 'value', value });
export const numDefault = (value: number): ColumnDefault => ({ kind: 'value', value });
export const textDefault = (value: string): ColumnDefault => ({ kind: 'value', value });
export const NOW: ColumnDefault = { kind: 'currentTimestamp' };

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** 归一化引用动作关键字 */
export function referentialAction(action: ReferentialAction | undefined): string {
  switch (action) {
    case 'cascade':
      return 'CASCADE';
    case 'set null':
      return 'SET NULL';
    case 'restrict':
      return 'NO ACTION';
    case 'no action':
    case undefined:
      return 'NO ACTION';
    default:
      return 'NO ACTION';
  }
}
