/**
 * 0016 —— 日历例外唯一约束改为「仅活动行占位」（item 6 · Q4 / 软删语义补齐）。
 *
 * ## 为什么必须新增这一支迁移（只增，不改 0001–0015）
 *
 * 0004 在 `calendar_exception (calendar_id, exception_date)` 上建了**全量唯一索引**
 * `uq_calendar_exception_calendar_date`。docs/92 · 第 4 项把 11 条 DELETE 端点收敛为软删后，
 * 停用的例外日仍以 `voided = 1` 留在表里；若用户「停用后同日重建」，会撞上这条全量唯一索引
 * （SQLite `UNIQUE constraint failed` / SQL Server 唯一索引冲突），与 item 6 · Q4 的明确口径
 * 「已停用例外不占位（停用后同日可重建）」直接冲突。
 *
 * 接入层的 409 查重（`listExceptions` 只读 `voided = 0`）是业务口径的第一道闸；数据库索引改成
 * **过滤唯一索引（只约束 `voided = 0` 的活动行）** 是第二道硬约束 —— 并发下也不会写出同
 * `(calendar_id, exception_date)` 的两条活动例外，同时放行「历史上已停用的同日期行」。
 *
 * ## 方言形状（与 0013 的过滤唯一索引同口径）
 *
 * - SQLite：`DROP INDEX IF EXISTS "uq_calendar_exception_calendar_date";`
 *   → `CREATE UNIQUE INDEX IF NOT EXISTS "uq_calendar_exception_calendar_date_active"
 *      ON "calendar_exception" ("calendar_id", "exception_date") WHERE "voided" = 0;`
 * - mssql：`IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = ... AND object_id = OBJECT_ID(N'calendar_exception')) DROP INDEX ...;`
 *   → `IF NOT EXISTS (...) CREATE UNIQUE INDEX ... WHERE "voided" = 0;`
 *
 * ## 只增不改
 *
 * 不改 0001–0015 的任何文件、**不增表、不删列**；0014 的 `voided` 列已存在（0016 依赖它，
 * 版本号严格在其后）。存量库已满足旧全量唯一索引，故新过滤索引（更弱约束）一定能建起来。
 */
import { quoteIdent, quoteLiteral } from '../dialect/types';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 0004 的全量唯一索引名（本迁移删除它） */
export const CALENDAR_EXCEPTION_LEGACY_UNIQUE_INDEX = 'uq_calendar_exception_calendar_date';
/** 新的过滤唯一索引名：仅活动行（`voided = 0`）占位 */
export const CALENDAR_EXCEPTION_ACTIVE_UNIQUE_INDEX = 'uq_calendar_exception_calendar_date_active';

/** 按方言渲染：删旧全量唯一索引 → 建「仅活动行」过滤唯一索引 */
export function calendarExceptionActiveUniqueStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  const legacy = CALENDAR_EXCEPTION_LEGACY_UNIQUE_INDEX;
  const active = CALENDAR_EXCEPTION_ACTIVE_UNIQUE_INDEX;
  const dropLegacy = isMssql
    ? `IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = ${quoteLiteral(legacy)} AND object_id = OBJECT_ID(N'calendar_exception')) DROP INDEX ${quoteIdent(legacy)} ON ${quoteIdent('calendar_exception')};`
    : `DROP INDEX IF EXISTS ${quoteIdent(legacy)};`;
  const createActive = isMssql
    ? `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = ${quoteLiteral(active)} AND object_id = OBJECT_ID(N'calendar_exception'))
CREATE UNIQUE INDEX ${quoteIdent(active)} ON ${quoteIdent('calendar_exception')} (${['calendar_id', 'exception_date']
        .map(quoteIdent)
        .join(', ')}) WHERE ${quoteIdent('voided')} = 0;`
    : `CREATE UNIQUE INDEX IF NOT EXISTS ${quoteIdent(active)} ON ${quoteIdent('calendar_exception')} (${[
        'calendar_id',
        'exception_date',
      ]
        .map(quoteIdent)
        .join(', ')}) WHERE ${quoteIdent('voided')} = 0;`;
  return [dropLegacy, createActive];
}

export const migration0016: MigrationDefinition = {
  version: 16,
  name: 'calendar_exception_active_unique',
  target: 'business',
  statements: (dialect) => calendarExceptionActiveUniqueStatements(dialect),
};
