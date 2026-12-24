/**
 * 鉴权领域单测 —— `05` §1.2 / §1.3 / §1.4.5 / §4。
 *
 * 覆盖：Ed25519 JWS 验签（含篡改与 HMAC 拒绝）、企业版 license 生命周期、
 * 个人版七态状态机、时钟回拨防护、机器指纹与重装豁免、响应签名。
 */
import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import {
  EnterpriseLicenseFileVerifier,
  PersonalKeyLicenseVerifier,
  canonicalJson,
  countComponentMatches,
  decideState,
  isReinstallExempt,
  machineFingerprint,
  parseJws,
  verifyEd25519,
  verifyResponseSignature,
  type LocalLicenseState,
} from '../src/index';

/* ───────────── 测试夹具：Ed25519 密钥对与 JWS 构造 ───────────── */

function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string };
  return { publicKeyB64: jwk.x, privateKey };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** 构造 JWS 紧凑序列化并用 Ed25519 签名 */
function signJws(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid = 'bh-lic-2026-01',
): string {
  const header = { alg: 'EdDSA', kid, typ: 'bh-license' };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = cryptoSign(null, Buffer.from(signingInput, 'ascii'), privateKey);
  return `${signingInput}.${b64url(sig)}`;
}

const DAY = 86_400_000;

function basePayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    licId: '5c41aa7de9b24f6ea0d3c81572f0b9d4',
    licVersion: 1,
    issuedAt: new Date(now - 30 * DAY).toISOString(),
    notBefore: new Date(now - 30 * DAY).toISOString(),
    notAfter: new Date(now + 300 * DAY).toISOString(),
    customer: '某某精密制造有限公司',
    customerCode: 'CUS-2026-0001',
    edition: 'enterprise',
    entitlements: [
      { line: 'mrp', enabled: true, features: ['mcp', 'erp-adapter', 'open-api', 'webhook', 'multi-org'] },
    ],
    orgLimit: 50,
    userLimit: 200,
    snapshotRetention: 365,
    instanceLimit: 4,
    bindMode: 'none',
    bindValue: '',
    graceDays: 30,
    issuer: 'BHMRP-LIC-ISSUER',
    kid: 'bh-lic-2026-01',
    features: ['mcp', 'erp-adapter', 'open-api', 'webhook', 'multi-org'],
    ...overrides,
  };
}

function verifierWith(
  raw: string | null,
  keys: Map<string, string>,
  opts: { revokedKids?: string[]; fingerprint?: string } = {},
) {
  return new EnterpriseLicenseFileVerifier({
    store: { load: async () => (raw === null ? null : { rawContent: raw, loadedByAccountId: null }), save: async () => {} },
    publicKeys: keys,
    ...(opts.revokedKids ? { revokedKids: opts.revokedKids } : {}),
    ...(opts.fingerprint ? { currentFingerprint: () => opts.fingerprint! } : {}),
  });
}

const INPUT = {
  now: new Date(),
  productLine: 'mrp' as const,
  requiredFeatures: [],
  currentOrgCount: 1,
  currentUserCount: 1,
  currentInstanceCount: 1,
};

describe('Ed25519 JWS 验签（§4.1 / §4.2）', () => {
  it('有效签名通过', () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const jws = signJws(basePayload(), privateKey);
    const parsed = parseJws(jws);
    expect(parsed.ok).toBe(true);
    expect(verifyEd25519(publicKeyB64, parsed.parsed!.signingInput, parsed.parsed!.signatureB64)).toBe(true);
  });

  it('篡改 payload 后验签失败', () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const jws = signJws(basePayload(), privateKey);
    const [h, , s] = jws.split(".");
    const tamperedPayload = b64url(JSON.stringify(basePayload({ orgLimit: 9999 })));
    const forged = `${h}.${tamperedPayload}.${s}`;
    const parsed = parseJws(forged);
    expect(parsed.ok).toBe(true);
    expect(verifyEd25519(publicKeyB64, parsed.parsed!.signingInput, parsed.parsed!.signatureB64)).toBe(false);
  });

  it('换一把公钥验签失败', () => {
    const a = makeKeyPair();
    const b = makeKeyPair();
    const jws = signJws(basePayload(), a.privateKey);
    const parsed = parseJws(jws);
    expect(verifyEd25519(b.publicKeyB64, parsed.parsed!.signingInput, parsed.parsed!.signatureB64)).toBe(false);
  });

  it('明确禁用 HMAC：alg 非 EdDSA 一律拒绝解析', () => {
    const header = { alg: 'HS256', kid: 'bh-lic-2026-01', typ: 'bh-license' };
    const jws = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(basePayload()))}.${b64url('sig')}`;
    const parsed = parseJws(jws);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe('UNSUPPORTED_ALG');
  });

  it('非三段结构解析失败', () => {
    expect(parseJws('a.b').error).toBe('NOT_THREE_SEGMENTS');
  });
});

describe('企业版 license 生命周期（§4.3 / §4.5）', () => {
  it('签名有效且在有效期内 → active，全功能', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = verifierWith(signJws(basePayload(), privateKey), new Map([['bh-lic-2026-01', publicKeyB64]]));
    const r = await v.verify(INPUT);
    expect(r.status).toBe('active');
    expect(r.readOnly).toBe(false);
    expect(r.limits.orgLimit).toBe(50);
    expect(r.entitlements[0]!.line).toBe('mrp');
  });

  it('签名篡改 → 拒绝启动（invalid，不是降级）', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const jws = signJws(basePayload(), privateKey);
    const [h, , s] = jws.split('.');
    const forged = `${h}.${b64url(JSON.stringify(basePayload({ orgLimit: 9999 })))}.${s}`;
    const v = verifierWith(forged, new Map([['bh-lic-2026-01', publicKeyB64]]));
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_SIGNATURE_INVALID');
    expect(r.readOnly).toBe(true);
  });

  it('未知 kid → 拒绝启动', async () => {
    const { privateKey } = makeKeyPair();
    const v = verifierWith(signJws(basePayload(), privateKey), new Map());
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_KID_UNTRUSTED');
  });

  it('kid 在 revokedKids → 拒绝启动', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = verifierWith(signJws(basePayload(), privateKey), new Map([['bh-lic-2026-01', publicKeyB64]]), {
      revokedKids: ['bh-lic-2026-01'],
    });
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_KID_UNTRUSTED');
  });

  it('licVersion 过高 → 拒绝启动', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = verifierWith(
      signJws(basePayload({ licVersion: 99 }), privateKey),
      new Map([['bh-lic-2026-01', publicKeyB64]]),
    );
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_VERSION_UNSUPPORTED');
  });

  it('now < notBefore → 拒绝启动并提示生效时间', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const future = new Date(Date.now() + 10 * DAY).toISOString();
    const v = verifierWith(
      signJws(basePayload({ notBefore: future }), privateKey),
      new Map([['bh-lic-2026-01', publicKeyB64]]),
    );
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_NOT_YET_VALID');
    expect(r.reasonMessage).toContain(future.slice(0, 10));
  });

  it('到期但在宽限期内 → 全功能 + 提示（不降级）', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const now = Date.now();
    const v = verifierWith(
      signJws(
        basePayload({
          notBefore: new Date(now - 400 * DAY).toISOString(),
          notAfter: new Date(now - 5 * DAY).toISOString(),
          graceDays: 30,
        }),
        privateKey,
      ),
      new Map([['bh-lic-2026-01', publicKeyB64]]),
    );
    const r = await v.verify(INPUT);
    expect(r.status).toBe('grace');
    expect(r.readOnly).toBe(false);
    expect(r.reasonMessage).toContain('宽限');
  });

  it('宽限期满 → 降级只读（可查看、可导出、可备份）', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const now = Date.now();
    const v = verifierWith(
      signJws(
        basePayload({
          notBefore: new Date(now - 500 * DAY).toISOString(),
          notAfter: new Date(now - 60 * DAY).toISOString(),
          graceDays: 30,
        }),
        privateKey,
      ),
      new Map([['bh-lic-2026-01', publicKeyB64]]),
    );
    const r = await v.verify(INPUT);
    expect(r.status).toBe('expired');
    expect(r.readOnly).toBe(true);
    expect(r.reasonMessage).toContain('可查看、可导出、可备份');
    // 不得出现「锁定/删除」表述
    expect(r.reasonMessage).not.toMatch(/锁定|删除/);
  });

  it('到期前 30 天内 → 提示续期', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const now = Date.now();
    const v = verifierWith(
      signJws(basePayload({ notAfter: new Date(now + 10 * DAY).toISOString() }), privateKey),
      new Map([['bh-lic-2026-01', publicKeyB64]]),
    );
    const r = await v.verify(INPUT);
    expect(r.status).toBe('active');
    expect(r.reasonCode).toBe('EXPIRING_SOON');
  });

  it('bindMode=machine 指纹不一致 → 拒绝启动', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = verifierWith(
      signJws(basePayload({ bindMode: 'machine', bindValue: 'a'.repeat(32) }), privateKey),
      new Map([['bh-lic-2026-01', publicKeyB64]]),
      { fingerprint: 'b'.repeat(32) },
    );
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_BIND_MISMATCH');
  });

  it('bindMode=instance：未接入实例登记 → 拒绝启动', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = verifierWith(
      signJws(basePayload({ bindMode: 'instance' }), privateKey),
      new Map([['bh-lic-2026-01', publicKeyB64]]),
    );
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_INSTANCE_REGISTRY_MISSING');
  });

  it('bindMode=instance：在线实例数在上限内 → 通过', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = new EnterpriseLicenseFileVerifier({
      store: { load: async () => ({ rawContent: signJws(basePayload({ bindMode: 'instance' }), privateKey), loadedByAccountId: null }), save: async () => {} },
      publicKeys: new Map([['bh-lic-2026-01', publicKeyB64]]),
      instanceRegistry: { register: async () => ({ activeCount: 2 }) },
      instanceId: () => 'INST-1',
    });
    const r = await v.verify(INPUT);
    expect(r.status).toBe('active');
  });

  it('bindMode=instance：在线实例数超过 instanceLimit → 拒绝启动', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = new EnterpriseLicenseFileVerifier({
      store: { load: async () => ({ rawContent: signJws(basePayload({ bindMode: 'instance', instanceLimit: 4 }), privateKey), loadedByAccountId: null }), save: async () => {} },
      publicKeys: new Map([['bh-lic-2026-01', publicKeyB64]]),
      instanceRegistry: { register: async () => ({ activeCount: 5 }) },
      instanceId: () => 'INST-1',
    });
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_INSTANCE_LIMIT_EXCEEDED');
  });

  it('bindMode=domain：Host 匹配 → 通过', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = new EnterpriseLicenseFileVerifier({
      store: { load: async () => ({ rawContent: signJws(basePayload({ bindMode: 'domain', bindValue: 'mrp.example.com' }), privateKey), loadedByAccountId: null }), save: async () => {} },
      publicKeys: new Map([['bh-lic-2026-01', publicKeyB64]]),
      requestHost: () => 'mrp.example.com:4319',
    });
    const r = await v.verify(INPUT);
    expect(r.status).toBe('active');
  });

  it('bindMode=domain：Host 不匹配 → 拒绝启动', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = new EnterpriseLicenseFileVerifier({
      store: { load: async () => ({ rawContent: signJws(basePayload({ bindMode: 'domain', bindValue: 'mrp.example.com' }), privateKey), loadedByAccountId: null }), save: async () => {} },
      publicKeys: new Map([['bh-lic-2026-01', publicKeyB64]]),
      requestHost: () => 'evil.example.com',
    });
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_BIND_MISMATCH');
  });

  it('bindMode=domain：忽略 www. 前缀', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = new EnterpriseLicenseFileVerifier({
      store: { load: async () => ({ rawContent: signJws(basePayload({ bindMode: 'domain', bindValue: 'mrp.example.com' }), privateKey), loadedByAccountId: null }), save: async () => {} },
      publicKeys: new Map([['bh-lic-2026-01', publicKeyB64]]),
      requestHost: () => 'www.mrp.example.com',
    });
    expect((await v.verify(INPUT)).status).toBe('active');
  });

  it('bindMode 四种模式均已实现（none / machine / domain / instance）', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    for (const mode of ['none', 'machine', 'domain', 'instance'] as const) {
      const v = new EnterpriseLicenseFileVerifier({
        store: { load: async () => ({ rawContent: signJws(basePayload({ bindMode: mode, bindValue: mode === 'machine' ? 'a'.repeat(32) : mode === 'domain' ? 'mrp.example.com' : '' }), privateKey), loadedByAccountId: null }), save: async () => {} },
        publicKeys: new Map([['bh-lic-2026-01', publicKeyB64]]),
        currentFingerprint: () => 'a'.repeat(32),
        requestHost: () => 'mrp.example.com',
        instanceRegistry: { register: async () => ({ activeCount: 1 }) },
        instanceId: () => 'INST-1',
      });
      const r = await v.verify(INPUT);
      // 四种模式都不应再返回「绑定模式不支持」
      expect(r.reasonCode).not.toBe('LICENSE_BIND_MODE_UNSUPPORTED');
    }
  });

  it('rolling 启用但 mrp 未启用 → 拒绝启动（附录 C 前置）', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const v = verifierWith(
      signJws(
        basePayload({
          entitlements: [
            { line: 'mrp', enabled: false, features: [] },
            { line: 'rolling', enabled: true, features: ['mcp'] },
          ],
        }),
        privateKey,
      ),
      new Map([['bh-lic-2026-01', publicKeyB64]]),
    );
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('ROLLING_REQUIRES_MRP');
  });

  it('无 license 文件 → 拒绝启动', async () => {
    const v = verifierWith(null, new Map());
    const r = await v.verify(INPUT);
    expect(r.status).toBe('invalid');
    expect(r.reasonCode).toBe('LICENSE_FILE_MISSING');
  });
});

describe('个人版七态状态机（§1.3）', () => {
  const now = new Date('2026-12-08T00:00:00.000Z');
  const base: LocalLicenseState = {
    status: 'active',
    renewIntervalDays: 7,
    graceDays: 14,
    lastSuccessHeartbeatAt: new Date('2026-12-06T00:00:00.000Z'),
    renewDueAt: new Date('2026-12-13T00:00:00.000Z'),
    graceEndsAt: new Date('2026-12-27T00:00:00.000Z'),
    lastServerTime: new Date('2026-12-07T00:00:00.000Z'),
    revokedAt: null,
    revokeReason: null,
    machineFingerprint: 'a'.repeat(32),
  };

  it('无记录 → 未激活', () => {
    const d = decideState(null, now);
    expect(d.status).toBe('not-activated');
    expect(d.readOnly).toBe(true);
  });

  it('心跳未到期 → 已激活，全功能', () => {
    const d = decideState(base, now);
    expect(d.status).toBe('active');
    expect(d.readOnly).toBe(false);
  });

  it('距上次心跳 ≥ 7 天但未到 renewDueAt → 续期中', () => {
    const d = decideState(
      { ...base, lastSuccessHeartbeatAt: new Date('2026-11-30T00:00:00.000Z') },
      now,
    );
    expect(d.status).toBe('renewing');
    expect(d.readOnly).toBe(false);
  });

  it('renewDueAt ≤ now < graceEndsAt → 宽限期，全功能 + 剩余天数', () => {
    const d = decideState(base, new Date('2026-12-20T00:00:00.000Z'));
    expect(d.status).toBe('grace');
    expect(d.readOnly).toBe(false);
    expect(d.reasonMessage).toContain('剩余 7 天');
  });

  it('now ≥ graceEndsAt → 已过期，只读', () => {
    const d = decideState(base, new Date('2026-12-28T00:00:00.000Z'));
    expect(d.status).toBe('expired');
    expect(d.readOnly).toBe(true);
    expect(d.reasonMessage).toContain('可查看、可导出、可备份');
    expect(d.reasonMessage).not.toMatch(/锁定|删除/);
  });

  it('已吊销 → 不可逆终态，只读', () => {
    const d = decideState({ ...base, revokedAt: new Date('2026-12-07T00:00:00.000Z') }, now);
    expect(d.status).toBe('revoked');
    expect(d.readOnly).toBe(true);
  });

  it('指纹不一致 → 已换机，只读（不判定盗版、不锁数据）', () => {
    const d = decideState(base, now, { currentFingerprint: 'b'.repeat(32) });
    expect(d.status).toBe('transfer-pending');
    expect(d.readOnly).toBe(true);
    expect(d.reasonMessage).toContain('换机');
  });

  it('时钟回拨：本地时间早于上次服务端时间超 24 小时 → 时钟异常，不因此延长许可', () => {
    const rolled = new Date('2026-11-01T00:00:00.000Z');
    const d = decideState(base, rolled);
    expect(d.clockAnomaly).toBe(true);
    // 有效时间取 lastServerTime，状态不因回拨而改变
    expect(d.effectiveNow.getTime()).toBe(base.lastServerTime!.getTime());
    expect(d.status).toBe('active');
  });
});

describe('机器指纹与重装豁免（§1.2 / §1.4.4 / §1.8）', () => {
  it('指纹 = SHA-256(machineId) 前 32 位十六进制小写', () => {
    const fp = machineFingerprint('IOPlatformUUID-1234');
    expect(fp).toHaveLength(32);
    expect(fp).toMatch(/^[0-9a-f]{32}$/);
    // 稳定可复现
    expect(machineFingerprint('IOPlatformUUID-1234')).toBe(fp);
  });

  const from = {
    platform: 'darwin',
    arch: 'arm64',
    cpuModel: 'Apple M2',
    cpuCores: 8,
    diskSerial: 'DISK-001',
    hostname: 'old-host',
  };

  it('5 个硬件量中 4 个一致（仅 hostname 与 machineId 变）→ 重装豁免', () => {
    const to = { ...from, hostname: 'new-host' };
    expect(countComponentMatches(from, to)).toBe(5);
    expect(isReinstallExempt('REINSTALL', from, to)).toBe(true);
  });

  it('换硬盘（4 个一致）→ 仍豁免（阈值 4）', () => {
    const to = { ...from, diskSerial: 'DISK-999', hostname: 'new-host' };
    expect(countComponentMatches(from, to)).toBe(4);
    expect(isReinstallExempt('REINSTALL', from, to)).toBe(true);
  });

  it('3 个一致 → 不豁免', () => {
    const to = { ...from, diskSerial: 'DISK-999', cpuModel: 'Apple M3', hostname: 'new-host' };
    expect(countComponentMatches(from, to)).toBe(3);
    expect(isReinstallExempt('REINSTALL', from, to)).toBe(false);
  });

  it('非 REINSTALL 原因码不适用豁免', () => {
    expect(isReinstallExempt('NEW_HARDWARE', from, from)).toBe(false);
    expect(isReinstallExempt('DEVICE_LOST', from, from)).toBe(false);
  });
});

describe('响应签名（§1.4.5）', () => {
  it('规范化 JSON 按 key 字典序递归排序', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ z: { y: 1, x: 2 } })).toBe('{"z":{"x":2,"y":1}}');
    expect(canonicalJson({ a: [3, 1] })).toBe('{"a":[3,1]}');
  });

  it('签名有效 → 通过；篡改任一字段 → 失败', () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const response = {
      activationId: 'a'.repeat(32),
      status: 'ACTIVE',
      renewDueAt: '2026-12-15T00:00:00.000Z',
      graceEndsAt: '2026-12-29T00:00:00.000Z',
      serverTime: '2026-12-08T00:00:00.000Z',
    };
    const { signature: _omit, ...rest } = response as Record<string, unknown>;
    const sig = cryptoSign(null, Buffer.from(canonicalJson(rest), 'ascii'), privateKey).toString('base64url');
    const signed = { ...response, signature: sig };

    expect(verifyResponseSignature(signed, publicKeyB64)).toBe(true);
    // 篡改到期日
    expect(verifyResponseSignature({ ...signed, renewDueAt: '2027-12-15T00:00:00.000Z' }, publicKeyB64)).toBe(false);
    // 缺签名
    expect(verifyResponseSignature({ ...response }, publicKeyB64)).toBe(false);
  });
});

describe('docs/94 · 功能位 plan-execution 在校验器侧不被静默丢弃', () => {
  it('个人版 key 校验器：snapshot 含 plan-execution → verify 后该位仍保留', async () => {
    const now = Date.now();
    const record: LocalLicenseState = {
      status: 'active',
      renewIntervalDays: 7,
      graceDays: 14,
      lastSuccessHeartbeatAt: new Date(now - 3_600_000),
      renewDueAt: new Date(now + 6 * DAY),
      graceEndsAt: new Date(now + 20 * DAY),
      lastServerTime: new Date(now),
      revokedAt: null,
      revokeReason: null,
      machineFingerprint: null,
    };
    const verifier = new PersonalKeyLicenseVerifier({
      reader: {
        read: async () => ({
          record,
          edition: 'personal',
          entitlements: [
            { line: 'mrp', enabled: true, features: ['mcp', 'ai-suggestion', 'plan-execution'] },
          ],
          limits: { orgLimit: 1, userLimit: 10, snapshotRetention: 12, instanceLimit: 1 },
          transferLimit: 3,
          transferUsed: 0,
          expiresAt: null,
        }),
        write: async () => undefined,
        appendEvent: async () => undefined,
      },
    });
    const r = await verifier.verify(INPUT);
    expect(r.status).toBe('active');
    expect(r.entitlements[0]!.features).toEqual(['mcp', 'ai-suggestion', 'plan-execution']);
    expect(r.entitlements[0]!.features).toContain('plan-execution');
  });

  it('企业版 license 文件：带 plan-execution → 验签后该位仍保留', async () => {
    const { publicKeyB64, privateKey } = makeKeyPair();
    const features = ['mcp', 'ai-suggestion', 'plan-execution'];
    const v = verifierWith(
      signJws(
        basePayload({
          entitlements: [{ line: 'mrp', enabled: true, features }],
          features,
        }),
        privateKey,
      ),
      new Map([['bh-lic-2026-01', publicKeyB64]]),
    );
    const r = await v.verify(INPUT);
    expect(r.status).toBe('active');
    expect(r.entitlements[0]!.features).toEqual(features);
    expect(r.entitlements[0]!.features).toContain('plan-execution');
  });
});
