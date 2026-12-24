/**
 * JWS 紧凑序列化解析 —— `05` §4.1：license 文件为 `header.payload.signature`（base64url）。
 * 本模块只做**解析**，不做验签；验签需内置 Ed25519 公钥表 ——
 * 公钥表**已内置**在 `packages/core/src/domain/licensing/publicKeys.ts`（当前是开发期密钥，
 * 正式密钥随版本发布替换）。接入点是 `AUTH01Activate` / `AUTH04LicenseImport` 的
 * `verifySignature` / `verifyJws` 回调；**两屏目前都没传该回调**，所以界面如实告警「未经验签」。
 * （docs/92 · 决策 20：原头注写「工程骨架阶段提供」，属过时框架。）
 */

export interface ParsedJws {
  readonly header: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
  readonly signature: string;
  readonly raw: string;
}

/** `UNKNOWN` 是通用兜底（docs/70）：解析器未给出具体原因时不得伪装成三段格式等具体错误 */
export type JwsParseError = 'NOT_THREE_SEGMENTS' | 'BAD_BASE64URL' | 'BAD_JSON' | 'UNKNOWN';

export interface JwsParseResult {
  readonly ok: boolean;
  readonly error: JwsParseError | null;
  readonly parsed: ParsedJws | null;
}

function decodeBase64Url(segment: string): string {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  const pad = padded.length % 4 === 0 ? '' : '='.repeat(4 - (padded.length % 4));
  const binary = atob(padded + pad);
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export function parseJws(raw: string): JwsParseResult {
  const trimmed = raw.trim();
  const segments = trimmed.split('.');
  if (segments.length !== 3) {
    return { ok: false, error: 'NOT_THREE_SEGMENTS', parsed: null };
  }

  let headerText: string;
  let payloadText: string;
  try {
    headerText = decodeBase64Url(segments[0]!);
    payloadText = decodeBase64Url(segments[1]!);
  } catch {
    return { ok: false, error: 'BAD_BASE64URL', parsed: null };
  }

  try {
    const header = JSON.parse(headerText) as Record<string, unknown>;
    const payload = JSON.parse(payloadText) as Record<string, unknown>;
    return {
      ok: true,
      error: null,
      parsed: { header, payload, signature: segments[2]!, raw: trimmed },
    };
  } catch {
    return { ok: false, error: 'BAD_JSON', parsed: null };
  }
}

export const JWS_PARSE_ERROR_TEXT: Readonly<Record<JwsParseError, string>> = {
  NOT_THREE_SEGMENTS: '许可文件格式不正确，请确认文件完整后重新上传。',
  BAD_BASE64URL: '许可文件内容无法识别，请重新获取许可文件。',
  BAD_JSON: '许可文件内容无法识别，请重新获取许可文件。',
  UNKNOWN: '许可文件解析失败，请联系发放方重新签发。',
};

/** ⑧ 本轮 bindMode 只实现 none 与 machine */
export const SUPPORTED_BIND_MODES = ['none', 'machine'] as const;
export const UNSUPPORTED_BIND_MODES = ['domain', 'instance'] as const;
