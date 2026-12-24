/**
 * 许可仓储 —— `license` / `license_entitlement` / `license_event` / `license_file`。
 *
 * **只能落在 `license.db`**（D-AUTH-01）。返回形状与 `@mrp/api-client` 的
 * `LicenseRow` / `LicenseEntitlementRow` / `LicenseEventRow` / `LicenseFileRow` 结构兼容。
 *
 * `license_event` 保留最近 1000 条（§3.3.3），超出后滚动删除最旧的。
 */
import { BaseRepository, toBool, toNullableNumber, toNullableString, toNumber } from './base';

export const LICENSE_EVENT_RETENTION = 1000;

export type LicenseStatus =
  | 'not-activated'
  | 'active'
  | 'renewing'
  | 'grace'
  | 'expired'
  | 'revoked'
  | 'transfer-pending'
  | 'invalid';

export interface LicenseRecord {
  readonly licenseId: string;
  readonly credentialType: 'personal-key' | 'enterprise-license';
  readonly edition: 'personal' | 'enterprise';
  readonly licenseKind: 'free-activation' | 'subscription';
  readonly status: LicenseStatus;
  readonly keyId: string | null;
  readonly keyDigest: string | null;
  readonly activationId: string | null;
  readonly machineFingerprint: string | null;
  /**
   * docs/90 · C-8（决策 5）：**激活时记录的组件比对基线**（迁移 0012 的 `machine_*` 六列，
   * 与门户 `activation_record` 逐列对应）。旧库行为 `null` —— **不伪造成空串以外的值**，
   * 客户端据此如实显示「基线不可用」。豁免判定权在门户侧，这里只负责存得下、读得出。
   */
  readonly machinePlatform: string | null;
  readonly machineArch: string | null;
  readonly machineCpuModel: string | null;
  readonly machineCpuCores: number | null;
  readonly machineDiskSerial: string | null;
  readonly machineHostname: string | null;
  readonly orgLimit: number;
  readonly userLimit: number;
  readonly snapshotRetention: number;
  readonly instanceLimit: number;
  readonly notBefore: string | null;
  readonly expiresAt: string | null;
  readonly renewIntervalDays: number;
  readonly graceDays: number;
  readonly lastSuccessHeartbeatAt: string | null;
  readonly renewDueAt: string | null;
  readonly graceEndsAt: string | null;
  readonly lastServerTime: string | null;
  readonly revokedAt: string | null;
  readonly revokeReason: string | null;
  readonly transferLimit: number;
  readonly transferUsed: number;
  readonly responseSignature: string | null;
  readonly signatureKid: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class LicenseRepository extends BaseRepository {
  /** 个人版固定单行 */
  findCurrent(): LicenseRecord | undefined {
    const row = this.selectOne(`SELECT * FROM license ORDER BY created_at LIMIT 1`);
    return row ? mapLicense(row) : undefined;
  }

  findById(licenseId: string): LicenseRecord | undefined {
    const row = this.selectOne(`SELECT * FROM license WHERE license_id = ?`, [licenseId]);
    return row ? mapLicense(row) : undefined;
  }

  save(record: LicenseRecord): void {
    this.upsert('license', ['license_id'], {
      license_id: record.licenseId,
      credential_type: record.credentialType,
      edition: record.edition,
      license_kind: record.licenseKind,
      status: record.status,
      key_id: record.keyId,
      key_digest: record.keyDigest,
      activation_id: record.activationId,
      machine_fingerprint: record.machineFingerprint,
      // docs/90 · C-8：组件比对基线六列（迁移 0012）；`?? null` 兜住可选入参，旧库行保持 NULL
      machine_platform: record.machinePlatform ?? null,
      machine_arch: record.machineArch ?? null,
      machine_cpu_model: record.machineCpuModel ?? null,
      machine_cpu_cores: record.machineCpuCores ?? null,
      machine_disk_serial: record.machineDiskSerial ?? null,
      machine_hostname: record.machineHostname ?? null,
      org_limit: record.orgLimit,
      user_limit: record.userLimit,
      snapshot_retention: record.snapshotRetention,
      instance_limit: record.instanceLimit,
      not_before: record.notBefore,
      expires_at: record.expiresAt,
      renew_interval_days: record.renewIntervalDays,
      grace_days: record.graceDays,
      last_success_heartbeat_at: record.lastSuccessHeartbeatAt,
      renew_due_at: record.renewDueAt,
      grace_ends_at: record.graceEndsAt,
      last_server_time: record.lastServerTime,
      revoked_at: record.revokedAt,
      revoke_reason: record.revokeReason,
      transfer_limit: record.transferLimit,
      transfer_used: record.transferUsed,
      response_signature: record.responseSignature,
      signature_kid: record.signatureKid,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
    });
  }
}

function mapLicense(row: Record<string, unknown>): LicenseRecord {
  return {
    licenseId: String(row.license_id),
    credentialType: String(row.credential_type) as LicenseRecord['credentialType'],
    edition: String(row.edition) as LicenseRecord['edition'],
    licenseKind: String(row.license_kind) as LicenseRecord['licenseKind'],
    status: String(row.status) as LicenseStatus,
    keyId: toNullableString(row.key_id),
    keyDigest: toNullableString(row.key_digest),
    activationId: toNullableString(row.activation_id),
    machineFingerprint: toNullableString(row.machine_fingerprint),
    // docs/90 · C-8：基线六列（迁移 0012）。旧库没有这些列 → 一律 `null`（基线不可得），不伪造
    machinePlatform: toNullableString(row.machine_platform),
    machineArch: toNullableString(row.machine_arch),
    machineCpuModel: toNullableString(row.machine_cpu_model),
    machineCpuCores: toNullableNumber(row.machine_cpu_cores),
    machineDiskSerial: toNullableString(row.machine_disk_serial),
    machineHostname: toNullableString(row.machine_hostname),
    orgLimit: toNumber(row.org_limit),
    userLimit: toNumber(row.user_limit),
    snapshotRetention: toNumber(row.snapshot_retention),
    instanceLimit: toNumber(row.instance_limit),
    notBefore: toNullableString(row.not_before),
    expiresAt: toNullableString(row.expires_at),
    renewIntervalDays: toNumber(row.renew_interval_days),
    graceDays: toNumber(row.grace_days),
    lastSuccessHeartbeatAt: toNullableString(row.last_success_heartbeat_at),
    renewDueAt: toNullableString(row.renew_due_at),
    graceEndsAt: toNullableString(row.grace_ends_at),
    lastServerTime: toNullableString(row.last_server_time),
    revokedAt: toNullableString(row.revoked_at),
    revokeReason: toNullableString(row.revoke_reason),
    transferLimit: toNumber(row.transfer_limit),
    transferUsed: toNumber(row.transfer_used),
    responseSignature: toNullableString(row.response_signature),
    signatureKid: toNullableString(row.signature_kid),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/* ───────────── 功能位 ───────────── */

export interface LicenseEntitlementRecord {
  readonly entitlementId: string;
  readonly licenseId: string;
  readonly line: 'mrp' | 'rolling';
  readonly enabled: boolean;
  /** 逗号分隔的 feature 列表 */
  readonly features: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class LicenseEntitlementRepository extends BaseRepository {
  listByLicense(licenseId: string): LicenseEntitlementRecord[] {
    return this.selectAll(`SELECT * FROM license_entitlement WHERE license_id = ? ORDER BY line`, [licenseId]).map(
      mapEntitlement,
    );
  }

  save(record: LicenseEntitlementRecord): void {
    this.upsert('license_entitlement', ['entitlement_id'], {
      entitlement_id: record.entitlementId,
      license_id: record.licenseId,
      line: record.line,
      enabled: record.enabled,
      features: record.features,
      created_at: record.createdAt,
      updated_at: record.updatedAt,
    });
  }
}

function mapEntitlement(row: Record<string, unknown>): LicenseEntitlementRecord {
  return {
    entitlementId: String(row.entitlement_id),
    licenseId: String(row.license_id),
    line: String(row.line) as LicenseEntitlementRecord['line'],
    enabled: toBool(row.enabled),
    features: String(row.features),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/* ───────────── 事件流水（保留最近 1000 条） ───────────── */

export interface LicenseEventRecord {
  readonly eventId: string;
  readonly licenseId: string;
  readonly eventType: string;
  readonly fromStatus: LicenseStatus | null;
  readonly toStatus: LicenseStatus | null;
  readonly reasonCode: string | null;
  readonly reasonMessage: string | null;
  readonly occurredAt: string;
  readonly serverTime: string | null;
  readonly clientIp: string | null;
  readonly requestId: string | null;
  readonly createdAt: string;
}

export class LicenseEventRepository extends BaseRepository {
  listByLicense(licenseId: string, limit = LICENSE_EVENT_RETENTION): LicenseEventRecord[] {
    return this.selectAll(
      `SELECT * FROM license_event WHERE license_id = ? ORDER BY occurred_at DESC, event_id LIMIT ?`,
      [licenseId, limit],
    ).map(mapEvent);
  }

  append(record: LicenseEventRecord): void {
    this.insertIgnore('license_event', {
      event_id: record.eventId,
      license_id: record.licenseId,
      event_type: record.eventType,
      from_status: record.fromStatus,
      to_status: record.toStatus,
      reason_code: record.reasonCode,
      reason_message: record.reasonMessage,
      occurred_at: record.occurredAt,
      server_time: record.serverTime,
      client_ip: record.clientIp,
      request_id: record.requestId,
      created_at: record.createdAt,
    });
    this.prune(record.licenseId);
  }

  /** §3.3.3：本地事件流水保留最近 1000 条，超出后滚动删除最旧的 */
  prune(licenseId: string, retention = LICENSE_EVENT_RETENTION): number {
    const result = this.connection.run(
      `DELETE FROM license_event
        WHERE license_id = ?
          AND event_id NOT IN (
            SELECT event_id FROM license_event
             WHERE license_id = ?
             ORDER BY occurred_at DESC, event_id
             LIMIT ?
          )`,
      [licenseId, licenseId, retention],
    );
    return result.changes;
  }
}

function mapEvent(row: Record<string, unknown>): LicenseEventRecord {
  return {
    eventId: String(row.event_id),
    licenseId: String(row.license_id),
    eventType: String(row.event_type),
    fromStatus: toNullableString(row.from_status) as LicenseStatus | null,
    toStatus: toNullableString(row.to_status) as LicenseStatus | null,
    reasonCode: toNullableString(row.reason_code),
    reasonMessage: toNullableString(row.reason_message),
    occurredAt: String(row.occurred_at),
    serverTime: toNullableString(row.server_time),
    clientIp: toNullableString(row.client_ip),
    requestId: toNullableString(row.request_id),
    createdAt: String(row.created_at),
  };
}

/* ───────────── 企业版原始 license 文件 ───────────── */

export interface LicenseFileRecord {
  readonly fileId: string;
  readonly licenseId: string;
  readonly licId: string;
  readonly kid: string;
  readonly signatureAlgorithm: 'EdDSA';
  readonly rawContent: string;
  readonly payload: string;
  readonly signature: string;
  readonly verifyResult: 'passed' | 'signature-failed' | 'malformed' | 'expired' | 'not-yet-valid';
  readonly verifiedAt: string;
  readonly loadedByAccountId: string | null;
  readonly createdAt: string;
}

export class LicenseFileRepository extends BaseRepository {
  findByLicId(licId: string): LicenseFileRecord | undefined {
    const row = this.selectOne(`SELECT * FROM license_file WHERE lic_id = ?`, [licId]);
    return row ? mapLicenseFile(row) : undefined;
  }

  listByLicense(licenseId: string): LicenseFileRecord[] {
    return this.selectAll(`SELECT * FROM license_file WHERE license_id = ? ORDER BY verified_at DESC`, [licenseId]).map(
      mapLicenseFile,
    );
  }

  save(record: LicenseFileRecord): void {
    this.upsert('license_file', ['file_id'], {
      file_id: record.fileId,
      license_id: record.licenseId,
      lic_id: record.licId,
      kid: record.kid,
      signature_algorithm: record.signatureAlgorithm,
      raw_content: record.rawContent,
      payload: record.payload,
      signature: record.signature,
      verify_result: record.verifyResult,
      verified_at: record.verifiedAt,
      loaded_by_account_id: record.loadedByAccountId,
      created_at: record.createdAt,
    });
  }
}

function mapLicenseFile(row: Record<string, unknown>): LicenseFileRecord {
  return {
    fileId: String(row.file_id),
    licenseId: String(row.license_id),
    licId: String(row.lic_id),
    kid: String(row.kid),
    signatureAlgorithm: String(row.signature_algorithm) as 'EdDSA',
    rawContent: String(row.raw_content),
    payload: String(row.payload),
    signature: String(row.signature),
    verifyResult: String(row.verify_result) as LicenseFileRecord['verifyResult'],
    verifiedAt: String(row.verified_at),
    loadedByAccountId: toNullableString(row.loaded_by_account_id),
    createdAt: String(row.created_at),
  };
}
