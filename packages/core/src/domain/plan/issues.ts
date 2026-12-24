/**
 * 问题清单领域逻辑 —— PRD 5.7.5（问题诊断）/ 10.3（缺版本不静默跳过）。
 *
 * **A-3 缺口**：改造前 `issue` 表已存在，但问题码、级别与「条件必填」规则
 * 散落在运算编排里写字符串字面量（`runMrp.ts` / `replayRun.ts` 各抄一份），
 * 五个问题码里只有三个真的会被触发，其余两个（冻结期、BOM 缺版本）没有归属。
 *
 * 本模块把 5.7.5 的表收成**唯一一份**实现：
 *
 * | 字段 | 类型 | 必填 | 规则 |
 * |---|---|---|---|
 * | 问题码 | 文本 | 系统 | 如缺少供应商、冻结期、已逾期、BOM 缺版本、循环引用 |
 * | 级别 | 枚举 | 系统 | 高 / 中 / 低 |
 * | 物料编码 | 文本 | 条件 | 与物料相关时必填 |
 * | 需求 | 数值 | 条件 | 与数量相关时必填 |
 * | 路径 | 文本 | 条件 | 指向来源单据或计划 |
 * | 消息 | 文本 | 是 | 面向业务人员的说明 |
 *
 * 问题码共七个（PRD 原词，一个都不改字）：缺少供应商 / 冻结期 / 已逾期 / BOM 缺版本 /
 * 循环引用，doc 39 加「期间批量未收敛」，doc 41 加「锁定建议与重算冲突」。
 * 除「期间批量未收敛」留在运行诊断（处置是重算运算）外，其余六个都由
 * `exceptionCodes.ts` 承接为 EX- 例外码（两线一套码，PRD 5.7.5 码表）。
 * 其中「冻结期」在 MRP 线**没有配置来源**（冻结期是滚动计划线的节奏概念，附录 C），
 * 故本模块只定义码与构造能力，运算编排不触发它 —— 见 `docs/90` 未尽事项。
 *
 * 本模块仍然**只管诊断行**：这里没有「忽略问题 / 标记已处理」一类的状态迁移能力，
 * 不要自创。计划员对某行的处置走 6.1 既有动作（PRD 5.7.6 例外工作台调的就是那批端点），
 * 处置结果不写回问题行本身——问题行是**该次运算的快照事实**，改了它就等于篡改历史。
 */
import { q4 } from '../../shared/decimal';
import { DomainError } from '../errors/codes';
import type { ValidationIssue } from '../masterdata/material';
import { formatBomCycle } from '../masterdata/bom';

/** PRD 5.7.5 问题码（原词） */
export const ISSUE_CODES = {
  noSupplier: '缺少供应商',
  freezePeriod: '冻结期',
  overdue: '已逾期',
  bomVersionMissing: 'BOM 缺版本',
  cycle: '循环引用',
  /**
   * 期间批量回灌未在迭代上限内收敛（doc 39）。
   * ⚠️ 它**不入例外码表**（doc 40 §2 口径②）：这是「本轮数量不可信」的运行诊断行，
   *    处置是重算运算任务，不是对某条计划行做处置动作。
   */
  periodLotUnconverged: '期间批量未收敛',
  /**
   * 锁定建议与重算冲突（doc 41 · A-5 / PRD 6.4）：该物料上一轮已锁定，本轮重算算出了
   * 不同的量或日期。**值不被覆盖**（锁定行仍按锁定值落库），本行只负责把差异交给人处置，
   * 是例外码 **EX-09** 的承接码（见 `exceptionCodes.ts` 的 `issueCodes`）。
   */
  lockedConflict: '锁定建议与重算冲突',
} as const;

export type IssueCode = (typeof ISSUE_CODES)[keyof typeof ISSUE_CODES];

/** 全部问题码（按 PRD 表里出现的顺序） */
export const ISSUE_CODE_LIST: readonly IssueCode[] = [
  ISSUE_CODES.noSupplier,
  ISSUE_CODES.freezePeriod,
  ISSUE_CODES.overdue,
  ISSUE_CODES.bomVersionMissing,
  ISSUE_CODES.cycle,
  ISSUE_CODES.periodLotUnconverged,
  ISSUE_CODES.lockedConflict,
];

/** 级别三值（PRD 原词：高 / 中 / 低） */
export const ISSUE_SEVERITIES = ['high', 'medium', 'low'] as const;
export type IssueSeverity = (typeof ISSUE_SEVERITIES)[number];

export const ISSUE_SEVERITY_LABELS: Readonly<Record<IssueSeverity, string>> = {
  high: '高',
  medium: '中',
  low: '低',
};

/** 级别排序权重：高 → 中 → 低（数值越小越严重，排序与汇总共用一份） */
export const ISSUE_SEVERITY_RANK: Readonly<Record<IssueSeverity, number>> = { high: 0, medium: 1, low: 2 };

/**
 * 与物料相关的问题码（5.7.5「物料编码：与物料相关时必填」）。
 * 五个码全部与物料相关，故都要求 `materialId` 非空。
 */
export function requiresMaterial(issue: { issueCode: string }): boolean {
  return (ISSUE_CODE_LIST as readonly string[]).includes(issue.issueCode);
}

/** 与数量相关的问题码（5.7.5「需求：与数量相关时必填」） */
export function requiresDemandQty(issue: { issueCode: string }): boolean {
  return issue.issueCode === ISSUE_CODES.noSupplier
    || issue.issueCode === ISSUE_CODES.overdue
    || issue.issueCode === ISSUE_CODES.bomVersionMissing;
}

/** 需要指向来源单据或计划的问题码（5.7.5「路径：指向来源单据或计划」） */
export function requiresPath(issue: { issueCode: string }): boolean {
  return issue.issueCode === ISSUE_CODES.cycle;
}

/** 问题行（与端口 `IssueRecord` 结构同形；领域层不反向依赖应用层端口） */
export interface Issue {
  readonly issueId: string;
  readonly runId: string;
  readonly issueCode: string;
  readonly severity: IssueSeverity;
  readonly materialId: string | null;
  readonly demandQty: number | null;
  readonly path: string | null;
  readonly message: string;
}

/** 构造问题行（唯一入口；消息由调用方给，本函数只负责装配与级别校验） */
export function makeIssue(input: {
  readonly issueId: string;
  readonly runId: string;
  readonly issueCode: IssueCode;
  readonly severity: IssueSeverity;
  readonly materialId: string | null;
  readonly demandQty?: number | null;
  readonly path?: string | null;
  readonly message: string;
}): Issue {
  return {
    issueId: input.issueId,
    runId: input.runId,
    issueCode: input.issueCode,
    severity: input.severity,
    materialId: input.materialId,
    demandQty: input.demandQty === undefined || input.demandQty === null ? null : q4(input.demandQty),
    path: input.path ?? null,
    message: input.message,
  };
}

/* ───────────── 六个问题码的构造器（前五条消息口径与改造前编排逐字一致） ───────────── */

/** 缺少供应商：采购件未维护默认供应商（高） */
export function noSupplierIssue(input: {
  readonly issueId: string;
  readonly runId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly suggestedQty: number;
}): Issue {
  return makeIssue({
    issueId: input.issueId,
    runId: input.runId,
    issueCode: ISSUE_CODES.noSupplier,
    severity: 'high',
    materialId: input.materialId,
    demandQty: input.suggestedQty,
    message: `物料 ${input.materialCode} 为采购件但未维护默认供应商。`,
  });
}

/** 已逾期：最晚下单日早于快照日（中） */
export function overdueIssue(input: {
  readonly issueId: string;
  readonly runId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly suggestedQty: number;
  readonly latestOrderDate: string;
  readonly snapshotDate: string;
}): Issue {
  return makeIssue({
    issueId: input.issueId,
    runId: input.runId,
    issueCode: ISSUE_CODES.overdue,
    severity: 'medium',
    materialId: input.materialId,
    demandQty: input.suggestedQty,
    message: `物料 ${input.materialCode} 的最晚下单日 ${input.latestOrderDate} 早于快照日 ${input.snapshotDate}。`,
  });
}

/**
 * BOM 缺版本：快照日无生效版本（或版本下无行），展开已终止（高）。
 * 10.3：「展开阶段遇到缺版本即终止并报出问题，不做静默跳过」——
 * 缺版本会让缺口漏报，故级别取「高」而不是「中」。
 */
export function bomVersionMissingIssue(input: {
  readonly issueId: string;
  readonly runId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly suggestedQty: number;
  readonly snapshotDate: string;
  readonly versionNo?: string | null;
}): Issue {
  const detail = input.versionNo ? `版本 ${input.versionNo} 下无 BOM 行` : '快照日无生效 BOM 版本';
  return makeIssue({
    issueId: input.issueId,
    runId: input.runId,
    issueCode: ISSUE_CODES.bomVersionMissing,
    severity: 'high',
    materialId: input.materialId,
    demandQty: input.suggestedQty,
    message: `物料 ${input.materialCode} ${detail}（${input.snapshotDate}），展开已终止，齐套缺口可能漏报。`,
  });
}

/** 循环引用：展开链路成环，已终止该链路（高） */
export function cycleIssue(input: {
  readonly issueId: string;
  readonly runId: string;
  readonly cycle: readonly string[];
}): Issue {
  const path = formatBomCycle(input.cycle);
  return makeIssue({
    issueId: input.issueId,
    runId: input.runId,
    issueCode: ISSUE_CODES.cycle,
    severity: 'high',
    materialId: input.cycle[0] ?? null,
    demandQty: null,
    path,
    message: `BOM 存在循环引用：${path}，已终止该链路展开。`,
  });
}

/**
 * 冻结期：MRP 线无冻结期配置来源（附录 C：滚动节奏与冻结期属滚动计划线），
 * 故只保留构造能力供企业版 / 滚动线组合订阅时使用，运算编排不触发。
 */
export function freezePeriodIssue(input: {
  readonly issueId: string;
  readonly runId: string;
  readonly materialId: string | null;
  readonly freezeUntil: string;
  readonly demandQty?: number | null;
  readonly message?: string;
}): Issue {
  return makeIssue({
    issueId: input.issueId,
    runId: input.runId,
    issueCode: ISSUE_CODES.freezePeriod,
    severity: 'medium',
    materialId: input.materialId,
    demandQty: input.demandQty ?? null,
    message: input.message ?? `需求落在冻结期内（至 ${input.freezeUntil}），不得变更。`,
  });
}

/* ───────────── 判定与展示能力 ───────────── */

/** 问题行取值校验（5.7.5 条件必填）；返回全部违规 */
export function validateIssue(issue: Issue): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const push = (field: string, code: string, message: string) => issues.push({ field, code, message });

  if (!(ISSUE_CODE_LIST as readonly string[]).includes(issue.issueCode)) {
    push('issueCode', 'ENUM', `问题码 ${issue.issueCode} 不在 5.7.5 的五个码之内。`);
  }
  if (!isMessagePresent(issue.message)) push('message', 'REQUIRED', '消息必填（面向业务人员的说明）。');
  if (!ISSUE_SEVERITIES.includes(issue.severity)) {
    push('severity', 'ENUM', `级别只能是 ${ISSUE_SEVERITIES.join(' / ')}（收到「${issue.severity}」）。`);
  }
  if (requiresMaterial(issue) && (issue.materialId === null || issue.materialId.trim() === '')) {
    push('materialId', 'CONDITIONAL_REQUIRED', `问题码 ${issue.issueCode} 与物料相关，物料编码必填。`);
  }
  if (requiresDemandQty(issue) && issue.demandQty === null) {
    push('demandQty', 'CONDITIONAL_REQUIRED', `问题码 ${issue.issueCode} 与数量相关，需求必填。`);
  }
  if (requiresPath(issue) && (issue.path === null || issue.path.trim() === '')) {
    push('path', 'CONDITIONAL_REQUIRED', `问题码 ${issue.issueCode} 必须指向来源单据或计划（路径必填）。`);
  }
  return issues;
}

function isMessagePresent(message: string): boolean {
  return typeof message === 'string' && message.trim() !== '';
}

/** 阻断级校验：不通过抛 `VALIDATION_FAILED` */
export function assertIssueValid(issue: Issue): void {
  const issues = validateIssue(issue);
  if (issues.length > 0) {
    throw new DomainError('VALIDATION_FAILED', issues[0]!.message, { issues });
  }
}

/** 级别排序：高 → 中 → 低，同级别按物料编码、再按问题码（稳定顺序，便于断言与展示） */
export function sortIssues(issues: readonly Issue[]): readonly Issue[] {
  return [...issues].sort((a, b) => {
    const bySeverity = ISSUE_SEVERITY_RANK[a.severity] - ISSUE_SEVERITY_RANK[b.severity];
    if (bySeverity !== 0) return bySeverity;
    const byMaterial = (a.materialId ?? '').localeCompare(b.materialId ?? '');
    if (byMaterial !== 0) return byMaterial;
    return a.issueCode.localeCompare(b.issueCode);
  });
}

/** 按问题码分组（5.7.5「按级别与物料展示问题码、消息与处理入口」的分组入口） */
export function groupIssuesByCode(issues: readonly Issue[]): ReadonlyMap<string, readonly Issue[]> {
  const grouped = new Map<string, Issue[]>();
  for (const issue of issues) {
    const list = grouped.get(issue.issueCode);
    if (list) list.push(issue);
    else grouped.set(issue.issueCode, [issue]);
  }
  return grouped;
}

/** 按级别计数（界面徽标与汇总用） */
export function countIssuesBySeverity(
  issues: readonly Issue[],
): Readonly<Record<IssueSeverity, number>> {
  const counts: Record<IssueSeverity, number> = { high: 0, medium: 0, low: 0 };
  for (const issue of issues) {
    if (ISSUE_SEVERITIES.includes(issue.severity)) counts[issue.severity] += 1;
  }
  return counts;
}

/** 是否存在高级别问题（运算结果页的醒目提示用） */
export function hasHighSeverityIssue(issues: readonly Issue[]): boolean {
  return issues.some((issue) => issue.severity === 'high');
}

/**
 * 期间批量未收敛（高）：回灌迭代撞到上限或检出量振荡（doc 39 / PRD 5.7.5）。
 *
 * 语义是「**本轮结果不可当作已收敛的值使用**」：最后一轮的量仍会落库并可核对，
 * 但问题行列出仍在变化的物料与轮次数——不静默截断、也不假装收敛。
 */
export function periodLotUnconvergedIssue(input: {
  readonly issueId: string;
  readonly runId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly passes: number;
  readonly unresolvedCount: number;
}): Issue {
  return makeIssue({
    issueId: input.issueId,
    runId: input.runId,
    issueCode: ISSUE_CODES.periodLotUnconverged,
    severity: 'high',
    materialId: input.materialId,
    message:
      `物料 ${input.materialCode} 所在结构在 ${String(input.passes)} 轮回灌后仍有 ${String(input.unresolvedCount)} 项建议量在变化，` +
      '期间批量未收敛；本轮结果仅供参考，请检查 BOM 结构与批量参数。',
  });
}

/**
 * 锁定建议与重算冲突（中）：上一轮该物料已锁定，本轮重算算出了不同的量或日期
 * （doc 41 · A-5 / PRD 6.4；例外码 EX-09 的承接码）。
 *
 * **语义要点**：这一行的存在不代表「数据坏了」，而是「人的决定与机器的结论不一致」——
 * 落库值仍是**锁定值**（重算不覆盖），本行把差异连同两侧数值一起交给人处置：
 * 要么解除锁定接受本轮结果，要么按本轮结果改主数据 / 需求后重算。
 * 级别取「中」：不阻断运算，但拖着装会把锁定变成事实上的数据失真。
 */
export function lockedConflictIssue(input: {
  readonly issueId: string;
  readonly runId: string;
  readonly materialId: string;
  readonly materialCode: string;
  readonly lockedPlanId: string;
  readonly basis: string;
}): Issue {
  return makeIssue({
    issueId: input.issueId,
    runId: input.runId,
    issueCode: ISSUE_CODES.lockedConflict,
    severity: 'medium',
    materialId: input.materialId,
    path: input.lockedPlanId,
    message:
      `物料 ${input.materialCode} 的建议已锁定（${input.lockedPlanId}），本轮重算结果与锁定值不一致：` +
      `${input.basis}。本轮按锁定值落库，需人工决定解除锁定接受新值，还是调整需求 / 主数据后重算。`,
  });
}
