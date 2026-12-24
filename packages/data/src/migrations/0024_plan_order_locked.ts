/**
 * 0024 —— `plan_order` 补**建议锁定** `locked`（doc 41 · 第二波 A-5 / PRD 6.4、5.7.1）。
 *
 * ## 要补的缺口（报告 33 §2 G-8）
 *
 * 「每次重算都会改写建议」：计划员本周手工调过的量与日期，下周运算一跑就被冲掉，
 * 只能靠重放事后发现。四家（SAP firming 三档、Oracle `Overwrite=None/All/Outside PTF`、
 * 金蝶锁单、用友冻结日期不可插单）都在基础 MRP 里给了这个开关。
 *
 * ## 为什么是一个布尔而不是状态
 *
 * 用户裁决 C-1 / C-4：**不进 6.1 状态机、不新增单据状态**。锁定描述的是
 * 「这行建议要不要被重算改写」，与「这行走到哪一步」是两个正交维度——
 * 做成状态会让建议态/待审核态各多出一条锁定边，审批链立刻变成图 7 之外的东西。
 * 因此沿用 0008 / 0014 的既有形态：**一个 `NOT NULL DEFAULT 0` 的布尔标记列**。
 *
 * 完整三层时界（需求 / 计划 / 发放 + 重排控制）属滚动计划线「滚动节奏与冻结期」职责
 * （1.4 定时运算行 + 附录 C），本批只落最小锁定切片。
 *
 * ## 默认值与向后兼容
 *
 * `NOT NULL DEFAULT 0`：既有行与示例库行一律「未锁定」，运算行为与迁移前分毫不动；
 * 锁定只由计划员显式操作产生（`:lock` / `:unlock`），运算侧仅在**上一轮该物料已锁定**时
 * 把标记继承到新行。锁定人与时间不补列（本批按裁决只落一个布尔），走审计留痕（6.4）。
 *
 * 只增不改：不动 0001–0023 任何文件（改旧迁移会动校验和）。
 */
import { mssqlDialect } from '../dialect/mssql';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 新列名：建议锁定标记 */
export const PLAN_ORDER_LOCKED_COLUMN = 'locked';

/** 按方言渲染补列语句（布尔：SQLite INTEGER / SQL Server bit，默认 0 = 未锁定） */
export function planOrderLockedStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  return [
    isMssql
      ? 'ALTER TABLE plan_order ADD locked bit NOT NULL DEFAULT 0'
      : 'ALTER TABLE plan_order ADD COLUMN locked INTEGER NOT NULL DEFAULT 0',
  ];
}

export const migration0024: MigrationDefinition = {
  version: 24,
  name: 'plan_order_locked',
  target: 'business',
  statements: (dialect) => planOrderLockedStatements(dialect),
};

/** 供单测与企业版部署脚本引用：mssql 侧应执行的语句 */
export const PLAN_ORDER_LOCKED_MSSQL_STATEMENT: readonly string[] =
  planOrderLockedStatements(mssqlDialect);
