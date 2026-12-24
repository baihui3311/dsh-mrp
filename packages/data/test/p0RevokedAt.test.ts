/**
 * P0-1 防回归：`revoked_at` 清空语义。
 *
 * 缺陷：`toIso(state?.revokedAt ?? null) ?? existing?.revokedAt ?? null`
 * 使「显式清空（null）」与「未提供」不可区分 → 换新 key 激活后仍带旧吊销时间，
 * 客户端永久只读。
 *
 * 修复后的语义：`state` 存在 → 以 state 为准（null 就是 null）；缺省 → 保留既有值。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LICENSE_MIGRATIONS,
  SqliteConnection,
  createLicenseRepositories,
  createLicenseStateReader,
  runMigrations,
} from '../src/index';
import type { LocalLicenseSnapshot } from '@mrp/core';

function openLicense(): { conn: SqliteConnection; repos: ReturnType<typeof createLicenseRepositories> } {
  const conn = SqliteConnection.open(join(mkdtempSync(join(tmpdir(), 'p0-1-')), 'license.db'));
  runMigrations(conn, LICENSE_MIGRATIONS, { target: 'license' });
  return { conn, repos: createLicenseRepositories(conn) };
}

function snapshot(overrides: Partial<LocalLicenseSnapshot['record']> = {}): LocalLicenseSnapshot {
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
      ...overrides,
    },
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    transferLimit: 3,
    transferUsed: 0,
    expiresAt: null,
  };
}

describe('P0-1 · revoked_at 清空语义', () => {
  it('先写入吊销态，再以 revokedAt=null 写入 → 必须被清空', async () => {
    const { conn, repos } = openLicense();
    const reader = createLicenseStateReader(repos, conn);

    // 1) 写入吊销态
    await reader.write(snapshot({ status: 'revoked', revokedAt: new Date('2026-12-07T00:00:00.000Z'), revokeReason: '该 key 已被吊销' }));
    const afterRevoke = await reader.read();
    expect(afterRevoke.record!.revokedAt).not.toBeNull();
    expect(afterRevoke.record!.revokeReason).toContain('吊销');

    // 2) 换新 key 激活：显式清空
    await reader.write(snapshot({ status: 'active', revokedAt: null, revokeReason: null }));
    const afterReactivate = await reader.read();

    expect(afterReactivate.record!.revokedAt).toBeNull();
    expect(afterReactivate.record!.revokeReason).toBeNull();
    expect(afterReactivate.record!.status).toBe('active');
    conn.close();
  });

  it('同一批字段的清空语义一致（renewDueAt / graceEndsAt / lastServerTime）', async () => {
    const { conn, repos } = openLicense();
    const reader = createLicenseStateReader(repos, conn);

    await reader.write(snapshot());
    await reader.write(snapshot({ renewDueAt: null, graceEndsAt: null, lastServerTime: null }));
    const after = await reader.read();

    expect(after.record!.renewDueAt).toBeNull();
    expect(after.record!.graceEndsAt).toBeNull();
    expect(after.record!.lastServerTime).toBeNull();
    conn.close();
  });

  it('未提供 record（record 缺省）时保留既有值，不误清', async () => {
    const { conn, repos } = openLicense();
    const reader = createLicenseStateReader(repos, conn);

    await reader.write(snapshot({ revokedAt: new Date('2026-12-07T00:00:00.000Z'), revokeReason: '旧吊销' }));
    // 只带事件、不带 record → 既有吊销态必须保留
    await reader.write(
      { ...snapshot(), record: undefined as never },
      { eventType: 'renew-success', reasonCode: 'X', reasonMessage: 'y', occurredAt: '2026-12-08T00:00:00.000Z', serverTime: null },
    );
    const after = await reader.read();
    expect(after.record!.revokedAt).not.toBeNull();
    conn.close();
  });
});
