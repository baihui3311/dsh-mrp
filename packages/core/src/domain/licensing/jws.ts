/**
 * JWS 紧凑序列化与 Ed25519 验签 —— `05` §4.1 / §4.2。
 *
 * 载体：单个 `.lic` 文件，内容是 `base64url(header) . base64url(payload) . base64url(signature)`。
 * 算法：**Ed25519（RFC 8032），JWS `alg: EdDSA`**。
 * **明确禁用 HMAC**：HMAC 需要客户端持有密钥，客户端密钥一旦泄露即可伪造 license（§4.1）。
 *
 * 签名对象：`ASCII(base64url(header) + "." + base64url(payload))`（JWS 标准签名输入）。
 */
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';

export interface JwsHeader {
  readonly alg: string;
  readonly kid: string;
  readonly typ?: string;
}

export interface ParsedJws {
  readonly header: JwsHeader;
  readonly payload: Record<string, unknown>;
  /** 第三段（base64url 原文） */
  readonly signatureB64: string;
  /** JWS 标准签名输入：`base64url(header) + "." + base64url(payload)` */
  readonly signingInput: string;
  readonly raw: string;
}

export type JwsParseError = 'NOT_THREE_SEGMENTS' | 'BAD_BASE64URL' | 'BAD_JSON' | 'UNSUPPORTED_ALG' | 'UNKNOWN';

export interface JwsParseResult {
  readonly ok: boolean;
  readonly error: JwsParseError | null;
  readonly parsed: ParsedJws | null;
}

export function decodeBase64Url(segment: string): Buffer {
  return Buffer.from(segment, 'base64url');
}

/** 解析 JWS；**只接受 `alg: EdDSA`**（HMAC 与其他算法一律拒绝） */
export function parseJws(raw: string): JwsParseResult {
  const trimmed = raw.trim();
  const segments = trimmed.split('.');
  if (segments.length !== 3) return { ok: false, error: 'NOT_THREE_SEGMENTS', parsed: null };

  let headerJson: string;
  let payloadJson: string;
  try {
    headerJson = decodeBase64Url(segments[0]!).toString('utf8');
    payloadJson = decodeBase64Url(segments[1]!).toString('utf8');
  } catch {
    return { ok: false, error: 'BAD_BASE64URL', parsed: null };
  }

  let header: JwsHeader;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(headerJson) as JwsHeader;
    payload = JSON.parse(payloadJson) as Record<string, unknown>;
  } catch {
    return { ok: false, error: 'BAD_JSON', parsed: null };
  }

  // 明确禁用 HMAC：只接受 EdDSA
  if (header.alg !== 'EdDSA') {
    return { ok: false, error: 'UNSUPPORTED_ALG', parsed: null };
  }

  return {
    ok: true,
    error: null,
    parsed: {
      header,
      payload,
      signatureB64: segments[2]!,
      signingInput: `${segments[0]}.${segments[1]}`,
      raw: trimmed,
    },
  };
}

/** Ed25519 公钥：32 字节原始字节的 base64url */
export type Ed25519PublicKeyB64 = string;

/** 用 Ed25519 公钥（32 字节原始字节的 base64url）验签 */
export function verifyEd25519(
  publicKeyB64: Ed25519PublicKeyB64,
  message: string,
  signatureB64: string,
): boolean {
  try {
    const raw = Buffer.from(publicKeyB64, 'base64url');
    if (raw.length !== 32) return false;
    // 用 JWK 导入，避免手写 SPKI 前缀
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
      format: 'jwk',
    });
    return cryptoVerify(null, Buffer.from(message, 'ascii'), key, Buffer.from(signatureB64, 'base64url'));
  } catch {
    return false;
  }
}

/**
 * 规范化 JSON：键按字典序递归排序、无多余空白。
 * 用于响应签名（§1.4.5：响应体除 `signature` 外的所有字段按 key 字典序规范化 JSON）。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** 响应签名验签：剔除 `signature` 字段后规范化再验（§1.4.5） */
export function verifyResponseSignature(
  response: Record<string, unknown>,
  publicKeyB64: Ed25519PublicKeyB64,
): boolean {
  const signature = response.signature;
  if (typeof signature !== 'string' || signature === '') return false;
  const { signature: _omit, ...rest } = response;
  return verifyEd25519(publicKeyB64, canonicalJson(rest), signature);
}

export const JWS_PARSE_ERROR_TEXT: Readonly<Record<JwsParseError, string>> = {
  NOT_THREE_SEGMENTS: 'license 文件格式错误：应为 header.payload.signature 三段。',
  BAD_BASE64URL: 'license 文件格式错误：base64url 解码失败。',
  BAD_JSON: 'license 文件格式错误：header 或 payload 不是合法 JSON。',
  UNSUPPORTED_ALG: 'license 签名算法不受支持：本产品只接受 Ed25519（alg=EdDSA），禁用 HMAC。',
  /** 通用兜底（docs/70）：解析器未给出具体原因时不得伪装成三段格式等具体错误 */
  UNKNOWN: 'license 文件解析失败（原因未知），请联系发放方重新签发。',
};
