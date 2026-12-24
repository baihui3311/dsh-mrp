/**
 * 鉴权错误码 —— `05` §1.4.1 / §1.4.2 / §1.4.4。
 * 客户端按错误码分流；**业务错误（4xx，除 429）不重试**（§1.6）。
 */

export type ActivationErrorCode =
  | 'KEY_FORMAT_INVALID' // 400
  | 'KEY_NOT_FOUND' // 404
  | 'MACHINE_LIMIT_EXCEEDED' // 409，给出换机入口
  | 'KEY_ALREADY_ACTIVATED' // 409，幂等命中视为成功
  | 'KEY_REVOKED' // 403
  | 'KEY_EXPIRED' // 403
  | 'LINE_NOT_ENTITLED' // 403
  | 'ROLLING_REQUIRES_MRP' // 403
  | 'CLIENT_VERSION_TOO_OLD' // 403，强制升级
  | 'CLOCK_SKEW_DETECTED' // 403
  | 'RATE_LIMITED' // 429，按 Retry-After
  | 'TRANSFER_LIMIT_EXCEEDED' // 429，转人工审批
  | 'MACHINE_MISMATCH' // 409，进入「已换机」
  | 'ACTIVATION_NOT_FOUND' // 409，回到「未激活」
  | 'SIGNATURE_INVALID' // 响应验签失败，疑似中间人
  | 'INTERNAL';

export const ACTIVATION_ERROR_HTTP: Readonly<Record<ActivationErrorCode, number>> = {
  KEY_FORMAT_INVALID: 400,
  KEY_NOT_FOUND: 404,
  MACHINE_LIMIT_EXCEEDED: 409,
  KEY_ALREADY_ACTIVATED: 409,
  KEY_REVOKED: 403,
  KEY_EXPIRED: 403,
  LINE_NOT_ENTITLED: 403,
  ROLLING_REQUIRES_MRP: 403,
  CLIENT_VERSION_TOO_OLD: 403,
  CLOCK_SKEW_DETECTED: 403,
  RATE_LIMITED: 429,
  TRANSFER_LIMIT_EXCEEDED: 429,
  MACHINE_MISMATCH: 409,
  ACTIVATION_NOT_FOUND: 409,
  SIGNATURE_INVALID: 403,
  INTERNAL: 500,
};

/** 是否可重试：4xx（除 429）不重试；5xx 与传输层错误按指数退避重试（§1.6） */
export function isRetryable(code: ActivationErrorCode): boolean {
  return code === 'INTERNAL' || code === 'RATE_LIMITED';
}

/** 时钟异常：偏差超过 24 小时（§1.5） */
export const CLOCK_SKEW_LIMIT_MS = 24 * 60 * 60 * 1000;

export class ActivationError extends Error {
  override readonly name = 'ActivationError';
  constructor(
    readonly code: ActivationErrorCode,
    override readonly message: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}
