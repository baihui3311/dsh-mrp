/**
 * 新会话入口视图（批22 · doc 114 · KevinUI 原装屏接线版）：
 * 渲染 **AssistantHomeScreen 中央区**（contentOnly，去内嵌 AppShell——壳沿用 MRP 统一壳，doc 68 裁决不变）
 * + below 挂 **AssistantOverviewScreen 真实数据卡**（ui-ov 网格）。批13/19/20 手写三件套全部退役。
 *
 * - quick prompts 由组件内置结构承载（接线映射我们 4 条快捷提问）；chip 点击＝**发送**（原装行为，
 *   发送走宿主真实链 onSendMessage → AgentWorkspace.sendQuestion → MRP 运算/助手服务）
 * - greeting：登录名来自现有会话状态（批16 口径），零新接口
 * - notice 红条与只读提示保留在原装屏之上（必要信息，批11 裁决）；批17 字体令牌与批14 纯度纪律不回退
 */
import { useState } from 'react';
import type { AgentAssistantNotice } from './agentModel';
import { AssistantHomeScreen } from '@mrp/ui';

export interface AgentEntryViewProps {
  /** 问候语用户名（批16 口径：现有会话状态 displayName；缺省 = 泛问候「你好」） */
  readonly userName?: string | null;
  /** 批22：hero 标题（Workspace 传「你好，{名}——今天想先弄清楚哪件事？」；缺省 = 原装英文时段问候） */
  readonly title?: import('react').ReactNode;
  readonly notice: AgentAssistantNotice | null;
  readonly canAsk: boolean;
  readonly onSend: (content: string, intent?: string) => void;
  readonly onRetryTools?: () => void;
  /** 批19/20：概览卡片网格（AssistantOverviewScreen 真实数据卡）挂载于原装屏 below 位 */
  readonly overview?: import('react').ReactNode | null;
  /** 批35 · 任务 1/2：首页摘要（/api/v1/home 四区块；三态直映射；宿主 useHomeSummary 注入） */
  readonly homeSummary?: {
    status: 'loading' | 'ok' | 'error';
    summary: {
      runs: { state: string; total?: number; recent?: { mode: string; algorithmVersion: string } | null; message?: string };
      plans: { state: string; pendingCount?: number };
      exceptions: { state: string; total?: number };
    } | null;
    retry: () => void;
  } | null;
}

export function AgentEntryView({
  userName = null,
  title,
  notice,
  canAsk,
  onSend,
  onRetryTools,
  overview = null,
  homeSummary = null,
}: AgentEntryViewProps) {
  const [sendError, setSendError] = useState<string | null>(null);
  return (
    /* 批22（doc 114）：KevinUI 原装屏接线——AssistantHomeScreen 中央区（contentOnly，去内嵌壳）
       + below 挂 AssistantOverviewScreen 真实数据卡；手写三件套全部退役（批13/19/20 形态作废）。
       notice 红条与只读提示保留在原装屏之上（必要信息，批11 裁决）。 */
    <>
      {notice ? (
        <div
          className={`mrp-agent-notice mrp-agent-notice--${notice.tone}`}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          data-testid="agent-assistant-notice"
        >
          <span>{notice.text}</span>
          {notice.retryable && onRetryTools ? (
            <button type="button" className="mrp-agent-link-btn" onClick={onRetryTools}>
              重试
            </button>
          ) : null}
        </div>
      ) : null}
      {sendError !== null ? (
        <p role="alert" data-testid="agent-entry-send-error">
          {sendError}
        </p>
      ) : null}
      {!canAsk ? (
        <p className="ui-ov-small" role="status">当前许可为只读，AI 助手写操作不可用。</p>
      ) : null}
      <AssistantHomeScreen
        contentOnly
        title={
          <>
            <span className="ui-ov-brand">BHMRP 计划助手</span>
            {title ?? '你好——今天想先弄清楚哪件事？'}
          </>
        }
        user={userName?.trim() ? { name: userName.trim() } : undefined}
        onNavigate={() => undefined}
        loading={false}
        below={overview}
        prompts={[[
          { label: '本周哪些料会影响交期？' },
          { label: '某个物料为什么缺料？' },
        ], [
          { label: '重新运算并告诉我变了什么' },
          { label: '导出缺料清单' },
        ]]}
        onSendMessage={(text) => {
          // 批33 · C-02：发送走宿主真实链；链上异常在此显式暴露（不吞错、不伪成功）
          if (!canAsk) return;
          try {
            onSend(text);
          } catch (error) {
            setSendError(error instanceof Error ? error.message : '发送失败，请稍后重试。');
          }
        }}
      />
        {homeSummary !== null ? (
          <div data-testid="home-summary-strip" style={{ margin: '12px 4px 0' }}>
            {homeSummary.status === 'loading' ? (
              <p style={{ margin: 0, color: 'var(--aui-text-muted)', fontSize: 'var(--aui-fs-sm)' }}>首页摘要加载中…</p>
            ) : homeSummary.status === 'error' ? (
              <p style={{ margin: 0, color: 'var(--aui-danger)' }}>
                首页摘要加载失败。
                <button type="button" data-testid="home-summary-retry" onClick={homeSummary.retry} style={{ marginLeft: 8 }}>
                  重试
                </button>
              </p>
            ) : (
              <p style={{ margin: 0, color: 'var(--aui-text-muted)', fontSize: 'var(--aui-fs-sm)' }}>
                {(() => {
                  const runs = homeSummary.summary?.runs;
                  const mode = runs?.state === 'ok' ? runs.recent?.mode : undefined;
                  const version = runs?.state === 'ok' ? runs.recent?.algorithmVersion : undefined;
                  const pending = homeSummary.summary?.plans?.state === 'ok' ? homeSummary.summary.plans.pendingCount : undefined;
                  const exceptions = homeSummary.summary?.exceptions?.state === 'ok' ? homeSummary.summary.exceptions.total : undefined;
                  const parts: string[] = [];
                  if (mode !== undefined && version !== undefined) parts.push(`口径：${mode} · ${version}`);
                  if (pending !== undefined) parts.push(`待处理计划 ${String(pending)} 条`);
                  if (exceptions !== undefined) parts.push(`例外 ${String(exceptions)} 条`);
                  return parts.length > 0 ? parts.join(' · ') : '首页摘要就绪。';
                })()}
              </p>
            )}
          </div>
        ) : null}
    </>
  );
}