/**
 * SQLite 连接封装 —— 个人版唯一的落库通道。
 *
 * - 外键强制**关闭**（PRD 8.4 章末：个人版在应用层校验引用完整性）。
 * - 注册 `mrp_archive_permit` UDF，作为只追加表的归档通道开关。
 * - 事务：顶层用 `BEGIN IMMEDIATE`，嵌套用 `SAVEPOINT`（`unitOfWork` 的「运算按阶段提交」需要嵌套）。
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { ARCHIVE_PERMIT_FUNCTION, SCHEMA_MIGRATIONS_TABLE } from './dialect/sqlite';

export type SqlParam = SQLInputValue;
export type SqlRow = Record<string, unknown>;

export interface SqliteConnectionOptions {
  readonly readOnly?: boolean;
  readonly timeoutMs?: number;
}

export interface RunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export class SqliteConnection {
  private readonly handle: DatabaseSync;
  private depth = 0;
  private archivePermit: string | null = null;

  private constructor(handle: DatabaseSync, readonly path: string) {
    this.handle = handle;
  }

  static open(path: string, options: SqliteConnectionOptions = {}): SqliteConnection {
    const handle = new DatabaseSync(path, {
      // 个人版不建物理外键，也不开启外键强制
      enableForeignKeyConstraints: false,
      ...(options.readOnly === undefined ? {} : { readOnly: options.readOnly }),
      ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    });
    const connection = new SqliteConnection(handle, path);
    handle.function(ARCHIVE_PERMIT_FUNCTION, (name) =>
      connection.archivePermit !== null && connection.archivePermit === name ? 1 : 0,
    );
    return connection;
  }

  /** 底层句柄（仅 `backup` 使用） */
  get database(): DatabaseSync {
    return this.handle;
  }

  exec(sql: string): void {
    this.handle.exec(sql);
  }

  all<T extends SqlRow = SqlRow>(sql: string, params: readonly SqlParam[] = []): T[] {
    return this.handle.prepare(sql).all(...params) as T[];
  }

  get<T extends SqlRow = SqlRow>(sql: string, params: readonly SqlParam[] = []): T | undefined {
    return this.handle.prepare(sql).get(...params) as T | undefined;
  }

  run(sql: string, params: readonly SqlParam[] = []): RunResult {
    const result = this.handle.prepare(sql).run(...params);
    return { changes: Number(result.changes), lastInsertRowid: result.lastInsertRowid };
  }

  /** 事务边界：顶层 BEGIN IMMEDIATE，嵌套 SAVEPOINT；失败整体回滚 */
  transaction<T>(fn: () => T): T {
    const savepoint = `mrp_sp_${String(this.depth)}`;
    if (this.depth === 0) this.exec('BEGIN IMMEDIATE');
    else this.exec(`SAVEPOINT ${savepoint}`);
    this.depth += 1;
    let result: T;
    try {
      result = fn();
    } catch (error) {
      this.depth -= 1;
      if (this.depth === 0) {
        this.exec('ROLLBACK');
      } else {
        this.exec(`ROLLBACK TO ${savepoint}`);
        this.exec(`RELEASE ${savepoint}`);
      }
      throw error;
    }
    this.depth -= 1;
    if (this.depth === 0) this.exec('COMMIT');
    else this.exec(`RELEASE ${savepoint}`);
    return result;
  }

  get inTransaction(): boolean {
    return this.depth > 0;
  }

  /**
   * 归档通道：在回调内临时放行指定只追加表的 UPDATE / DELETE。
   * 仅供 `archive*` 仓储方法使用（PRD 09「快照不可修改」→ 只能归档，不能改写）。
   */
  withArchivePermit<T>(table: string, fn: () => T): T {
    const previous = this.archivePermit;
    this.archivePermit = table;
    try {
      return fn();
    } finally {
      this.archivePermit = previous;
    }
  }

  /** 用户表清单（不含 `schema_migrations` 与 SQLite 内部表） */
  listTables(): string[] {
    const rows = this.all<{ name: string }>(
      `SELECT name FROM sqlite_master
        WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> ?
        ORDER BY name`,
      [SCHEMA_MIGRATIONS_TABLE],
    );
    return rows.map((r) => r.name);
  }

  /** 全部表清单（含 `schema_migrations`） */
  listAllTables(): string[] {
    const rows = this.all<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    );
    return rows.map((r) => r.name);
  }

  listIndexes(): { name: string; table: string; unique: boolean; columns: string[] }[] {
    const tables = this.listAllTables();
    const result: { name: string; table: string; unique: boolean; columns: string[] }[] = [];
    for (const table of tables) {
      const indexes = this.all<{ name: string; unique: number }>(`PRAGMA index_list(${JSON.stringify(table)})`);
      for (const index of indexes) {
        if (index.name.startsWith('sqlite_autoindex')) continue;
        const columns = this
          .all<{ name: string }>(`PRAGMA index_info(${JSON.stringify(index.name)})`)
          .map((c) => c.name);
        result.push({ name: index.name, table, unique: index.unique === 1, columns });
      }
    }
    return result;
  }

  close(): void {
    this.handle.close();
  }
}
