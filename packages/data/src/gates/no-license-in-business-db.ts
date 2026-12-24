/**
 * 门禁：`business.db` 的迁移**不得**创建任何许可表（D-AUTH-01）。
 *
 * 许可 4 张表只允许出现在 `license.db` 的 `0005_init_license` 里。
 * 本脚本可在测试中调用（`assertNoLicenseInBusinessDb()`），也可直接执行：
 *
 *   node --experimental-strip-types packages/data/src/gates/no-license-in-business-db.ts
 */
import { pathToFileURL } from 'node:url';
import { BUSINESS_MIGRATIONS } from '../migrations/registry';
import { LICENSE_TABLE_NAMES } from '../migrations/0005_init_license';
import type { MigrationDefinition } from '../migrations/types';

export class LicenseInBusinessDbError extends Error {
  override readonly name = 'LicenseInBusinessDbError';
}

export interface GateViolation {
  readonly migration: string;
  readonly version: number;
  readonly table: string;
}

export function findLicenseTablesInBusinessMigrations(
  migrations: readonly MigrationDefinition[] = BUSINESS_MIGRATIONS,
): GateViolation[] {
  const violations: GateViolation[] = [];
  for (const migration of migrations) {
    if (migration.target !== 'business') continue;
    for (const table of migration.tables ?? []) {
      if (LICENSE_TABLE_NAMES.includes(table.name)) {
        violations.push({ migration: migration.name, version: migration.version, table: table.name });
      }
    }
    for (const index of migration.indexes ?? []) {
      if (LICENSE_TABLE_NAMES.includes(index.table)) {
        violations.push({ migration: migration.name, version: migration.version, table: index.table });
      }
    }
  }
  return violations;
}

/** 断言：业务库迁移清单里没有任何许可表 */
export function assertNoLicenseInBusinessDb(
  migrations: readonly MigrationDefinition[] = BUSINESS_MIGRATIONS,
): void {
  const violations = findLicenseTablesInBusinessMigrations(migrations);
  if (violations.length > 0) {
    const detail = violations.map((v) => `${v.migration}（v${String(v.version)}）→ ${v.table}`).join('；');
    throw new LicenseInBusinessDbError(`business.db 的迁移创建了许可表（D-AUTH-01 违规）：${detail}`);
  }
}

/** 直接执行时作为脚本运行 */
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  try {
    assertNoLicenseInBusinessDb();
    process.stdout.write('OK：business.db 的迁移清单不含任何许可表。\n');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
