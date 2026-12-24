/**
 * 账号菜单 —— 源自 S02 `src/components/AccountMenu.tsx`，**形态照搬、数据源重写**。
 *
 * ## 为什么要重写数据源（不是照抄）
 *
 * S02 的菜单吃它自己的会话栈：`getSessionUser()` / `currentRole()` / `clearSession()` /
 * `api.changePasswordWith()` / `logoutWith()`。BHMRP 的会话是 `GET /api/v1/session` 返回的
 * `SessionInfo`（`packages/api-client/src/mrp.ts:11-31`：`accountId` / `displayName` / `orgId` /
 * `roles` / `permissions` / `setupCompleted` / `locale` / `theme`），登出走
 * `apps/preview/src/routeActions.ts:47-53` 的 `logoutAndRedirect()`（**三步顺序有测试钉住**：
 * 先请服务端删会话行 → api-client 清本地令牌 → 跳登录页）。
 * → 本组件只**展示**与**发起**，登出动作由装配层经 `onLogout` 传入，不在壳里自己调 API。
 *
 * ## 菜单项的取舍（S02 三项 → MRP 两项）
 *
 * | S02 | MRP 处置 | 理由 |
 * |---|---|---|
 * | 账号信息 | ✅ 迁入 | 数据源换成 `SessionInfo`，展示账号 / 显示名 / 角色 / 组织 / 权限位数 / 语言 / 主题 |
 * | 退出登录 | ✅ 迁入 | 走 `onLogout`（装配层的 `logoutAndRedirect`），**不自算登出流程** |
 * | 修改密码 | ⏸ **缓做** | `AuthApi` 只有 `status/login/setup/logout/session` 五个方法（`endpoints.ts:173-179`），**无改密码端点**；补它要动 `packages/server`，属本批禁区（收口批次正在写）。登记进方案文档 §6 |
 *
 * ## 照搬的交互细节（S02 原样保留）
 *
 * ① **头像本体只开菜单，不一点就跳登录** —— S02 的 BUG-028：此前点头像直接触发退出，误退率极高。
 * ② 键盘可达：`↑`/`↓` 循环、`Home`/`End` 跳首尾、`Esc` 收起并把焦点还给触发器、`Tab` 收起。
 * ③ 点外收起（`mousedown` 监听 + `contains` 判定）。
 * ④ 打开时焦点移进菜单首项（否则键盘用户不知道菜单开了）。
 *
 * ## 会话未到达时的诚实处理
 *
 * `session === null`（未登录 / 服务不可达）→ 触发器渲染「未登录」且**不挂菜单**，
 * 不伪造一个账号身份、不显示 `role=undefined` 这类占位文案。
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button, Dialog, permissionLabel } from '@mrp/ui';
import type { ShellSessionView } from './sessionView';
import shell from './shell.module.css';
import styles from './AccountMenu.module.css';

export interface AccountMenuProps {
  /**
   * 会话；`null` = 未到达（渲染「未登录」且不开菜单）。
   *
   * B5（2026-12-16 · 缺口 ②）：类型从 MRP 的 `SessionInfo` 放宽成中立的 `ShellSessionView`
   * —— `SessionInfo` 结构上可赋值给它，故 MRP 现有调用点一行不改；非 MRP 线（滚动线 / KPT 若要用
   * 壳自带的账号位）也能**真值填入**自己会话里真实存在的字段，而不必编造 `orgId` / `roles`。
   * 取不到的字段一律显「—」（见 `AccountInfoDialog`），**不补默认值**。
   */
  readonly session: ShellSessionView | null;
  /** 退出登录（装配层的 `logoutAndRedirect`）；不传则菜单里不出现「退出登录」项 */
  readonly onLogout?: () => void;
  readonly className?: string;
}

const ROLE_LABEL: Readonly<Record<string, string>> = {
  admin: '管理员',
  approver: '审批人',
  planner: '计划员',
  readonly: '只读',
  'api-caller': '接口调用方',
  solo: '单人账号',
};

/** 头像字形：取显示名首字，没有显示名取账号首字，都没有用「·」。**不编造名字**。 */
function initialOf(session: ShellSessionView | null): string {
  const source = session?.displayName?.trim() || session?.accountId?.trim() || '';
  return source.charAt(0) || '·';
}

export function AccountMenu({ session, onLogout, className }: AccountMenuProps) {
  const [open, setOpen] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent): void => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, [open]);

  const closeAndFocusTrigger = (): void => {
    setOpen(false);
    wrapRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  };

  const onMenuKey = (event: KeyboardEvent<HTMLUListElement>): void => {
    const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    if (!buttons.length) return;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape') {
      event.preventDefault();
      closeAndFocusTrigger();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      buttons[(index + 1) % buttons.length]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[(index - 1 + buttons.length) % buttons.length]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      buttons[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      buttons[buttons.length - 1]?.focus();
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  const name = session?.displayName?.trim() || session?.accountId?.trim() || '';
  /*
   * B5（缺口 ②）：`roles` / `accountId` 在中立视图里是**可选**的 → 取不到就不拼文案。
   * 旧写法 `账号 ${session.accountId}` 在 `accountId` 缺失时会渲染出「账号 undefined」= 上屏假话；
   * 现在回落成空串（触发器只剩显示名，与 MRP 既有输出逐字相同 —— `SessionInfo` 两个字段都必有）。
   */
  const roles = session?.roles ?? [];
  const sub = !session
    ? ''
    : roles.length
      ? roles.map((role) => (session.accountId ? (ROLE_LABEL[role] ?? role) : role)).join('、')
      : session.accountId
        ? `账号 ${session.accountId}`
        : '';

  const trigger = (
    <Button
      variant="ghost"
      size="sm"
      className={`${styles.wrap} ${className ?? ''}`}
      aria-haspopup="menu"
      aria-expanded={open}
      aria-controls="mrp-account-menu"
      title="账号菜单"
      onClick={() => setOpen((value) => !value)}
      onKeyDown={(event) => {
        if (event.key === 'ArrowDown' && !open) {
          event.preventDefault();
          setOpen(true);
        }
      }}
    >
      <span className={shell.avatar}>{initialOf(session)}</span>
      <span className={shell.profileMain}>
        <b>{name || '未登录'}</b>
        {sub ? <em>{sub}</em> : null}
      </span>
    </Button>
  );

  /*
   * 会话未到达：**不挂菜单**（没有可展示的真实账号信息），但也不能留一个点了没反应的
   * 「· / 未登录」死按钮（item 27 · 走查缺陷：占位「·」不可点/误导）。
   * 这里渲染为明确的登录入口（真实 `<a href="/login">`，键盘可达、可中键新开），
   * 未登录用户点进登录页；登录态菜单行为一字不改。
   */
  if (!session) {
    return (
      <a
        className={`${styles.loginLink} ${className ?? ''}`}
        href="/login"
        title="前往登录"
        aria-label="未登录，前往登录"
        data-account-login="true"
      >
        <span className={shell.avatar}>·</span>
        <span className={shell.profileMain}>
          <b>未登录</b>
        </span>
      </a>
    );
  }

  const items: { key: string; label: string; run: () => void }[] = [
    { key: 'info', label: '账号信息', run: () => setInfoOpen(true) },
  ];
  if (onLogout) {
    items.push({ key: 'logout', label: '退出登录', run: onLogout });
  }

  return (
    <span className={styles.wrap} ref={wrapRef}>
      {trigger}
      {open ? (
        <ul
          id="mrp-account-menu"
          role="menu"
          aria-label="账号菜单"
          ref={menuRef}
          className={styles.menu}
          onKeyDown={onMenuKey}
        >
          {items.map((item) => (
            <li key={item.key} role="none">
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className={styles.item}
                onClick={() => {
                  setOpen(false);
                  item.run();
                }}
              >
                {item.label}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {infoOpen ? <AccountInfoDialog session={session} onClose={() => setInfoOpen(false)} /> : null}
    </span>
  );
}

/**
 * 账号信息弹窗：只展示会话里**真实有的**字段，取不到的一律「—」，不补默认值。
 *
 * B5（缺口 ②）：入参类型跟着放宽成 `ShellSessionView`，「不补默认值」这条口径因此**必须收紧两处**：
 *  - 主题：`session.theme === undefined` 时显「—」，**不再**因为「不是 dark 就是 light」而显「浅色」
 *    （旧写法对非 MRP 线会说假话：它根本没有主题态）；MRP 的 `SessionInfo.theme` 必有值 → 输出不变。
 *  - 角色 / 权限位：数组可选 → `?.length`，缺失显「—」/「无（按无权限处理…）」，与既有口径同义。
 */
function AccountInfoDialog({ session, onClose }: { readonly session: ShellSessionView; readonly onClose: () => void }) {
  const rows: { label: string; value: string; wide?: boolean }[] = [
    { label: '显示名', value: session.displayName?.trim() || '—' },
    { label: '账号', value: session.accountId || '—' },
    {
      label: '角色',
      value: session.roles?.length
        ? session.roles.map((role) => (session.accountId ? (ROLE_LABEL[role] ?? role) : role)).join('、')
        : '—',
    },
    { label: '当前组织', value: session.orgId ? '当前会话组织' : '—' },
    { label: '语言', value: session.locale || '—' },
    {
      label: '主题',
      value: session.theme === undefined ? '—' : session.theme === 'dark' ? '暗色' : '浅色',
    },
    {
      label: '权限',
      value: session.permissions?.length
        ? `${session.permissions.length} 项：${session.permissions.map((key) => permissionLabel(key)).join('、')}`
        : '无（当前账号没有可用操作权限）',
      wide: true,
    },
  ];
  return (
    <Dialog open title="账号信息" onOpenChange={(next) => { if (!next) onClose(); }}>
      <dl className={styles.infoGrid}>
        {rows.map((row) => (
          <div key={row.label} className={row.wide ? styles.infoWide : undefined}>
            <dt>{row.label}</dt>
            <dd>{row.value}</dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}