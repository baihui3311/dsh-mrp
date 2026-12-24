export * from './types';
export { sqliteDialect, ARCHIVE_PERMIT_FUNCTION, SCHEMA_MIGRATIONS_TABLE } from './sqlite';
export { mssqlDialect, ARCHIVE_PERMIT_CONTEXT_KEY } from './mssql';

import { mssqlDialect } from './mssql';
import { sqliteDialect } from './sqlite';
import type { Dialect, DialectName } from './types';

export const DIALECTS: Readonly<Record<DialectName, Dialect>> = {
  sqlite: sqliteDialect,
  mssql: mssqlDialect,
};

export function dialectOf(name: DialectName): Dialect {
  return DIALECTS[name];
}
