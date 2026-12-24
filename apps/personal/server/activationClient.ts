/**
 * key-portal 客户端（个人版）—— `05` §1.4 / §1.4.5。
 *
 * key-portal **已实现**（`apps/key-portal/server/activation.ts`：activate / renew / transfer / status）。
 * 本文件**不做任何降级**：门户没起就是真实的连接错误，连不上绝不合成「激活成功」。
 *
 * 响应签名：按 `kid` 从内置公钥表取公钥（`resolvePublicKey`）。
 * 公钥表**非空**（`packages/core/src/domain/licensing/publicKeys.ts`；正式公钥随版本发布前
 * 由发布门禁 `npm run gate:release` 校验）；用表内 `kid` 签名的响应验签通过，
 * 表外或已吊销（`REVOKED_KIDS`）的 `kid` 一律验签失败 → 调用方拒绝写入本地许可态（§1.4.5）。
 * 正式密钥随版本发布时替换，且开发期 `kid` 不得出现在交付版本里。
 * （docs/92 · 决策 20 订正：原文写「key-portal 本轮尚未实现」与「`PUBLIC_KEYS` 为空 →
 *  任何响应都验签失败」，两句都与实盘不符 —— 后者会让人以为激活链路根本不通。）
 */
import type {
  ActivationClient,
  ActivationErrorCode,
  ActivationResponse,
  ActivateRequest,
  RenewRequest,
  TransferRequest,
  TransferResponse,
} from '@mrp/core';
import { ActivationError, resolvePublicKey, verifyResponseSignature } from '@mrp/core';

export interface PortalClientOptions {
  /** key-portal 基址；开发期本机自建为 8790（§2.1） */
  readonly baseUrl: string;
  readonly timeoutMs?: number;
}

function isActivationErrorCode(value: unknown): value is ActivationErrorCode {
  return typeof value === 'string' && value in ACTIVATION_CODES;
}

const ACTIVATION_CODES = {
  KEY_FORMAT_INVALID: true,
  KEY_NOT_FOUND: true,
  MACHINE_LIMIT_EXCEEDED: true,
  KEY_ALREADY_ACTIVATED: true,
  KEY_REVOKED: true,
  KEY_EXPIRED: true,
  LINE_NOT_ENTITLED: true,
  ROLLING_REQUIRES_MRP: true,
  CLIENT_VERSION_TOO_OLD: true,
  CLOCK_SKEW_DETECTED: true,
  RATE_LIMITED: true,
  TRANSFER_LIMIT_EXCEEDED: true,
  MACHINE_MISMATCH: true,
  ACTIVATION_NOT_FOUND: true,
  SIGNATURE_INVALID: true,
  INTERNAL: true,
} as const;


/**
 * B-09：门户返回**非 JSON** 响应体时，按 HTTP 状态码归类。
 * 映射到 §1.4.1 的错误码，保证客户端的降级/退避分支仍然正确：
 *  - 403 族 → KEY_REVOKED（触发立即降级）
 *  - 429 → RATE_LIMITED（按 Retry-After，不计入失败次数）
 *  - 5xx → INTERNAL（可重试）
 */
function codeFromHttpStatus(status: number): ActivationErrorCode {
  if (status === 400) return 'KEY_FORMAT_INVALID';
  if (status === 401 || status === 403) return 'KEY_REVOKED';
  if (status === 404) return 'KEY_NOT_FOUND';
  if (status === 409) return 'MACHINE_LIMIT_EXCEEDED';
  if (status === 429) return 'RATE_LIMITED';
  return 'INTERNAL';
}

async function post<T>(options: PortalClientOptions, path: string, body: unknown): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
  try {
    const response = await fetch(`${options.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) {
      let payload: { code?: unknown; message?: unknown; retryAfterSeconds?: unknown } = {};
      try {
        payload = (await response.json()) as typeof payload;
      } catch {
        /* 非 JSON 响应体：保留 HTTP 状态语义 */
      }
      // B-09（评审）：非 JSON 响应体时 `payload.code` 为空，原实现一律落 `INTERNAL` ——
      // 分类错误：4xx 是业务错误（§1.6「业务错误不重试，立即按错误码进入对应状态」），
      // 只有 5xx 才是 INTERNAL。这里按 HTTP 状态码归类。
      const code: ActivationErrorCode = isActivationErrorCode(payload.code)
        ? payload.code
        : codeFromHttpStatus(response.status);
      const message =
        typeof payload.message === 'string' && payload.message !== ''
          ? payload.message
          : `key-portal 返回 HTTP ${response.status}`;
      const retryAfter =
        typeof payload.retryAfterSeconds === 'number' ? payload.retryAfterSeconds : undefined;
      throw new ActivationError(code, message, retryAfter);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export function createActivationClient(options: PortalClientOptions): ActivationClient {
  return {
    activate(req: ActivateRequest): Promise<ActivationResponse> {
      return post<ActivationResponse>(options, '/api/v1/activation/activate', req);
    },
    renew(req: RenewRequest): Promise<ActivationResponse> {
      return post<ActivationResponse>(options, '/api/v1/activation/renew', req);
    },
    transfer(req: TransferRequest): Promise<TransferResponse> {
      return post<TransferResponse>(options, '/api/v1/activation/transfer', req);
    },
    verifyResponseSignature(response, signature, kid): boolean {
      // 未知或已吊销的 kid → 一律判失败（§4.2）
      const publicKey = resolvePublicKey(kid);
      if (!publicKey) return false;
      return verifyResponseSignature({ ...response, signature }, publicKey);
    },
  };
}
