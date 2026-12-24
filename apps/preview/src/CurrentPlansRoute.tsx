/**
 * item 34：侧栏「计划结果」的 `/runs/current/plans` 解析路由。
 *
 * 只做一件事：读取当前会话组织的运算任务列表 → 选出最新已完成运算 → `replace` 重定向到
 * `/runs/<runId>/plans`（保留查询串）。没有已完成运算时展示诚实空态并引导去 `/runs`；
 * 加载中不闪烁重定向；接口错误如实显示；全程**不调用任何计划接口**、不编造 runId。
 */
import { createContext, useContext } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  Button,
  EmptyState,
  LicenseErrorState,
  PageHeader,
  Skeleton,
  useResource,
} from '@mrp/ui';
import type { RunTask, RunsApi } from '@mrp/api-client';
import { resolveCurrentPlans, type CurrentPlansResolution } from './currentPlans';

/**
 * 把 Shell 从会话派生的 `orgId` 传给路由子树（不改变既有 `<Routes key={orgId ?? 'org-unknown'}>`
 * 的装配形状；`orgId` 仍仅供查询串展示，服务端以会话组织为准）。
 */
export const PlansOrgIdContext = createContext<string>('');

export function usePlansOrgId(): string {
  return useContext(PlansOrgIdContext);
}

export type CurrentPlansStateResolution = Exclude<CurrentPlansResolution, { readonly kind: 'redirect' }>;

/**
 * 纯呈现层（无路由 hook）：便于在无 jsdom 的测试里直接 SSR / 取元素树断言
 * 加载、空态、接口不可用与错误四种诚实态。
 */
export function CurrentPlansStateView({
  resolution,
  onGoRuns,
  onRetry,
}: {
  readonly resolution: CurrentPlansStateResolution;
  readonly onGoRuns: () => void;
  readonly onRetry?: () => void;
}) {
  if (resolution.kind === 'loading') {
    return (
      <div className="mrp-page">
        <PageHeader title="计划结果" subtitle="正在解析当前运算…" />
        <div
          role="status"
          aria-busy="true"
          aria-live="polite"
          data-testid="current-plans-loading"
          style={{ display: 'grid', gap: 10 }}
        >
          <p className="mrp-page__subtitle" style={{ margin: 0 }}>
            正在读取当前组织的运算任务列表并解析「当前运算」；结果返回后才会跳转到真实计划结果。
          </p>
          <Skeleton height={28} />
          <Skeleton height={120} />
        </div>
      </div>
    );
  }

  if (resolution.kind === 'empty') {
    return (
      <div className="mrp-page">
        <PageHeader title="计划结果" subtitle="当前运算" />
        <EmptyState
          title="暂无已完成的运算"
          text="当前组织还没有已完成的运算，无法定位「当前运算」的计划结果。请先到运算工作台 / 运算任务完成一次运算，再回来查看计划结果。"
          action={
            <Button variant="primary" size="sm" onClick={onGoRuns}>
              前往运算工作台
            </Button>
          }
        />
      </div>
    );
  }

  if (resolution.kind === 'unavailable') {
    return (
      <div className="mrp-page">
        <PageHeader title="计划结果" subtitle="当前运算" />
        <EmptyState
          title="本机服务尚未启动或接口不可用"
          text="读取运算任务列表失败，暂时无法确认「当前运算」；请确认本机服务已启动后重试，或前往运算工作台。"
          action={
            <>
              {onRetry ? (
                <Button variant="primary" size="sm" onClick={onRetry}>
                  重试
                </Button>
              ) : null}
              <Button variant="secondary" size="sm" onClick={onGoRuns}>
                前往运算工作台
              </Button>
            </>
          }
        />
      </div>
    );
  }

  return (
    <div className="mrp-page">
      <PageHeader title="计划结果" subtitle="当前运算" />
      <div role="alert" style={{ display: 'grid', gap: 12, padding: '16px 0' }}>
        <strong>无法解析当前运算</strong>
        <p className="mrp-page__subtitle" style={{ margin: 0 }}>
          读取运算任务列表失败，暂时无法确认「当前运算」；请稍后重试。
        </p>
        <LicenseErrorState error={resolution.error} />
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {onRetry ? (
            <Button variant="primary" size="sm" onClick={onRetry}>
              重试
            </Button>
          ) : null}
          <Button variant="secondary" size="sm" onClick={onGoRuns}>
            前往运算工作台
          </Button>
        </div>
      </div>
    </div>
  );
}

/**
 * `/runs/current/plans` 的真实装配组件：
 * `runsApi.list` 返回前只渲染加载态；选到已完成运算才 `<Navigate replace>` 到真实 runId 深链。
 */
export function CurrentPlansRoute({ runsApi }: { readonly runsApi: RunsApi }) {
  const orgId = usePlansOrgId();
  const location = useLocation();
  const navigate = useNavigate();
  const runs = useResource<readonly RunTask[]>(() => runsApi.list(orgId), [orgId, runsApi]);
  const resolution = resolveCurrentPlans(
    {
      loading: runs.loading,
      unavailable: runs.unavailable,
      error: runs.error,
      runs: runs.data,
    },
    location.search,
  );

  if (resolution.kind === 'redirect') {
    return <Navigate to={resolution.to} replace />;
  }

  return (
    <CurrentPlansStateView
      resolution={resolution}
      onGoRuns={() => navigate('/runs')}
      onRetry={runs.reload}
    />
  );
}
