/**
 * MRP-16 调用日志详情与保留期清理弹窗（无 hook 纯展示组件）。
 *
 * 红线：
 *  - `no-permission` 在抽屉顶部用 `role="alert"` 醒目展示缺失权限原因，返回条数标注「权限拦截，未执行查询」，
 *    严禁显示成「0 条结果」空数据；
 *  - `paramsJson` 等宽格式化块局部横向滚动，不撑破 390px 页面；
 *  - 清理弹窗用 `AlertDialog`（`danger`），保留天数默认 90、正整数校验，错误经 `CreateFormError` 漏斗。
 */
import type { ApiError } from '@mrp/api-client';
import { AlertDialog, Badge, TextField } from '@mrp/ui';
import { orgDateTime } from '@mrp/ui';
import { CreateFormError } from '../mrp/createForms';
import {
  formatMcpDuration,
  humanizeMcpMessage,
  mcpNoPermissionReason,
  mcpParamRows,
  mcpResultBadgeTone,
  mcpResultLabel,
  mcpToolLabel,
  type McpLogEntry,
  type McpResult,
  type McpToolInfo,
} from './mcpLogsModel';

export interface McpLogDetailBodyProps {
  readonly log: McpLogEntry;
  readonly tools?: readonly McpToolInfo[];
  readonly resultLabels?: Record<string, string>;
  readonly timeZone?: string | null;
}

export function McpLogDetailBody(props: McpLogDetailBodyProps) {
  const { log, tools, resultLabels, timeZone } = props;
  const toolLabel = mcpToolLabel(log.toolName, tools);
  const noPermission = log.result === 'no-permission';
  const failed = log.result === 'param-error' || log.result === 'exec-failed';
  const paramRows = mcpParamRows(log.paramsJson);

  return (
    <div className="mrp-mcp-detail">
      {noPermission ? (
        <div className="mrp-mcp-permission-alert" role="alert" data-result="no-permission">
          <div className="mrp-detail-badges">
            <Badge tone="danger">无权限调用被拒绝</Badge>
          </div>
          <strong>缺失权限原因：{mcpNoPermissionReason(log, tools)}</strong>
          <span className="mrp-readonly-hint">
            该次调用在权限校验阶段被拦截，未执行工具查询，返回条数 0 是权限拦截结果，不是空数据。
          </span>
        </div>
      ) : null}

      {failed ? (
        <div className="mrp-mcp-error-detail" role="alert" data-result={log.result}>
          <div className="mrp-detail-badges">
            <Badge tone={mcpResultBadgeTone(log.result)}>{log.resultLabel}</Badge>
          </div>
          <strong>错误详情：{humanizeMcpMessage(log.errorMessage, tools) || '未返回错误说明'}</strong>
        </div>
      ) : null}

      <section className="mrp-detail-section" aria-label="调用基本信息">
        <h4 className="mrp-detail-section__title">调用基本信息</h4>
        <dl className="mrp-detail-kv">
          <dt>调用时间</dt>
          <dd>{orgDateTime(log.occurredAt, timeZone)}</dd>
          <dt>工具</dt>
          <dd>{toolLabel}</dd>
          <dt>读写类型</dt>
          <dd>
            <Badge tone={log.toolKind === 'write' ? 'warning' : 'info'}>
              {log.toolKind === 'write' ? '写操作' : '只读查询'}
            </Badge>
          </dd>
          <dt>调用方</dt>
          <dd>{log.caller || '—'}</dd>
          <dt>操作人</dt>
          <dd>{log.operator || '—'}</dd>
          <dt>组织范围</dt>
          <dd>{log.organizationId ? '当前组织' : '—'}</dd>
          <dt>调用结果</dt>
          <dd>
            <Badge tone={mcpResultBadgeTone(log.result)}>
              {mcpResultLabel(log.result as McpResult, resultLabels) || log.resultLabel}
            </Badge>
          </dd>
          <dt>返回条数</dt>
          <dd data-row-count={log.rowCount}>
            {noPermission ? `${log.rowCount}（权限拦截，未执行查询）` : log.rowCount}
          </dd>
          <dt>耗时</dt>
          <dd>{formatMcpDuration(log.durationMs)}</dd>
        </dl>
      </section>

      <section className="mrp-detail-section" aria-label="调用参数">
        <h4 className="mrp-detail-section__title">调用参数</h4>
        {paramRows.length === 0 ? (
          <p className="mrp-readonly-hint">本次调用没有传入参数。</p>
        ) : (
          <dl className="mrp-detail-kv">
            {paramRows.map((row) => (
              <div key={row.key} style={{ display: 'contents' }}>
                <dt>{row.label}</dt>
                <dd>{row.value}</dd>
              </div>
            ))}
          </dl>
        )}
      </section>
    </div>
  );
}

export interface McpPurgeDialogProps {
  readonly open: boolean;
  readonly retentionDays: string;
  readonly retentionError: string | null;
  readonly busy: boolean;
  readonly error: ApiError | null;
  readonly onRetentionDaysChange: (value: string) => void;
  readonly onCancel: () => void;
  readonly onConfirm: () => Promise<void>;
}

export function McpPurgeDialog(props: McpPurgeDialogProps) {
  const {
    open,
    retentionDays,
    retentionError,
    busy,
    error,
    onRetentionDaysChange,
    onCancel,
    onConfirm,
  } = props;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel();
      }}
      title="清理过期 MCP 调用日志"
      description="按保留天数清理当前组织早于截止时间的过期日志（不是无条件清空），操作会写入审计日志。"
      confirmLabel="确认清理"
      cancelLabel="取消"
      danger
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <div className="mrp-dialog-form">
        <TextField
          type="number"
          min={1}
          step={1}
          label="保留天数（正整数，默认 90 天）"
          hint="仅清理早于「当前时间 − 保留天数」的日志，近期日志保留。"
          value={retentionDays}
          disabled={busy}
          error={retentionError}
          aria-invalid={retentionError ? true : undefined}
          onChange={(event) => onRetentionDaysChange(event.target.value)}
        />
        <CreateFormError error={error} />
      </div>
    </AlertDialog>
  );
}
