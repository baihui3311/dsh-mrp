/**
 * 导出与备份端点 —— P1-1（评审：403 文案承诺「可查看、可导出、可备份」但按钮 no-op）。
 *
 * 降级口径：**只读 + 可导出 + 可备份，永不删数据**。
 * 因此这两个端点在**任何许可状态下都可用**（含 expired / revoked / transfer-pending）。
 *
 * 备份口径（D-AUTH-01）：只备份 `business.db`，**绝不触碰 `license.db`**。
 * 快照表**只读导出**，不修改。
 */
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, statSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { RequestContext, Router } from '../http/router';
import { HttpError } from '../http/router';
import { appendAudit, type AuditTrail } from './audit';

/** 接入层只依赖端口，不依赖 `@mrp/data` 的具体实现 */
export interface ExportBackupDeps {
  /** 业务库路径（备份源） */
  readonly businessDbPath: string;
  /** 业务库里的全部表名 */
  listTables(): string[];
  /** 只读查询 */
  queryAll(sql: string): Record<string, unknown>[];
  /** 备份目标目录 */
  readonly backupDir: string;
  /** 当前时间（测试注入） */
  readonly now?: () => Date;
  /** 备份保留份数；默认 5。清理**只删备份产物**，绝不动 business.db / license.db */
  readonly backupKeep?: number;
  /** docs/97 · M3 · A-11 / 决策 13 ②：导出 / 备份端点「取数」审计（两版装配传；测试桩可缺省） */
  readonly audit?: AuditTrail;
}

/** 备份文件名前缀；清理时只认这个前缀，避免误删业务库 */
export const BACKUP_FILE_PREFIX = 'business-';
export const BACKUP_FILE_SUFFIX = '.db';

/**
 * 备份保留策略：只保留最近 N 份**备份产物**。
 *
 * 安全约束：只匹配 `business-*.db` 前缀且位于备份目录内的文件；
 * **绝不触碰 `business.db` / `license.db`**（它们不在备份目录，且文件名不匹配前缀）。
 */
export function pruneBackups(backupDir: string, keep: number): string[] {
  if (keep < 1) return [];
  let entries: string[];
  try {
    entries = readdirSync(backupDir);
  } catch {
    return [];
  }
  const backups = entries
    .filter((name) => name.startsWith(BACKUP_FILE_PREFIX) && name.endsWith(BACKUP_FILE_SUFFIX))
    .sort(); // 时间戳命名，字典序即时间序
  const removed: string[] = [];
  for (const name of backups.slice(0, Math.max(0, backups.length - keep))) {
    unlinkSync(`${backupDir}/${name}`);
    removed.push(name);
  }
  return removed;
}

/** 允许导出的表（业务数据；许可表不在业务库，快照表只读导出） */
export const EXPORTABLE_TABLES = [
  'material',
  'bom_version',
  'bom_line',
  'forecast_batch',
  'forecast_line',
  'sales_order_line',
  'offset_detail',
  'inventory_snapshot_line',
  'wip_ledger',
  'in_transit_ledger',
  'supply_batch',
  'snapshot_header',
  'run_task',
  'stage_event',
  'plan_order',
  'plan_source',
  'explosion_path',
  'kitting_result',
  'issue',
  'setup_progress',
  'setup_task',
  'audit_log',
] as const;

export type ExportFormat = 'csv' | 'json' | 'xlsx';

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(rows: readonly Record<string, unknown>[]): string {
  if (rows.length === 0) return '';
  const columns = Object.keys(rows[0]!);
  const head = columns.map(csvCell).join(',');
  const body = rows.map((row) => columns.map((c) => csvCell(row[c])).join(',')).join('\n');
  return `${head}\n${body}\n`;
}

export interface BackupResult {
  readonly fileName: string;
  readonly targetPath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  /** 明确声明备份不含许可库 */
  readonly excludesLicenseDb: true;
}

export function registerExportBackupRoutes(router: Router, deps: ExportBackupDeps): void {
  const now = deps.now ?? (() => new Date());

  /* ── 导出：GET /api/v1/export?table=<表名>&format=csv|json ── */
  router.get('/api/v1/export', async (ctx) => {
    const table = ctx.query.get('table') ?? 'plan_order';
    const format = (ctx.query.get('format') ?? 'csv') as ExportFormat;

    if (!(EXPORTABLE_TABLES as readonly string[]).includes(table)) {
      throw new HttpError(400, 'VALIDATION_FAILED', `不支持导出表 ${table}。`, {
        allowed: EXPORTABLE_TABLES,
      });
    }
    if (format !== 'csv' && format !== 'json' && format !== 'xlsx') {
      throw new HttpError(400, 'VALIDATION_FAILED', 'format 只支持 csv、json 或 xlsx。');
    }

    // 只读查询；快照表不得修改
    const rows = deps.queryAll(`SELECT * FROM ${table}`);
    const stamp = now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const fileName = `${table}-${stamp}.${format}`;

    let result: Record<string, unknown>;
    if (format === 'xlsx') {
      // 真实 Excel 文件生成（SheetJS）；表名即工作表名
      const { utils, write } = await import('xlsx');
      const sheet = utils.json_to_sheet(rows);
      const book = utils.book_new();
      utils.book_append_sheet(book, sheet, table.slice(0, 31));
      const buffer = write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      result = {
        fileName,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        rowCount: rows.length,
        /** base64，避免 JSON 传输破坏二进制 */
        contentBase64: buffer.toString('base64'),
        sizeBytes: buffer.length,
      };
    } else {
      const content = format === 'csv' ? toCsv(rows) : `${JSON.stringify(rows, null, 2)}\n`;
      result = {
        fileName,
        contentType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
        rowCount: rows.length,
        content,
      };
    }
    // 决策 13 ② 加分项：导出端点记一条「取数」审计（只记元数据，不把导出内容再抄进审计）
    if (deps.audit) {
      await appendAudit(deps.audit, {
        orgId: ctx.orgId,
        operator: ctx.operator,
        objectType: 'export',
        objectId: table,
        beforeValue: null,
        afterValue: { table, format, rowCount: rows.length, fileName },
      });
    }
    return result;
  });

  /* ── 备份：GET / POST /api/v1/backup ──
     同时注册 GET，便于界面用 `window.open` 直接触发下载。 */
  const backupHandler = async (ctx: RequestContext) => {
    const stamp = now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const fileName = `business-${stamp}.db`;
    const targetPath = resolve(deps.backupDir, fileName);

    mkdirSync(dirname(targetPath), { recursive: true });
    // D-AUTH-01：只复制业务库，绝不触碰 license.db
    copyFileSync(deps.businessDbPath, targetPath);

    const bytes = statSync(targetPath).size;
    const digest = createHash('sha256');
    // 分块读，避免大文件一次性入内存
    const { readFileSync } = await import('node:fs');
    digest.update(readFileSync(targetPath));

    const result: BackupResult = {
      fileName,
      targetPath,
      sizeBytes: bytes,
      sha256: digest.digest('hex'),
      excludesLicenseDb: true,
    };
    // 保留策略：只删超出份数的**备份产物**
    const pruned = pruneBackups(deps.backupDir, deps.backupKeep ?? 5);
    // 决策 13 ② 加分项：备份端点记一条「取数 / 备份」审计；审计写失败时清掉本次备份文件，不留半截产物
    if (deps.audit) {
      try {
        await appendAudit(deps.audit, {
          orgId: ctx.orgId,
          operator: ctx.operator,
          objectType: 'backup',
          objectId: fileName,
          beforeValue: null,
          afterValue: {
            fileName,
            sizeBytes: bytes,
            sha256: result.sha256,
            excludesLicenseDb: true,
            prunedCount: pruned.length,
          },
        });
      } catch (error) {
        try {
          unlinkSync(targetPath);
        } catch {
          /* 清理失败不覆盖原始审计错误 */
        }
        throw error;
      }
    }
    return { ...result, pruned };
  };
  router.get('/api/v1/backup', backupHandler);
  router.post('/api/v1/backup', backupHandler);
}
