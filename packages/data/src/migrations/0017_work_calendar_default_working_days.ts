/**
 * 0017 —— `work_calendar` 补组织级周工作模式 `default_working_days`（docs/25 · 第 2 项 / item 9）。
 *
 * ## 为什么必须新增这一支迁移（只增，不改 0001–0016）
 *
 * PRD 5.3.4 要求「默认工作日按周一至周日逐日配置」；领域值对象
 * `packages/core/src/domain/masterdata/workCalendar.ts` 已有 `defaultWorkingDays`（7 布尔、
 * 缺省周一至周五、校验 LENGTH / NO_WORKING_DAY），倒排也已支持逐日模式，但 `work_calendar`
 * 表只有 `calendar_id / organization_id / calendar_code / calendar_name / is_sample`（0002），
 * 没有持久列 → 仓储 / 接口 / 屏一律回落常量周一至周五（docs/89 §13-3、docs/90 §未尽 7）。
 *
 * 因此只追加本迁移：给 `work_calendar` 补 `default_working_days` 一列。
 * **不增表、不删列、不改既有列；不改 0001–0016 任何文件**（改旧迁移文件会改校验和，
 * 已落库的库启动即报迁移校验和不一致）。
 *
 * ## 存储表示（两方言兼容、可渲染默认值、存量行自动回填）
 *
 * 采用**长度为 7 的 `'0'/'1'` 字符串**：下标 0=周一 … 6=周日，`'1'` 表示工作日、`'0'` 表示非工作日。
 * - 默认值固定 `'1111100'`（周一至周五为工作日，与改造前内核兜底 `DEFAULT_WORKING_DAYS` 完全一致）；
 * - SQLite：`TEXT NOT NULL DEFAULT '1111100'`；SQL Server：`nvarchar(7) NOT NULL DEFAULT '1111100'`；
 * - `ALTER TABLE … ADD COLUMN … NOT NULL DEFAULT` 让**存量日历行自动回填**为周一至周五，
 *   不改变任何既有运算结果；新插入且未带该列的旧代码（如示例播种）同样拿到默认值；
 * - 不用 JSON 文本：省去两版方言语义差异（SQLite JSON1 / SQL Server ISJSON），
 *   且定长 7+字符集 `{0,1}` 更适合直接校验与逐位断言。
 *
 * 域侧编解码唯一一份在 `@mrp/core` 的 `encodeWorkingDays` / `decodeWorkingDays`；
 * 数据层仓储映射对旧数据 / 缺省 / 非法值一律回落周一至周五（不抛错、不改变既有运算结果）。
 *
 * ## 方言形状（与 0008 / 0014 的补列通道同口径）
 *
 * - SQLite：`ALTER TABLE "work_calendar" ADD COLUMN "default_working_days" TEXT NOT NULL DEFAULT '1111100'`
 * - mssql：`ALTER TABLE "work_calendar" ADD "default_working_days" nvarchar(7) NOT NULL DEFAULT '1111100'`
 *
 * 幂等由执行器按版本号跳过保证；不做「列已存在则跳过」的运行期判断
 * （两版方言的 `ADD COLUMN` 都不支持 `IF NOT EXISTS`；手工补过的库显式失败而非静默漂移，同 0008/0014 口径）。
 */
import { quoteIdent, quoteLiteral } from '../dialect/types';
import type { Dialect } from '../dialect/types';
import type { MigrationDefinition } from './types';

/** 新列名：组织级周工作模式（7 日逐日） */
export const WORK_CALENDAR_DEFAULT_WORKING_DAYS_COLUMN = 'default_working_days';

/**
 * 默认工作日存储字面量：`'1111100'` = 周一至周五上班、周六周日休息。
 * 与 `@mrp/core` 的 `DEFAULT_WORKING_DAYS` 一一对应（迁移测试钉住二者不漂移）。
 */
export const DEFAULT_WORKING_DAYS_STORAGE = '1111100';

/** 按方言渲染补列语句 */
export function workCalendarDefaultWorkingDaysStatements(dialect: Dialect): readonly string[] {
  const isMssql = dialect.name === 'mssql';
  const table = quoteIdent('work_calendar');
  const column = quoteIdent(WORK_CALENDAR_DEFAULT_WORKING_DAYS_COLUMN);
  const defaultValue = quoteLiteral(DEFAULT_WORKING_DAYS_STORAGE);
  return [
    isMssql
      ? `ALTER TABLE ${table} ADD ${column} nvarchar(7) NOT NULL DEFAULT ${defaultValue}`
      : `ALTER TABLE ${table} ADD COLUMN ${column} TEXT NOT NULL DEFAULT ${defaultValue}`,
  ];
}

export const migration0017: MigrationDefinition = {
  version: 17,
  name: 'work_calendar_default_working_days',
  target: 'business',
  statements: (dialect) => workCalendarDefaultWorkingDaysStatements(dialect),
};
