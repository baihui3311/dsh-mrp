/** 错误码 —— 接入层统一错误体使用。 */

export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  RUN_ALREADY_RUNNING: 'RUN_ALREADY_RUNNING',
  SETUP_BLOCKED: 'SETUP_BLOCKED',
  SAMPLE_DATA_CONFLICT: 'SAMPLE_DATA_CONFLICT',
  LICENSE_READ_ONLY: 'LICENSE_READ_ONLY',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  INTERNAL: 'INTERNAL',
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

export class DomainError extends Error {
  override readonly name = 'DomainError';
  constructor(
    readonly code: ErrorCodeValue,
    override readonly message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function assert(condition: unknown, message: string, code: ErrorCodeValue = 'VALIDATION_FAILED'): asserts condition {
  if (!condition) throw new DomainError(code, message);
}
