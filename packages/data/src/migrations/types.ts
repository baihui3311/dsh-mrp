/**
 * 迁移框架类型 —— PRD 2.6「迁移：版本化迁移脚本；两版共用同一套迁移定义，按方言生成语句」。
 *
 * RS-02：迁移清单是**可追加**的数组，不写死最终版本号。
 */
import type { SqliteConnection } from '../connection';
import type { Dialect, ForeignKeyDef, IndexDef, TableDef } from '../dialect/types';

/**
 * 目标数据库：`business.db`、`license.db` 与 key-portal 厂商库 `portal.db`
 * 各自维护独立的 `schema_migrations`（`05` §3.1：厂商库 10 张表，与产品库无交集）。
 */
export type MigrationTarget = 'business' | 'license' | 'portal';

export interface MigrationContext {
  readonly target: MigrationTarget;
  readonly connection: SqliteConnection;
  readonly dialect: Dialect;
}

export interface DeferredForeignKey {
  readonly table: string;
  readonly fk: ForeignKeyDef;
}

export interface MigrationDefinition {
  /** 版本号：全局唯一、递增 */
  readonly version: number;
  readonly name: string;
  readonly target: MigrationTarget;
  readonly tables?: readonly TableDef[];
  readonly indexes?: readonly IndexDef[];
  /** 追加到「本迁移之前已存在」的表上的外键约束（跨迁移引用） */
  readonly addForeignKeys?: readonly DeferredForeignKey[];
  /**
   * 按方言渲染的**裸语句通道**（ALTER TABLE 等 `tables` / `indexes` / `addForeignKeys`
   * 都表达不了的 DDL）。
   *
   * 存在原因：迁移执行器的三个结构化通道都只能「建新对象」，
   * 而补列（`ALTER TABLE … ADD COLUMN`）必须落到本通道，
   * 否则**企业版（mssql）拿不到任何 DDL** —— `data` 钩子只在已建连的 SQLite 上执行。
   *
   * 约束：
   * - 必须是**方言纯函数**：不碰数据库、不读时钟，只把 `dialect` 映射成语句；
   * - 返回的语句由执行器按顺序执行（SQLite 侧包在迁移事务里）；
   * - 参与 `migrationChecksum`，改语句即改校验和。
   *
   * 需要「列已存在则跳过」这类运行期判断时，仍用 `data` 钩子（仅 SQLite）。
   */
  readonly statements?: (dialect: Dialect) => readonly string[];
  /** 数据迁移（示例数据集等）；只在已建连的 SQLite 上执行 */
  readonly data?: (ctx: MigrationContext) => void;
}

export interface AppliedMigration {
  readonly version: number;
  readonly name: string;
}

export interface MigrationRunResult {
  readonly applied: readonly AppliedMigration[];
  readonly skipped: readonly AppliedMigration[];
}
