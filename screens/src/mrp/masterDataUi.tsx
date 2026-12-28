/**
 * 主数据维护面 9 屏共享的**无 hook**展示件（Dialog 外壳 / 停用确认 / 行内操作 / 权限说明）。
 * 只消费 `@mrp/ui` 既有组件与 `--aui-*` 令牌（错误色统一 `var(--aui-danger)`，零新增 hex）。
 */
import type { ReactNode } from 'react';
import type { ApiError } from '@mrp/api-client';
import { AlertDialog, Button, Dialog, permissionLabel } from '@mrp/ui';
import { CreateFormError } from './createForms';

export interface RowAction {
  readonly key: string;
  readonly label: string;
  readonly onClick: () => void;
  readonly variant?: 'primary' | 'secondary' | 'ghost' | 'destructive';
}

export function RowActions({ actions }: { readonly actions: readonly RowAction[] }) {
  return (
    <div className="mrp-row-actions" style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
      {actions.map((action) => (
        <Button
          key={action.key}
          size="sm"
          variant={action.variant ?? 'ghost'}
          onClick={action.onClick}
        >
          {action.label}
        </Button>
      ))}
    </div>
  );
}

/** 无权限 / 许可只读：不渲染写入口 + 单条简洁说明（权限键映射为业务名，不裸出 raw key） */
export function PermissionHint({
  permission,
  readOnly = false,
}: {
  readonly permission: string;
  readonly readOnly?: boolean;
}) {
  if (readOnly) {
    return (
      <span className="mrp-readonly-hint" data-permission={permission} data-read-only="true">
        许可已到期或处于只读状态，当前只能查看；续期或重新激活许可后即可继续操作。
      </span>
    );
  }
  return (
    <span className="mrp-readonly-hint" data-permission={permission}>
      当前账号没有{permissionLabel(permission)}权限；请联系管理员为你的角色开通，写入口不显示。
    </span>
  );
}

/** 黄条提醒（只消费 `--aui-*` 令牌；如 Q3 存量 0 天提前期） */
export function WarningStrip({ children }: { readonly children: ReactNode }) {
  return (
    <div
      role="status"
      style={{
        // 批14（doc 107 · 审计 A4）：去左彩条（KevinUI 无边框警示形态）——soft 底 + 徽标位保留
        background: 'var(--aui-warning-soft)',
        color: 'var(--aui-ink)',
        padding: '8px 10px',
        borderRadius: 'var(--aui-radius-sm)',
        fontSize: 12,
        lineHeight: 1.6,
      }}
    >
      {children}
    </div>
  );
}

/** 字段级错误红字（非输入组件承载的检查项用；统一 `var(--aui-danger)`） */
export function FieldError({ message }: { readonly message?: string }) {
  if (!message) return null;
  return (
    <span role="alert" style={{ color: 'var(--aui-danger)', fontSize: 12 }}>
      {message}
    </span>
  );
}

export interface FormDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly description?: ReactNode;
  readonly submitLabel: string;
  readonly submitting: boolean;
  readonly error: ApiError | null;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
  readonly children: ReactNode;
}

/** 新增 / 编辑表单弹窗：错误统一经 `CreateFormError` → `LicenseErrorState` 漏斗 */
export function FormDialog({
  open,
  title,
  description,
  submitLabel,
  submitting,
  error,
  onCancel,
  onSubmit,
  children,
}: FormDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !submitting) onCancel();
      }}
      title={title}
      description={description}
      size="lg"
      closeLabel="关闭"
      footer={
        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
          <Button variant="secondary" onClick={onCancel} disabled={submitting}>
            取消
          </Button>
          <Button variant="primary" loading={submitting} onClick={onSubmit}>
            {submitLabel}
          </Button>
        </div>
      }
    >
      <div className="mrp-dialog-form">
        <CreateFormError error={error} />
        {children}
      </div>
    </Dialog>
  );
}

export interface StopConfirmDialogProps {
  readonly open: boolean;
  readonly title: string;
  readonly description: ReactNode;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly danger?: boolean;
  readonly error: ApiError | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void | Promise<unknown>;
  readonly children?: ReactNode;
}

/** 停用确认弹窗（AlertDialog；失败保持打开并经 `CreateFormError` 呈现） */
export function StopConfirmDialog({
  open,
  title,
  description,
  confirmLabel = '确认停用',
  cancelLabel = '取消',
  danger,
  error,
  onCancel,
  onConfirm,
  children,
}: StopConfirmDialogProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      cancelLabel={cancelLabel}
      danger={danger}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <div className="mrp-dialog-form">
        <CreateFormError error={error} />
        {children}
      </div>
    </AlertDialog>
  );
}

/** 只读页跳转入口：有装配回调走 SPA 按钮，否则退化为普通链接（不伪造跳转） */
export function NavEntry({
  to,
  label,
  onNavigate,
}: {
  readonly to: string;
  readonly label: string;
  readonly onNavigate?: (to: string) => void;
}) {
  if (onNavigate) {
    return (
      <Button variant="secondary" onClick={() => onNavigate(to)}>
        {label}
      </Button>
    );
  }
  return (
    <a href={to} className="mrp-readonly-hint" style={{ color: 'var(--aui-info)' }}>
      {label}
    </a>
  );
}
