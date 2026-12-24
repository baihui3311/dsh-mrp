/**
 * 助手首屏「四卡」（doc 68 · Agent 页 S02 对齐批）——形状对齐 S02 助手首页的
 * 活跃轨迹 / 最近对话 / 进度 / 本月概览四张卡，**数据一律来自真实接口**（无 mock、无造数）：
 *
 * | 卡 | 数据源（真实） | 取不到时的诚实说法 |
 * |---|---|---|
 * | 活跃轨迹 | `GET /api/v1/agent/sessions` 的会话更新时间（`buildSessionActivity`） | 「正在读取会话记录 / 本机服务未启动」，**不画全 0 假热力** |
 * | 最近对话 | 同上的 `updatedAt` 倒序前 3 条 | 「还没有会话，输入一个计划问题开始吧」 |
 * | 审批队列进度 | **当前会话详情**的 approvals（`summarizeApprovalQueue`） | 入口页无会话 ⇒ 明写「跨会话待审批总数暂无接口，本卡只看当前会话」，不给 0 |
 * | 本月运算概览 | `GET /api/v1/runs` + `GET /api/v1/runs/{id}/issues` | 「尚未完成运算」；问题数**未知 ≠ 0** |
 *
 * 视觉纪律：只用 `--aui-*` 令牌；热力用 **亮度阶 + 直接数字**（`title` 与周汇总数字双通道），
 * 进度条用 **斜纹 pattern + 数字标注**，因此不依赖颜色单独承载信息（色觉不可区分时仍可读）。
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
}

/** 亮度阶（0–5）：按当日占窗口峰值的比例分档，峰值为 0 时全 0 档 */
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

function chunkDays(days: readonly { date: string; count: number }[]): { date: string; count: number }[][] {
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
  onNavigate,
}: AgentOverviewCardsProps) {
  const weeks = chunkDays(activity.days);
  const decided = approvals === null ? 0 : approvals.approved + approvals.rejected;
  const decidedRatio = approvals !== null && approvals.total > 0 ? Math.round((decided / approvals.total) * 100) : 0;

  return (
    <section className="mrp-agent-cards" aria-label="助手概览" data-testid="agent-overview-cards">
      {/* ① 活跃轨迹 */}
      <article className="mrp-agent-card" data-testid="agent-card-activity">
        <header className="mrp-agent-card-head">
          <b>活跃轨迹</b>
          <span className="mrp-agent-card-scope">{activity.scopeNote}</span>
        </header>
        {activity.state !== 'ready' ? (
          <p className="mrp-agent-card-empty" role={activity.state === 'unavailable' ? 'status' : undefined}>
            {activity.state === 'loading' ? '正在读取会话记录…' : '暂时读不到会话记录，无法给出活跃轨迹。'}
          </p>
        ) : activity.total === 0 ? (
          <p className="mrp-agent-card-empty">
            近 {String(activity.weeks)} 周没有会话记录。热力会在你发起对话后出现，这里不预先画格子。
          </p>
        ) : (
          <>
            <div className="mrp-agent-heat" role="img" aria-label={`近 ${String(activity.weeks)} 周共 ${String(activity.total)} 次会话，分布在 ${String(activity.activeDays)} 天`}>
              {weeks.map((week) => (
                <span className="mrp-agent-heat-col" key={week[0]?.date ?? ''}>
                  {week.map((day) => (
                    <i
                      key={day.date}
                      className="mrp-agent-heat-cell"
                      data-level={String(activityLevelOf(day.count, activity.max))}
                      title={`${day.date} · ${String(day.count)} 次会话`}
                    />
                  ))}
                </span>
              ))}
            </div>
            <p className="mrp-agent-card-foot">
              共 <b>{String(activity.total)}</b> 次会话 · 活跃 <b>{String(activity.activeDays)}</b> 天 · 单日峰值{' '}
              <b>{String(activity.max)}</b>
            </p>
          </>
        )}
      </article>

      {/* ② 最近对话 */}
      <article className="mrp-agent-card" data-testid="agent-card-recent">
        <header className="mrp-agent-card-head">
          <b>最近对话</b>
          <span className="mrp-agent-card-scope">按更新时间</span>
        </header>
        {recentState === 'loading' ? (
          <p className="mrp-agent-card-empty" role="status">
            正在读取会话记录…
          </p>
        ) : recentState === 'unavailable' ? (
          <p className="mrp-agent-card-empty">本机服务尚未启动，暂时读不到历史会话。</p>
        ) : recent.length === 0 ? (
          <p className="mrp-agent-card-empty">还没有会话，输入一个计划问题开始吧。</p>
        ) : (
          <ul className="mrp-agent-recent">
            {recent.map((item) => (
              <li key={item.sessionId}>
                <button type="button" className="mrp-agent-recent-btn" onClick={() => onOpenSession(item.sessionId)}>
                  <span className="mrp-agent-recent-title">{item.title}</span>
                  <span className="mrp-agent-recent-at">{item.at}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </article>

      {/* ③ 审批队列进度 */}
      <article className="mrp-agent-card" data-testid="agent-card-approvals">
        <header className="mrp-agent-card-head">
          <b>审批队列</b>
          <span className="mrp-agent-card-scope">当前会话</span>
        </header>
        {approvals === null ? (
          <p className="mrp-agent-card-empty" data-testid="agent-approvals-empty">
            本卡只看**当前会话**的写操作审批；跨会话待审批总数暂无接口，因此入口页不给数字。
          </p>
        ) : approvals.total === 0 ? (
          <p className="mrp-agent-card-empty" data-testid="agent-approvals-empty">
            本会话没有请求过写操作审批。只读问题不会进队列。
          </p>
        ) : (
          <>
            <p className="mrp-agent-approval-headline">
              待审批 <b>{String(approvals.pending)}</b> 项 · 已通过 <b>{String(approvals.approved)}</b> · 已拒绝{' '}
              <b>{String(approvals.rejected)}</b>
            </p>
            <div
              className="mrp-agent-progress"
              role="img"
              aria-label={`已处置 ${String(decided)} 项，共 ${String(approvals.total)} 项（${String(decidedRatio)}%）`}
            >
              <span className="mrp-agent-progress-fill" style={{ width: `${String(decidedRatio)}%` }} />
            </div>
            <p className="mrp-agent-card-foot">
              {approvals.progressText ?? '—'} ·{' '}
              {approvals.pending > 0 && currentSessionId !== null ? (
                <button type="button" className="mrp-agent-link-btn" onClick={() => onOpenSession(currentSessionId)}>
                  回到会话处理 →
                </button>
              ) : (
                '写操作需你在会话里逐条批准'
              )}
            </p>
          </>
        )}
      </article>

      {/* ④ 本月运算概览 */}
      <article className="mrp-agent-card" data-testid="agent-card-month">
        <header className="mrp-agent-card-head">
          <b>本月运算</b>
          <span className="mrp-agent-card-scope">{month.monthLabel}</span>
        </header>
        {month.state !== 'ready' ? (
          <p className="mrp-agent-card-empty" role={month.state === 'loading' ? 'status' : undefined}>
            {month.state === 'loading' ? '正在读取运算记录…' : '暂时读不到运算记录，本月概览留空。'}
          </p>
        ) : month.monthCount === 0 ? (
          <p className="mrp-agent-card-empty">
            本月还没有运算。
            <button type="button" className="mrp-agent-link-btn" onClick={() => onNavigate('/runs')}>
              去运算 →
            </button>
          </p>
        ) : (
          <dl className="mrp-agent-metrics">
            <div>
              <dt>轮次</dt>
              <dd>{String(month.monthCount)}</dd>
            </div>
            <div>
              <dt>完成</dt>
              <dd>{String(month.completed)}</dd>
            </div>
            <div>
              <dt>未成功</dt>
              <dd>{String(month.failed)}</dd>
            </div>
            <div>
              <dt>进行中</dt>
              <dd>{String(month.running)}</dd>
            </div>
            <div>
              <dt>最近快照日</dt>
              <dd>{month.latestSnapshotDate ?? '—'}</dd>
            </div>
            <div>
              <dt>数据问题</dt>
              {/* 未知与 0 必须分开：读不到就写「未知」，不把「没取到」伪装成「没有问题」 */}
              <dd>
                {month.issuesCount === null
                  ? month.issuesState === 'none'
                    ? '待首次运算'
                    : '未知'
                  : String(month.issuesCount)}
              </dd>
            </div>
          </dl>
        )}
      </article>
    </section>
  );
}
