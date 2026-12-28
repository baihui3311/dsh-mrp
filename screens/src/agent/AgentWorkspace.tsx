/**
 * AI 原生会话工作台（item 40 容器层）：把真实接口（会话 / 工具目录 / 运算 / 数据问题 / SSE）
 * 与纯呈现层（AgentEntryView / AgentConversationView / AgentSessionPanel / AgentOverviewCards）接起来。
 *
 * doc 68 起本文件**不再渲染任何壳**：壳只有 `@mrp/ui-shell` 的 `MrpShell` 一档（由装配层挂载），
 * 这里只拥有「页」——页头条、内容视口、会话面板与首屏四卡。
 *
 * 不写 mock 数据、不伪造回答：所有展示来自 `agentApi` / `runsApi` / `plansApi` 的真实响应；
 * 401 由 api-client 的 X-01 统一钩子跳登录；写操作只提示审批请求待确认（审批卡由 item 41 接入）。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, ApiUnavailableError, type AgentApi, type AgentSessionDetail, type AgentSseEvent, type PlansApi, type RunTask, type RunsApi, type SessionInfo, type VerifyResult } from '@mrp/api-client';
import {
  businessErrorMessage,
  useResource,
  type OrgContextView,
  type ResourceState,
} from '@mrp/ui';
import { AgentSessionPanel } from './AgentSessionPanel';
import { AgentOverviewCards } from './AgentOverviewCards';
import { AgentEntryView } from './AgentEntry';
import { AgentConversationView, type AgentHistoryPhase } from './AgentConversation';
import {
  applyAborted,
  beginSend,
  createConversationFromDetail,
  createEmptyConversation,
  deriveAssistantNotice,
  deriveContextSummary,
  failStream,
  finalizeStream,
  formatSessionTitle,
  isConversationBusy,
  buildMonthRunSummary,
  buildSessionActivity,
  pickLatestCompletedRun,
  pickRecentSessions,
  prefillFromSuggestion,
  reduceAgentSseEvent,
  type AgentLicenseState,
  summarizeApprovalQueue,
  summarizeQuestionAsTitle,
  type AgentConversationState,
  type AgentSuggestion,
  type ResourcePhase,
} from './agentModel';

function phaseOf<T>(state: ResourceState<T>): ResourcePhase {
  if (state.loading) return 'loading';
  if (state.unavailable) return 'unavailable';
  if (state.error) return 'error';
  return 'ready';
}

function isAbortLike(error: unknown, signal: AbortSignal | null): boolean {
  return signal?.aborted === true || (error as { name?: string } | null)?.name === 'AbortError';
}

export interface AgentWorkspaceProps {
  readonly agentApi: AgentApi;
  readonly runsApi: RunsApi;
  readonly plansApi?: PlansApi;
  readonly sessionId?: string | null;
  readonly orgId: string | null;
  readonly orgContext?: OrgContextView | null;
  readonly orgName?: string | null;
  readonly sessionInfo?: SessionInfo | null;
  readonly licenseVerify?: VerifyResult | null;
  readonly timeZone?: string | null;
  readonly onNavigate: (to: string) => void;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onNewSession: () => void;
}

export function AgentWorkspace({
  agentApi,
  runsApi,
  plansApi,
  sessionId: routeSessionId,
  orgId,
  orgContext = null,
  orgName,
  sessionInfo = null,
  licenseVerify = null,
  timeZone = null,
  onNavigate,
  onOpenSession,
  onNewSession,
}: AgentWorkspaceProps) {
  const sessionsResource = useResource(
    () => agentApi.listSessions(),
    [agentApi, orgId],
  );
  const toolsResource = useResource(() => agentApi.getTools(), [agentApi, orgId]);
  const runsResource = useResource<readonly RunTask[]>(
    () => (orgId ? runsApi.list(orgId) : Promise.resolve([])),
    [runsApi, orgId],
  );
  const latestRun = useMemo(() => pickLatestCompletedRun(runsResource.data), [runsResource.data]);
  const issuesResource = useResource(
    () => (latestRun && plansApi ? plansApi.listIssues(latestRun.runId) : Promise.resolve([])),
    [plansApi, latestRun?.runId],
  );

  const [currentSessionId, setCurrentSessionId] = useState<string | null>(routeSessionId ?? null);
  const [conversation, setConversation] = useState<AgentConversationState>(createEmptyConversation);
  const [historyPhase, setHistoryPhase] = useState<AgentHistoryPhase>(routeSessionId ? 'loading' : 'ready');
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [historyNonce, setHistoryNonce] = useState(0);
  const [loadedTitle, setLoadedTitle] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [attachNotice, setAttachNotice] = useState<string | null>(null);
  // doc 68：会话列表从「自成一档的壳侧栏」搬进页内面板（壳只剩 MrpShell 一档）
  const [panelOpen, setPanelOpen] = useState(false);
  // 批13（doc 104）：页头「概览」次级面板——四卡与上下文状态条撤出首屏后收纳于此
  const [overviewOpen, setOverviewOpen] = useState(false);
  const [prefill, setPrefill] = useState<{ text: string; token: number } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const justCreatedRef = useRef<string | null>(null);
  const runTokenRef = useRef(0);

  // 路由中的会话 id 变化 → 中止旧流并加载会话详情（新建后跳转时跳过一次重载，保留流式现场）
  useEffect(() => {
    // 新建会话后立即跳转：保留刚开启的流式现场，不中止、不重载详情
    if (
      routeSessionId !== null &&
      routeSessionId !== undefined &&
      routeSessionId !== '' &&
      justCreatedRef.current === routeSessionId
    ) {
      justCreatedRef.current = null;
      setCurrentSessionId(routeSessionId);
      setHistoryPhase('ready');
      return undefined;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    runTokenRef.current += 1;
    setBusy(false);
    setInputError(null);
    setAttachNotice(null);
    if (routeSessionId === null || routeSessionId === undefined || routeSessionId === '') {
      setCurrentSessionId(null);
      setConversation(createEmptyConversation());
      setHistoryPhase('ready');
      setHistoryError(null);
      setLoadedTitle(null);
      return undefined;
    }
    setCurrentSessionId(routeSessionId);
    let alive = true;
    setHistoryPhase('loading');
    setHistoryError(null);
    setConversation(createEmptyConversation());
    setLoadedTitle(null);
    agentApi
      .getSession(routeSessionId)
      .then((detail: AgentSessionDetail) => {
        if (!alive) return;
        setConversation(createConversationFromDetail(detail));
        setLoadedTitle(detail.title);
        setHistoryPhase('ready');
      })
      .catch((err: unknown) => {
        if (!alive) return;
        if (err instanceof ApiError && err.status === 404) {
          setHistoryPhase('not-found');
          setHistoryError(null);
          return;
        }
        if (err instanceof ApiUnavailableError) {
          setHistoryPhase('unavailable');
          setHistoryError(null);
          return;
        }
        setHistoryPhase('error');
        setHistoryError(businessErrorMessage(err, '读取会话内容失败，请稍后重试。'));
      });
    return () => {
      alive = false;
    };
  }, [routeSessionId, agentApi, historyNonce]);

  // 卸载时中止进行中的流
  useEffect(
    () => () => {
      abortRef.current?.abort();
    },
    [],
  );

  const sessions = sessionsResource.data?.items ?? [];
  const sessionsErrorText = sessionsResource.error
    ? businessErrorMessage(sessionsResource.error, '读取会话历史失败，请稍后重试。')
    : null;
  const toolsErrorText = toolsResource.error
    ? businessErrorMessage(toolsResource.error, '当前无法读取助手能力，请稍后重试。')
    : null;
  const notice = deriveAssistantNotice({
    phase: phaseOf(toolsResource),
    tools: toolsResource.data,
    errorText: toolsErrorText,
  });
  const canAsk = notice === null || notice.canAsk;

  const context = deriveContextSummary({
    orgName: orgName ?? orgContext?.orgName ?? null,
    orgId,
    timeZone,
    runsPhase: orgId ? phaseOf(runsResource) : 'loading',
    runs: orgId ? runsResource.data : null,
    issuesPhase: latestRun && plansApi ? phaseOf(issuesResource) : latestRun ? 'unavailable' : 'loading',
    issues: latestRun && plansApi ? issuesResource.data : null,
  });

  const licenseState: AgentLicenseState =
    licenseVerify === null
      ? 'unknown'
      : licenseVerify.readOnly === true
        ? 'readonly'
        : licenseVerify.status === 'active'
          ? 'ok'
          : 'unknown';

  const displayOrgName = orgName ?? orgContext?.orgName ?? null;
  const sessionTitle = formatSessionTitle(
    loadedTitle ?? sessions.find((s) => s.sessionId === currentSessionId)?.title ?? null,
  );
  const inConversation = currentSessionId !== null;
  const crumb = inConversation ? sessionTitle : '新会话';

  /*
   * 首屏四卡的真实数据（doc 68）：全部来自上面已有的四个资源，**不新增请求、不造数**。
   * `now` 用会话资源到达时的时间（无服务端时钟接口，客户端时钟 + 组织时区口径与其余屏一致）。
   */
  const overviewNow = useMemo(() => new Date(), [sessionsResource.data]);
  const activity = buildSessionActivity({
    sessions: sessionsResource.data?.items ?? null,
    loading: sessionsResource.loading,
    unavailable: sessionsResource.unavailable,
    now: overviewNow,
    timeZone,
  });
  const recent = pickRecentSessions(sessionsResource.data?.items ?? null, { now: overviewNow, limit: 3 });
  const approvalQueue = inConversation ? summarizeApprovalQueue(conversation.approvals) : null;
  const monthSummary = buildMonthRunSummary({
    runs: orgId ? runsResource.data ?? null : null,
    loading: orgId ? runsResource.loading : !orgId,
    unavailable: orgId ? runsResource.unavailable : true,
    now: overviewNow,
    timeZone,
    issuesPhase: latestRun === null ? 'none' : plansApi ? phaseOf(issuesResource) : 'unavailable',
    issues: latestRun && plansApi ? issuesResource.data ?? null : null,
  });

  const sendQuestion = async (content: string, intent?: string): Promise<void> => {
    const trimmed = content.trim();
    if (trimmed === '') {
      setInputError('请输入问题内容。');
      return;
    }
    if (busy || isConversationBusy(conversation)) {
      setInputError('上一条回答仍在生成中，请稍候或先停止生成。');
      return;
    }
    if (!canAsk) {
      setInputError(notice?.text ?? '当前无法提交问题，请稍后重试。');
      return;
    }
    setInputError(null);
    setAttachNotice(null);
    const token = runTokenRef.current + 1;
    runTokenRef.current = token;

    let sessionId = currentSessionId;
    if (sessionId === null) {
      setBusy(true);
      try {
        const created = await agentApi.createSession(summarizeQuestionAsTitle(trimmed));
        if (runTokenRef.current !== token) return;
        sessionId = created.sessionId;
        justCreatedRef.current = sessionId;
        setCurrentSessionId(sessionId);
        setLoadedTitle(created.title);
        setConversation((prev) => beginSend(prev, trimmed, intent ?? null));
        setHistoryPhase('ready');
        onOpenSession(sessionId);
      } catch (err: unknown) {
        if (runTokenRef.current !== token) return;
        setBusy(false);
        if (!(err instanceof ApiError && err.status === 401)) {
          setInputError(businessErrorMessage(err, '创建会话失败，请稍后重试。'));
        }
        return;
      }
    } else {
      setConversation((prev) => beginSend(prev, trimmed, intent ?? null));
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    try {
      const result = await agentApi.sendMessageStream(sessionId, trimmed, {
        signal: controller.signal,
        ...(intent === undefined ? {} : { intent }),
        handlers: {
          onEvent: (event: AgentSseEvent) => {
            if (runTokenRef.current !== token) return;
            setConversation((prev) => reduceAgentSseEvent(prev, event));
          },
        },
      });
      if (runTokenRef.current !== token) return;
      if (result.status === 'completed') {
        setConversation((prev) => finalizeStream(prev, { status: 'completed' }));
      } else if (result.status === 'aborted') {
        setConversation((prev) => finalizeStream(prev, { status: 'aborted' }));
      } else if (result.status === 'incomplete') {
        setConversation((prev) => finalizeStream(prev, { status: 'incomplete' }));
      } else {
        setConversation((prev) =>
          finalizeStream(prev, {
            status: 'error',
            errorMessage: typeof result.error?.message === 'string' ? result.error.message : null,
          }),
        );
      }
    } catch (err: unknown) {
      if (runTokenRef.current !== token) return;
      if (isAbortLike(err, controller.signal)) {
        setConversation((prev) => finalizeStream(prev, { status: 'aborted' }));
      } else {
        setConversation((prev) => failStream(prev, businessErrorMessage(err, '回答未能完成，请稍后重试。')));
      }
    } finally {
      if (runTokenRef.current === token) {
        abortRef.current = null;
        setBusy(false);
        sessionsResource.reload();
      }
    }
  };

  const stopGeneration = (): void => {
    const controller = abortRef.current;
    if (controller) controller.abort();
    setConversation((prev) => applyAborted(prev));
  };

  const retryLast = (): void => {
    const question = conversation.lastQuestion;
    if (question === null || question === undefined || question === '') return;
    void sendQuestion(question, conversation.lastIntent ?? undefined);
  };

  const handleSelectSession = (sessionId: string): void => {
    if (sessionId === currentSessionId) return;
    abortRef.current?.abort();
    onOpenSession(sessionId);
  };

  const handleNewSession = (): void => {
    abortRef.current?.abort();
    abortRef.current = null;
    runTokenRef.current += 1;
    setBusy(false);
    setInputError(null);
    setAttachNotice(null);
    setConversation(createEmptyConversation());
    setHistoryPhase('ready');
    setHistoryError(null);
    setLoadedTitle(null);
    setCurrentSessionId(null);
    onNewSession();
  };

  const handleAttach = (): void => {
    setAttachNotice('附件上传与引用暂未开放；可直接粘贴物料编号、订单号或计划号提问。');
  };

  const handleSendSuggestion = (suggestion: AgentSuggestion): void => {
    if (busy || !canAsk) return;
    void sendQuestion(suggestion.prompt, suggestion.intent);
  };

  const handlePickChip = (suggestion: AgentSuggestion): void => {
    // chip 只预填，不发送（发送由用户按 Enter 决定；写操作仍会先请求审批）
    setPrefill((prev) => prefillFromSuggestion(suggestion, (prev?.token ?? 0) + 1));
    setPanelOpen(false);
  };

  const pendingApprovals = approvalQueue?.pending ?? 0;

  return (
    /*
     * doc 68：这一层**不再是壳**（壳只有 `MrpShell` 一档）。这里只剩「页」自己拥有的东西：
     * 页头条（会话面板开关 + 当前会话标题 + 待审批数）+ 内容视口 + 会话面板抽屉。
     * 品牌 / 组织 / 时区 / 语言 / 主题 / 账号 / 面包屑全部由壳给，页面里不出现第二套顶栏。
     */
    <div className="mrp-agent-page" data-testid="agent-page">
      <header className="mrp-agent-pagebar">
        <button
          type="button"
          className="mrp-agent-link-btn"
          data-testid="agent-panel-toggle"
          aria-expanded={panelOpen}
          onClick={() => setPanelOpen((open) => !open)}
        >
          {panelOpen ? '收起会话' : `会话（${String(sessions.length)}）`}
        </button>
        <button
          type="button"
          className="mrp-agent-link-btn"
          data-testid="agent-overview-toggle"
          aria-expanded={overviewOpen}
          onClick={() => setOverviewOpen((open) => !open)}
        >
          {overviewOpen ? '收起概览' : '概览'}
        </button>
        <span className="mrp-agent-pagebar-title" data-testid="agent-crumb">
          {crumb}
        </span>
        <span className="mrp-agent-top-spacer" />
        {inConversation ? (
          <span
            className={`mrp-agent-chip${pendingApprovals > 0 ? ' mrp-agent-chip--readonly' : ''}`}
            data-testid="agent-approval-chip"
            title="本会话内写操作审批队列（跨会话汇总暂无接口）"
          >
            待审批 {String(pendingApprovals)}
          </span>
        ) : (
          <span className="mrp-agent-chip" data-testid="agent-approval-chip" title="写操作会先生成审批请求，批准后才执行">
            写操作先审批
          </span>
        )}
      </header>

      {/* 批13（doc 104）：概览次级面板——上下文状态条 + 概览四卡收纳于此（撤出首屏，页头「概览」按钮开合） */}
      {overviewOpen ? (
        <div className="mrp-agent-overview-pop" data-testid="agent-overview-panel">
          <section className="mrp-agent-context" aria-label="当前上下文" data-testid="agent-context-bar">
            <span className="mrp-agent-context-dot" aria-hidden="true" />
            <span className="mrp-agent-context-text">
              当前上下文：<b>{orgName?.trim() || displayOrgName?.trim() || context.orgLine.replace(/^当前账套：/, '')}</b>
              <span className="mrp-agent-context-sep"> · </span>
              {context.runLine}
              <span className="mrp-agent-context-sep"> · </span>
              {context.issuesLine}
            </span>
            <button
              type="button"
              className="mrp-agent-link-btn"
              onClick={() => onNavigate(context.hasCompletedRun ? '/runs/current/plans' : '/runs')}
            >
              {context.hasCompletedRun ? '查看计划结果 →' : '去运算 →'}
            </button>
          </section>
          <AgentOverviewCards
            activity={activity}
            recent={recent}
            recentState={sessionsResource.unavailable ? 'unavailable' : sessionsResource.loading ? 'loading' : 'ready'}
            approvals={null}
            month={monthSummary}
            currentSessionId={null}
            onOpenSession={onOpenSession}
            onNavigate={onNavigate}
          />
        </div>
      ) : null}

      <div className="mrp-agent-viewport">
        {inConversation ? (
          <AgentConversationView
            sessionTitle={sessionTitle}
            state={conversation}
            historyPhase={historyPhase}
            historyErrorText={historyError}
            onRetryHistory={() => setHistoryNonce((n) => n + 1)}
            notice={notice}
            context={context}
            canAsk={canAsk}
            attachNotice={attachNotice}
            inputError={inputError}
            onSend={(content) => void sendQuestion(content)}
            onSendSuggestion={handleSendSuggestion}
            onStop={stopGeneration}
            onRetry={retryLast}
            onAttach={handleAttach}
            onNewSession={handleNewSession}
            onRetryTools={toolsResource.reload}
            onNavigate={onNavigate}
          />
        ) : (
          <AgentEntryView
            userName={sessionInfo?.displayName ?? null}
            notice={notice}
            busy={busy}
            canAsk={canAsk}
            attachNotice={attachNotice}
            inputError={inputError}
            onSend={(content, intent) => void sendQuestion(content, intent)}
            onSendSuggestion={handleSendSuggestion}
            onPickChip={handlePickChip}
            prefill={prefill}
            onAttach={handleAttach}
            onRetryTools={toolsResource.reload}
          />
        )}
      </div>

      <AgentSessionPanel
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
        sessions={sessions}
        sessionsLoading={sessionsResource.loading}
        sessionsUnavailable={sessionsResource.unavailable}
        sessionsErrorText={sessionsErrorText}
        onRetrySessions={sessionsResource.reload}
        currentSessionId={currentSessionId}
        onNewSession={() => {
          setPanelOpen(false);
          handleNewSession();
        }}
        onSelectSession={(sessionId) => {
          setPanelOpen(false);
          handleSelectSession(sessionId);
        }}
        onNavigate={onNavigate}
        canManage={(sessionInfo?.permissions ?? []).includes('manage-orgs')}
        licenseState={licenseState}
      />
    </div>
  );
}
