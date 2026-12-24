/**
 * item 34：`/runs/current/plans` → `/runs/<runId>/plans` 的纯解析规则。
 *
 * 实盘依据（`packages/server/src/routes/index.ts` GET `/api/v1/runs` →
 * `packages/data/src/repositories/run.ts` `listByOrg`）：
 *  - 服务端按 `ORDER BY started_at DESC` 返回该会话组织下的运算任务列表；
 *  - `MRP03Runs.tsx` 直接按返回顺序展示，不在前端二次排序；
 *  - 因此「当前运算」= 该列表里**最新一次已完成运算**（`stage === 'completed'`）。
 *    这里按 `startedAt` 取最新（与 `started_at DESC` 同口径）；时间相同保留输入顺序
 *    （即服务端返回顺序），不引入服务端没有的第二套排序键（`endedAt` / `runId`）。
 *  - 运行中 / 排队 / 失败的任务一律跳过：即使它们比最近一次已完成运算更晚，
 *    「当前运算」仍是**最新已完成**那一次（其上一已完成），不拿未完成/失败的运算冒充。
 */
import type { ApiError, RunTask } from '@mrp/api-client';

export type CurrentPlansResolution =
  | { readonly kind: 'loading' }
  | { readonly kind: 'redirect'; readonly runId: string; readonly to: string }
  | { readonly kind: 'empty' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'error'; readonly error: ApiError };

export interface CurrentPlansRunsState {
  readonly loading: boolean;
  readonly unavailable?: boolean;
  readonly error?: ApiError | null;
  readonly runs?: readonly RunTask[] | null;
}

/** `startedAt` 的排序权重；缺失 / 非法按「最旧」处理（不伪造时间） */
function startedAtRank(run: RunTask): number {
  if (typeof run.startedAt !== 'string' || run.startedAt.trim() === '') return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(run.startedAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/**
 * 选出「最新一次已完成运算」：
 *  - 只认 `stage === 'completed'`；运行中 / 失败 / 排队 / 其它阶段一律忽略；
 *  - 以 `startedAt` 最新者胜出（与 GET `/api/v1/runs` 的 `started_at DESC` 一致）；
 *  - `startedAt` 相同或缺失时保留输入顺序（稳定、既定），不把 `endedAt` / `runId` 当排序键；
 *  - 没有任何已完成运算返回 `null`（不编造 runId）；
 *  - 不修改传入数组。
 */
export function selectLatestCompletedRun(runs: readonly RunTask[] | null | undefined): RunTask | null {
  if (runs === null || runs === undefined || runs.length === 0) return null;
  let best: RunTask | null = null;
  let bestRank = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    if (run.stage !== 'completed') continue;
    const rank = startedAtRank(run);
    // 严格更晚才替换：相等时保留先出现的那条（输入 = 服务端返回顺序）
    if (best === null || rank > bestRank) {
      best = run;
      bestRank = rank;
    }
  }
  return best;
}

/** 真实计划结果深链（仅拼路径，不碰 runId 内容） */
export function plansPathForRun(runId: string): string {
  return `/runs/${encodeURIComponent(runId)}/plans`;
}

/** 重定向目标：保留原始查询串（如 `?tab=grid`） */
export function plansRedirectTarget(runId: string, search = ''): string {
  const path = plansPathForRun(runId);
  if (!search) return path;
  return `${path}${search.startsWith('?') ? search : `?${search}`}`;
}

/**
 * 把 `runsApi.list` 的加载 / 不可用 / 错误 / 数据状态收敛成路由动作：
 *  - 加载中：`loading`（不提前重定向，避免列表未返回时闪烁）；
 *  - 接口不可用：`unavailable`（如实说明，不伪造空/完成态）；
 *  - 其它接口错误：`error`（携带真实 `ApiError`，401 仍由 api-client 的 X-01 钩子统一跳 `/login`）；
 *  - 无已完成运算：`empty`（诚实空态，不编造 runId、不调计划接口）；
 *  - 有已完成运算：`redirect` 到 `/runs/<runId>/plans` + 原查询串（replace 由调用方完成）。
 */
export function resolveCurrentPlans(
  state: CurrentPlansRunsState,
  search = '',
): CurrentPlansResolution {
  if (state.loading) return { kind: 'loading' };
  if (state.unavailable === true) return { kind: 'unavailable' };
  if (state.error !== null && state.error !== undefined) return { kind: 'error', error: state.error };
  // 防御：列表尚未返回（runs 为 null/undefined）时也按加载中处理，不误判成「无已完成运算」
  if (state.runs === null || state.runs === undefined) return { kind: 'loading' };
  const latest = selectLatestCompletedRun(state.runs);
  if (latest === null) return { kind: 'empty' };
  return {
    kind: 'redirect',
    runId: latest.runId,
    to: plansRedirectTarget(latest.runId, search),
  };
}
