/**
 * 0022 —— `plan_order` 补**提前期依据** `scheduling_basis`（doc 38 §3 · 用户裁决③ / PRD 5.7.1）。
 *
 * ## 为什么落库存文而不是读时再算
 *
 * 「本行提前期依据 = 固定 X + 偏置 Y」要复现的是**本次运算当时**的推算过程：
 * 父件开工日来自父件需求日按其提前期与工作日历的倒排，而主数据（提前期、BOM 偏置、日历例外）
 * 事后会被改动。读时再算会把「当初为什么是这一天」改写成「现在算是哪一天」，
 * 与 6.4「参数随快照落库可追溯」、7.4 重放判定的立场相反。
 * 因此本列由 `runMrp` / `replayRun` 在算出 `latest_order_date` 的同一处写入，逐行留痕。
 *
 * ## 内容与向后兼容
 *
 * - 无行级偏置参与（BOM 偏置全为 0，即改造前的全部情形）：`固定 <N> 个工作日`；
 * - 有偏置参与：`固定 <N> 个工作日 + 父件 <物料> 开工日后偏置 <±d> 天 → 需求日 <YYYY-MM-DD>`，
 *   文案与 `domain/engine/bomOffset.ts` 产出的 `basis` 同源，不另写一份措辞；
 * - 列可空：0022 之前落库的历史计划行没有该字段，读回 `null`，
 *   界面按「未记录（历史运算）」展示，**不回填一句推断出来的依据**（那是伪造留痕）。
 *
 * 只增不改：不动 0001–0021 任何文件（改旧迁移会动校验和）。
 */
import { quoteIdent } from '../dialect/types';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 新列名：本行提前期与偏置的推算依据 */
export const PLAN_ORDER_SCHEDULING_BASIS_COLUMN = 'scheduling_basis';

/** 按方言渲染补列语句（可空：历史行不得被回填成推断值） */
export function planOrderSchedulingBasisStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  const table = quoteIdent('plan_order');
  const column = quoteIdent(PLAN_ORDER_SCHEDULING_BASIS_COLUMN);
  return [
    isMssql
      ? `ALTER TABLE ${table} ADD ${column} nvarchar(256) NULL`
      : `ALTER TABLE ${table} ADD COLUMN ${column} TEXT NULL`,
  ];
}

export const migration0022: MigrationDefinition = {
  version: 22,
  name: 'plan_order_scheduling_basis',
  target: 'business',
  statements: (dialect) => planOrderSchedulingBasisStatements(dialect),
};
