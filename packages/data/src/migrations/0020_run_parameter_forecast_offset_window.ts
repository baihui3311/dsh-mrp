/**
 * 0020 —— `run_parameter` 补**预测冲销窗口**两列（doc 33 · A-4 / 差距 G-1，2026-12-20 用户圈选 P0）。
 *
 * ## 为什么必须新增这一支迁移（只增，不改 0001–0019）
 *
 * PRD 7.1 的冲销限定「同物料**同周桶**」：订单交付日与预测周桶只差一周就冲不掉，
 * 直接产出**假缺料**，用户只能改数据迁就算法。行业口径：
 * Oracle `backward / forward consumption days` + Forecast Control[O5][O7]、
 * 金蝶「向前 / 向后 / 先向前再向后 / 先向后再向前」四策略[K1]、用友时栅区段[Y8]。
 * 本迁移把窗口落成两个非负天数参数（不做四策略开关，理由见下）。
 *
 * ## 为什么是两列、而不是「一个天数 + 一个策略枚举」
 *
 * 四策略里真正决定结果的是**每个方向允许多远**，顺序（先向前还是先向后）只在两个方向都非零时
 * 影响配对对象、不影响总量。做成两列可以：① 0/0 精确退回现行同周桶口径（等值要求）；
 * ② 单向窗口（Oracle 的主流用法）能直接表达；③ 不进枚举词表、不新增单据状态、0 新增功能位。
 * 顺序口径固定为「**同一订单先吃较早的预测桶**」，写进 PRD 7.1 与 `domain/demand/offset.ts` 注释。
 *
 * ## 默认值与向后兼容
 *
 * 两列都 `NOT NULL DEFAULT 0`；`0 / 0` = 完全维持现行同周桶冲销，运算输出与改造前逐值等值
 * （`forecastOffsetWindow.test.ts` 整轮运算逐值对比钉住）。存量参数行自动回填 0，不需要数据搬迁。
 *
 * 这两列**参与 `PV-` 参数版本变更判定**（`domain/plan/runParameters.ts` 的 `RUN_PARAMETER_FIELDS`），
 * 因此「改了冲销窗口却不自知」不可能发生：下一次保存会生成新参数版本并随快照落库（PRD 6.4）。
 *
 * ## 方言形状（与 0008 / 0014 / 0017 / 0019 的补列通道同口径）
 *
 * - SQLite：`ALTER TABLE "run_parameter" ADD COLUMN "<col>" INTEGER NOT NULL DEFAULT 0`
 * - mssql：`ALTER TABLE "run_parameter" ADD "<col>" int NOT NULL DEFAULT 0`
 */
import { quoteIdent } from '../dialect/types';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 向前（较早方向）允许冲销的天数 */
export const OFFSET_BACKWARD_DAYS_COLUMN = 'offset_backward_days';
/** 向后（较晚方向）允许冲销的天数 */
export const OFFSET_FORWARD_DAYS_COLUMN = 'offset_forward_days';
/** 冲销窗口列（补列顺序固定，迁移测试逐列断言） */
export const RUN_PARAMETER_OFFSET_COLUMNS: readonly string[] = [
  OFFSET_BACKWARD_DAYS_COLUMN,
  OFFSET_FORWARD_DAYS_COLUMN,
];

/** 存储默认值：0 = 维持现行同周桶口径 */
export const RUN_PARAMETER_OFFSET_STORAGE_DEFAULT = 0;

/** 按方言渲染补列语句 */
export function runParameterOffsetWindowStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  const table = quoteIdent('run_parameter');
  // 整数默认值直接写字面量 0（同 0014 / 0019，不走只处理字符串的 quoteLiteral）
  return RUN_PARAMETER_OFFSET_COLUMNS.map((name) => {
    const column = quoteIdent(name);
    return isMssql
      ? `ALTER TABLE ${table} ADD ${column} int NOT NULL DEFAULT ${RUN_PARAMETER_OFFSET_STORAGE_DEFAULT}`
      : `ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT ${RUN_PARAMETER_OFFSET_STORAGE_DEFAULT}`;
  });
}

export const migration0020: MigrationDefinition = {
  version: 20,
  name: 'run_parameter_forecast_offset_window',
  target: 'business',
  statements: (dialect) => runParameterOffsetWindowStatements(dialect),
};
