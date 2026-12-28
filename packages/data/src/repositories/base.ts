/**
 * 仓储基类 —— 数据层唯一落库通道。
 *
 * - 领域层不认数据库；这里把行映射回 `@mrp/core` 的领域类型。
 * - 只追加表（快照类）**不提供** update / delete，只提供 `archive*`。
 * - **业务表的「删除」一律是停用（软删）**：`voidById()` / `disableByStatus()`
 *   （docs/92 · 第 4 项，用户裁决）。本文件不再提供物理删除通道 ——
 *   全仓唯一的 `DELETE FROM` 只剩 `archive()` 里那一处，且被 `withArchivePermit` 闸住。
 */
import { appendFileSync, mkdirSync, writeFileSync, renameSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SqliteConnection, SqlParam } from '../connection';
/*
 * 停用标记列名只有一份：迁移 0014 定义，这里直接用（docs/92 · 第 4 项）。
 * 直接指到迁移文件而不是 barrel，避免把整份 `registry` 拉进仓储模块的依赖图。
 */
import { VOID_COLUMN } from '../migrations/0014_void_columns_for_soft_disable';

export const q = (name: string): string => `"${name}"`;

export function toParam(value: unknown): SqlParam {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string') return value;
  return String(value);
}

export function toBool(value: unknown): boolean {
  return Number(value) === 1;
}

export function toNumber(value: unknown): number {
  return value === null || value === undefined ? 0 : Number(value);
}

export function toNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

export function toNullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export class BaseRepository {
  constructor(protected readonly connection: SqliteConnection) {}

  protected selectAll<T extends Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): T[] {
    return this.connection.all<T>(sql, params);
  }

  protected selectOne<T extends Record<string, unknown>>(
    sql: string,
    params: readonly SqlParam[] = [],
  ): T | undefined {
    return this.connection.get<T>(sql, params);
  }

  protected execute(sql: string, params: readonly SqlParam[] = []): void {
    this.connection.run(sql, params);
  }

  protected insertIgnore(table: string, row: Record<string, unknown>): void {
    const columns = Object.keys(row);
    this.execute(
      `INSERT OR IGNORE INTO ${q(table)} (${columns.map(q).join(', ')}) VALUES (${columns
        .map(() => '?')
        .join(', ')})`,
      columns.map((c) => toParam(row[c])),
    );
  }

  protected upsert(table: string, primaryKey: readonly string[], row: Record<string, unknown>): void {
    const columns = Object.keys(row);
    const updatable = columns.filter((c) => !primaryKey.includes(c));
    const tail =
      updatable.length > 0
        ? `DO UPDATE SET ${updatable.map((c) => `${q(c)} = excluded.${q(c)}`).join(', ')}`
        : 'DO NOTHING';
    this.execute(
      `INSERT INTO ${q(table)} (${columns.map(q).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})
       ON CONFLICT (${primaryKey.map(q).join(', ')}) ${tail}`,
      columns.map((c) => toParam(row[c])),
    );
  }

  /**
   * 按主键**停用（软删）** —— docs/92 · 第 4 项（用户裁决，`18` 号 §6④）：
   * M2 · A-15 落的 11 条物理 DELETE 端点收敛为停用 / 软删语义。
   *
   * ## 与旧 `removeById` 的差别只有落库动作，其余口径一字不改
   *
   * | | 旧（物理删） | 新（停用） |
   * |---|---|---|
   * | 语句 | `DELETE FROM <表> WHERE …` | `UPDATE <表> SET voided = 1 WHERE …` |
   * | 行还在不在 | 不在 | **在**（快照引用、批次追溯、冲销回指都不被抹掉） |
   * | 组织范围 | `scope` 写进 `WHERE` | **同旧**，一字不改 |
   * | 返回值 | 实际删除行数 | 实际停用行数（0 = 不存在 / 不属本组织 / **已停用**） |
   *
   * 「删除不拦截快照引用」这个验收缺口**随停用化自然消解**：行不再消失，也就没有指不到头的快照行。
   *
   * ## 为什么带 `voided = 0` 这个条件（而不是无条件置 1）
   *
   * 无条件置 1 的话，重复停用会一直返回 1，接入层就永远判不出「这条已经停用过了」。
   * 带上 `voided = 0` → 重复停用影响 0 行 → 接入层判 404，与旧口径「重复删除 404（不谎报成功）」一致。
   *
   * ## 只追加表（快照类）仍然不得调用本方法
   *
   * 与本文件头注释一致：快照走 `archive()`（先归档再删，留痕），`connection.withArchivePermit` 是它的闸。
   */
  protected voidById(
    table: string,
    idColumn: string,
    id: string,
    scope: readonly (readonly [string, SqlParam])[] = [],
  ): number {
    return this.updateScoped(
      table,
      [[VOID_COLUMN, 1]],
      idColumn,
      id,
      scope,
      { sql: `${q(VOID_COLUMN)} = ?`, params: [0] },
    );
  }

  /**
   * 按主键**停用（状态位落法）** —— 表内已有「语义就是停用」的状态列时用
   * （`material.status` → `'disabled'`，PRD 4.1；`supplier.status` → `'suspended'`）。
   * 这两张表**不补 `voided` 列**：能复用既有语义的不另造一套标记（见迁移 0014 文件头）。
   *
   * 已处于目标态的行影响 0 行 → 接入层判 404（与 `voidById` 同口径）。
   */
  protected disableByStatus(
    table: string,
    idColumn: string,
    id: string,
    statusColumn: string,
    target: string,
    scope: readonly (readonly [string, SqlParam])[] = [],
  ): number {
    return this.updateScoped(
      table,
      [[statusColumn, target]],
      idColumn,
      id,
      scope,
      { sql: `${q(statusColumn)} <> ?`, params: [target] },
    );
  }

  /**
   * `voidById` / `disableByStatus` 共用的落库动作：按主键 + 组织范围 + 「尚未停用」谓词做一条 UPDATE。
   *
   * ⚠️ 这是本类**唯一**的通用改写通道，只服务「停用」两件事 —— 不要拿它去做别的业务改写
   * （业务改写一律走 `upsert()` 带上完整行，避免半截更新）。
   */
  private updateScoped(
    table: string,
    assignments: readonly (readonly [string, SqlParam])[],
    idColumn: string,
    id: string,
    scope: readonly (readonly [string, SqlParam])[],
    notYetDisabled: { readonly sql: string; readonly params: readonly SqlParam[] },
  ): number {
    const where = [idColumn, ...scope.map(([c]) => c)].map((c) => `${q(c)} = ?`);
    where.push(notYetDisabled.sql);
    const set = assignments.map(([c]) => `${q(c)} = ?`).join(', ');
    /*
      ⚠️ 占位符顺序 = **SET 的值在前，WHERE 的值在后**（SQL 文本就是这个顺序）。
      这里漏过一回：只收了 WHERE 的值，`SET "status" = ?` 拿到的竟是主键值，
      语句「成功」执行却一行都没改（`changes = 0`），接入层于是把停用判成 404 ——
      静默失效比报错更难查，所以把顺序写死在注释里。
    */
    const params = [
      ...assignments.map(([, v]) => v),
      id,
      ...scope.map(([, v]) => v),
      ...notYetDisabled.params,
    ] as SqlParam[];
    const result = this.connection.run(`UPDATE ${q(table)} SET ${set} WHERE ${where.join(' AND ')}`, params);
    return result.changes;
  }

  protected countOf(table: string, where = '1 = 1', params: readonly SqlParam[] = []): number {
    const row = this.selectOne<{ c: number }>(`SELECT COUNT(*) AS c FROM ${q(table)} WHERE ${where}`, params);
    return Number(row?.c ?? 0);
  }

  /**
   * 归档通道（PRD 09「快照不可修改」→ 只能归档，不能改写）。
   *
   * 两种形状（doc 81 · O9 必须修 #4）：
   * - `defer = false`（旧形状）：先落盘再删 —— 单次调用内「先归档后删除」。
   * - `defer = true`（幽灵块治理）：**数据先在内存留存**，在归档许可下删除后**不写盘**，
   *   把 NDJSON 段交回调用方，在删除事务提交前发布。
   */
  protected archive(
    table: string,
    where: string,
    params: readonly SqlParam[],
    archiveFile: string,
    defer = false,
  ): { archived: number; deleted: number; content?: string } {
    const rows = this.selectAll(`SELECT * FROM ${q(table)} WHERE ${where}`, params);
    if (rows.length === 0) return { archived: 0, deleted: 0 };

    const lines = rows.map((row) => JSON.stringify({ table, row })).join('\n');
    if (defer) {
      const deletedDeferred = this.connection.withArchivePermit(table, () => {
        const result = this.connection.run(`DELETE FROM ${q(table)} WHERE ${where}`, params);
        return result.changes;
      });
      return { archived: rows.length, deleted: deletedDeferred, content: `${lines}\n` };
    }

    mkdirSync(dirname(archiveFile), { recursive: true });
    appendFileSync(archiveFile, `${lines}\n`, 'utf8');

    const deleted = this.connection.withArchivePermit(table, () => {
      const result = this.connection.run(`DELETE FROM ${q(table)} WHERE ${where}`, params);
      return result.changes;
    });
    return { archived: rows.length, deleted };
  }

  // 每个快照一个文件。提交失败后的重试复用相同归档，禁止覆盖不同内容。
  protected flushArchiveFile(archiveFile: string, content: string): void {
    mkdirSync(dirname(archiveFile), { recursive: true });
    if (existsSync(archiveFile)) {
      if (readFileSync(archiveFile, 'utf8') === content) return;
      throw new Error('已有归档内容不一致');
    }
    const tmp = archiveFile + '.' + process.pid + '.tmp';
    try {
      writeFileSync(tmp, content, { flush: true });
      renameSync(tmp, archiveFile);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}
