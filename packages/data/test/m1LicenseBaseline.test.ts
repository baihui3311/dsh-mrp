/**
 * docs/90 · C-8（决策 5 已采纳）：客户端 `license` 表**存得下组件比对基线**。
 *
 * 验收 ⑥ 的落点。改造前客户端只有 `machine_fingerprint` 一列（`0005_init_license.ts:52`），
 * 门户 `activation_record` 六列俱全（`0007_init_portal.ts:226-231`）——
 * 于是 AUTH-03 换机页只能写「组件比对基线不可用」、`matched` 一律按 0（docs/83 的降级路径）。
 *
 * 本轮补迁移 **0012**（`license` 表 `machine_*` 六列）+ 数据层读写 + 门户响应下发。
 * 口径三条，本文件逐条钉死：
 *  ① **六列全空 = 基线不可得 → `null`**，绝不拿部分列拼一个看起来完整的基线，
 *     更绝不拿当前硬件冒充（docs/83 报出的「自比恒真」缺陷形态）；
 *  ② 显式 `null` = 清空；`record` 为 `null`（只写状态不动许可）= 保留既有值 —— 与 P0-1 同一口径；
 *  ③ **判定权在门户侧**：本层只负责如实存 / 如实转达，不做豁免判定（本文件不出现 `isReinstallExempt`）。
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LICENSE_MACHINE_BASELINE_COLUMNS,
  LICENSE_MACHINE_COMPARED_COLUMNS,
  LICENSE_MIGRATIONS,
  SqliteConnection,
  createLicenseRepositories,
  createLicenseStateReader,
  dialectOf,
  licenseMachineBaselineStatements,
  runMigrations,
} from '../src/index';
// 迁移定义本身不经 `src/index` 透出（与其他 11 个迁移同口径），按需直取
import { migration0012 } from '../src/migrations/0012_license_machine_baseline';
import type { LocalLicenseSnapshot, MachineComponents } from '@mrp/core';

function openLicense(): { conn: SqliteConnection; repos: ReturnType<typeof createLicenseRepositories> } {
  const conn = SqliteConnection.open(join(mkdtempSync(join(tmpdir(), 'm1-c8-')), 'license.db'));
  runMigrations(conn, LICENSE_MIGRATIONS, { target: 'license' });
  return { conn, repos: createLicenseRepositories(conn) };
}

/** 门户随激活 / 续期响应下发的基线（响应里的 `components`） */
const BASELINE: MachineComponents = {
  platform: 'darwin',
  arch: 'arm64',
  cpuModel: 'Apple M-series',
  cpuCores: 12,
  diskSerial: 'DISK-ORIGINAL',
  hostname: 'orig-host',
};

const LICENSE_ROW = 'SELECT * FROM license WHERE license_id = ?';

/** `record` 为 null = 「只写状态、不动许可」；否则按传入的分量补全一份合法快照 */
function snapshotWith(record: Partial<NonNullable<LocalLicenseSnapshot['record']>> | null): LocalLicenseSnapshot {
  return {
    record:
      record === null
        ? null
        : {
            status: 'active',
            renewIntervalDays: 7,
            graceDays: 14,
            lastSuccessHeartbeatAt: new Date('2026-12-14T00:00:00.000Z'),
            renewDueAt: new Date('2026-12-21T00:00:00.000Z'),
            graceEndsAt: new Date('2027-01-04T00:00:00.000Z'),
            lastServerTime: new Date('2026-12-14T00:00:00.000Z'),
            revokedAt: null,
            revokeReason: null,
            machineFingerprint: 'a'.repeat(32),
            ...record,
          },
    edition: 'personal',
    entitlements: [{ line: 'mrp', enabled: true, features: ['mcp'] }],
    limits: { orgLimit: 1, userLimit: 1, snapshotRetention: 12, instanceLimit: 1 },
    transferLimit: 3,
    transferUsed: 0,
    expiresAt: null,
  };
}

describe('docs/90 · C-8 ①：迁移 0012 给客户端 license 表补基线六列', () => {
  it('六列都在，且都可空（旧库行没有基线 → NULL，不得伪造成空串以外的值）', () => {
    const { conn } = openLicense();
    const columns = conn.all<{ name: string; notnull: number }>('PRAGMA table_info("license")');
    const notNull = new Map(columns.map((c) => [c.name, c.notnull]));
    for (const column of LICENSE_MACHINE_BASELINE_COLUMNS) {
      expect(notNull.has(column.name), `缺少列 ${column.name}`).toBe(true);
      expect(notNull.get(column.name), `${column.name} 必须可空`).toBe(0);
    }
    // 既有列不受影响（本轮只追加，不改 0005 的定义）
    expect(notNull.has('machine_fingerprint')).toBe(true);
  });

  it('参与 §1.4.4 比对的正好是 5 列（hostname 只留证）', () => {
    expect(LICENSE_MACHINE_COMPARED_COLUMNS).toEqual([
      'machine_platform',
      'machine_arch',
      'machine_cpu_model',
      'machine_cpu_cores',
      'machine_disk_serial',
    ]);
    expect(LICENSE_MACHINE_BASELINE_COLUMNS.filter((c) => !c.compared).map((c) => c.name)).toEqual([
      'machine_hostname',
    ]);
  });

  it('两种方言都拿得到 DDL：sqlite 用 ADD COLUMN，mssql 用 ADD … NULL', () => {
    const sqlite = licenseMachineBaselineStatements(dialectOf('sqlite'));
    const mssql = licenseMachineBaselineStatements(dialectOf('mssql'));
    expect(sqlite).toHaveLength(6);
    expect(mssql).toHaveLength(6);
    expect(sqlite[0]).toBe('ALTER TABLE license ADD COLUMN machine_platform TEXT NULL');
    expect(mssql[0]).toBe('ALTER TABLE license ADD machine_platform nvarchar(32) NULL');
    expect(mssql[3]).toBe('ALTER TABLE license ADD machine_cpu_cores int NULL');
  });

  it('迁移定义本身：version 12 / target license / 不重复建表 / 重跑不报错', () => {
    expect(migration0012.version).toBe(12);
    expect(migration0012.target).toBe('license');
    expect(migration0012.tables).toBeUndefined(); // docs/78 教训：声明式与 statements 不重复建表
    const { conn } = openLicense();
    expect(() => runMigrations(conn, LICENSE_MIGRATIONS, { target: 'license' })).not.toThrow();
    const applied = conn.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM schema_migrations WHERE version = 12',
    );
    expect(applied?.count).toBe(1);
  });
});

describe('docs/90 · C-8 ②：基线随快照落库、如实读回', () => {
  it('写入门户下发的 components → 读回六值原样（且 cpuCores 仍是数字）', async () => {
    const { conn, repos } = openLicense();
    const reader = createLicenseStateReader(repos, conn);

    await reader.write(snapshotWith({ machineComponents: BASELINE }));
    const read = await reader.read();

    expect(read.record?.machineComponents).toEqual(BASELINE);
    expect(typeof read.record?.machineComponents?.cpuCores).toBe('number');
    // 逐列真落到库里（不是只在内存里转一圈）
    const row = conn.get<Record<string, unknown>>(LICENSE_ROW, ['LIC-LOCAL']);
    expect(row?.machine_platform).toBe('darwin');
    expect(row?.machine_arch).toBe('arm64');
    expect(row?.machine_cpu_model).toBe('Apple M-series');
    expect(row?.machine_cpu_cores).toBe(12);
    expect(row?.machine_disk_serial).toBe('DISK-ORIGINAL');
    expect(row?.machine_hostname).toBe('orig-host');
  });

  it('门户没下发（record 不带该字段）→ 存 NULL，读回 null（基线不可得，不伪造）', async () => {
    const { conn, repos } = openLicense();
    const reader = createLicenseStateReader(repos, conn);

    await reader.write(snapshotWith({}));
    expect(conn.get<Record<string, unknown>>(LICENSE_ROW, ['LIC-LOCAL'])?.machine_platform).toBeNull();
    expect((await reader.read()).record?.machineComponents).toBeNull();
  });

  it('显式 machineComponents=null（换机后门户没再下发）→ 清空六列', async () => {
    const { conn, repos } = openLicense();
    const reader = createLicenseStateReader(repos, conn);

    await reader.write(snapshotWith({ machineComponents: BASELINE }));
    expect((await reader.read()).record?.machineComponents).toEqual(BASELINE);

    await reader.write(snapshotWith({ machineComponents: null }));
    const row = conn.get<Record<string, unknown>>(LICENSE_ROW, ['LIC-LOCAL']);
    expect(row?.machine_platform).toBeNull();
    expect(row?.machine_cpu_cores).toBeNull();
    expect(row?.machine_hostname).toBeNull();
    expect((await reader.read()).record?.machineComponents).toBeNull();
  });

  it('record 为 null（只写状态不动许可）→ 保留库里既有基线，不清空', async () => {
    const { conn, repos } = openLicense();
    const reader = createLicenseStateReader(repos, conn);

    await reader.write(snapshotWith({ machineComponents: BASELINE }));
    await reader.write(snapshotWith(null));
    expect((await reader.read()).record?.machineComponents).toEqual(BASELINE);
  });

  it('未激活（无任何行）→ record 为 null，不伪造已激活态', async () => {
    const { conn, repos } = openLicense();
    const reader = createLicenseStateReader(repos, conn);
    expect((await reader.read()).record).toBeNull();
  });
});

describe('docs/90 · C-8 ③：本层只存不判 —— 判定权在门户侧', () => {
  const READER_SRC = readFileSync(resolve(import.meta.dirname, '../src/licensing/stateReader.ts'), 'utf8');

  it('数据层源码不出现豁免判定（isReinstallExempt / REINSTALL_EXEMPT / decideApprovalMode 都不该在这里）', () => {
    expect(READER_SRC).not.toContain('isReinstallExempt');
    expect(READER_SRC).not.toContain('REINSTALL_EXEMPT');
    expect(READER_SRC).not.toContain('decideApprovalMode');
  });

  it('「六列全空 → null」的守卫在源码里钉死（不拿部分列拼基线）', () => {
    expect(READER_SRC).toContain('if (!present) return null;');
    // 且判定依据是**六列全空**，不是「随便某一列非空」
    expect(READER_SRC).toContain('row.machinePlatform !== null ||');
    expect(READER_SRC).toContain('row.machineHostname !== null;');
  });

  it('反向探针：把守卫改成「首列非空即返回」→ 源码判红', () => {
    const corrupted = READER_SRC.replace(
      'if (!present) return null;',
      'if (row.machinePlatform === null) return null;',
    );
    expect(corrupted).not.toBe(READER_SRC);
    // 损坏版丢掉「六列全空」这条口径：hostname 单列有值也会被当成基线
    expect(corrupted).not.toContain('if (!present) return null;');
  });
});