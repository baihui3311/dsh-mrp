/**
 * SQL Server 方言 —— 企业版。
 *
 * **本轮不接驱动**（`03` 章 N-09 / `08` 章 N-ROL-06）：本文件只实现
 * 「逻辑类型 → 物理类型映射」与「语句生成」，不建立任何连接。
 *
 * 与个人版的差异（PRD 8.4 章末）：
 * - 企业版**建物理外键**并加级联限制（NO ACTION）；个人版不建。
 * - `标识` 落 `uniqueidentifier`（PRD 8.4「uniqueidentifier 或 bigint」）。
 *   个人版示例数据用的是可读文本标识（`ORG-HZ` / `XSDD000001`），**不可直接迁到企业版**；
 *   企业版的标识生成器必须产出 GUID。
 * - 只追加表的归档许可用 `SESSION_CONTEXT(N'mrp_archive_permit')` 表达
 *   （对应 SQLite 侧的 `mrp_archive_permit` UDF）。
 */
import {
  quoteIdent,
  quoteLiteral,
  referentialAction,
  type ColumnDef,
  type Dialect,
  type ForeignKeyDef,
  type IndexDef,
  type LogicalType,
  type TableDef,
  type UniqueDef,
} from './types';

export const SCHEMA_MIGRATIONS_TABLE = 'schema_migrations';

/** 归档许可的会话上下文键（与 SQLite 侧 UDF 同名同义） */
export const ARCHIVE_PERMIT_CONTEXT_KEY = 'mrp_archive_permit';

function physical(type: LogicalType): string {
  switch (type.kind) {
    case 'id':
      return 'uniqueidentifier';
    case 'text':
      // SQL Server nvarchar 单列上限 4000；超过时用 nvarchar(max)（xlsx base64 等大文本结果）
      return type.length > 4000 ? 'nvarchar(max)' : `nvarchar(${String(type.length)})`;
    case 'int':
      return 'int';
    case 'decimal':
      return `decimal(${String(type.precision)},${String(type.scale)})`;
    case 'bool':
      return 'bit';
    case 'date':
      return 'date';
    case 'datetime':
      return 'datetime2';
    case 'enum':
      return 'nvarchar(32)';
    default: {
      const exhaustive: never = type;
      throw new Error(`未知逻辑类型：${JSON.stringify(exhaustive)}`);
    }
  }
}

function defaultClause(column: ColumnDef): string | null {
  const def = column.default;
  if (!def) return null;
  if (def.kind === 'currentTimestamp') return 'DEFAULT (sysutcdatetime())';
  const value = def.value;
  if (value === null) return 'DEFAULT NULL';
  if (typeof value === 'boolean') return `DEFAULT (${value ? '1' : '0'})`;
  if (typeof value === 'number') return `DEFAULT (${String(value)})`;
  return `DEFAULT (${quoteLiteral(value)})`;
}

function columnClause(column: ColumnDef): string {
  const name = quoteIdent(column.name);
  const parts: string[] = [name, physical(column.type)];
  if (!column.nullable) parts.push('NOT NULL');
  const def = defaultClause(column);
  if (def) parts.push(def);
  if (column.type.kind === 'decimal' && column.nonNegative !== false) {
    // PRD 8.4：金额与数量字段不允许负值
    parts.push(`CHECK (${name} IS NULL OR ${name} >= 0)`);
  }
  return parts.join(' ');
}

function createTableBody(table: TableDef): string {
  const lines = table.columns.map((c) => `  ${columnClause(c)}`);
  lines.push(`  CONSTRAINT ${quoteIdent(`pk_${table.name}`)} PRIMARY KEY (${table.primaryKey.map(quoteIdent).join(', ')})`);
  return `CREATE TABLE ${quoteIdent(table.name)} (\n${lines.join(',\n')}\n);`;
}

function pkImmutableTrigger(table: TableDef): string {
  const changed = table.primaryKey
    .map((c) => `UPDATE(${quoteIdent(c)})`)
    .join(' OR ');
  return [
    `CREATE OR ALTER TRIGGER ${quoteIdent(`trg_${table.name}_pk_immutable`)}`,
    `ON ${quoteIdent(table.name)}`,
    'AFTER UPDATE',
    'AS',
    'BEGIN',
    '  SET NOCOUNT ON;',
    `  IF ${changed}`,
    '  BEGIN',
    `    RAISERROR(${quoteLiteral(`主键不可更新：${table.name}`)}, 16, 1);`,
    '    ROLLBACK TRANSACTION;',
    '    RETURN;',
    '  END',
    'END;',
  ].join('\n');
}

function appendOnlyTrigger(table: TableDef, operation: 'UPDATE' | 'DELETE'): string {
  const suffix = operation === 'UPDATE' ? 'append_only_update' : 'append_only_delete';
  return [
    `CREATE OR ALTER TRIGGER ${quoteIdent(`trg_${table.name}_${suffix}`)}`,
    `ON ${quoteIdent(table.name)}`,
    `AFTER ${operation}`,
    'AS',
    'BEGIN',
    '  SET NOCOUNT ON;',
    `  IF CAST(SESSION_CONTEXT(N'${ARCHIVE_PERMIT_CONTEXT_KEY}') AS nvarchar(128)) <> N'${table.name}'`,
    '  BEGIN',
    `    RAISERROR(${quoteLiteral(`快照表只允许追加（需走归档通道）：${table.name}`)}, 16, 1);`,
    '    ROLLBACK TRANSACTION;',
    '    RETURN;',
    '  END',
    'END;',
  ].join('\n');
}

function createIndex(index: IndexDef): string {
  const kind = index.unique ? 'UNIQUE INDEX' : 'INDEX';
  const where = index.where === undefined || index.where === '' ? '' : ` WHERE ${index.where}`;
  return [
    `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = ${quoteLiteral(index.name)}`,
    `  AND object_id = OBJECT_ID(N'${index.table}'))`,
    `CREATE ${kind} ${quoteIdent(index.name)} ON ${quoteIdent(index.table)} (${index.columns.map(quoteIdent).join(', ')})${where};`,
  ].join('\n');
}

export const mssqlDialect: Dialect = {
  name: 'mssql',

  physicalType(type: LogicalType): string {
    return physical(type);
  },

  /**
   * 分页（SQL Server 2012+）：`OFFSET n ROWS FETCH NEXT m ROWS ONLY`。
   * 之前只实现类型映射与建表/外键语句，缺分页会导致企业版列表接口不可用。
   */
  paginate(sql: string, page: number, pageSize: number): string {
    const offset = Math.max(0, (page - 1) * pageSize);
    return `${sql}\nOFFSET ${offset} ROWS FETCH NEXT ${pageSize} ROWS ONLY`;
  },

  /**
   * 行级锁领取（企业版多实例分派任务，PRD 2.6「多实例靠行级锁分派任务」）。
   * `UPDLOCK` 持有更新锁直到事务结束，`ROWLOCK` 限定行级粒度，
   * 避免多实例同时领取同一任务（个人版单进程不需要）。
   */
  claimWithRowLock(table: string, whereClause: string): string {
    return `SELECT * FROM ${quoteIdent(table)} WITH (UPDLOCK, ROWLOCK) WHERE ${whereClause}`;
  },

  createTable(table: TableDef): readonly string[] {
    const statements: string[] = [
      `IF OBJECT_ID(N'${table.name}', N'U') IS NULL\n${createTableBody(table)}`,
      pkImmutableTrigger(table),
    ];
    for (const unique of table.uniques ?? []) {
      statements.push(this.createUnique(table.name, unique));
    }
    if (table.appendOnly) {
      statements.push(appendOnlyTrigger(table, 'UPDATE'));
      statements.push(appendOnlyTrigger(table, 'DELETE'));
    }
    return statements;
  },

  createUnique(table: string, unique: UniqueDef): string {
    return createIndex({
      name: unique.name,
      table,
      columns: unique.columns,
      unique: true,
    });
  },

  createIndex(index: IndexDef): string {
    return createIndex(index);
  },

  foreignKey(table: string, fk: ForeignKeyDef): string | null {
    // 企业版建物理外键并加级联限制（PRD 8.4 章末）
    return [
      `IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = ${quoteLiteral(fk.name)})`,
      `ALTER TABLE ${quoteIdent(table)} ADD CONSTRAINT ${quoteIdent(fk.name)}`,
      `  FOREIGN KEY (${fk.columns.map(quoteIdent).join(', ')})`,
      `  REFERENCES ${quoteIdent(fk.referencesTable)} (${fk.referencesColumns.map(quoteIdent).join(', ')})`,
      `  ON DELETE ${referentialAction(fk.onDelete)} ON UPDATE ${referentialAction(fk.onUpdate)};`,
    ].join('\n');
  },

  dropTable(table: string): string {
    return `IF OBJECT_ID(N'${table}', N'U') IS NOT NULL DROP TABLE ${quoteIdent(table)};`;
  },

  createSchemaMigrationsTable(): readonly string[] {
    return [
      `IF OBJECT_ID(N'${SCHEMA_MIGRATIONS_TABLE}', N'U') IS NULL
CREATE TABLE ${quoteIdent(SCHEMA_MIGRATIONS_TABLE)} (
  ${quoteIdent('version')} int NOT NULL,
  ${quoteIdent('name')} nvarchar(128) NOT NULL,
  ${quoteIdent('checksum')} nvarchar(64) NOT NULL,
  ${quoteIdent('applied_at')} datetime2 NOT NULL,
  CONSTRAINT ${quoteIdent('pk_schema_migrations')} PRIMARY KEY (${quoteIdent('version')})
);`,
    ];
  },
};
