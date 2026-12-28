import type { MigrationDefinition } from './types';

export const migration0028: MigrationDefinition = {
  version: 28,
  name: 'frozen_run_input',
  target: 'business',
  statements: dialect => [dialect.name === 'mssql'
    ? 'ALTER TABLE snapshot_header ADD frozen_input NVARCHAR(MAX) NULL'
    : 'ALTER TABLE snapshot_header ADD COLUMN frozen_input TEXT'],
};
