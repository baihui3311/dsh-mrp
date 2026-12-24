/**
 * 发布公钥表校验纯函数 —— M5 发布硬门禁（`tools/release-gate.ts`，`npm run gate:release`）。
 *
 * 只做**发布/构建时的静态校验**，不参与客户端运行期验签（运行期只走 `resolvePublicKey`）。
 * 开发 `kid` 清单由发布工具层（`tools/release-manifest.ts` 的 `DEV_KIDS`）传入：
 *  交付给客户的源码里**不得出现开发 kid 字面量**，因此本文件也不硬编码开发 kid。
 *
 * 判据：
 *  1. 至少 1 个正式（非开发）公钥；
 *  2. 不含任何开发 kid；
 *  3. 不含已吊销（`REVOKED_KIDS`）的 kid；
 *  4. 每个公钥必须是 32 字节 Ed25519 公钥的规范 base64url（`PUBLIC_KEYS` 只含公钥，不含私钥材料）；
 *  5. kid 非空且不重复。
 */
import type { Ed25519PublicKeyB64 } from './jws';

export type ReleasePublicKeyEntry = {
  readonly kid: string;
  readonly publicKey: Ed25519PublicKeyB64;
};

export type ReleasePublicKeyInput =
  | ReadonlyMap<string, Ed25519PublicKeyB64>
  | readonly ReleasePublicKeyEntry[];

export interface ReleasePublicKeyOptions {
  /** 开发 kid 清单（由发布工具/清单传入，不写进交付源码） */
  readonly devKids: readonly string[];
  /** 已吊销 kid 清单（缺省 `[]`） */
  readonly revokedKids?: readonly string[];
}

export type ReleasePublicKeyIssueCode =
  | 'DEV_KID_PRESENT'
  | 'NO_FORMAL_KEY'
  | 'REVOKED_KID_PRESENT'
  | 'INVALID_PUBLIC_KEY'
  | 'EMPTY_KID'
  | 'DUPLICATE_KID';

export interface ReleasePublicKeyIssue {
  readonly code: ReleasePublicKeyIssueCode;
  readonly kid: string;
  readonly message: string;
}

export interface ReleasePublicKeyCheckResult {
  readonly ok: boolean;
  readonly issues: readonly ReleasePublicKeyIssue[];
  /** 正式（非开发）kid 列表 */
  readonly formalKids: readonly string[];
  readonly devKidsPresent: readonly string[];
  readonly revokedKidsPresent: readonly string[];
  readonly invalidKids: readonly string[];
  readonly totalKeys: number;
}

/** 公钥必须是 32 字节 Ed25519 公钥的规范 base64url（43 字符，不带 padding） */
export function isValidEd25519PublicKeyB64(value: string): boolean {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return false;
  const raw = Buffer.from(value, 'base64url');
  if (raw.length !== 32) return false;
  // 拒绝非规范编码（尾随多余比特 / 手工填充等）
  return raw.toString('base64url') === value;
}

function entriesOf(input: ReleasePublicKeyInput): ReleasePublicKeyEntry[] {
  if (Array.isArray(input)) return [...input];
  return [...(input as ReadonlyMap<string, Ed25519PublicKeyB64>).entries()].map(([kid, publicKey]) => ({
    kid,
    publicKey,
  }));
}

/**
 * 校验发布模式的公钥表（纯函数，不读取文件系统）。
 * 当前仓库的 `PUBLIC_KEYS` 仍含开发 kid → 结果诚实判红；替换为正式公钥后转绿。
 */
export function checkReleasePublicKeys(
  input: ReleasePublicKeyInput,
  options: ReleasePublicKeyOptions,
): ReleasePublicKeyCheckResult {
  const devSet = new Set(options.devKids);
  const revokedSet = new Set(options.revokedKids ?? []);
  const entries = entriesOf(input);
  const issues: ReleasePublicKeyIssue[] = [];
  const formalKids: string[] = [];
  const devKidsPresent: string[] = [];
  const revokedKidsPresent: string[] = [];
  const invalidKids: string[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const kid = entry.kid;
    const publicKey = entry.publicKey;
    if (kid.trim() === '') {
      issues.push({ code: 'EMPTY_KID', kid, message: '公钥表存在空 kid 条目。' });
      continue;
    }
    if (seen.has(kid)) {
      issues.push({ code: 'DUPLICATE_KID', kid, message: `公钥表存在重复 kid ${kid}。` });
    }
    seen.add(kid);

    if (devSet.has(kid)) {
      devKidsPresent.push(kid);
      issues.push({
        code: 'DEV_KID_PRESENT',
        kid,
        message:
          `PUBLIC_KEYS 含开发 kid ${kid}：发布前必须替换为正式公钥` +
          '（正式公钥替换与发布时点：待定，主人另议；正式密钥需主人提供/确认）。',
      });
    } else {
      formalKids.push(kid);
    }

    if (revokedSet.has(kid)) {
      revokedKidsPresent.push(kid);
      issues.push({
        code: 'REVOKED_KID_PRESENT',
        kid,
        message: `PUBLIC_KEYS 含已吊销 kid ${kid}：与 REVOKED_KIDS 冲突，发布前必须从公钥表移除。`,
      });
    }

    if (!isValidEd25519PublicKeyB64(publicKey)) {
      invalidKids.push(kid);
      issues.push({
        code: 'INVALID_PUBLIC_KEY',
        kid,
        message:
          `kid ${kid} 的公钥不是 32 字节 Ed25519 公钥的规范 base64url` +
          `（当前长度 ${String(publicKey.length)}；PUBLIC_KEYS 只允许公钥）。`,
      });
    }
  }

  if (formalKids.length === 0) {
    issues.push({
      code: 'NO_FORMAL_KEY',
      kid: '',
      message: 'PUBLIC_KEYS 至少需要 1 个正式（非开发）公钥；当前没有任何正式公钥。',
    });
  }

  return {
    ok: issues.length === 0,
    issues,
    formalKids,
    devKidsPresent,
    revokedKidsPresent,
    invalidKids,
    totalKeys: entries.length,
  };
}

export class ReleasePublicKeyError extends Error {
  override readonly name = 'ReleasePublicKeyError';
  constructor(readonly result: ReleasePublicKeyCheckResult) {
    super(result.issues.map((issue) => issue.message).join(' '));
  }
}

/** 校验失败即抛出（错误信息逐条列出）；通过则返回结果 */
export function assertReleasePublicKeys(
  input: ReleasePublicKeyInput,
  options: ReleasePublicKeyOptions,
): ReleasePublicKeyCheckResult {
  const result = checkReleasePublicKeys(input, options);
  if (!result.ok) throw new ReleasePublicKeyError(result);
  return result;
}
