import { assertNoLicenseInBusinessDb } from '../gates/no-license-in-business-db';
/**
 * 迁移执行器 —— 版本化、幂等、失败回滚、每个数据库文件独立 `schema_migrations`。
 *
 * - 幂等：已应用的版本跳过；DDL 本身也用 `IF NOT EXISTS` / `IF OBJECT_ID(...) IS NULL` 生成。
 * - 回滚：每个迁移整体包在一个事务里，失败即回滚（含 `schema_migrations` 记录）。
 * - RS-02：清单可追加；执行器按版本号升序应用，并校验「已应用但清单里没有」的版本。
 * - 校验和：记录语句指纹，二次执行时若指纹漂移则报错（防止迁移被悄悄改写）。
 */
import { createHash } from 'node:crypto';
import type { SqliteConnection } from '../connection';
import { sqliteDialect, SCHEMA_MIGRATIONS_TABLE } from '../dialect/sqlite';
import type { Dialect } from '../dialect/types';
import type {
  AppliedMigration,
  MigrationContext,
  MigrationDefinition,
  MigrationRunResult,
  MigrationTarget,
} from './types';

/** 把一个迁移定义渲染成方言语句（纯函数，不触碰数据库；mssql 侧靠它证明「只生成语句」） */
export function renderMigrationStatements(
  dialect: Dialect,
  migration: MigrationDefinition,
): readonly string[] {
  const statements: string[] = [];
  for (const table of migration.tables ?? []) {
    statements.push(...dialect.createTable(table));
  }
  for (const index of migration.indexes ?? []) {
    statements.push(dialect.createIndex(index));
  }
  for (const deferred of migration.addForeignKeys ?? []) {
    const statement = dialect.foreignKey(deferred.table, deferred.fk);
    if (statement !== null) statements.push(statement);
  }
  // 裸语句通道（ALTER TABLE 等）：**按方言渲染**，企业版因此能拿到正确 DDL
  for (const statement of migration.statements?.(dialect) ?? []) {
    statements.push(statement);
  }
  return statements;
}

export function migrationChecksum(migration: MigrationDefinition): string {
  const statements = renderMigrationStatements(sqliteDialect, migration);
  const payload = [String(migration.version), migration.name, migration.target, ...statements].join('\n');
  return createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

export class MigrationError extends Error {
  override readonly name = 'MigrationError';
}

function assertRegistry(migrations: readonly MigrationDefinition[], target: MigrationTarget): void {
  let previous = 0;
  for (const migration of migrations) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new MigrationError(`迁移版本号必须为正整数：${String(migration.version)}`);
    }
    if (migration.version <= previous) {
      throw new MigrationError(`迁移清单必须按版本号严格递增：${migration.name}（${String(migration.version)}）`);
    }
    if (migration.target !== target) {
      throw new MigrationError(
        `迁移 ${migration.name} 的目标库是 ${migration.target}，不能应用到 ${target} 库`,
      );
    }
    previous = migration.version;
  }
}

export interface RunMigrationsOptions {
  readonly target: MigrationTarget;
  /** 时间源（UTC ISO8601）；默认取系统时钟 */
  readonly now?: () => string;
}

export function runMigrations(
  connection: SqliteConnection,
  migrations: readonly MigrationDefinition[],
  options: RunMigrationsOptions,
): MigrationRunResult {
  const target = options.target;

  // P1-4（评审 M-08）：分库门禁此前只在测试里跑，**运行时零强制**。
  // D-AUTH-01 要求许可表只允许出现在 `license.db`；这里在**迁移前**强制，
  // 业务库迁移清单里一旦出现许可表就直接拒绝启动，不给"跑起来再说"的机会。
  if (target === 'business') {
    assertNoLicenseInBusinessDb(migrations);
  }
  const now = options.now ?? (() => new Date().toISOString());
  assertRegistry(migrations, target);

  for (const statement of sqliteDialect.createSchemaMigrationsTable()) {
    connection.exec(statement);
  }

  const appliedRows = connection.all<{ version: number; name: string; checksum: string }>(
    `SELECT version, name, checksum FROM ${SCHEMA_MIGRATIONS_TABLE} ORDER BY version`,
  );
  const appliedByVersion = new Map(appliedRows.map((row) => [Number(row.version), row]));

  const known = new Set(migrations.map((m) => m.version));
  for (const row of appliedRows) {
    if (!known.has(Number(row.version))) {
      throw new MigrationError(
        `库中已应用迁移 ${String(row.version)}（${row.name}），但当前清单里没有它；清单被截断或换库了。`,
      );
    }
  }

  const applied: AppliedMigration[] = [];
  const skipped: AppliedMigration[] = [];

  for (const migration of migrations) {
    const existing = appliedByVersion.get(migration.version);
    if (existing) {
      const expected = migrationChecksum(migration);
      if (existing.checksum !== expected) {
        throw new MigrationError(
          `迁移 ${migration.name}（${String(migration.version)}）的校验和与库中记录不一致：已应用 ${existing.checksum}，当前 ${expected}。`,
        );
      }
      skipped.push({ version: migration.version, name: migration.name });
      continue;
    }

    const checksum = migrationChecksum(migration);
    const statements = renderMigrationStatements(sqliteDialect, migration);
    const context: MigrationContext = { target, connection, dialect: sqliteDialect };

    connection.transaction(() => {
      for (const statement of statements) connection.exec(statement);
      if (migration.data) migration.data(context);
      connection.run(
        `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)`,
        [migration.version, migration.name, checksum, now()],
      );
    });

    applied.push({ version: migration.version, name: migration.name });
  }

  return { applied, skipped };
}

/** 库中已应用的迁移版本 */
export function appliedVersions(connection: SqliteConnection): number[] {
  const exists = connection.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [SCHEMA_MIGRATIONS_TABLE],
  );
  if (!exists) return [];
  return connection
    .all<{ version: number }>(`SELECT version FROM ${SCHEMA_MIGRATIONS_TABLE} ORDER BY version`)
    .map((row) => Number(row.version));
}
