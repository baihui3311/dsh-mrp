/**
 * 路由级错误边界 —— 源自 S02 `src/components/RouteErrorBoundary.tsx`（41 行，逐字复制后改造）。
 *
 * ## 为什么这是净增件
 *
 * BHMRP 全仓 grep `ErrorBoundary|componentDidCatch|errorElement` 在 `packages/`、`screens/`、`apps/`
 * **零命中** —— 此前任何一屏渲染抛错都会把整棵 React 树打白，用户只看到空白页，且**没有复位机制**。
 * 现状的「错误呈现」全是各屏自渲的数据态（`packages/ui/src/components/DataState.tsx` 的
 * `ResourceState<T>` 空态/加载/错误三态、`LicenseErrorState.tsx`），它们只覆盖**取数失败**，
 * 覆盖不了**渲染期抛错**。本件补的正是后者。
 *
 * ## item 27（评审建议 · 走查缺陷，2026-12-17）改造点
 *
 * ① 错误视图**不再暴露 `error.message` 与 `error.stack`**（此前会渲染原始报错文案 + 栈前 5 行）：
 *    内部堆栈/路径可能含实现细节，对用户既无用又是信息泄漏面。现在只渲染固定友好文案 + 可选错误编号
 *    （由 `routeErrorId()` 对 name/message 做不可逆散列派生，用于对照控制台日志，不暴露原文）；
 *    完整错误与组件栈仍只进控制台（`componentDidCatch` 的 `console.error`）。
 * ② 补「重试」与「返回工作台」两个动作：
 *    - 重试 = 清空边界错误态并重新渲染 children（`onRetry` 可选透传）；
 *    - 返回工作台 = 走装配层 `onNavigate(homePath)`（SPA），未传时退化为 `window.location.assign`；
 *      `homePath` 缺省 `/runs`（MRP 运算工作台），壳装配时会传 `identity.homePath`（如 KPT 的 `/keys`）。
 * ③ 样式令牌只用 BHMRP 既有的 `--aui-*` / `--fde-*`，不新增任何 hex。
 * ④ 保留 `data-testid="route-error"`（机检抓手，不改名以免与后续断言打架）。
 * ⑤ 保留 `resetKey` 语义与 `componentDidUpdate` 复位：**路由变化即复位**，
 *    否则一次崩溃会把后面所有页面一起锁死（S02 原件注释原话）。
 *
 * ## 已知边界（不假装它更全能）
 *
 * React 的错误边界**只捕获渲染期与生命周期抛错**，捕获不到：事件处理函数、异步回调
 * （`Promise` reject / `setTimeout`）、以及边界自身的错误。所以取数失败仍由各屏的
 * `useResource` / `DataState` 负责，本件不接管 —— 两套职责不合并，避免「有了边界就不管数据态」。
 *
 * S02 原件是冻结只读定稿，本文件是仓内副本，改动不回写 S02。
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import styles from './RouteErrorBoundary.module.css';

export interface RouteErrorBoundaryProps {
  readonly children: ReactNode;
  /** 路由变化即复位，否则一次崩溃会把后面的页面一起锁死。 */
  readonly resetKey: string;
  /** 「返回工作台」的落点；缺省 `/runs`（MRP 运算工作台） */
  readonly homePath?: string;
  /** SPA 导航入口；不传则退化为整页跳转（SSR / node 环境无 window 时安全跳过） */
  readonly onNavigate?: (to: string) => void;
  /** 点击「重试」时的可选回调（便于装配层上报或清缓存） */
  readonly onRetry?: () => void;
}

interface State {
  readonly error: Error | null;
}

/**
 * 由错误对象派生一个**不可逆**的错误编号（FNV-1a 32 位散列）。
 * 只用于让用户把界面上的编号与控制台日志对上；不把 message/stack 原文带到 DOM。
 */
export function routeErrorId(error: unknown): string {
  const name = error instanceof Error ? error.name : 'Error';
  const message = error instanceof Error ? error.message : String(error);
  const input = `${name}:${message}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `ERR-${(hash >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
}

export class RouteErrorBoundary extends Component<RouteErrorBoundaryProps, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[MRP 路由渲染失败]', error, info.componentStack);
  }

  override componentDidUpdate(prev: RouteErrorBoundaryProps): void {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  private retry = (): void => {
    this.props.onRetry?.();
    this.setState({ error: null });
  };

  private goHome = (): void => {
    const target = this.props.homePath ?? '/runs';
    if (this.props.onNavigate) {
      this.props.onNavigate(target);
      return;
    }
    if (typeof window !== 'undefined') window.location.assign(target);
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <section className={styles.panel} role="alert" data-testid="route-error">
        <h2>这一页没能渲染出来</h2>
        <p className={styles.reason}>页面遇到了意外错误，可以重试或返回工作台继续操作。</p>
        <p className={styles.errorId}>错误编号：{routeErrorId(error)}</p>
        <div className={styles.actions}>
          <button type="button" className={styles.action} onClick={this.retry}>
            重试
          </button>
          <button type="button" className={styles.action} onClick={this.goHome}>
            返回工作台
          </button>
        </div>
      </section>
    );
  }
}
