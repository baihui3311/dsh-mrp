/**
 * 批35 · 任务 1/2：首页摘要消费 hook（`GET /api/v1/home`）。
 *
 * 三态：`loading`（Skeleton）/ `ok`（四区块 data）/ `error`（区块级错误已在后端隔离，
 * 这里接住整页失败并给**重试入口**）；区块级 state（empty/error/ok）原样透传给渲染层
 * ——一区块 error 不拖其他区块（后端已隔离，前端只接住）。
 * 无 AI 模型位不影响本 hook（/home 不依赖 agent 仓储——批32 契约）。
 */
import { useCallback, useEffect, useState } from 'react';

const SESSION_STORAGE_KEY = 'mrp.session.token';

export type HomeBlockState = 'ok' | 'empty' | 'error';
export interface HomeSummary {
  runs: { state: HomeBlockState; total?: number; recent?: { runId: string; status: string; snapshotNo: string; parameterVersion: string; mode: string; algorithmVersion: string; startedAt: string } | null; message?: string };
  plans: { state: HomeBlockState; total?: number; pendingCount?: number; items?: { planId: string; materialCode: string; status: string; suggestedQty: number }[]; message?: string };
  exceptions: { state: HomeBlockState; total?: number; items?: { issueId: string; severity: string; issueCode: string }[]; message?: string };
  approvals: { state: HomeBlockState; scope?: string; note?: string };
}

export interface HomeSummaryResult {
  readonly status: 'loading' | 'ok' | 'error';
  readonly summary: HomeSummary | null;
  /** 重试入口（error 态渲染） */
  readonly retry: () => void;
}

export function useHomeSummary(): HomeSummaryResult {
  const [status, setStatus] = useState<'loading' | 'ok' | 'error'>('loading');
  const [summary, setSummary] = useState<HomeSummary | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setStatus('loading');
    const token = localStorage.getItem(SESSION_STORAGE_KEY) ?? '';
    void fetch('/api/v1/home', { headers: { 'x-session': token } })
      .then(async (res) => {
        if (!res.ok) throw new Error(`首页聚合 ${String(res.status)}`);
        return (await res.json()) as { blocks: HomeSummary };
      })
      .then((body) => {
        if (!alive) return;
        setSummary(body.blocks);
        setStatus('ok');
      })
      .catch(() => {
        if (!alive) return;
        setStatus('error');
      });
    return () => {
      alive = false;
    };
  }, [tick]);

  const retry = useCallback(() => setTick((t) => t + 1), []);
  return { status, summary, retry };
}
