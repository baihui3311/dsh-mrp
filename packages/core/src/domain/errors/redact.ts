/**
 * 脱敏判据的**唯一一份**（doc 91-② / 82-①：判据下沉 core，server 复用；依赖方向 core←server 合法）。
 *
 * 背景：runMrp / replayRun 的 catch 直接把 `error.message`（可能含 SQLite/MSSQL 驱动指纹）
 * 写进 `run_task.errorMessage` 可回读字段——该路径不经过 server 的路由层 catch，
 * `redactUnexpectedErrorMessage` 的既有白名单盖不住它（82-① 走查证据）。
 * 本模块把「底层指纹表 + 固定文本 + 判定」从 `packages/server/src/http/router.ts` 下沉到 core，
 * server 侧 `redactInternalError` 改为复用（API 兼容：同名导出转发）。
 */
/** 命中底层指纹时的对外文本（不含表名 / 列名 / 约束名；原文只走进程标准错误，不进响应体） */
export const REDACTED_INTERNAL_MESSAGE = '服务内部错误（数据层冲突或驱动异常），响应体不回传原始底层文本，请按错误码排查装配与迁移。';

const DRIVER_ERROR_SIGNATURES: readonly RegExp[] = [
  /\bUNIQUE constraint failed\b/i,
  /\bFOREIGN KEY constraint failed\b/i,
  /\bNOT NULL constraint failed\b/i,
  /\bCHECK constraint failed\b/i,
  /\bno such (table|column|index|view|trigger)\b/i,
  /\bhas no column named\b/i,
  /\bSqlite(Error|Exception)\b/i,
  /\bSQLITE_[A-Z_]+\b/,
  // node:sqlite 的错误码串（`ERR_SQLITE_ERROR` / `ERR_SQLITE_CONSTRAINT_*`）与 MSSQL 状态码族
  /\bERR_SQLITE[A-Z_]*\b/,
  /\bER_DUP_ENTRY\b|\bSQLSTATE\[|state 23\d\d\d\b/i,
  /\bnear "[^"]*": syntax error\b/i,
  /\bSQLException\b|\bMicrosoft\.Data\.SqlClient\b/,
  /\bViolation of (UNIQUE KEY|PRIMARY KEY|FOREIGN KEY|CHECK|UNIQUE INDEX)/i,
  /\bCannot insert duplicate key\b/i,
  /\bi\/o error\b/i,
  /\bdatabase is (locked|busy)\b/i,
];

/** 该文本是否属于「不许外传」的底层错误指纹（判据只有一份） */
export function isDriverErrorMessage(message: string): boolean {
  return DRIVER_ERROR_SIGNATURES.some((pattern) => pattern.test(message));
}

/** 「被脱敏掉的原始文本去哪了」的唯一答案（doc 61 · 必须修①；core 侧同口径） */
export function logInternalError(scope: string, error: unknown): void {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  try {
    process.stderr.write(`[mrp:internal] ${scope} ${detail}\n`);
  } catch {
    // 诊断通道本身失败不能改变业务结果
  }
}

/** 兜底分支用：底层指纹 → 固定文本；其余（领域代码自己抛的诚实中文）原样保留 */
export function redactUnexpectedErrorMessage(message: string): string {
  return isDriverErrorMessage(message) ? REDACTED_INTERNAL_MESSAGE : message;
}

/**
 * 用例层错误出口（doc 91-② / 82-①）：catch 里落库可回读字段前必须过闸——
 * 命中底层指纹 → 固定文本；**原文只写进程标准错误**（与 server `logInternalError` 同口径），
 * 绝不进 `errorMessage` 等可回读字段。
 */
export function redactInternalError(scope: string, error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const safe = redactUnexpectedErrorMessage(raw);
  if (safe !== raw) {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    try {
      process.stderr.write(`[mrp:internal] ${scope} ${detail}\n`);
    } catch {
      // 诊断通道失败不改变返回值
    }
  }
  return safe;
}
