import type { MigrationDefinition } from './types';

/**
 * 批30 · A-03：计划订单**确认数量持久化**（交接单第 10 项）。
 *
 * 缺陷：审批确认量只留审计（`afterExtra.confirmedQty`），刷新 / 重启后丢失，
 * 投放默认仍取建议量 ⇒ 建议 100 / 确认 60 会投放出 100（超额投放）。
 * 本迁移给 `plan_order` 补 `confirmed_qty`（可空；NULL = 未走部分确认，语义同整条确认），
 * 确认量随计划版本持久化后，投放默认量与拆分校验上限统一取 `confirmed_qty ?? suggested_qty`。
 */
export const migration0029: MigrationDefinition = {
  version: 29,
  name: 'plan_confirmed_qty',
  target: 'business',
  statements: dialect => [dialect.name === 'mssql'
    ? 'ALTER TABLE plan_order ADD confirmed_qty DECIMAL(18,4) NULL'
    : 'ALTER TABLE plan_order ADD COLUMN confirmed_qty REAL'],
};
