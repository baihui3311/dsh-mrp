/**
 * M5 · 双 kid 过渡机制（决策 7 / C-9 / `05` §4.2）。
 *
 * 用测试内生成的 Ed25519 合成密钥对（不读写 `apps/key-portal/.secrets/`），验证：
 *  - 旧正式 kid 签发的 license 在含「旧 + 新」父公钥表的新版客户端仍验签通过；
 *  - 新 activeKid 签发的新 license 同表通过；
 *  - 旧 kid 进入 `REVOKED_KIDS` 后一律拒绝（即使公钥仍在表里）；
 *  - 双 kid 少留一个 → 另一方签发物 `LICENSE_KID_UNTRUSTED`（证明旧 kid 必须保留 2 个大版本周期）；
 *  - 响应签名按响应里的 `kid` 取公钥：旧 / 新 kid 响应都能验签，篡改失败。
 */
import { describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import {
  EnterpriseLicenseFileVerifier,
  KEY_RETENTION_MAJOR_VERSIONS,
  canonicalJson,
  parseJws,
  resolvePublicKey,
  verifyEd25519,
  verifyResponseSignature,
} from '../src/index';

const OLD_KID = 'bh-lic-2027-01';
const NEW_KID = 'bh-lic-2028-01';
const DAY = 86_400_000;

function makeKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string };
  return { publicKeyB64: jwk.x, privateKey };
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function signJws(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  kid: string,
): string {
  const header = { alg: 'EdDSA', kid, typ: 'bh-license' };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = cryptoSign(null, Buffer.from(signingInput, 'ascii'), privateKey);
  return `${signingInput}.${b64url(sig)}`;
}

function basePayload(kid: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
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
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    orgLimit: 50,
    userLimit: 200,
    snapshotRetention: 365,
    instanceLimit: 4,
    bindMode: 'none',
    bindValue: '',
    graceDays: 30,
    issuer: 'BHMRP-LIC-ISSUER',
    kid,
    features: ['mcp'],
    ...overrides,
  };
}

const INPUT = {
  now: new Date(),
  productLine: 'mrp' as const,
  requiredFeatures: [],
  currentOrgCount: 1,
  currentUserCount: 1,
  currentInstanceCount: 1,
};

function verifierWith(raw: string, keys: Map<string, string>, revokedKids?: string[]) {
  return new EnterpriseLicenseFileVerifier({
    store: { load: async () => ({ rawContent: raw, loadedByAccountId: null }), save: async () => {} },
    publicKeys: keys,
    ...(revokedKids === undefined ? {} : { revokedKids }),
  });
}

describe('M5 · 双 kid 并存（旧 + 新）', () => {
  it('旧 kid 签发的 license 在含旧+新 kid 的新版客户端仍验签通过', async () => {
    const oldKp = makeKeyPair();
    const newKp = makeKeyPair();
    const dual = new Map([
      [OLD_KID, oldKp.publicKeyB64],
      [NEW_KID, newKp.publicKeyB64],
    ]);
    const oldJws = signJws(basePayload(OLD_KID), oldKp.privateKey, OLD_KID);
    const r = await verifierWith(oldJws, dual).verify(INPUT);
    expect(r.status).toBe('active');
    expect(r.readOnly).toBe(false);
    expect(parseJws(oldJws).parsed?.header.kid).toBe(OLD_KID);
    expect(resolvePublicKey(OLD_KID, { publicKeys: dual })).toBe(oldKp.publicKeyB64);
  });

  it('新 activeKid 签发的新 license 在同一双 kid 客户端验签通过', async () => {
    const oldKp = makeKeyPair();
    const newKp = makeKeyPair();
    const dual = new Map([
      [OLD_KID, oldKp.publicKeyB64],
      [NEW_KID, newKp.publicKeyB64],
    ]);
    const newJws = signJws(basePayload(NEW_KID), newKp.privateKey, NEW_KID);
    const r = await verifierWith(newJws, dual).verify(INPUT);
    expect(r.status).toBe('active');
    expect(parseJws(newJws).parsed?.header.kid).toBe(NEW_KID);
    expect(resolvePublicKey(NEW_KID, { publicKeys: dual })).toBe(newKp.publicKeyB64);
  });

  it('旧 kid 进入 REVOKED_KIDS 后一律拒绝（公钥仍在表里也拒绝），新 kid 不受影响', async () => {
    const oldKp = makeKeyPair();
    const newKp = makeKeyPair();
    const dual = new Map([
      [OLD_KID, oldKp.publicKeyB64],
      [NEW_KID, newKp.publicKeyB64],
    ]);
    // 吊销优先于公钥表：resolvePublicKey 直接返回 null
    expect(resolvePublicKey(OLD_KID, { publicKeys: dual, revokedKids: [OLD_KID] })).toBeNull();
    expect(resolvePublicKey(NEW_KID, { publicKeys: dual, revokedKids: [OLD_KID] })).toBe(newKp.publicKeyB64);

    const oldJws = signJws(basePayload(OLD_KID), oldKp.privateKey, OLD_KID);
    const revokedResult = await verifierWith(oldJws, dual, [OLD_KID]).verify(INPUT);
    expect(revokedResult.status).toBe('invalid');
    expect(revokedResult.reasonCode).toBe('LICENSE_KID_UNTRUSTED');
    expect(revokedResult.readOnly).toBe(true);

    const newJws = signJws(basePayload(NEW_KID), newKp.privateKey, NEW_KID);
    const activeResult = await verifierWith(newJws, dual, [OLD_KID]).verify(INPUT);
    expect(activeResult.status).toBe('active');
  });

  it('双 kid 少留一个 → 另一方签发物 LICENSE_KID_UNTRUSTED', async () => {
    const oldKp = makeKeyPair();
    const newKp = makeKeyPair();
    const oldJws = signJws(basePayload(OLD_KID), oldKp.privateKey, OLD_KID);
    const newJws = signJws(basePayload(NEW_KID), newKp.privateKey, NEW_KID);

    // 只留新 kid（旧 kid 公钥被删）→ 旧 license 被拒
    const onlyNew = new Map([[NEW_KID, newKp.publicKeyB64]]);
    const oldOnNewClient = await verifierWith(oldJws, onlyNew).verify(INPUT);
    expect(oldOnNewClient.status).toBe('invalid');
    expect(oldOnNewClient.reasonCode).toBe('LICENSE_KID_UNTRUSTED');

    // 只留旧 kid → 新 license 被拒
    const onlyOld = new Map([[OLD_KID, oldKp.publicKeyB64]]);
    const newOnOldClient = await verifierWith(newJws, onlyOld).verify(INPUT);
    expect(newOnOldClient.status).toBe('invalid');
    expect(newOnOldClient.reasonCode).toBe('LICENSE_KID_UNTRUSTED');
  });

  it('旧 kid 公钥保留期口径：至少 2 个大版本周期（常量锁定）', () => {
    expect(KEY_RETENTION_MAJOR_VERSIONS).toBe(2);
  });

  it('响应签名按响应里的 kid 取公钥：旧 / 新 kid 响应均可验签，篡改失败', () => {
    const oldKp = makeKeyPair();
    const newKp = makeKeyPair();
    const dual = new Map([
      [OLD_KID, oldKp.publicKeyB64],
      [NEW_KID, newKp.publicKeyB64],
    ]);
    const makeSignedResponse = (
      kid: string,
      privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
      activationId: string,
    ): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        activationId,
        status: 'ACTIVE',
        renewDueAt: '2027-01-01T00:00:00.000Z',
        graceEndsAt: '2027-01-15T00:00:00.000Z',
        serverTime: '2026-12-16T00:00:00.000Z',
        kid,
      };
      const signature = cryptoSign(null, Buffer.from(canonicalJson(body), 'ascii'), privateKey).toString(
        'base64url',
      );
      return { ...body, signature };
    };

    const oldResp = makeSignedResponse(OLD_KID, oldKp.privateKey, 'a'.repeat(32));
    const newResp = makeSignedResponse(NEW_KID, newKp.privateKey, 'b'.repeat(32));

    const oldKey = resolvePublicKey(oldResp['kid'] as string, { publicKeys: dual });
    const newKey = resolvePublicKey(newResp['kid'] as string, { publicKeys: dual });
    expect(oldKey).toBe(oldKp.publicKeyB64);
    expect(newKey).toBe(newKp.publicKeyB64);
    expect(verifyResponseSignature(oldResp, oldKey as string)).toBe(true);
    expect(verifyResponseSignature(newResp, newKey as string)).toBe(true);
    // 篡改字段 / 用错 kid 的公钥 → 失败
    expect(verifyResponseSignature({ ...oldResp, renewDueAt: '2099-01-01T00:00:00.000Z' }, oldKey as string)).toBe(false);
    expect(verifyResponseSignature(oldResp, newKey as string)).toBe(false);
    // JWS 解析与 Ed25519 原语同口径
    const oldJws = signJws(basePayload(OLD_KID), oldKp.privateKey, OLD_KID);
    const parsed = parseJws(oldJws);
    expect(parsed.ok).toBe(true);
    expect(verifyEd25519(oldKp.publicKeyB64, parsed.parsed!.signingInput, parsed.parsed!.signatureB64)).toBe(true);
  });
});
