/**
 * 「上一次已完成运算」的选法 —— 三处调用共用一份（doc 41；doc 40 的例外基准同规则）。
 *
 * 调用点：
 *  - `runMrp` / `replayRun`：取**上一轮锁定行**做「重算不覆盖」的保护基准（PRD 6.4 / A-5）；
 *  - `GET /api/v1/runs/{runId}/exceptions` 与视图导出：取**上一轮同物料计划行**判「提前 / 延后」
 *    （PRD 5.7.5 EX-03 / EX-04）。
 *
 * 三处要是各写各的，就会出现「原运算按 A 轮做保护、界面按 B 轮算延后」这种查不出来的分叉，
 * 所以收成一份。
 *
 * ## 规则
 *
 * 取满足三条的运算里 **(`startedAt` 最大、再按 `runId` 字典序倒排)** 的那一个：
 *  1. 不是本次运算本身；
 *  2. `stage === 'completed'`（进行中 / 失败的运算没有完整计划行，不能当基准）；
 *  3. `startedAt` 不晚于本次运算（查看历史运算时，基准只能是更早的那一轮，不能是更新的）。
 *
 * `RunTaskRepository.listByOrg` 的 SQL 是 `ORDER BY started_at DESC`（生产库权威顺序），
 * 但**只有一键**：`startedAt` 完全相同的两条 `completed` 运算（正是本文件下面 `<=` 点名的
 * 固定时钟测试与批处理补跑两种形状）在 SQLite 里的返回顺序不保证（实践按 rowid，属实现细节）。
 * 依赖入参顺序 = 基准可随库文件/运行翻转，而基准一翻，`collectLockedLines` 取到的锁定值与
 * `EX-03 / EX-04 / EX-09` 的行集合跟着翻；原运算与重放各挑一条就成「重放不复现」的假象。
 * 因此本函数**自己排两次序**（时间倒序 → `runId` 倒序决胜），不再赌列表顺序：
 * 同一批候选无论以什么顺序传进来，结果恒等（用例 `planLock.test.ts` 钉了打乱入参不变）。
 * 用 `<=`（而不是 `<`）是为了在同一时刻产生多次运算时仍能拿到基准，
 * 而不是把「时间相同」误判成「没有上一轮」——那种误判的表现是锁定悄悄失效；
 * 同时它保证**后落的运算不会污染基准**（查看历史运算时基准只能是更早或同刻的那一轮）。
 */
import type { RunRepo, RunTaskRecord } from '../../application/ports/repositories';

/** 选基准只用到这四个字段，收成窄类型方便假件与测试复用 */
export interface PriorRunCandidate {
  readonly runId: string;
  readonly stage: string;
  readonly startedAt: string;
  readonly snapshotDate: string;
}

/**
 * 纯函数版：给定候选列表（**须已按 `startedAt` 倒序**）与本次运算信息，返回基准运算。
 * 单独成函数是为了能被直接单测（不依赖仓储）。
 */
/** 倒序比较（空值当最小，避免 `undefined` 参与 `localeCompare`） */
function compareDesc(a: string, b: string): number {
  return String(b ?? '').localeCompare(String(a ?? ''));
}

/** 基准选取的确定性排序：先按开始时间倒序，同刻再按 `runId` 倒序决胜 */
export function sortRunCandidatesForBaseline<T extends PriorRunCandidate>(candidates: readonly T[]): T[] {
  return [...candidates].sort(
    (a, b) => compareDesc(a.startedAt ?? '', b.startedAt ?? '') || compareDesc(a.runId, b.runId),
  );
}

export function selectPriorRunFrom<T extends PriorRunCandidate>(
  candidates: readonly T[],
  current: { readonly runId: string; readonly startedAt: string },
): T | undefined {
  const pool = sortRunCandidatesForBaseline(candidates).filter(
    (item) =>
      item.runId !== current.runId &&
      item.stage === 'completed' &&
      (item.startedAt ?? '') <= (current.startedAt ?? ''),
  );
  return pool[0];
}

/**
 * 本组织**最近一轮已完成运算**（锁定基准的实际来源；`null` = 一轮都没有）。
 *
 * 与 `selectPriorRunFrom` 的区别：这里没有「本次运算」可比，取的是当前库状态，
 * 供 `setPlanOrderLock` 判断「你现在锁的这一轮，下一轮重算到底读不读得到」。
 */
export function selectLatestCompletedRunFrom<T extends PriorRunCandidate>(candidates: readonly T[]): T | undefined {
  return sortRunCandidatesForBaseline(candidates).find((item) => item.stage === 'completed');
}

/** 仓储版：从 `runRepo` 取本组织运算列表并按同一规则选基准（`null` = 没有可比的前一轮） */
export async function selectPriorRun(
  runRepo: RunRepo,
  orgId: string,
  current: Pick<RunTaskRecord, 'runId' | 'startedAt'>,
): Promise<RunTaskRecord | null> {
  const runs = await runRepo.listByOrg(orgId);
  // 排序在纯函数里做，仓储顺序（只按 started_at）不再参与判定
  return selectPriorRunFrom(runs, current) ?? null;
}
