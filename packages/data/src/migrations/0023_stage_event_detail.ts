/**
 * 0023 —— `stage_event` 补**阶段明细** `detail`（doc 39 §7① 登记、doc 40 顺带①落地 / PRD 5.6.2）。
 *
 * ## 要补的是什么
 *
 * doc 39 把期间批量的子件贡献回灌改成不动点迭代后，留下的唯一盲点是：
 * **收敛过程看不见**。「本轮到底展开了几轮、第几轮定的量」只体现在计划行数量上，
 * `stage_event` 只有 `stage / result / error_code` 三列，排查深层 BOM 时
 * 无法区分「一次算完」与「回灌三轮才稳」——而这两者的结果可信度完全不同。
 *
 * ## 为什么是一列文本而不是新表 / 新阶段
 *
 * - 新增 `stage` 取值要动 0001 的枚举 CHECK 与 `RunStage` 联合类型，
 *   并会让既有阶段列表出现「多出来的一步」（界面与测试都按六阶段钉过）；
 * - 每轮量向量另起一张表属**观测性建表**，而本批只需要「一句话说清这轮跑了几步」；
 * - 因此取**可空文本列**：由运算在结束 `explode` 阶段时写一句人话留痕，
 *   历史行读回 `null`，界面按「未记录」展示，**不回填推断值**（与 0022 同一处置）。
 *
 * 只增不改：不动 0001–0022 任何文件（改旧迁移会动校验和）。
 */
import { quoteIdent } from '../dialect/types';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 新列名：阶段执行明细留痕（本轮为期间批量回灌的轮次与收敛结论） */
export const STAGE_EVENT_DETAIL_COLUMN = 'detail';

/** 按方言渲染补列语句（可空：历史阶段事件没有留痕，不伪造） */
export function stageEventDetailStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  const table = quoteIdent('stage_event');
  const column = quoteIdent(STAGE_EVENT_DETAIL_COLUMN);
  return [
    isMssql
      ? `ALTER TABLE ${table} ADD ${column} nvarchar(512) NULL`
      : `ALTER TABLE ${table} ADD COLUMN ${column} TEXT NULL`,
  ];
}

export const migration0023: MigrationDefinition = {
  version: 23,
  name: 'stage_event_detail',
  target: 'business',
  statements: (dialect) => stageEventDetailStatements(dialect),
};
