/**
 * MRP-01 · 登录与首次初始化
 *
 * 路由：`/login`（未登录由 AuthGate 接管）；首次初始化 `/setup`
 * 所属版本：共用（个人版在登录前插入 AUTH-01 key 激活）
 * 契约对象：会话（/api/v1/auth/status、/login、/setup、/logout、/api/v1/session）
 * 依赖组件：kevinui-login（**登录页必须用它，不许手搓**）、frost-cloud、text-field、checkbox、button
 *
 * 关键交互：
 *  ① 空表单提交给字段级校验（aria-invalid）
 *  ② 首次初始化建管理员账号
 *  ③ 登录成功进 `/`
 *  ④ 个人版：未激活时先进 AUTH-01，激活成功才回到登录
 *  ⑤ 遗留项 19 的 6 类固定文案（由 KevinuiLogin 包装层 + LITERAL_REPLACE 处理）
 */
import { useState } from 'react';
import { Button } from '@mrp/ui';
import { Checkbox } from '@mrp/ui';
import { TextField } from '@mrp/ui';
import { KevinuiLogin, type KevinuiLoginValues } from '@mrp/ui';
import { PageHeader } from '@mrp/ui';
import { useResource, type ResourceState } from '@mrp/ui';
import type { AuthApi, AuthStatus, SessionInfo, VerifyResult } from '@mrp/api-client';
import { LOGIN_COPY, businessErrorMessage } from '@mrp/ui';

/**
 * 登录页底部状态视图（item 37）：把 `auth/status` 的加载中 / 已初始化 / 未初始化 /
 * 接口不可用 / 错误 五态收成一组可 SSR 测试的纯数据 + 纯组件，全部渲染在深色底栏内。
 */
export type MrpLoginStatusKind = 'loading' | 'ready' | 'setup-required' | 'unavailable' | 'error';

export interface MrpLoginStatusView {
  readonly kind: MrpLoginStatusKind;
  readonly message: string;
}

export type MrpLoginResourceState = Pick<ResourceState<AuthStatus>, 'loading' | 'unavailable' | 'error' | 'data'>;

export function deriveMrpLoginStatus(state: MrpLoginResourceState): MrpLoginStatusView {
  if (state.loading) {
    return { kind: 'loading', message: '正在确认本机初始化状态…' };
  }
  if (state.unavailable) {
    return {
      kind: 'unavailable',
      message: '本机服务尚未启动，无法确认初始化状态。首次使用请先创建管理员账号。',
    };
  }
  if (state.error) {
    const detail = businessErrorMessage(state.error, '请稍后重试；若持续失败请联系管理员。').replace(/[。.]$/, '');
    const next = /重试|联系管理员/.test(detail) ? '' : '；请稍后重试；若持续失败请联系管理员';
    return {
      kind: 'error',
      message: `无法确认初始化状态：${detail}${next}。`,
    };
  }
  // 非 loading / 非 unavailable / 非 error 但 data 为空：如实说明读不到状态，不伪装成已初始化
  if (state.data === null) {
    return {
      kind: 'unavailable',
      message: '未能读取初始化状态，无法确认本机是否已创建管理员账号。',
    };
  }
  if (!state.data.setupCompleted) {
    return {
      kind: 'setup-required',
      message: '尚未完成首次初始化，请先创建管理员账号。',
    };
  }
  return { kind: 'ready', message: '已完成首次初始化，请直接登录。' };
}

export interface MrpLoginStatusBarProps {
  readonly view: MrpLoginStatusView;
  readonly onGoSetup?: () => void;
  readonly submitError?: string | null;
}

/** 深色底栏：状态文案（role=status/aria-live）与 submitError（role=alert）均在深色容器内 */
export function MrpLoginStatusBar({ view, onGoSetup, submitError }: MrpLoginStatusBarProps) {
  return (
    <div className="mrp-login__status">
      {submitError ? (
        <p role="alert" className="mrp-login__submit-error" data-mrp-login-error>
          {submitError}
        </p>
      ) : null}
      <div className="mrp-login__status-row" role="status" aria-live="polite">
        <span className="mrp-login__status-dot" aria-hidden="true" />
        <p className="mrp-login__status-text" data-mrp-login-status={view.kind}>
          {view.message}
        </p>
        {onGoSetup ? (
          <button type="button" className="mrp-login__setup-button" onClick={onGoSetup}>
            前往初始化
          </button>
        ) : null}
      </div>
    </div>
  );
}

export interface MRP01LoginProps {
  readonly authApi: AuthApi;
  /** 个人版：未激活时先进 AUTH-01 */
  readonly verify?: VerifyResult | null;
  readonly edition?: 'personal' | 'enterprise';
  readonly onAuthenticated?: (session: SessionInfo) => void;
  readonly onRequireActivation?: () => void;
  readonly onGoSetup?: () => void;
}

export function MRP01Login({
  authApi,
  verify,
  edition = 'personal',
  onAuthenticated,
  onRequireActivation,
  onGoSetup,
}: MRP01LoginProps) {
  const status = useResource<AuthStatus>(() => authApi.status(), [authApi]);
  const [submitError, setSubmitError] = useState<string | null>(null);

  async function handleLogin(values: KevinuiLoginValues) {
    setSubmitError(null);
    try {
      const session = await authApi.login({
        account: values.account,
        password: values.password,
        remember: values.remember,
      });
      // ④ 个人版：未激活时先进 AUTH-01，激活成功才回到登录
      if (edition === 'personal' && verify && verify.status === 'not-activated') {
        onRequireActivation?.();
        return;
      }
      onAuthenticated?.(session);
    } catch (error) {
      setSubmitError(businessErrorMessage(error, '登录失败，请检查账号和密码后重试。'));
      // item 37：submitError 由深色底栏统一呈现；仍须 reject，否则 vendor 会把 onLogin 的 resolve
      // 误当成成功并显示「身份验证通过，正在进入工作台。」。vendor 以 `errors.form &&` 控制面板内
      // 错误条，空消息不会渲染第二条重复错误（vendor 冻结只读，故用空消息抑制其重复呈现）。
      throw new Error('');
    }
  }

  const statusView = deriveMrpLoginStatus(status);

  return (
    <div className="auth-login">
      {/* 登录页必须用 kevinui-login，不许手搓；深色全屏布局由 .auth-login 覆盖层提供 */}
      <KevinuiLogin
        onLogin={handleLogin}
        onForgotPassword={() => {
          /* 忘记密码：本地账号体系，提示联系系统管理员（文案由包装层口径控制） */
        }}
      />
      <MrpLoginStatusBar view={statusView} onGoSetup={onGoSetup} submitError={submitError} />
    </div>
  );
}

/* ───────────── 首次初始化（/setup） ───────────── */

export interface MRP01SetupProps {
  readonly authApi: AuthApi;
  readonly onCompleted?: (session: SessionInfo) => void;
  readonly onBackToLogin?: () => void;
}

export function MRP01Setup({ authApi, onCompleted, onBackToLogin }: MRP01SetupProps) {
  const [account, setAccount] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [errors, setErrors] = useState<{ account?: string; password?: string; displayName?: string; form?: string }>({});
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    // ① 空表单提交给字段级校验（aria-invalid）
    const next: typeof errors = {};
    if (!account.trim()) next.account = '请输入账号';
    if (!password) next.password = '请输入密码';
    else if (password.length < LOGIN_COPY.passwordMinLength) {
      next.password = `密码至少需要 ${LOGIN_COPY.passwordMinLength} 个字符`;
    }
    if (!displayName.trim()) next.displayName = '请输入显示名称';
    if (Object.keys(next).length > 0) {
      setErrors(next);
      return;
    }
    setErrors({});
    setSubmitting(true);
    try {
      const session = await authApi.setup({ account: account.trim(), password, displayName: displayName.trim() });
      onCompleted?.(session);
    } catch (error) {
      setErrors({ form: businessErrorMessage(error, '初始化失败，请稍后重试。') });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="mrp-page">
      <PageHeader title="首次初始化" subtitle="创建本机的管理员账号。账号数据保存在本机。" />
      <form onSubmit={handleSubmit} noValidate style={{ display: 'grid', gap: 10, maxWidth: 420 }}>
        <TextField
          label={LOGIN_COPY.accountLabel}
          placeholder={LOGIN_COPY.accountPlaceholder}
          value={account}
          onChange={(event) => setAccount(event.target.value)}
          aria-invalid={errors.account ? true : undefined}
          error={errors.account}
          autoComplete="username"
        />
        <TextField
          label="显示名称"
          placeholder="例如：张工"
          value={displayName}
          onChange={(event) => setDisplayName(event.target.value)}
          aria-invalid={errors.displayName ? true : undefined}
          error={errors.displayName}
        />
        <TextField
          label={LOGIN_COPY.passwordLabel}
          type="password"
          placeholder={LOGIN_COPY.passwordPlaceholder}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          aria-invalid={errors.password ? true : undefined}
          error={errors.password}
          autoComplete="new-password"
        />
        <Checkbox
          label="我已知晓本机为单用户部署，账号与数据保存在本机"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        {errors.form ? (
          <p role="alert" className="mrp-page__subtitle">
            {errors.form}
          </p>
        ) : null}
        <div style={{ display: 'flex', gap: 10 }}>
          <Button type="submit" variant="primary" loading={submitting} disabled={!agreed}>
            创建管理员账号
          </Button>
          {onBackToLogin ? (
            <Button type="button" variant="ghost" onClick={onBackToLogin}>
              返回登录
            </Button>
          ) : null}
        </div>
      </form>
    </div>
  );
}
