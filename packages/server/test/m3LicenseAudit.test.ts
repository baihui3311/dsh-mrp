/**
 * docs/97 · M3 · A-11 —— 许可写端点（激活 / 续期 / 换机）补业务库审计。
 *
 * 许可库自带 `license_event` / `license_file` 流水；本测试补钉 `audit_log` 侧落点：
 * 成功激活 / 续期后必须追加 `license-<action>` 审计，且 **不记录 key 明文 / 摘要**。
 */
import { describe, expect, it } from 'vitest';
import { Router } from '../src/http/router';
import { registerLicenseRoutes, type LicensingDeps } from '../src/routes/licensing';
import type { ActivationResponse, AuditRecord, LocalLicenseSnapshot, VerifyResult } from '@mrp/core';

const KEY = 'BH-MR-2026-ZTQFGVFNWQ7ZKQF5ES3L-4V';

function snapshot(): LocalLicenseSnapshot {
  return {
    record: {
      status: 'active',
      renewIntervalDays: 7,
      graceDays: 14,
      lastSuccessHeartbeatAt: new Date('2026-12-08T00:00:00.000Z'),
      renewDueAt: new Date('2026-12-15T00:00:00.000Z'),
      graceEndsAt: new Date('2026-12-29T00:00:00.000Z'),
      lastServerTime: new Date('2026-12-08T00:00:00.000Z'),
      revokedAt: null,
      revokeReason: null,
      machineFingerprint: 'a'.repeat(32),
    },
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    transferLimit: 3,
    transferUsed: 0,
    expiresAt: null,
  };
}

function activationResponse(): ActivationResponse {
  return {
    activationId: 'ACT-AUD-1',
    keyId: 'KEY-AUD-1',
    status: 'ACTIVE',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    renewIntervalDays: 7,
    renewDueAt: '2026-12-15T00:00:00.000Z',
    graceDays: 14,
    graceEndsAt: '2026-12-29T00:00:00.000Z',
    serverTime: '2026-12-08T00:00:00.000Z',
    transferRemaining: 3,
    signature: 'sig',
    kid: 'kid-1',
  };
}

function setup() {
  const audits: AuditRecord[] = [];
  const verify: VerifyResult = {
    status: 'active',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    readOnly: false,
    reasonCode: 'ACTIVE',
    reasonMessage: 'ok',
  };
  const deps: LicensingDeps = {
    verifier: { verify: async () => verify },
    stateReader: { read: async () => snapshot(), write: async () => {}, appendEvent: async () => {} },
    repos: {
      findCurrent: () => ({
        licenseId: 'LIC-LOCAL',
        activationId: 'act-1',
        keyId: 'key-1',
        machineFingerprint: 'a'.repeat(32),
        renewDueAt: '2026-12-15T00:00:00.000Z',
        status: 'active',
        edition: 'personal',
      }),
      listEntitlements: () => [],
      listEvents: () => [],
      listLicenseFiles: () => [],
    },
    activationClient: {
      activate: async () => activationResponse(),
      renew: async () => activationResponse(),
      transfer: async () => ({ transferId: 'T-1', approvalMode: 'manual', status: 'APPROVED', transferRemaining: 2, newActivation: activationResponse(), signature: 'sig', kid: 'kid-1' }),
      verifyResponseSignature: () => true,
    },
    machineIdentity: () => ({
      machineId: 'm',
      fingerprint: 'a'.repeat(32),
      components: { platform: 'darwin', arch: 'arm64', cpuModel: 'M2', cpuCores: 8, diskSerial: 'D', hostname: 'h' },
    }),
    clientVersion: '0.1.0',
    clock: { now: () => new Date('2026-12-08T06:00:00.000Z') },
    hasher: { sha256Hex: (s: string) => `h-${s.length}` },
    audit: {
      auditRepo: {
        append: async (record: AuditRecord) => {
          audits.push({ ...record });
        },
      },
      unitOfWork: { transaction: async <T>(fn: () => Promise<T>): Promise<T> => fn() },
      ids: { next: (prefix = 'AUD') => `${prefix}-${String(audits.length + 1)}` },
      clock: { now: () => new Date('2026-12-08T06:00:00.000Z') },
    },
  } as unknown as LicensingDeps;
  const router = new Router();
  registerLicenseRoutes(router, deps);
  const call = async (path: string, body: unknown) => {
    const matched = router.match('POST', path)!;
    return matched.handler({
      method: 'POST',
      path,
      query: new URLSearchParams(),
      params: matched.params,
      headers: {},
      body,
      orgId: 'ORG',
      operator: 'admin',
      idempotencyKey: null,
    } as never);
  };
  return { audits, call };
}

describe('docs/97 · M3 · 许可写端点审计（不记 key 明文/摘要）', () => {
  it('activate 成功 → license-activate 审计；afterValue 含状态/激活标识但不含 key', async () => {
    const { audits, call } = setup();
    const res = await call('/api/v1/activation/activate', { key: KEY });
    expect((res as { status?: string }).status).toBe('ACTIVE');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.objectType).toBe('license-activate');
    expect(audits[0]!.objectId).toBe('ACT-AUD-1');
    const text = `${String(audits[0]!.beforeValue)} ${String(audits[0]!.afterValue)}`;
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('h-');
    expect(JSON.parse(audits[0]!.afterValue!)).toMatchObject({
      action: 'activate',
      status: 'ACTIVE',
      activationId: 'ACT-AUD-1',
      keyId: 'KEY-AUD-1',
    });
  });

  it('renew 成功 → license-renew 审计（同样不记 key）', async () => {
    const { audits, call } = setup();
    await call('/api/v1/activation/renew', { key: KEY, activationId: 'act-1' });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.objectType).toBe('license-renew');
    const text = `${String(audits[0]!.beforeValue)} ${String(audits[0]!.afterValue)}`;
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('h-');
  });

  it('transfer 成功 → license-transfer 审计（不记 key；含 newActivation 标识）', async () => {
    const { audits, call } = setup();
    await call('/api/v1/activation/transfer', { key: KEY, activationId: 'act-1', reasonCode: 'OTHER', reasonText: '换机' });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.objectType).toBe('license-transfer');
    expect(audits[0]!.objectId).toBe('ACT-AUD-1');
    const text = `${String(audits[0]!.beforeValue)} ${String(audits[0]!.afterValue)}`;
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('h-');
  });
});
