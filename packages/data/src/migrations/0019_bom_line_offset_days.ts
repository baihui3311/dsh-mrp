/**
 * 0019 —— `bom_line` 补**行级偏置期** `offset_days`（doc 33 · A-1 / 差距 G-5，2026-12-20 用户圈选 P0）。
 *
 * ## 为什么必须新增这一支迁移（只增，不改 0001–0018）
 *
 * PRD 5.3.2 的 BOM 行此前只有「用量 / 损耗率 / 替代料」，**每层只有一个提前期**（`material` 上的
 * 采购 / 制造提前期）。行业四家全有行级偏置：金蝶「子项提前期偏置」[K6]、用友 API `offset`[Y10]、
 * Oracle Pre/Post-processing lead time[O5][O11]、SAP WEBAZ[S1]。缺它就只能「一改提前期污染主数据、
 * 且回头改掉历史运算口径」。本迁移把偏置期落到**行**上，提前期仍留在物料档案，两者职责不混。
 *
 * **不改 0001–0018 任何文件**（改旧迁移会改校验和，已落库的库启动即报不一致）。
 *
 * ## 语义与默认值（向后兼容是硬要求）
 *
 * - 单位：**日历天**（不是工作日）。理由：偏置表达的是「子件相对父件开工晚几天要」这种工艺/供货习惯，
 *   行业口径（用友 `offset`、金蝶偏置天数）都给自然日；**工作日换算已由倒排统一承担**，
 *   这里再按工作日计会让「提前期 + 偏置」两次跳假期的口径重叠、算例无法核对。
 * - 符号：**正值 = 子件需求日相对父件开工日向后推**（晚点要），**负值 = 提前要**。
 *   注意这与用友「母件开工日 − 偏置期 = 子件需求日」的符号**相反**，本批取「+ 偏置」并写进 PRD，
 *   两线一套符号（`domain/engine/bomOffset.ts` 是唯一实现）。
 * - `DEFAULT 0` = **不启用行级偏置推算**，内核沿用现行「子件需求日 = 自身独立需求最早交付日，
 *   无独立需求则取运算快照日」口径。这一点是「默认值与旧结果逐值等值」的实现前提：
 *   只要全表是 0，运算输出与改造前完全相同（`bomOffset.test.ts` 用整轮运算逐值对比钉住）。
 * - 校验范围 `-3650 … 3650` 天（≈±10 年，与展望期上界 520 周同量级的配置错误护栏，不是业务限制）。
 *
 * ## 方言形状（与 0008 / 0014 / 0017 的补列通道同口径）
 *
 * - SQLite：`ALTER TABLE "bom_line" ADD COLUMN "offset_days" INTEGER NOT NULL DEFAULT 0`
 * - mssql：`ALTER TABLE "bom_line" ADD "offset_days" int NOT NULL DEFAULT 0`
 *
 * `ADD COLUMN … NOT NULL DEFAULT` 让**存量 BOM 行自动回填 0**；幂等由执行器按版本号跳过保证，
 * 不做「列已存在则跳过」的运行期判断（两版方言都不支持 `IF NOT EXISTS`，手工补过的库显式失败）。
 */
import { quoteIdent } from '../dialect/types';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 新列名：BOM 行级偏置期（天） */
export const BOM_LINE_OFFSET_COLUMN = 'offset_days';

/** 存储默认值：0 = 不启用行级偏置（迁移测试钉住它与内核常量不漂移） */
export const BOM_LINE_OFFSET_STORAGE_DEFAULT = 0;

/** 按方言渲染补列语句 */
export function bomLineOffsetDaysStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  const table = quoteIdent('bom_line');
  const column = quoteIdent(BOM_LINE_OFFSET_COLUMN);
  // 整数默认值直接写字面量 0（与 0014 的 `voided` 同形，不走 quoteLiteral——它只处理字符串）
  return [
    isMssql
      ? `ALTER TABLE ${table} ADD ${column} int NOT NULL DEFAULT ${BOM_LINE_OFFSET_STORAGE_DEFAULT}`
      : `ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT ${BOM_LINE_OFFSET_STORAGE_DEFAULT}`,
  ];
}

export const migration0019: MigrationDefinition = {
  version: 19,
  name: 'bom_line_offset_days',
  target: 'business',
  statements: (dialect) => bomLineOffsetDaysStatements(dialect),
};
