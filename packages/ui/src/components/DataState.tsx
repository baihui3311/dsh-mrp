/**
 * 诚实数据态 —— `10` 章 M-15：本轮依赖的表要到工程骨架阶段才建，
 * 因此界面必须渲染**真实空态**，严禁用假数据冒充、严禁「演示数据」这类撒谎文案。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { EmptyState } from '../vendor/kevinui/empty-state';
import { Skeleton } from '../vendor/kevinui/skeleton';
import { ApiError, ApiUnavailableError } from '@mrp/api-client';
import { LicenseErrorState } from './LicenseErrorState';

export type ResourceState<T> = {
  data: T | null;
  loading: boolean;
  /** 接口不可达（服务端未起） */
  unavailable: boolean;
  /** 接口可达但返回错误 */
  error: ApiError | null;
  reload: () => void;
};

/**
 * 取数 hook。服务端未起时 `unavailable=true`，界面据此渲染真实空态。
 * 绝不在 hook 内回退到任何内置假数据。
 */
export function useResource<T>(fetcher: () => Promise<T>, deps: readonly unknown[] = []): ResourceState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [nonce, setNonce] = useState(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setUnavailable(false);
    setError(null);

    fetcher()
      .then((value) => {
        if (cancelled || !alive.current) return;
        setData(value);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (cancelled || !alive.current) return;
        if (err instanceof ApiUnavailableError) {
          setUnavailable(true);
        } else if (err instanceof ApiError) {
          setError(err);
        } else {
          setUnavailable(true);
        }
        setData(null);
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);

  return { data, loading, unavailable, error, reload };
}

export interface DataStateProps<T> {
  readonly state: ResourceState<T>;
  /** 判定「有数据」的谓词；返回 false 时渲染空态 */
  readonly hasData?: (data: T) => boolean;
  /** 空态标题，默认「暂无数据」 */
  readonly emptyTitle?: string;
  /** 空态说明：必须说明**为什么**没有数据 */
  readonly emptyText?: string;
  /** 接口不可用时的标题（缺省统一业务文案） */
  readonly unavailableTitle?: string;
  /** 接口不可用时的说明（缺省统一业务文案） */
  readonly unavailableText?: string;
  readonly children: (data: T) => ReactNode;
}

/**
 * 统一渲染：加载中 → 骨架 + 文案；接口不可达 → 诚实空态 + 下一步；无数据 → 真实空态；有数据 → children。
 */
export function DataState<T>({
  state,
  hasData,
  emptyTitle = '暂无数据',
  emptyText,
  unavailableTitle = '本机服务尚未启动',
  unavailableText = '接口暂时不可用，当前没有数据可显示；请确认本机服务已启动后重新进入本页。',
  children,
}: DataStateProps<T>) {
  if (state.loading) {
    return (
      <div style={{ display: 'grid', gap: 10 }} aria-busy="true" aria-live="polite">
        <p role="status" style={{ margin: 0 }}>
          正在加载数据…
        </p>
        <Skeleton height={28} />
        <Skeleton height={120} />
        <Skeleton height={120} />
      </div>
    );
  }

  if (state.unavailable) {
    return <EmptyState title={unavailableTitle} text={unavailableText} />;
  }

  if (state.error) {
    // 接口可达但被拒（许可四码 / 其它业务错误）→ **错误态**（role="alert"），不是空态。
    // 四码渲染结构化业务文案，其余错误走业务兜底；严禁把错误降级成「暂无数据」。
    return <LicenseErrorState error={state.error} />;
  }

  if (state.data === null || (hasData && !hasData(state.data))) {
    return <EmptyState title={emptyTitle} text={emptyText ?? '当前没有符合条件的记录。'} />;
  }

  return <>{children(state.data)}</>;
}
