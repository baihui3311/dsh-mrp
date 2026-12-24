/**
 * P-05 审计与备份查询。
 *
 * - 审计日志查询：按时间范围 / 操作人 / 操作类型 / 组织筛选 + 分页（返回 `total`）
 * - 审计日志**只读**：`audit_log` 与厂商库 `portal_audit_log` 同样是只追加表
 * - 备份管理：列表 + 下载；保留策略 `pruneBackups` 已在 `exportBackup.ts` 实现
 *
 * 数据范围（PRD 2.6）：**不信任前端传入的组织标识** —— 组织一律取自服务端会话。
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Router } from '../http/router';
import { HttpError } from '../http/router';
import { BACKUP_FILE_PREFIX, BACKUP_FILE_SUFFIX } from './exportBackup';
import { appendAudit, type AuditTrail } from './audit';

export interface AuditRow {
  readonly auditId: string;
  readonly orgId: string;
  readonly operator: string;
  readonly objectType: string;
  readonly objectId: string;
  readonly beforeValue: string | null;
  readonly afterValue: string | null;
  readonly operatedAt: string;
}

export interface AuditQuery {
  readonly orgId: string;
  readonly operator?: string;
  readonly objectType?: string;
  readonly from?: string;
  readonly to?: string;
  readonly page: number;
  readonly pageSize: number;
}

export interface AuditQueryResult {
  readonly items: readonly AuditRow[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

export interface AuditBackupDeps {
  /** 按条件查询审计日志（数据层实现；领域层不感知数据库） */
  queryAudit(query: AuditQuery): AuditQueryResult;
  /** 备份目录 */
  readonly backupDir: string;
  /** 当前会话组织 */
  currentOrgId(): string;
  readonly now?: () => Date;
  /** docs/97 · M3 · A-11 / 决策 13 ②：备份下载「取数」审计（读列表 / 读审计不写） */
  readonly audit?: AuditTrail;
}

/** 备份文件元信息 */
export interface BackupFileInfo {
  readonly fileName: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly modifiedAt: string;
}

export function listBackupFiles(backupDir: string): BackupFileInfo[] {
  let entries: string[];
  try {
    entries = readdirSync(backupDir);
  } catch {
    return [];
  }
  return entries
    .filter((name) => name.startsWith(BACKUP_FILE_PREFIX) && name.endsWith(BACKUP_FILE_SUFFIX))
    .sort()
    .reverse() // 新的在前
    .map((fileName) => {
      const path = join(backupDir, fileName);
      const bytes = readFileSync(path);
      return {
        fileName,
        sizeBytes: statSync(path).size,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        modifiedAt: statSync(path).mtime.toISOString(),
      };
    });
}

export function registerAuditBackupRoutes(router: Router, deps: AuditBackupDeps): void {
  /* ── 审计查询 ── */
  router.get('/api/v1/audit', async (ctx) => {
    const q = ctx.query;
    const page = Math.max(1, Number(q.get('page') ?? '1') || 1);
    const pageSize = Math.min(200, Math.max(1, Number(q.get('pageSize') ?? '20') || 20));

    // 组织标识取自会话，**不采信请求参数**
    const result = deps.queryAudit({
      orgId: deps.currentOrgId(),
      ...(q.get('operator') === null ? {} : { operator: q.get('operator')! }),
      ...(q.get('objectType') === null ? {} : { objectType: q.get('objectType')! }),
      ...(q.get('from') === null ? {} : { from: q.get('from')! }),
      ...(q.get('to') === null ? {} : { to: q.get('to')! }),
      page,
      pageSize,
    });
    return result;
  });

  /* ── 备份列表 ── */
  router.get('/api/v1/backups', async () => {
    const items = listBackupFiles(deps.backupDir);
    return { items, total: items.length, page: 1, pageSize: items.length };
  });

  /* ── 备份下载 ── */
  router.get('/api/v1/backups/{fileName}', async (ctx) => {
    const fileName = ctx.params.fileName!;
    // 只允许下载备份产物：必须匹配前缀与后缀，且不得含路径分隔符（防目录穿越）
    if (
      !fileName.startsWith(BACKUP_FILE_PREFIX) ||
      !fileName.endsWith(BACKUP_FILE_SUFFIX) ||
      fileName.includes('/') ||
      fileName.includes('\\') ||
      fileName.includes('..')
    ) {
      throw new HttpError(400, 'VALIDATION_FAILED', `非法备份文件名：${fileName}。`);
    }

    const all = listBackupFiles(deps.backupDir);
    const hit = all.find((f) => f.fileName === fileName);
    if (!hit) throw new HttpError(404, 'NOT_FOUND', `备份 ${fileName} 不存在。`);

    const bytes = readFileSync(join(deps.backupDir, fileName));
    const result = {
      fileName: hit.fileName,
      sizeBytes: hit.sizeBytes,
      sha256: hit.sha256,
      modifiedAt: hit.modifiedAt,
      contentBase64: bytes.toString('base64'),
    };
    // 决策 13 ② 加分项：下载备份 = 取数，记一条审计（只记元数据，不含文件内容）
    if (deps.audit) {
      await appendAudit(deps.audit, {
        orgId: ctx.orgId,
        operator: ctx.operator,
        objectType: 'backup-read',
        objectId: hit.fileName,
        beforeValue: null,
        afterValue: {
          fileName: hit.fileName,
          sizeBytes: hit.sizeBytes,
          sha256: hit.sha256,
          modifiedAt: hit.modifiedAt,
        },
      });
    }
    return result;
  });
}
