/**
 * 0012 —— 客户端 `license` 表补**许可组件比对基线**（14 号清单 C-8；决策 5 已采纳）。
 *
 * 缺陷现状：客户端 `license` 表只有 `machine_fingerprint`（`0005_init_license.ts:52`），
 * **没有** platform / arch / cpu / disk / hostname 任何一列；而 key-portal 侧
 * `activation_record`（`0007_init_portal.ts:226-231`）六列俱全。
 * 后果（`05-鉴权方案设计.md` §1.4.4 换机豁免 `REINSTALL_EXEMPT`）：
 * 豁免只能在**门户侧**判定，客户端拿不到「激活时记录的组件清单」，
 * 于是既解释不了「为什么这次算重装不扣次数」，也只能在界面上写「组件比对基线不可用」
 * （`screens/src/auth/AUTH03Transfer.tsx` 改造前的 `matched = 0`）。
 *
 * 补列清单（与 `activation_record` 同名同型，前缀 `machine_` 以示「激活时记录的基线」）：
 *
 * | 列 | 逻辑类型 | 可空 | 参与比对（§1.4.4 / `TRANSFER_COMPONENT_KEYS`） |
 * |---|---|---|---|
 * | `machine_platform` | 文本(32) | 是 | ✅ |
 * | `machine_arch` | 文本(32) | 是 | ✅ |
 * | `machine_cpu_model` | 文本(256) | 是 | ✅ |
 * | `machine_cpu_cores` | 整数 | 是 | ✅ |
 * | `machine_disk_serial` | 文本(256) | 是 | ✅ |
 * | `machine_hostname` | 文本(256) | 是 | ❌ 仅留证（§1.2「用户可改」，不可靠） |
 *
 * 即「5 个硬件分量参与比对 + hostname 只留证」，与门户侧 `activation_record` 一一对应。
 *
 * **判定权仍在服务端**（决策 5）：本迁移只让客户端**存得下**基线，
 * 客户端不得自行判定豁免 —— 它只展示服务端给出的结论与证据（见 `docs/90` C-8 段）。
 *
 * 授权范围：**只追加本迁移文件**；不改 0001–0011，不改 `license` 的既有列。
 * 用 `statements` 通道按方言渲染（与 0008 / 0009 同口径），企业版（mssql）同样拿得到 DDL；
 * 幂等由执行器按版本号跳过保证。
 */
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 补入的基线列：逻辑定义（`compared` 标明是否参与 §1.4.4 的 5 分量比对） */
export const LICENSE_MACHINE_BASELINE_COLUMNS: readonly {
  readonly name: string;
  readonly sqliteType: string;
  readonly mssqlType: string;
  readonly compared: boolean;
  readonly comment: string;
}[] = [
  { name: 'machine_platform', sqliteType: 'TEXT', mssqlType: 'nvarchar(32)', compared: true, comment: '激活时记录的平台（基线，参与比对）' },
  { name: 'machine_arch', sqliteType: 'TEXT', mssqlType: 'nvarchar(32)', compared: true, comment: '激活时记录的指令集架构（基线，参与比对）' },
  { name: 'machine_cpu_model', sqliteType: 'TEXT', mssqlType: 'nvarchar(256)', compared: true, comment: '激活时记录的 CPU 型号（基线，参与比对）' },
  { name: 'machine_cpu_cores', sqliteType: 'INTEGER', mssqlType: 'int', compared: true, comment: '激活时记录的 CPU 核数（基线，参与比对）' },
  { name: 'machine_disk_serial', sqliteType: 'TEXT', mssqlType: 'nvarchar(256)', compared: true, comment: '激活时记录的磁盘序列号（基线，参与比对）' },
  { name: 'machine_hostname', sqliteType: 'TEXT', mssqlType: 'nvarchar(256)', compared: false, comment: '激活时记录的主机名（仅留证，§1.2 用户可改，不参与比对）' },
];

/** 参与比对的 5 列名（与 `@mrp/core` 的 `TRANSFER_COMPONENT_KEYS` 一一对应） */
export const LICENSE_MACHINE_COMPARED_COLUMNS: readonly string[] = LICENSE_MACHINE_BASELINE_COLUMNS.filter(
  (c) => c.compared,
).map((c) => c.name);

/** 按方言渲染补列语句（六列都可空，不带 DEFAULT —— 旧库行没有基线，**不得伪造成空串以外的值**） */
export function licenseMachineBaselineStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  return LICENSE_MACHINE_BASELINE_COLUMNS.map((c) => {
    const type = isMssql ? c.mssqlType : c.sqliteType;
    return isMssql
      ? `ALTER TABLE license ADD ${c.name} ${type} NULL`
      : `ALTER TABLE license ADD COLUMN ${c.name} ${type} NULL`;
  });
}

export const migration0012: MigrationDefinition = {
  version: 12,
  name: 'license_machine_baseline',
  target: 'license',
  statements: (dialect) => licenseMachineBaselineStatements(dialect),
};