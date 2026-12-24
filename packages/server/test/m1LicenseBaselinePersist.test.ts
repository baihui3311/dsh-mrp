/**
 * docs/90 · C-8（决策 5 已采纳）· 服务端接线：门户下发的**组件比对基线**随激活 / 续期响应落库。
 *
 * 这是 C-8 链条的中间一环：
 *   门户 `buildActivationPayload` 带 `components`（`apps/key-portal/server/activation.ts:291`）
 *   → 客户端 `activationResponseToSnapshot` 把它写进快照（本文件）
 *   → 数据层落 `license.machine_*` 六列（迁移 0012，见 `packages/data/test/m1LicenseBaseline.test.ts`）
 *   → `GET /api/v1/license` 透出 → AUTH-03 换机页展示证据。
 *
 * 口径（决策 5）：**旧门户不带该字段时按「基线不可得」存 `null`**，
 * 绝不拿本机采集到的分量冒充基线 —— 那正是 docs/83 报出的「自比恒真」缺陷的源头。
 * 客户端也**不自行判定豁免**（判定权在门户侧），本文件不出现 `isReinstallExempt`。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { activationResponseToSnapshot } from '../src/routes/licensing';
import type { ActivationResponse, LocalLicenseSnapshot, MachineComponents } from '@mrp/core';

const ROUTE_SRC = readFileSync(resolve(import.meta.dirname, '../src/routes/licensing.ts'), 'utf8');

/** 门户随激活响应下发的基线（与 `activation_record` 逐列对应） */
const PORTAL_BASELINE: MachineComponents = {
  platform: 'darwin',
  arch: 'arm64',
  cpuModel: 'Apple M2',
  cpuCores: 8,
  diskSerial: 'DSK-0001',
  hostname: 'mbp-at-activation',
};

/** 本机**当前**采集到的分量 —— 与基线故意不同（换了硬盘 / 换了主机名），用于钉住「不拿当前硬件冒充」 */
const CURRENT_COMPONENTS: MachineComponents = {
  platform: 'darwin',
  arch: 'arm64',
  cpuModel: 'Apple M2',
  cpuCores: 8,
  diskSerial: 'DSK-9999',
  hostname: 'imac-now',
};

function previous(): LocalLicenseSnapshot {
  return {
    record: null,
    edition: 'personal',
    entitlements: [],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    transferLimit: 3,
    transferUsed: 0,
    expiresAt: null,
  };
}

function responseWith(
  components: MachineComponents | null | undefined,
): ActivationResponse {
  return {
    activationId: 'act-1',
    keyId: 'key-1',
    status: 'ACTIVE',
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    renewIntervalDays: 7,
    renewDueAt: '2026-12-21T00:00:00.000Z',
    graceDays: 14,
    graceEndsAt: '2027-01-04T00:00:00.000Z',
    serverTime: '2026-12-14T00:00:00.000Z',
    transferRemaining: 3,
    signature: 'sig',
    kid: 'kid-1',
    ...(components === undefined ? {} : { components }),
  };
}

describe('docs/90 · C-8：门户响应 → 本地快照的基线映射', () => {
  it('门户带 components → 快照逐列收下（cpuCores 仍是数字）', () => {
    const snapshot = activationResponseToSnapshot(responseWith(PORTAL_BASELINE), 'a'.repeat(32), previous());
    expect(snapshot.record?.machineComponents).toEqual(PORTAL_BASELINE);
    expect(typeof snapshot.record?.machineComponents?.cpuCores).toBe('number');
    // 其余字段不受影响（本轮是纯增量）
    expect(snapshot.record?.status).toBe('active');
    expect(snapshot.record?.machineFingerprint).toBe('a'.repeat(32));
  });

  it('旧门户不带 components（undefined）→ null，**不拿本机当前分量冒充基线**', () => {
    const snapshot = activationResponseToSnapshot(responseWith(undefined), 'a'.repeat(32), previous());
    expect(snapshot.record?.machineComponents).toBeNull();
    // 反证：本机分量与基线不同，若被冒充就会是这个值
    expect(snapshot.record?.machineComponents).not.toEqual(CURRENT_COMPONENTS);
  });

  it('components 显式为 null → 同样按「基线不可得」处理', () => {
    const snapshot = activationResponseToSnapshot(responseWith(null), 'a'.repeat(32), previous());
    expect(snapshot.record?.machineComponents).toBeNull();
  });

});

describe('docs/90 · C-8：路由接线与边界', () => {
  it('路由把门户响应的 components 交给快照（`response.components ?? null`），且不在服务端判定豁免', () => {
    expect(ROUTE_SRC).toContain('machineComponents: response.components ?? null');
    expect(ROUTE_SRC).not.toContain('isReinstallExempt');
    expect(ROUTE_SRC).not.toContain('countComponentMatches');
  });

  it('反向探针：改成「门户没下发就拿本机分量兜底」→ 源码判红（那会重新制造自比恒真）', () => {
    const corrupted = ROUTE_SRC.replace(
      'machineComponents: response.components ?? null',
      'machineComponents: response.components ?? deps.machineIdentity().components',
    );
    expect(corrupted).not.toBe(ROUTE_SRC);
    expect(corrupted).toContain('deps.machineIdentity().components');
    expect(corrupted).not.toContain('machineComponents: response.components ?? null');
  });
});