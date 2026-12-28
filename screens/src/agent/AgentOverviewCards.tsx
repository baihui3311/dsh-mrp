/**
 * 助手概览卡（批18 · doc 110 · 按 KevinUI 总览页 assistant-overview 形态重做）。
 *
 * | 卡（ui-ov-card--*） | 数据源（真实，不编造） | 取不到时的诚实说法 |
 * |---|---|---|
 * | Activity（跨 2 列） | `GET /api/v1/agent/sessions` 更新时间热力（`buildSessionActivity`） | 「正在读取会话记录 / 本机服务未启动」，**不画全 0 假热力** |
 * | Recent chats（跨 2 列） | 同上 `updatedAt` 倒序前 3 条（行式列表 + 右对齐灰时间戳） | 「还没有会话，输入一个计划问题开始吧」 |
 * | Usage | `GET /api/v1/runs` + issues：本月运算大数字 + 完成占比细进度条 | 「尚未完成运算」；问题数**未知 ≠ 0** |
 * | Approvals | **当前会话详情** approvals（跨会话总数无接口） | 诚实空态（不给 0，不编造） |
 * | Files made for you | **省略**——无真实文件数据源，不造数（映射表授权条款） | — |
 *
 * 形态逐字对齐 KevinUI 总览页（展示站 assistant-overview 内嵌 CSS 实测取证，doc 110）：
 * 4 列网格 gap 8px、卡片 padding 10px 12px / radius lg+2 / head 12px·500·16px、
 * heat 周列 7 天 aspect-ratio 1 色阶（color-mix 22/45/70/100%，蓝系 --aui-info）、
 * foot 11.5px tabular-nums。字体全部消费批17 令牌（--aui-fs-* 系列、--aui-lh-* 系列、--aui-weight-* 系列），零硬编码。
 * 视觉纪律沿用：热力亮度阶 + 数字双通道（不依赖颜色单独承载信息）。
 */
import type { AgentActivitySummary, AgentApprovalQueue, AgentMonthRunSummary, AgentRecentItem } from './agentModel';
import './agent.css';

export interface AgentOverviewCardsProps {
  readonly activity: AgentActivitySummary;
  readonly recent: readonly AgentRecentItem[];
  readonly recentState: 'loading' | 'unavailable' | 'ready';
  /** `null` = 当前没有会话上下文（入口页），卡片必须明说而不是显示 0 */
  readonly approvals: AgentApprovalQueue | null;
  readonly month: AgentMonthRunSummary;
  /** 当前会话 id（审批卡的「回去处理」落点；无会话时该按钮不渲染，不给哑链接） */
  readonly currentSessionId: string | null;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onNavigate: (to: string) => void;
  /** 批19（doc 111）：上下文状态条并入概览（账套 · 运算 · 问题数一行；S02 无独立状态条） */
  readonly contextLine?: string | null;
}

/** 亮度阶（0–5）：按当日占窗口峰值的比例分档，峰值为 0 时全 0 档（渲染层取 min(档,4) 对齐 KevinUI data-level 1–4 色阶） */
export function activityLevelOf(count: number, max: number): number {
  if (count <= 0 || max <= 0) return 0;
  const ratio = count / max;
  if (ratio > 0.8) return 5;
  if (ratio > 0.6) return 4;
  if (ratio > 0.4) return 3;
  if (ratio > 0.2) return 2;
  return 1;
}

const WEEK_DAYS = 7;

function chunkWeeks(days: readonly { date: string; count: number }[]): { date: string; count: number }[][] {
  const rows: { date: string; count: number }[][] = [];
  for (let i = 0; i < days.length; i += WEEK_DAYS) rows.push(days.slice(i, i + WEEK_DAYS));
  return rows;
}

export function AgentOverviewCards({
  activity,
  recent,
  recentState,
  approvals,
  month,
  currentSessionId,
  onOpenSession,
  contextLine = null,
}: AgentOverviewCardsProps) {
  const weeks = chunkWeeks(activity.days);

  return (
    <section className="ui-ov" data-testid="agent-overview-cards" aria-label="助手概览">
      {/* Activity（跨 2 列）：周列×7 天色阶热力 + 底部统计行（tabular-nums） */}
      <section className="ui-ov-card ui-ov-card--activity" aria-labelledby="ov-activity-head">
        <h2 className="ui-ov-head" id="ov-activity-head">活跃轨迹</h2>
        {activity.state !== 'ready' ? (
          <p className="ui-ov-small" role={activity.state === 'unavailable' ? 'status' : undefined}>
            {activity.state === 'loading' ? '正在读取会话记录…' : '暂时读不到会话记录。'}
          </p>
        ) : activity.total === 0 ? (
          <p className="ui-ov-small">暂无会话记录。</p>
        ) : (
          <>
            <div
              className="ui-ov-heat"
              role="img"
              aria-label={`近 ${String(activity.weeks)} 周共 ${String(activity.total)} 次会话，分布在 ${String(activity.activeDays)} 天`}
              style={{ '--ov-weeks': String(weeks.length) } as React.CSSProperties}
            >
              {weeks.map((week) => (
                <span className="ui-ov-heat__week" key={week[0]?.date ?? ''}>
                  {week.map((day) => (
                    <i
                      key={day.date}
                      data-level={String(Math.min(activityLevelOf(day.count, activity.max), 4))}
                      title={`${day.date} · ${String(day.count)} 次会话`}
                    />
                  ))}
                </span>
              ))}
            </div>
            <p className="ui-ov-foot">
              <span>
                共 <b>{String(activity.total)}</b> 次会话 · 活跃 <b>{String(activity.activeDays)}</b> 天
              </span>
              <span>单日峰值 {String(activity.max)}</span>
            </p>
          </>
        )}
      </section>

      {/* Recent chats（跨 2 列）：行式列表 + 右对齐灰时间戳（onNavigate 由面板宿主承载跳转语义） */}
      <section className="ui-ov-card ui-ov-card--recent" aria-labelledby="ov-recent-head">
        <h2 className="ui-ov-head" id="ov-recent-head">最近对话</h2>
        {recentState === 'loading' ? (
          <p className="ui-ov-small" role="status">正在读取会话记录…</p>
        ) : recentState === 'unavailable' ? (
          <p className="ui-ov-small">本机服务尚未启动，暂时读不到历史会话。</p>
        ) : recent.length === 0 ? (
          <p className="ui-ov-small">还没有会话，输入一个计划问题开始吧。</p>
        ) : (
          <div className="ui-ov-list">
            {recent.map((item) => (
              <button
                key={item.sessionId}
                type="button"
                className="ui-ov-row"
                onClick={() => onOpenSession(item.sessionId)}
              >
                <span className="ui-ov-row__title">{item.title}</span>
                <span className="ui-ov-row__meta">{item.at}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Usage：本月运算大数字 + 完成占比细进度条（细 bar 纯色，无斜纹——批14 纪律） */}
      <section className="ui-ov-card ui-ov-card--usage" aria-labelledby="ov-usage-head">
        <h2 className="ui-ov-head" id="ov-usage-head">本月运算</h2>
        {month.state !== 'ready' ? (
          <p className="ui-ov-small" role={month.state === 'unavailable' ? 'status' : undefined}>
            {month.state === 'loading' ? '正在读取运算记录…' : '暂时读不到运算记录。'}
          </p>
        ) : month.monthCount === 0 ? (
          <p className="ui-ov-small">本月还没有运算，待首次运算完成后这里会显示月度用量。</p>
        ) : (
          <>
            <div className="ui-ov-usage">
              <span className="ui-ov-usage__num">{String(month.monthCount)}</span>
              <span className="ui-ov-usage__total">{month.monthLabel}</span>
            </div>
            {contextLine ? (
              <p className="ui-ov-small ui-ov-context" data-testid="agent-context-bar">{contextLine}</p>
            ) : null}
            <p className="ui-ov-foot">
              <span>完成 {String(month.completed)}</span>
              <span>{month.failed > 0 ? `失败 ${String(month.failed)}` : month.running > 0 ? `进行中 ${String(month.running)}` : '本月'}</span>
            </p>
          </>
        )}
      </section>

      {/* Approvals：跨会话总数无接口 ⇒ 诚实空态（不编造；有会话上下文时给真实待审批数） */}
      <section className="ui-ov-card ui-ov-card--month" aria-labelledby="ov-approvals-head">
        <h2 className="ui-ov-head" id="ov-approvals-head">审批队列</h2>
        {approvals === null ? (
          <p className="ui-ov-small" data-testid="agent-approvals-empty">
            跨会话待审批总数暂无接口，本卡只看当前会话。
          </p>
        ) : (
          <>
            <div className="ui-ov-usage">
              <span className="ui-ov-usage__num">{String(approvals.pending)}</span>
              <span className="ui-ov-usage__total">待审批</span>
            </div>
            {approvals.progressText !== null && currentSessionId !== null ? (
              <p className="ui-ov-foot">
                <span>{approvals.progressText}</span>
                <button type="button" className="ui-ov-row__back" onClick={() => onOpenSession(currentSessionId)}>
                  回去处理
                </button>
              </p>
            ) : null}
          </>
        )}
      </section>
    </section>
  );
}
