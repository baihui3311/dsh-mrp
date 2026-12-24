/**
 * 0007 —— key-portal 厂商库 **10 张表**（`05-鉴权方案设计.md` §3.2）。
 *
 * **落在我方服务器，不部署在客户机器**（§2.1）。与 `business.db` / `license.db`
 * 完全无交集：厂商库是许可事实源，产品库只是缓存（§3.1）。
 *
 * 字段命名口径：§3.2 给的是中文逻辑字段名，本文件按 §3.3 与 PRD 8.4 已定的
 * 物理命名风格落成 snake_case（`key_digest` / `key_prefix` / `is_current_valid` /
 * `idempotency_key` / `password_digest`），**不改变字段语义、不增删字段**。
 * 枚举值同理：中文枚举落成英文常量（`启用/停用` → `enabled/disabled`）。
 *
 * 三条硬约束在本文件落地：
 * 1. `key_record` **只存 `key_digest` 与 `key_prefix`**，不存明文 key（§3.2.4）。
 * 2. `activation_record` 上建**部分唯一索引** `(key_id) WHERE is_current_valid = 1`
 *    ——「同一 key 至多一台机器」的数据层保证（§3.2.6 / §1.8）。
 * 3. `portal_audit_log` 为**只追加表**（`appendOnly`）——方言生成 UPDATE / DELETE
 *    拦截触发器，且 key-portal 侧**不存在归档通道调用**，即整表永久 INSERT-only（§3.2.10）。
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

const idx = (name: string, table: string, columns: readonly string[], unique = false, where?: string): IndexDef => ({
  name,
  table,
  columns,
  ...(unique ? { unique: true } : {}),
  ...(where === undefined ? {} : { where }),
});

/* ───────────── 枚举取值 ───────────── */

export const PORTAL_ROLES = ['portal-admin', 'portal-issuer', 'portal-revoker', 'portal-auditor'] as const;
export const ACCOUNT_STATUS = ['enabled', 'disabled'] as const;
export const REQUESTED_LINES = ['mrp', 'rolling', 'both'] as const;
export const EDITIONS = ['personal', 'enterprise'] as const;
export const APPROVAL_STATUS = ['pending', 'approved', 'rejected', 'withdrawn'] as const;
export const KEY_STATUS = ['issued', 'activated', 'revoked', 'expired', 'voided'] as const;
export const PRODUCT_LINES = ['mrp', 'rolling'] as const;
export const ACTIVATION_STATUS = ['activated', 'transferred', 'revoked'] as const;
export const INVALID_REASONS = ['TRANSFERRED', 'REVOKED'] as const;
export const RENEWAL_RESULT = ['success', 'failure'] as const;
export const REVOKE_REASON_CODES = [
  'ABUSE',
  'RESALE',
  'LEAK',
  'CUSTOMER_REQUEST',
  'REFUND',
  'OTHER',
] as const;
export const REVOKE_EFFECTIVE_MODES = ['NEXT_HEARTBEAT', 'IMMEDIATE'] as const;
export const TRANSFER_REASON_CODES = ['REINSTALL', 'NEW_HARDWARE', 'DEVICE_LOST', 'OTHER'] as const;
export const TRANSFER_APPROVAL_MODES = ['AUTO', 'MANUAL', 'REINSTALL_EXEMPT'] as const;
export const TRANSFER_APPROVAL_STATUS = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export const AUDIT_ACTION_TYPES = [
  'login',
  'logout',
  'request',
  'approve',
  'issue',
  'revoke',
  'transfer-approval',
  'account-management',
  'key-rotation',
  'export',
  'query',
] as const;
export const AUDIT_RESULTS = ['success', 'failure'] as const;

/* ───────────── §3.2.1 portal_account ───────────── */

export const portalAccount: TableDef = {
  name: 'portal_account',
  comment: '§3.2.1 平台账号',
  primaryKey: ['account_id'],
  columns: [
    column('account_id', T.id(), false),
    column('account', T.text(64), false, { comment: '登录名，全局唯一' }),
    column('display_name', T.text(128), false),
    // argon2id 摘要；本轮无 argon2 依赖，用 node:crypto scrypt 慢哈希（见 apps/key-portal/server/password.ts）
    column('password_digest', T.text(256), false, { comment: '慢哈希摘要（argon2id / scrypt）' }),
    column('role', T.enum(PORTAL_ROLES), false),
    column('status', T.enum(ACCOUNT_STATUS), false, { default: textDefault('enabled') }),
    column('last_login_at', T.datetime(), true),
    column('failed_attempts', T.int(), false, { default: numDefault(0), comment: '连续失败次数，达 5 次锁定' }),
    column('locked_until', T.datetime(), true),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
};

/* ───────────── §3.2.2 customer ───────────── */

export const customer: TableDef = {
  name: 'customer',
  comment: '§3.2.2 客户档案',
  primaryKey: ['customer_id'],
  columns: [
    column('customer_id', T.id(), false),
    column('customer_code', T.text(64), false, { comment: '全局唯一，人工可读（如 CUS-2026-0001）' }),
    column('customer_name', T.text(256), false),
    column('contact_person', T.text(128), true),
    column('contact_info', T.text(256), true),
    column('status', T.enum(ACCOUNT_STATUS), false, { default: textDefault('enabled') }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
};

/* ───────────── §3.2.3 key_request ───────────── */

export const keyRequest: TableDef = {
  name: 'key_request',
  comment: '§3.2.3 key 申请与审批',
  primaryKey: ['request_id'],
  columns: [
    column('request_id', T.id(), false),
    column('customer_id', T.id(), false),
    column('requester_account_id', T.id(), false),
    column('requested_line', T.enum(REQUESTED_LINES), false),
    column('requested_edition', T.enum(EDITIONS), false),
    column('valid_months', T.int(), false, { default: numDefault(12) }),
    column('org_limit', T.int(), false, { default: numDefault(1) }),
    column('user_limit', T.int(), false, { default: numDefault(1) }),
    column('transfer_limit', T.int(), false, { default: numDefault(3) }),
    column('reason', T.text(2000), true),
    column('approval_status', T.enum(APPROVAL_STATUS), false, { default: textDefault('pending') }),
    column('approver_account_id', T.id(), true),
    column('approved_at', T.datetime(), true),
    column('approval_comment', T.text(2000), true),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_key_request_customer', ['customer_id'], 'customer', ['customer_id']),
    fk('fk_key_request_requester', ['requester_account_id'], 'portal_account', ['account_id']),
    fk('fk_key_request_approver', ['approver_account_id'], 'portal_account', ['account_id']),
  ],
};

/* ───────────── §3.2.4 key_record ───────────── */

export const keyRecord: TableDef = {
  name: 'key_record',
  comment: '§3.2.4 key 发放记录（只存摘要，不存明文 key）',
  primaryKey: ['key_id'],
  columns: [
    column('key_id', T.id(), false),
    column('key_digest', T.text(64), false, { comment: 'SHA-256(规范化 key) 十六进制，全局唯一' }),
    column('key_prefix', T.text(16), false, { comment: 'key 前 8 字符（含分隔符），不可还原完整 key' }),
    column('request_id', T.id(), true, { comment: '管理员直接发放时为空' }),
    column('customer_id', T.id(), false),
    column('issued_by_account_id', T.id(), false),
    column('edition', T.enum(EDITIONS), false),
    column('status', T.enum(KEY_STATUS), false, { default: textDefault('issued') }),
    column('effective_from', T.datetime(), false, { default: NOW }),
    column('expires_at', T.datetime(), false),
    column('renew_interval_days', T.int(), false, { default: numDefault(7), comment: '可配 1–30；紧急吊销设 1' }),
    column('grace_days', T.int(), false, { default: numDefault(14), comment: '可配 7–14' }),
    column('org_limit', T.int(), false, { default: numDefault(1) }),
    column('user_limit', T.int(), false, { default: numDefault(1) }),
    column('snapshot_retention', T.int(), false, { default: numDefault(12) }),
    column('instance_limit', T.int(), false, { default: numDefault(1) }),
    column('transfer_limit', T.int(), false, { default: numDefault(3) }),
    column('transfer_used', T.int(), false, { default: numDefault(0) }),
    column('transfer_year', T.int(), false, { comment: '「换机已用次数」所属年份，跨年清零判定' }),
    column('revoked_at', T.datetime(), true),
    column('revoke_reason_code', T.enum(REVOKE_REASON_CODES), true),
    column('revoke_reason_text', T.text(2000), true),
    column('remark', T.text(2000), true),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_key_record_request', ['request_id'], 'key_request', ['request_id']),
    fk('fk_key_record_customer', ['customer_id'], 'customer', ['customer_id']),
    fk('fk_key_record_issuer', ['issued_by_account_id'], 'portal_account', ['account_id']),
  ],
};

/* ───────────── §3.2.5 key_entitlement ───────────── */

export const keyEntitlement: TableDef = {
  name: 'key_entitlement',
  comment: '§3.2.5 key 功能位（一个 key 1–2 条）',
  primaryKey: ['entitlement_id'],
  columns: [
    column('entitlement_id', T.id(), false),
    column('key_id', T.id(), false),
    column('line', T.enum(PRODUCT_LINES), false),
    column('enabled', T.bool(), false, { default: boolDefault(true) }),
    column('features', T.text(2000), false, { default: textDefault(''), comment: '逗号分隔的 feature 列表' }),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [fk('fk_key_entitlement_key', ['key_id'], 'key_record', ['key_id'])],
  uniques: [{ name: 'uq_key_entitlement_key_line', columns: ['key_id', 'line'] }],
};

/* ───────────── §3.2.6 activation_record ───────────── */

export const activationRecord: TableDef = {
  name: 'activation_record',
  comment: '§3.2.6 激活记录（同一 key 至多一条 is_current_valid = 1）',
  primaryKey: ['activation_id'],
  columns: [
    column('activation_id', T.id(), false, { comment: '全局唯一，32 位十六进制' }),
    column('key_id', T.id(), false),
    column('machine_fingerprint', T.text(32), false, { comment: 'SHA-256(machineId) 前 32 位十六进制小写' }),
    column('platform', T.text(32), false),
    column('arch', T.text(32), false),
    column('cpu_model', T.text(256), true),
    column('cpu_cores', T.int(), true),
    column('disk_serial', T.text(256), true),
    column('hostname', T.text(256), true),
    column('client_version', T.text(64), false),
    column('product_line', T.enum(PRODUCT_LINES), false),
    column('status', T.enum(ACTIVATION_STATUS), false, { default: textDefault('activated') }),
    column('activated_at', T.datetime(), false, { default: NOW }),
    column('last_success_heartbeat_at', T.datetime(), false, { default: NOW }),
    column('renew_due_at', T.datetime(), false),
    column('grace_ends_at', T.datetime(), false),
    column('renewal_count', T.int(), false, { default: numDefault(0) }),
    column('client_ip', T.text(64), true),
    column('is_current_valid', T.bool(), false, { default: boolDefault(true) }),
    column('invalid_reason', T.enum(INVALID_REASONS), true),
    column('invalidated_at', T.datetime(), true),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [fk('fk_activation_record_key', ['key_id'], 'key_record', ['key_id'])],
};

/* ───────────── §3.2.7 renewal_record ───────────── */

export const renewalRecord: TableDef = {
  name: 'renewal_record',
  comment: '§3.2.7 续期记录（保留 180 天后归档，不删除）',
  primaryKey: ['renewal_id'],
  columns: [
    column('renewal_id', T.id(), false),
    column('activation_id', T.id(), false),
    column('key_id', T.id(), false, { comment: '冗余，便于按 key 查询' }),
    column('requested_at', T.datetime(), false, { default: NOW, comment: '服务端收到请求的时间' }),
    column('client_requested_at', T.datetime(), true),
    column('clock_skew_seconds', T.int(), true, { comment: '服务端时间减客户端时间；> 86400 触发 CLOCK_SKEW_DETECTED' }),
    column('result', T.enum(RENEWAL_RESULT), false),
    column('failure_code', T.text(64), true),
    column('failure_detail', T.text(2000), true),
    column('renew_due_before', T.datetime(), true),
    column('renew_due_after', T.datetime(), true),
    column('duration_ms', T.int(), true),
    column('client_ip', T.text(64), true),
    column('idempotency_key', T.text(64), true),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_renewal_record_activation', ['activation_id'], 'activation_record', ['activation_id']),
    fk('fk_renewal_record_key', ['key_id'], 'key_record', ['key_id']),
  ],
};

/* ───────────── §3.2.8 revocation_record ───────────── */

export const revocationRecord: TableDef = {
  name: 'revocation_record',
  comment: '§3.2.8 吊销记录',
  primaryKey: ['revocation_id'],
  columns: [
    column('revocation_id', T.id(), false),
    column('key_id', T.id(), false),
    column('revoked_by_account_id', T.id(), false),
    column('reason_code', T.enum(REVOKE_REASON_CODES), false),
    column('reason_text', T.text(2000), false, { comment: '必填，写入审计' }),
    column('effective_mode', T.enum(REVOKE_EFFECTIVE_MODES), false, { default: textDefault('NEXT_HEARTBEAT') }),
    column('also_revoke_activations', T.bool(), false, { default: boolDefault(true) }),
    column('affected_activation_count', T.int(), false, { default: numDefault(0) }),
    column('revoked_at', T.datetime(), false, { default: NOW }),
    column('latest_effective_at', T.datetime(), false, { comment: '= 吊销时间 + 该 key 的续期周期天数' }),
    column('idempotency_key', T.text(64), true),
    column('created_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_revocation_record_key', ['key_id'], 'key_record', ['key_id']),
    fk('fk_revocation_record_account', ['revoked_by_account_id'], 'portal_account', ['account_id']),
  ],
};

/* ───────────── §3.2.9 transfer_record ───────────── */

export const transferRecord: TableDef = {
  name: 'transfer_record',
  comment: '§3.2.9 换机记录',
  primaryKey: ['transfer_id'],
  columns: [
    column('transfer_id', T.id(), false),
    column('key_id', T.id(), false),
    column('old_activation_id', T.id(), false),
    column('new_activation_id', T.id(), true, { comment: '审批通过后写入' }),
    column('old_machine_fingerprint', T.text(32), false),
    column('new_machine_fingerprint', T.text(32), false),
    column('new_platform', T.text(32), false),
    column('new_arch', T.text(32), false),
    column('new_cpu_model', T.text(256), true),
    column('new_cpu_cores', T.int(), true),
    column('new_disk_serial', T.text(256), true),
    column('new_hostname', T.text(256), true),
    column('reason_code', T.enum(TRANSFER_REASON_CODES), false),
    column('reason_text', T.text(2000), true),
    column('approval_mode', T.enum(TRANSFER_APPROVAL_MODES), false),
    column('consumes_transfer_count', T.bool(), false, { default: boolDefault(true), comment: 'REINSTALL_EXEMPT 时为假' }),
    column('approval_status', T.enum(TRANSFER_APPROVAL_STATUS), false, { default: textDefault('PENDING') }),
    column('approver_account_id', T.id(), true),
    column('approved_at', T.datetime(), true),
    column('approval_comment', T.text(2000), true),
    column('requested_at', T.datetime(), false, { default: NOW }),
    column('idempotency_key', T.text(64), true),
    column('created_at', T.datetime(), false, { default: NOW }),
    column('updated_at', T.datetime(), false, { default: NOW }),
  ],
  foreignKeys: [
    fk('fk_transfer_record_key', ['key_id'], 'key_record', ['key_id']),
    fk('fk_transfer_record_old_activation', ['old_activation_id'], 'activation_record', ['activation_id']),
    fk('fk_transfer_record_new_activation', ['new_activation_id'], 'activation_record', ['activation_id']),
    fk('fk_transfer_record_approver', ['approver_account_id'], 'portal_account', ['account_id']),
  ],
};

/* ───────────── §3.2.10 portal_audit_log ───────────── */

export const portalAuditLog: TableDef = {
  name: 'portal_audit_log',
  comment: '§3.2.10 平台审计：INSERT-only，永久保留',
  primaryKey: ['audit_id'],
  /** 只允许 INSERT：方言生成 UPDATE / DELETE 拦截触发器；key-portal 侧不存在归档通道调用 */
  appendOnly: true,
  columns: [
    column('audit_id', T.id(), false),
    column('operator_account_id', T.id(), true, { comment: '系统自动操作时为空' }),
    column('operator', T.text(64), false, { comment: '账号名快照（账号被删后仍可追溯）' }),
    column('action_type', T.enum(AUDIT_ACTION_TYPES), false),
    column('object_type', T.text(64), false),
    column('object_id', T.text(64), false),
    column('before_value', T.text(4000), true),
    column('after_value', T.text(4000), true),
    column('occurred_at', T.datetime(), false, { default: NOW }),
    column('client_ip', T.text(64), true),
    column('request_id', T.text(64), true, { comment: 'X-Request-Id，串联日志' }),
    column('result', T.enum(AUDIT_RESULTS), false, { default: textDefault('success') }),
    column('failure_reason', T.text(2000), true),
  ],
  foreignKeys: [fk('fk_portal_audit_log_account', ['operator_account_id'], 'portal_account', ['account_id'])],
};

/** §3.2 的 10 张表，顺序与方案一致 */
export const PORTAL_TABLES: readonly TableDef[] = [
  portalAccount,
  customer,
  keyRequest,
  keyRecord,
  keyEntitlement,
  activationRecord,
  renewalRecord,
  revocationRecord,
  transferRecord,
  portalAuditLog,
];

/** 10 张表的表名（key-portal 启动自检与单测断言用） */
export const PORTAL_TABLE_NAMES: readonly string[] = PORTAL_TABLES.map((t) => t.name);

export const PORTAL_INDEXES: readonly IndexDef[] = [
  // §3.2.1
  idx('uq_portal_account_account', 'portal_account', ['account'], true),
  idx('ix_portal_account_role_status', 'portal_account', ['role', 'status']),
  // §3.2.2
  idx('uq_customer_customer_code', 'customer', ['customer_code'], true),
  idx('ix_customer_customer_name', 'customer', ['customer_name']),
  // §3.2.3
  idx('ix_key_request_customer_status', 'key_request', ['customer_id', 'approval_status']),
  idx('ix_key_request_requester_created', 'key_request', ['requester_account_id', 'created_at']),
  idx('ix_key_request_status_created', 'key_request', ['approval_status', 'created_at']),
  // §3.2.4
  idx('uq_key_record_key_digest', 'key_record', ['key_digest'], true),
  idx('ix_key_record_customer_status', 'key_record', ['customer_id', 'status']),
  idx('ix_key_record_status_expires', 'key_record', ['status', 'expires_at']),
  idx('ix_key_record_issuer_created', 'key_record', ['issued_by_account_id', 'created_at']),
  // §3.2.5
  idx('ix_key_entitlement_key', 'key_entitlement', ['key_id']),
  idx('ix_key_entitlement_line_enabled', 'key_entitlement', ['line', 'enabled']),
  // §3.2.6 —— 「同一 key 至多一台机器」的数据层保证（部分唯一索引）
  idx('uq_activation_record_key_current', 'activation_record', ['key_id'], true, 'is_current_valid = 1'),
  idx('ix_activation_record_key_current', 'activation_record', ['key_id', 'is_current_valid']),
  idx('ix_activation_record_fingerprint', 'activation_record', ['machine_fingerprint']),
  idx('ix_activation_record_activated_at', 'activation_record', ['activated_at']),
  idx('ix_activation_record_status_renew_due', 'activation_record', ['status', 'renew_due_at']),
  // §3.2.7 —— 同一续期窗口只写一条
  idx('uq_renewal_record_activation_idempotency', 'renewal_record', ['activation_id', 'idempotency_key'], true),
  idx('ix_renewal_record_activation_requested', 'renewal_record', ['activation_id', 'requested_at']),
  idx('ix_renewal_record_key_requested', 'renewal_record', ['key_id', 'requested_at']),
  idx('ix_renewal_record_result_requested', 'renewal_record', ['result', 'requested_at']),
  idx('ix_renewal_record_idempotency', 'renewal_record', ['idempotency_key']),
  // §3.2.8
  idx('uq_revocation_record_key_idempotency', 'revocation_record', ['key_id', 'idempotency_key'], true),
  idx('ix_revocation_record_key_revoked', 'revocation_record', ['key_id', 'revoked_at']),
  idx('ix_revocation_record_account_revoked', 'revocation_record', ['revoked_by_account_id', 'revoked_at']),
  idx('ix_revocation_record_reason', 'revocation_record', ['reason_code']),
  // §3.2.9
  idx(
    'uq_transfer_record_activation_fingerprint_idempotency',
    'transfer_record',
    ['old_activation_id', 'new_machine_fingerprint', 'idempotency_key'],
    true,
  ),
  idx('ix_transfer_record_key_requested', 'transfer_record', ['key_id', 'requested_at']),
  idx('ix_transfer_record_status_requested', 'transfer_record', ['approval_status', 'requested_at']),
  idx('ix_transfer_record_old_activation', 'transfer_record', ['old_activation_id']),
  idx('ix_transfer_record_new_activation', 'transfer_record', ['new_activation_id']),
  // §3.2.10
  idx('ix_portal_audit_log_occurred', 'portal_audit_log', ['occurred_at']),
  idx('ix_portal_audit_log_account_occurred', 'portal_audit_log', ['operator_account_id', 'occurred_at']),
  idx('ix_portal_audit_log_object', 'portal_audit_log', ['object_type', 'object_id']),
  idx('ix_portal_audit_log_action_occurred', 'portal_audit_log', ['action_type', 'occurred_at']),
];

export const migration0007: MigrationDefinition = {
  version: 7,
  name: '0007_init_portal',
  target: 'portal',
  tables: PORTAL_TABLES,
  indexes: PORTAL_INDEXES,
};
