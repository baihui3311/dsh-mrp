"use client";

import { type KeyboardEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { AgentRecap, type RecapEvent } from "@/components/ui/agent-recap";
import { AgentLanes, type LaneTask } from "@/components/ui/agent-lanes";
import { AgentInbox, type AgentTask } from "@/components/ui/agent-inbox";

/*
 * Mission Timeline – all agents at a glance on one clock, built from affectUI components.
 *   · Agent Recap as a summary strip on top: what happened since you looked, as counts and an activity curve
 *   · Agent Lanes in the middle: every agent on its own lane, what it did when
 *   · Agent Inbox on the side, as the list of what needs you
 *   · one filter – running, needs you, failed – picks agents, and all three parts show only them
 *   · a dot on the chart points at its agent: its lane and its inbox card stay, the rest fades
 * One `agents` list feeds all of it; the three components install with it.
 * The styles are injected below, so no extra files are needed.
 */

export type MissionStatus = "queued" | "running" | "waiting" | "done" | "failed";

export type MissionTask = {
  id: string;
  title: string;
  status: "running" | "waiting" | "done" | "failed";
  /** Epoch ms */
  start: number;
  end?: number;
  /** A few words on what it did or found */
  detail?: string;
  /** Small marks of the apps it used */
  tools?: ReactNode[];
};

export type MissionAgent = {
  id: string;
  name: string;
  model?: string;
  /** A small mark, e.g. the model maker's logo */
  avatar?: ReactNode;
  status: MissionStatus;
  /** What it works on now */
  task: string;
  /** A waiting agent: what it asks you */
  ask?: string;
  /** A failed agent: what went wrong */
  error?: string;
  cost?: number;
  /** Epoch ms */
  started?: number;
  ended?: number;
  tools?: ReactNode[];
  /** Its tasks over time, oldest first – one block each on its lane */
  tasks?: MissionTask[];
  /** Agents it started */
  children?: MissionAgent[];
};

/** Something an agent did while you were away – `agent` is the id it belongs to */
export type MissionEvent = RecapEvent & { agent: string };

export type MissionFilter = "all" | "running" | "waiting" | "failed";

export type MissionTimelineProps = {
  agents: MissionAgent[];
  events?: MissionEvent[];
  /** When you last looked – the strip on top starts here */
  since: number;
  now?: number;
  /** How far back the lanes reach, ms – 30 minutes by default */
  span?: number;
  /** Controlled filter */
  filter?: MissionFilter;
  defaultFilter?: MissionFilter;
  onFilterChange?: (filter: MissionFilter) => void;
  onApprove?: (agent: MissionAgent) => void;
  onReject?: (agent: MissionAgent) => void;
  onRetry?: (agent: MissionAgent) => void;
  /** Dismiss for a failed agent, from its card in the middle – it then counts as done */
  onDismiss?: (agent: MissionAgent) => void;
  title?: string;
  className?: string;
};

const FILTERS: { id: MissionFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "running", label: "Running" },
  { id: "waiting", label: "Needs you" },
  { id: "failed", label: "Failed" },
];

/** "Needs you" is everything waiting on you: an agent that asks, and one that failed and waits for a retry */
const matches = (a: MissionAgent, filter: MissionFilter) => filter === "all" || a.status === filter || (filter === "waiting" && a.status === "failed");
const walk = (a: MissionAgent): MissionAgent[] => [a, ...(a.children ?? []).flatMap(walk)];
/** An agent shows when it matches – or when one of its sub-agents does, so the way to it stays */
const keep = (a: MissionAgent, filter: MissionFilter): MissionAgent | null => {
  const kids = (a.children ?? []).map((k) => keep(k, filter)).filter((k): k is MissionAgent => !!k);
  return matches(a, filter) || kids.length ? { ...a, children: kids } : null;
};

/** An answer from any part – the inbox, the middle – changes the agent everywhere at once */
type Answer = "approve" | "reject" | "retry" | "dismiss";
const AFTER: Record<Answer, MissionStatus> = { approve: "running", reject: "failed", retry: "running", dismiss: "done" };

export function MissionTimeline({
  agents: given,
  events: givenEvents = [],
  since,
  now,
  span,
  filter,
  defaultFilter = "all",
  onFilterChange,
  onApprove,
  onReject,
  onRetry,
  onDismiss,
  title = "Mission timeline",
  className,
}: MissionTimelineProps) {
  const [innerFilter, setInnerFilter] = useState(defaultFilter);
  const picked = filter ?? innerFilter;
  const pick = (f: MissionFilter) => {
    setInnerFilter(f);
    onFilterChange?.(f);
  };

  // The row keeps the height of its tallest look – a filter with fewer agents leaves the inbox as tall, just emptier
  const main = useRef<HTMLDivElement>(null);
  const [tallest, setTallest] = useState(0);
  useLayoutEffect(() => {
    const el = main.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setTallest((h) => Math.max(h, el.offsetHeight)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // A dot on the chart points at its agent: it stays in the middle and in the inbox, the rest fades
  const [pointed, setPointed] = useState<string | null>(null);

  // Answers made here hold until the agent's status changes in your data – so an answer shows at once, and your
  // update (or none, without handlers) takes over from there
  const [answers, setAnswers] = useState<Record<string, { from: MissionStatus; to: MissionStatus }>>({});
  const apply = (a: MissionAgent): MissionAgent => {
    const done = answers[a.id];
    const status = done && done.from === a.status ? done.to : a.status;
    const changed = status !== a.status;
    return {
      ...a,
      status,
      ask: status === "waiting" ? a.ask : undefined,
      error: status === "failed" ? (changed ? "You rejected the request" : a.error) : undefined,
      tasks: changed ? a.tasks?.map((t) => (t.status === "waiting" || t.status === "failed" ? { ...t, status: status === "done" ? "done" : status === "failed" ? "failed" : "running", end: status === "running" ? undefined : t.end } : t)) : a.tasks,
      children: a.children?.map(apply),
    };
  };
  const agents = given.map(apply);
  const rawById = new Map(given.flatMap(walk).map((a) => [a.id, a]));
  const answer = (id: string, action: Answer) => {
    const a = rawById.get(id);
    if (!a) return;
    setAnswers((all) => ({ ...all, [id]: { from: a.status, to: AFTER[action] } }));
    ({ approve: onApprove, reject: onReject, retry: onRetry, dismiss: onDismiss })[action]?.(a);
  };
  // What was answered drops out of "needs you" on the curve too
  const settledIds = new Set(Object.keys(answers).filter((id) => agents.flatMap(walk).some((a) => a.id === id && a.status !== "waiting" && a.status !== "failed")));
  const events = givenEvents.map((e) => (settledIds.has(e.agent) && (e.kind === "needs" || e.kind === "failed") ? { ...e, kind: "done" as const } : e));

  const everyone = agents.flatMap(walk);
  const count = (f: MissionFilter) => everyone.filter((a) => matches(a, f)).length;
  // The filter is one tab stop: the arrows pick the next one that has agents, Home and End the ends
  const filterRef = useRef<HTMLDivElement>(null);
  const onFilterKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const open = FILTERS.filter((f) => f.id === "all" || count(f.id) > 0);
    const at = open.findIndex((f) => f.id === picked);
    const to = e.key === "ArrowRight" || e.key === "ArrowDown" ? at + 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? at - 1 : e.key === "Home" ? 0 : e.key === "End" ? open.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    const next = open[(to + open.length) % open.length];
    pick(next.id);
    filterRef.current?.querySelector<HTMLButtonElement>(`[data-kind="${next.id}"]`)?.focus();
  };

  const shown = agents.map((a) => keep(a, picked)).filter((a): a is MissionAgent => !!a);
  const ids = new Set(shown.flatMap(walk).filter((a) => matches(a, picked)).map((a) => a.id));
  const byId = new Map(everyone.map((a) => [a.id, a]));

  // The middle: every agent that's shown, sub-agents too, on its own lane
  const laneAgents = shown.flatMap(walk).filter((a) => ids.has(a.id));
  const laneTasks: LaneTask[] = laneAgents.flatMap((a) =>
    (a.tasks ?? []).map((t) => ({ id: t.id, agentId: a.id, title: t.title, status: t.status, start: t.start, end: t.end, tools: t.tools, ask: t.status === "waiting" ? a.ask : undefined })),
  );

  // The side: what needs you – an agent waiting for an answer or one that failed
  const needs: AgentTask[] = everyone
    .filter((a) => ids.has(a.id) && (a.status === "waiting" || a.status === "failed"))
    .map((a) => ({ id: a.id, title: a.task, description: a.ask ?? a.error, agent: a.status === "waiting" ? `Asked by ${a.name}` : `Stopped in ${a.name}`, status: a.status === "waiting" ? "waiting" : "failed", startedAt: a.started }));
  const agentOf = (t: AgentTask) => byId.get(t.id)!;

  return (
    <section className={["ui-mt", className].filter(Boolean).join("")} aria-label={title}>
      <style href="ui-mission-timeline" precedence="default">
        {css}
      </style>
      <header className="ui-mt__bar">
        <h2 className="ui-mt__title">{title}</h2>
        {/* One filter for all three parts */}
        <div ref={filterRef} className="ui-mt__filter" role="radiogroup" aria-label="Show agents" onKeyDown={onFilterKey}>
          {FILTERS.map((f) => {
            const n = count(f.id);
            return (
              <button
                key={f.id}
                type="button"
                role="radio"
                aria-checked={picked === f.id}
                tabIndex={picked === f.id ? 0 : -1}
                className="ui-mt__chip"
                data-kind={f.id}
                disabled={n === 0 && f.id !== "all"}
                onClick={() => pick(f.id)}
              >
                {f.label}
                <span className="ui-mt__n">{n}</span>
              </button>
            );
          })}
        </div>
      </header>

      <AgentRecap events={events.filter((e) => ids.has(e.agent))} since={since} until={now} board={false} title="Since you looked" replay={0} onHover={(e) => setPointed(e ? (e as MissionEvent).agent : null)} />

      <div className="ui-mt__grid" style={tallest ? { minHeight: tallest } : undefined}>
        <div ref={main} className="ui-mt__main">
          <AgentLanes agents={laneAgents.map((a) => ({ id: a.id, name: a.name, model: a.model, avatar: a.avatar }))} tasks={laneTasks} span={span} now={now} title="Agents" highlight={pointed} onApprove={(t) => answer(t.agentId, "approve")} onReject={(t) => answer(t.agentId, "reject")} />
        </div>
        <aside className="ui-mt__side">
          <AgentInbox
            tasks={needs}
            view="list"
            lanes={["needs"]}
            highlight={pointed && needs.some((t) => t.id === pointed) ? pointed : null}
            title="Inbox"
            onApprove={(t) => answer(agentOf(t).id, "approve")}
            onReject={(t) => answer(agentOf(t).id, "reject")}
            onRetry={(t) => answer(agentOf(t).id, "retry")}
          />
        </aside>
      </div>
    </section>
  );
}

const css = /* css */ `
.ui-mt {
  --ui-mt-ink: var(--aui-ink, #171717);
  --ui-mt-text: var(--aui-muted, #6b6b6b);
  --ui-mt-muted: var(--aui-muted, #8a8a8a);
  --ui-mt-track: var(--aui-subtle, #f0f0f0);
  --ui-mt-card: #ffffff;
  --ui-mt-panel: var(--aui-surface, #ffffff);
  --ui-mt-line: var(--aui-border, #ececec);
  --ui-mt-shadow: 0 0 0 1px #e6e6e6, 0 1px 2px rgba(0, 0, 0, 0.05);
  --ui-mt-stroke: var(--aui-shadow-card, 0 0 0 1px #ececec, 0 1px 2px rgba(0, 0, 0, 0.04));
  --ui-mt-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  /* One gap between all parts – down and across */
  --ui-mt-gap: 16px;
  --ui-mt-side-w: 340px;
  box-sizing: border-box;
  display: grid;
  gap: var(--ui-mt-gap);
  width: 100%;
  min-width: 0;
  /* Named, so the queries below ask the block's width – not that of a component inside it */
  container: ui-mt / inline-size;
  font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  letter-spacing: -0.006em;
  line-height: 20px;
  color: var(--ui-mt-ink);
  -webkit-font-smoothing: antialiased;
}
.ui-mt *, .ui-mt *::before, .ui-mt *::after { box-sizing: border-box; }
.ui-mt__bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 16px; min-width: 0; }
.ui-mt__title { flex: 1 1 0; min-width: min(160px, 100%); margin: 0; overflow: hidden; font-size: 15px; font-weight: 500; line-height: 22px; white-space: nowrap; text-overflow: ellipsis; }
/* The filter: a segmented control – the picked one lifts as a white pill */
.ui-mt__filter { display: flex; gap: 2px; max-width: 100%; overflow-x: auto; scrollbar-width: none; padding: 3px; border-radius: 999px; background: var(--ui-mt-track); }
.ui-mt__filter::-webkit-scrollbar { display: none; }
.ui-mt__chip { flex: none; display: inline-flex; align-items: center; gap: 6px; height: 28px; margin: 0; padding: 0 12px; border: 0; border-radius: 999px; background: none; font: inherit; font-size: 12.5px; font-weight: 500; color: var(--ui-mt-text); white-space: nowrap; cursor: pointer; transition: background-color 160ms ease, color 160ms ease, box-shadow 160ms ease; -webkit-tap-highlight-color: transparent; }
.ui-mt__chip:hover:not(:disabled) { color: var(--ui-mt-ink); }
.ui-mt__chip[aria-checked="true"] { background: var(--ui-mt-card); color: var(--ui-mt-ink); box-shadow: var(--ui-mt-shadow); }
.ui-mt__chip:disabled { opacity: 0.45; cursor: default; }
.ui-mt__chip:focus-visible { outline: 2px solid var(--ui-mt-focus); outline-offset: -2px; }
.ui-mt__n { font-variant-numeric: tabular-nums; color: var(--ui-mt-muted); }
.ui-mt__grid { display: grid; grid-template-columns: minmax(0, 1fr) var(--ui-mt-side-w); align-items: start; gap: var(--ui-mt-gap); min-width: 0; }
/* An open inbox card: who it's from and the answer in one quiet gray row, instead of a section under a hairline */
.ui-mt__side .ui-ai__more { display: flex; align-items: center; gap: 10px; margin: 0 10px 10px; padding: 6px 6px 6px 10px; border: 0; border-radius: calc(var(--aui-radius-sm, 7px) + 1px); background: var(--ui-mt-track); }
.ui-mt__side .ui-ai__agent { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-mt__side .ui-ai__actions { flex: none; margin-top: 0; }
.ui-mt__side .ui-ai__btn { height: 26px; padding: 0 10px; font-size: 12px; }
/* The inbox without its title row – its gray lane says what it holds – so it starts and ends with the card beside it */
.ui-mt__side .ui-ai__bar { display: none; }
.ui-mt__main, .ui-mt__side { min-width: 0; }
/* The inbox is exactly as tall as the agents beside it: its panel reaches their last card, and what doesn't fit scrolls inside it */
.ui-mt__grid { align-items: stretch; }
.ui-mt__side { position: relative; min-height: 240px; }
.ui-mt__side > .ui-ai { position: absolute; inset: 0; display: flex; flex-direction: column; }
.ui-mt__side .ui-ai__lanes { flex: 1; grid-template-rows: minmax(0, 1fr); align-items: stretch; min-height: 0; }
.ui-mt__side .ui-ai__lane { display: flex; flex-direction: column; min-height: 0; }
.ui-mt__side .ui-ai__cards { flex: 1; align-content: start; min-height: 0; margin: -1px; padding: 1px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }

/* Side by side with the inbox: a wider name column, so a name keeps room beside its "Needs you" tag */
@container ui-mt (min-width: 861px) {
  .ui-mt .ui-al__body { grid-template-columns: 196px minmax(0, 1fr); }
}

/* ----- One type scale across all parts ----- */
/* Classic: section titles 14px, card titles 13px, everything under them 12.5px – as on the agent cards */
.ui-mt :is(.ui-rca__title, .ui-ai__heading, .ui-al__title) { font-size: 14px; line-height: 20px; }
.ui-mt :is(.ui-ai__title, .ui-al__name) { font-size: 13px; line-height: 18px; }
.ui-mt .ui-ai__desc { font-size: 12.5px; line-height: 17px; }
.ui-mt .ui-ai__foot { font-size: 12.5px; line-height: 17px; margin-top: 2px; }
/* Inbox cards as compact as the agent cards beside them */
.ui-mt .ui-ai__card-main { gap: 4px; padding: 10px 12px; }

/* The big white surfaces – the summary strip and the lanes – get a clear hairline: their own half pixel fades away when the block is scaled */
.ui-mt :is(.ui-rca, .ui-al__card) { box-shadow: var(--ui-mt-stroke); }
@container ui-mt (max-width: 860px) {
  .ui-mt__grid { grid-template-columns: minmax(0, 1fr); }
  /* Stacked, the inbox takes the height it needs */
  .ui-mt__side { min-height: 0; }
  .ui-mt__side > .ui-ai { position: static; }
}
/* Narrow, a block is too short for its name and the "Needs you" flag – the block's own orange says it */
@container ui-mt (max-width: 600px) {
  .ui-mt .ui-al__flag { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  .ui-mt__chip { transition: none; }
}
:where(.dark, [data-theme="dark"]) .ui-mt {
  --ui-mt-ink: var(--aui-ink, #ededed);
  --ui-mt-text: var(--aui-muted, #a1a1a6);
  --ui-mt-muted: var(--aui-muted, #7c7c82);
  --ui-mt-track: var(--aui-subtle, #26262a);
  --ui-mt-card: #2e2e33;
  --ui-mt-panel: var(--aui-surface, #232326);
  --ui-mt-line: var(--aui-border, #2a2a2e);
  --ui-mt-shadow: 0 0 0 1px #34343a, 0 1px 2px rgba(0, 0, 0, 0.4);
  --ui-mt-stroke: var(--aui-shadow-card, 0 0 0 1px #2a2a2e, 0 1px 2px rgba(0, 0, 0, 0.4));
  --ui-mt-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
}
`;
