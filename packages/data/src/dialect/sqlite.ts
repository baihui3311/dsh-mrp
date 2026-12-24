/**
 * SQLite 方言 —— 个人版。
 *
 * - 物理类型按 PRD 8.4 章末映射表逐条落地。
 * - **不建物理外键**：SQLite 外键强制关闭，引用完整性由应用层校验（PRD 8.4 章末）。
 * - 主键不可更新、快照表只允许追加：靠触发器强制。
 * - 只追加的「归档通道」由连接上注册的 UDF `mrp_archive_permit` 开启
 *   （SQLite 触发器不能引用 temp 对象，故用 UDF 而不是临时表）。
 */
import {
  quoteIdent,
  quoteLiteral,
  type ColumnDef,
  type Dialect,
  type ForeignKeyDef,
  type IndexDef,
  type LogicalType,
  type TableDef,
  type UniqueDef,
} from './types';

/** 归档许可 UDF 名：返回 1 时允许对只追加表执行 UPDATE / DELETE */
export const ARCHIVE_PERMIT_FUNCTION = 'mrp_archive_permit';

export const SCHEMA_MIGRATIONS_TABLE = 'schema_migrations';

function physical(type: LogicalType): string {
  switch (type.kind) {
    case 'id':
      return 'TEXT';
    case 'text':
      return 'TEXT';
    case 'int':
      return 'INTEGER';
    case 'decimal':
      // REAL，业务侧按精度取整（`@mrp/core` 的 q4 / q6）
      return 'REAL';
    case 'bool':
      return 'INTEGER';
    case 'date':
      return 'TEXT';
    case 'datetime':
      return 'TEXT';
    case 'enum':
      return 'TEXT';
    default: {
      const exhaustive: never = type;
      throw new Error(`未知逻辑类型：${JSON.stringify(exhaustive)}`);
    }
  }
}

function defaultClause(column: ColumnDef): string | null {
  const def = column.default;
  if (!def) return null;
  if (def.kind === 'currentTimestamp') {
    // 时间列存 ISO8601 UTC 文本
    return "DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))";
  }
  const value = def.value;
  if (value === null) return 'DEFAULT NULL';
  if (typeof value === 'boolean') return `DEFAULT ${value ? 1 : 0}`;
  if (typeof value === 'number') return `DEFAULT ${String(value)}`;
  return `DEFAULT ${quoteLiteral(value)}`;
}

function columnClause(column: ColumnDef): string {
  const name = quoteIdent(column.name);
  const parts: string[] = [name, physical(column.type)];
  if (!column.nullable) parts.push('NOT NULL');
  const def = defaultClause(column);
  if (def) parts.push(def);
  if (column.type.kind === 'bool') {
    parts.push(`CHECK (${name} IS NULL OR ${name} IN (0, 1))`);
  }
  if (column.type.kind === 'decimal' && column.nonNegative !== false) {
    // PRD 8.4：金额与数量字段不允许负值
    parts.push(`CHECK (${name} IS NULL OR ${name} >= 0)`);
  }
  return parts.join(' ');
}

function pkImmutableTrigger(table: TableDef): string {
  const condition = table.primaryKey
    .map((c) => `OLD.${quoteIdent(c)} IS NOT NEW.${quoteIdent(c)}`)
    .join(' OR ');
  return [
    `CREATE TRIGGER IF NOT EXISTS ${quoteIdent(`trg_${table.name}_pk_immutable`)}`,
    `BEFORE UPDATE ON ${quoteIdent(table.name)}`,
    'FOR EACH ROW',
    `WHEN ${condition}`,
    'BEGIN',
    `  SELECT RAISE(ABORT, ${quoteLiteral(`主键不可更新：${table.name}`)});`,
    'END;',
  ].join('\n');
}

function appendOnlyTrigger(table: TableDef, operation: 'UPDATE' | 'DELETE'): string {
  const suffix = operation === 'UPDATE' ? 'append_only_update' : 'append_only_delete';
  return [
    `CREATE TRIGGER IF NOT EXISTS ${quoteIdent(`trg_${table.name}_${suffix}`)}`,
    `BEFORE ${operation} ON ${quoteIdent(table.name)}`,
    'FOR EACH ROW',
    `WHEN ${ARCHIVE_PERMIT_FUNCTION}(${quoteLiteral(table.name)}) = 0`,
    'BEGIN',
    `  SELECT RAISE(ABORT, ${quoteLiteral(`快照表只允许追加（需走归档通道）：${table.name}`)});`,
    'END;',
  ].join('\n');
}

function createUnique(table: string, unique: UniqueDef): string {
  return `CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdent(unique.name)} ON ${quoteIdent(table)} (${unique.columns
    .map(quoteIdent)
    .join(', ')});`;
}

function createIndex(index: IndexDef): string {
  const kind = index.unique ? 'UNIQUE INDEX' : 'INDEX';
  const where = index.where === undefined || index.where === '' ? '' : ` WHERE ${index.where}`;
  return `CREATE ${kind} IF NOT EXISTS ${quoteIdent(index.name)} ON ${quoteIdent(index.table)} (${index.columns
    .map(quoteIdent)
    .join(', ')})${where};`;
}

function createTable(table: TableDef): readonly string[] {
  const lines = table.columns.map((c) => `  ${columnClause(c)}`);
  lines.push(`  PRIMARY KEY (${table.primaryKey.map(quoteIdent).join(', ')})`);

  const statements: string[] = [
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(table.name)} (\n${lines.join(',\n')}\n);`,
    pkImmutableTrigger(table),
  ];
  for (const unique of table.uniques ?? []) {
    statements.push(createUnique(table.name, unique));
  }
  if (table.appendOnly) {
    statements.push(appendOnlyTrigger(table, 'UPDATE'));
    statements.push(appendOnlyTrigger(table, 'DELETE'));
  }
  return statements;
}

export const sqliteDialect: Dialect = {
  name: 'sqlite',

  physicalType(type: LogicalType): string {
    return physical(type);
  },

  createTable(table: TableDef): readonly string[] {
    return createTable(table);
  },

  createUnique(table: string, unique: UniqueDef): string {
    return createUnique(table, unique);
  },

  createIndex(index: IndexDef): string {
    return createIndex(index);
  },

  foreignKey(_table: string, _fk: ForeignKeyDef): string | null {
    // 个人版不建物理外键：SQLite 外键强制关闭，引用完整性由应用层校验
    return null;
  },

  dropTable(table: string): string {
    return `DROP TABLE IF EXISTS ${quoteIdent(table)};`;
  },

  createSchemaMigrationsTable(): readonly string[] {
    return [
      `CREATE TABLE IF NOT EXISTS ${quoteIdent(SCHEMA_MIGRATIONS_TABLE)} (
  ${quoteIdent('version')} INTEGER NOT NULL,
  ${quoteIdent('name')} TEXT NOT NULL,
  ${quoteIdent('checksum')} TEXT NOT NULL,
  ${quoteIdent('applied_at')} TEXT NOT NULL,
  PRIMARY KEY (${quoteIdent('version')})
);`,
    ];
  },
};
