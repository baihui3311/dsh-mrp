/**
 * 0005 —— 许可 4 张表（`05-鉴权方案设计.md` §3.3）。
 *
 * **落在独立的 `license.db`**（D-AUTH-01）：与 `business.db` 分文件，
 * 备份工具永远只碰 `business.db`。两版共用同一套迁移定义，差异只在
 * `license_file`：个人版建表但恒为空，企业版必填。
 */
import { NOW, T, boolDefault, column, numDefault, textDefault } from '../dialect/types';
import type { ForeignKeyDef, IndexDef, TableDef } from '../dialect/types';
import type { MigrationDefinition } from './types';

const fk = (
  name: string,
  columns: readonly string[],
  referencesTable: string,
  referencesColumns: readonly string[],
): ForeignKeyDef => ({
  name,
  columns,
  referencesTable,
  referencesColumns,
  onDelete: 'no action',
  onUpdate: 'no action',
});

const LICENSE_STATUS = [
  'not-activated',
  'active',
  'renewing',
  'grace',
  'expired',
  'revoked',
  'transfer-pending',
  'invalid',
] as const;

/** §3.3.1 license —— 个人版固定一行（`LIC-LOCAL`），企业版每份 license 一行 */
export const license: TableDef = {
  name: 'license',
  comment: '§3.3.1 许可凭证',
  primaryKey: ['license_id'],
  columns: [
    column('license_id', T.id(), false),
    column('credential_type', T.enum(['personal-key', 'enterprise-license']), false),
    column('edition', T.enum(['personal', 'enterprise']), false),
    column('license_kind', T.enum(['free-activation', 'subscription']), false),
    column('status', T.enum(LICENSE_STATUS), false, { default: textDefault('not-activated') }),
    column('key_id', T.text(64), true),
    // 不存明文 key
    column('key_digest', T.text(64), true),
    column('activation_id', T.text(64), true),
    column('machine_fingerprint', T.text(32), true),
    column('org_limit', T.int(), false, { default: numDefault(1) }),
    column('user_limit', T.int(), false, { default: numDefault(1) }),
    column('snapshot_retention', T.int(), false, { default: numDefault(12) }),
    column('instance_limit', T.int(), false, { default: numDefault(1) }),
    column('not_before', T.datetime(), true),
    column('expires_at', T.datetime(), true),
    column('renew_interval_days', T.int(), false, { default: numDefault(7) }),
    column('grace_days', T.int(), false, { default: numDefault(14) }),
    column('last_success_heartbeat_at', T.datetime(), true),
    column('renew_due_at', T.datetime(), true),
    column('grace_ends_at', T.datetime(), true),
    column('last_server_time', T.datetime(), true),
    column('revoked_at', T.datetime(), true),
    column('revoke_reason', T.text(2000), true),
    column('transfer_limit', T.int(), false, { default: numDefault(3) }),
    column('transfer_used', T.int(), false, { default: numDefault(0) }),
    column('response_signature', T.text(512), true),
    column('signature_kid', T.text(64), true),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
};

/** §3.3.2 license_entitlement —— 本地功能位缓存 */
export const licenseEntitlement: TableDef = {
  name: 'license_entitlement',
  comment: '§3.3.2 许可功能位',
  primaryKey: ['entitlement_id'],
  columns: [
    column('entitlement_id', T.id(), false),
    column('license_id', T.id(), false),
    column('line', T.enum(['mrp', 'rolling']), false),
    column('enabled', T.bool(), false, { default: boolDefault(true) }),
    // 逗号分隔的 feature 列表
    column('features', T.text(2000), false, { default: textDefault('') }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [fk('fk_license_entitlement_license', ['license_id'], 'license', ['license_id'])],
};

/** §3.3.3 license_event —— 本地许可事件流水（保留最近 1000 条） */
export const licenseEvent: TableDef = {
  name: 'license_event',
  comment: '§3.3.3 许可事件流水',
  primaryKey: ['event_id'],
  columns: [
    column('event_id', T.id(), false),
    column('license_id', T.id(), false),
    column('event_type', T.enum([
      'activate',
      'renew-success',
      'renew-fail',
      'enter-grace',
      'enter-expired',
      'revoked-received',
      'transfer-initiated',
      'transfer-approved',
      'transfer-rejected',
      'fingerprint-drift',
      'clock-skew',
      'signature-verify-fail',
      'license-loaded',
      'license-verify-fail',
    ]), false),
    column('from_status', T.enum(LICENSE_STATUS), true),
    column('to_status', T.enum(LICENSE_STATUS), true),
    column('reason_code', T.text(64), true),
    column('reason_message', T.text(2000), true),
    column('occurred_at', T.datetime(), false, { default: NOW }),
    column('server_time', T.datetime(), true),
    column('client_ip', T.text(64), true),
    column('request_id', T.text(64), true),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [fk('fk_license_event_license', ['license_id'], 'license', ['license_id'])],
};

/** §3.3.4 license_file —— 企业版原始 license 文件（个人版建表但恒为空） */
export const licenseFile: TableDef = {
  name: 'license_file',
  comment: '§3.3.4 企业版原始 license 文件',
  primaryKey: ['file_id'],
  columns: [
    column('file_id', T.id(), false),
    column('license_id', T.id(), false),
    column('lic_id', T.text(64), false),
    column('kid', T.text(64), false),
    column('signature_algorithm', T.text(32), false),
    column('raw_content', T.text(8000), false),
    column('payload', T.text(8000), false),
    column('signature', T.text(512), false),
    column('verify_result', T.enum(['passed', 'signature-failed', 'malformed', 'expired', 'not-yet-valid']), false),
    column('verified_at', T.datetime(), false, { default: NOW }),
    column('loaded_by_account_id', T.id(), true),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [fk('fk_license_file_license', ['license_id'], 'license', ['license_id'])],
};

export const LICENSE_TABLES: readonly TableDef[] = [license, licenseEntitlement, licenseEvent, licenseFile];

const idx = (name: string, table: string, columns: readonly string[], unique = false): IndexDef => ({
  name,
  table,
  columns,
  ...(unique ? { unique: true } : {}),
});

export const LICENSE_INDEXES: readonly IndexDef[] = [
  idx('uq_license_entitlement_license_line', 'license_entitlement', ['license_id', 'line'], true),
  idx('uq_license_file_lic_id', 'license_file', ['lic_id'], true),
  idx('ix_license_status', 'license', ['status']),
  idx('ix_license_expires_at', 'license', ['expires_at']),
  idx('ix_license_key_digest', 'license', ['key_digest']),
  idx('ix_license_entitlement_license', 'license_entitlement', ['license_id']),
  idx('ix_license_entitlement_line_enabled', 'license_entitlement', ['line', 'enabled']),
  idx('ix_license_event_license_occurred', 'license_event', ['license_id', 'occurred_at']),
  idx('ix_license_event_type_occurred', 'license_event', ['event_type', 'occurred_at']),
  idx('ix_license_file_license', 'license_file', ['license_id']),
  idx('ix_license_file_verify_result', 'license_file', ['verify_result', 'verified_at']),
];

export const migration0005: MigrationDefinition = {
  version: 5,
  name: '0005_init_license',
  target: 'license',
  tables: LICENSE_TABLES,
  indexes: LICENSE_INDEXES,
};

/** 4 张许可表的表名（`gates/no-license-in-business-db.ts` 用它做断言） */
export const LICENSE_TABLE_NAMES: readonly string[] = LICENSE_TABLES.map((t) => t.name);
