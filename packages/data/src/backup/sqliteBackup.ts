/**
 * SQLite 备份 —— **只处理 `business.db`**（D-AUTH-01）。
 *
 * PRD 09 / 2.6：个人版「备份为单文件复制」。这里用 `node:sqlite` 的在线备份 API，
 * 备份期间业务库可继续读写。
 *
 * 硬约束：许可库 `license.db` 永远不进备份 —— 入参被断言，且目标文件里若出现
 * 许可表则直接失败（防止有人把许可表塞进业务库后被备份带走）。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { BUSINESS_DB_FILENAME, LICENSE_DB_FILENAME } from '../config';
import type { SqliteConnection } from '../connection';
import { LICENSE_TABLE_NAMES } from '../migrations/0005_init_license';

export class BackupError extends Error {
  override readonly name = 'BackupError';
}

export interface SqliteBackupOptions {
  /** 覆盖已有备份文件（`node:sqlite` 的 backup 本身会覆盖） */
  readonly overwrite?: boolean;
  /** 每批页数，默认 100 */
  readonly rate?: number;
  readonly progress?: (info: { totalPages: number; remainingPages: number }) => void;
}

export interface SqliteBackupResult {
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly pages: number;
}

/** 断言路径是业务库而不是许可库 */
export function assertBusinessDatabasePath(path: string): void {
  const name = basename(path);
  if (name === LICENSE_DB_FILENAME) {
    throw new BackupError(`备份工具不得触碰 ${LICENSE_DB_FILENAME}（D-AUTH-01）。`);
  }
}

/** 断言库里没有许可表（许可表只允许在 `license.db`） */
export function assertNoLicenseTables(connection: SqliteConnection): void {
  const tables = new Set(connection.listAllTables());
  const leaked = LICENSE_TABLE_NAMES.filter((name) => tables.has(name));
  if (leaked.length > 0) {
    throw new BackupError(`业务库中出现许可表：${leaked.join('、')}（D-AUTH-01 违规）。`);
  }
}

/**
 * 备份业务库。
 * @param source 已打开的业务库连接（或直接给路径）
 * @param targetPath 备份文件路径
 */
export async function backupBusinessDatabase(
  source: SqliteConnection | string,
  targetPath: string,
  options: SqliteBackupOptions = {},
): Promise<SqliteBackupResult> {
  const sourcePath = typeof source === 'string' ? source : source.path;
  assertBusinessDatabasePath(sourcePath);
  if (basename(targetPath) === LICENSE_DB_FILENAME) {
    throw new BackupError(`备份目标不得命名为 ${LICENSE_DB_FILENAME}（D-AUTH-01）。`);
  }
  if (resolve(targetPath) === resolve(sourcePath)) {
    throw new BackupError('备份目标不得与源库相同。');
  }

  let owned: DatabaseSync | null = null;
  let handle: DatabaseSync;
  if (typeof source === 'string') {
    if (!existsSync(source)) throw new BackupError(`业务库不存在：${source}`);
    owned = new DatabaseSync(source, { enableForeignKeyConstraints: false });
    handle = owned;
  } else {
    assertNoLicenseTables(source);
    handle = source.database;
  }

  try {
    mkdirSync(dirname(targetPath), { recursive: true });
    const pages = await backup(handle, targetPath, {
      ...(options.rate === undefined ? {} : { rate: options.rate }),
      ...(options.progress === undefined ? {} : { progress: options.progress }),
    });
    return { sourcePath, targetPath, pages };
  } finally {
    if (owned) owned.close();
  }
}

/** 备份文件名约定：`business-<UTC 时间戳>.db` */
export function defaultBackupFileName(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${BUSINESS_DB_FILENAME.replace(/\.db$/, '')}-${stamp}.db`;
}
