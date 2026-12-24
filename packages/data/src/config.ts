/**
 * 数据层配置 —— D-AUTH-01：`business.db` 与 `license.db` **分文件**。
 *
 * 备份工具永远只碰 `business.db`（见 `backup/sqliteBackup.ts`）。
 */
import { basename } from 'node:path';

export const BUSINESS_DB_FILENAME = 'business.db';
export const LICENSE_DB_FILENAME = 'license.db';

export interface DataConfig {
  /** 业务库（30 张业务表） */
  readonly businessDbPath: string;
  /** 许可库（4 张许可表），与业务库必须是两个不同文件 */
  readonly licenseDbPath: string;
}

export interface DataConfigEnv {
  readonly MRP_BUSINESS_DB_PATH?: string | undefined;
  readonly MRP_LICENSE_DB_PATH?: string | undefined;
  readonly MRP_DATA_DIR?: string | undefined;
}

export class DataConfigError extends Error {
  override readonly name = 'DataConfigError';
}

function join(dir: string, file: string): string {
  return dir.endsWith('/') ? `${dir}${file}` : `${dir}/${file}`;
}

export function loadDataConfig(env: DataConfigEnv = process.env as DataConfigEnv): DataConfig {
  const dir = env.MRP_DATA_DIR ?? '.';
  const config: DataConfig = {
    businessDbPath: env.MRP_BUSINESS_DB_PATH ?? join(dir, BUSINESS_DB_FILENAME),
    licenseDbPath: env.MRP_LICENSE_DB_PATH ?? join(dir, LICENSE_DB_FILENAME),
  };
  assertDistinctDatabases(config);
  return config;
}

/** 两个库必须是不同文件，且都不许把许可表塞进业务库 */
export function assertDistinctDatabases(config: DataConfig): void {
  if (config.businessDbPath === config.licenseDbPath) {
    throw new DataConfigError('businessDbPath 与 licenseDbPath 必须是两个不同的文件（D-AUTH-01）。');
  }
  if (basename(config.businessDbPath) === LICENSE_DB_FILENAME) {
    throw new DataConfigError(`业务库不得命名为 ${LICENSE_DB_FILENAME}（D-AUTH-01）。`);
  }
  if (basename(config.licenseDbPath) === BUSINESS_DB_FILENAME) {
    throw new DataConfigError(`许可库不得命名为 ${BUSINESS_DB_FILENAME}（D-AUTH-01）。`);
  }
}
