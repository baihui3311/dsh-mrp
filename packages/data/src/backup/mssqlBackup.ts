/**
 * SQL Server 备份 —— **占位**（`03` 章 N-09 / `08` 章 N-ROL-06：本轮不接驱动、不实现企业版备份策略）。
 *
 * 这里只把「企业版备份走数据库备份策略」这条口径写成明确的未实现契约，
 * 不返回任何假成功结果。
 */
export class MssqlBackupNotImplemented extends Error {
  override readonly name = 'MssqlBackupNotImplemented';
  constructor() {
    super('企业版备份走数据库备份策略，本轮未实现（不接 SQL Server 驱动）。');
  }
}

export interface MssqlBackupPlan {
  /** 建议的备份策略（供运维落地，本轮不执行） */
  readonly strategy: 'full-daily' | 'differential' | 'log';
  readonly targetPath: string;
}

export function planMssqlBackup(targetPath: string, strategy: MssqlBackupPlan['strategy'] = 'full-daily'): MssqlBackupPlan {
  return { strategy, targetPath };
}

/** 恒抛未实现 —— 不伪造成功 */
export async function backupMssqlDatabase(): Promise<never> {
  throw new MssqlBackupNotImplemented();
}
