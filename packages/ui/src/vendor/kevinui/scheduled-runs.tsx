"use client";

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";

/*
 * Scheduled Runs – agent tasks sorted into a week of sessions, in a single self-contained file – classic style: a gray tray
 * with the heading and tools on it, the stack and the days on one white card.
 *   · a stack of tasks waiting on the left, each with what it takes out of one session's limit
 *   · the days on the right: a column per day, a row per session (a usage window, e.g. five hours), every session
 *     with a bar for how much of its limit is booked. Some tasks are booked already; past sessions are dimmed and a
 *     red line marks the time in the running one
 *   · "Auto" sorts the stack in: one by one the cards fly into the first session with room – small tasks
 *     fill the gaps, a task bigger than one session is split across the next ones (1/2, 2/2)
 *   · drag a card from the stack into a session, or a card from one session to another; sessions without room for it
 *     turn gray while it's in the air. "Manual" puts the sorted-in cards back on the stack, "Auto" sorts them in again
 *   · click a card for its details, in a small card right under it
 *   · the agents as small overlapping logos: pick one and they fan out, its name slides out and the other agents'
 *     tasks fade back; next to them, how many tasks there are
 * The styles are injected below, so no extra files are needed.
 */

export type ScheduledTask = {
  id: string;
  title: string;
  /** What the task takes out of one session's limit, in percent – over 100 it's split across sessions */
  usage: number;
  /** Who runs it – e.g. "Claude Code" */
  agent?: string;
  /** A short line on what it does – after the agent and the share, cut with … where it doesn't fit */
  detail?: string;
  /** One or two small counts under it – an icon and a number, e.g. { icon: "files", value: 48 } */
  stats?: ScheduledStat[];
  /** A small mark – the company's logo (GitHub, Linear …) */
  logo?: ReactNode;
  /** Already booked: the day and session it runs in (both counted from 0) */
  at?: { day: number; session: number };
};

export type ScheduledStatIcon = "files" | "pr" | "tests" | "messages" | "issues" | "links";
export type ScheduledStat = { icon: ScheduledStatIcon; value: string | number; /** Read out and shown in the details – e.g. "files changed" */ label?: string };

/** One piece of a task in one session – a task that fits a session is one piece */
export type ScheduledPart = {
  task: ScheduledTask;
  day: number;
  session: number;
  usage: number;
  part: number;
  parts: number;
};

/** An agent that runs tasks – matched to the tasks by name */
export type ScheduledAgent = { name: string; logo?: ReactNode };

export type ScheduledRunsProps = {
  /** Booked tasks (with `at`) and the ones waiting, in the order they should be sorted in */
  tasks: ScheduledTask[];
  /** Column heads – e.g. ["Tue", "Wed", "Thu"] or { name: "Tue", date: 27 } */
  days?: (string | { name: string; date?: string | number })[];
  /** Row heads – when each session starts */
  sessions?: string[];
  /** The session running now – everything before it is past and takes no new tasks; a red line marks where it starts */
  now?: { day: number; session: number };
  /** What one session can take, in the same unit as `usage` */
  limit?: number;
  /** Tasks never get split into pieces smaller than this */
  minPiece?: number;
  /** The agents in the head, with their logos – picking one fades the other agents' tasks back. Defaults to every task's agent */
  agents?: ScheduledAgent[];
  /** "auto" sorts the stack in when switched to, "manual" leaves it to dragging */
  defaultMode?: "auto" | "manual";
  /** In "auto": sort the stack in on its own after this many ms – `true` for 800 */
  autoRun?: boolean | number;
  /** Clear and sort in again, over and over, until someone drags a card (for demos) */
  loop?: boolean;
  /** Heading above the days */
  title?: string;
  /** Quiet note next to the heading – e.g. "5-hour sessions" */
  note?: string;
  /** Every piece in the days once Auto is through */
  onScheduled?: (parts: ScheduledPart[]) => void;
  /** A task was dragged from the stack into a session – with the pieces it was split into */
  onPlace?: (task: ScheduledTask, parts: ScheduledPart[]) => void;
  /** A card was dragged to another session */
  onMove?: (part: ScheduledPart, to: { day: number; session: number }) => void;
  className?: string;
};

const DAYS = ["Mon", "Tue", "Wed"];
const SESSIONS = ["07:00", "12:00", "17:00"];
/** Cards in one session at most – the cell keeps its height */
const PER_CELL = 2;
const FLY = 640;
/** Width of the details card */
const INFO_W = 264;
const GAP = 160;

type Load = { used: number[]; count: number[] };
type Piece = { cell: number; usage: number };

const size = (t: ScheduledTask) => (Number.isFinite(t.usage) ? Math.max(1, t.usage) : 0);

/**
 * Where a task goes, from session `from` on: a task that fits one session is never split – it waits for a session
 * with room for all of it; a bigger one fills sessions in turn, never leaving a piece under `minPiece`.
 * `booked`: it sits in `from` even if that's full. `drop`: dragged into `from` by hand – the first piece goes there,
 * and whatever doesn't fit runs on into the next sessions with room, even for a task that would fit one session;
 * past the last session it wraps around to the earliest one from `first` on.
 */
function pour(task: ScheduledTask, from: number, load: Load, limit: number, minPiece: number, mode?: "drop" | "booked", first = from): Piece[] | null {
  let left = size(task);
  if (left <= 0) return null;
  const whole = left <= limit && mode !== "drop";
  const pieces: Piece[] = [];
  const n = load.used.length;
  const order = Array.from({ length: n }, (_, k) => k).filter((k) => k >= from);
  if (mode === "drop") for (let k = first; k < from; k++) order.push(k);
  for (const i of order) {
    if (left <= 0) break;
    const free = limit - load.used[i];
    let take = 0;
    if (mode === "booked" && i === from) take = whole ? left : Math.min(left, Math.max(free, minPiece));
    else if (load.count[i] < PER_CELL && free > 0) {
      if (whole) take = free >= left ? left : 0;
      else take = free >= Math.min(minPiece, left) ? Math.min(free, left) : 0;
    }
    if (take === 0) {
      if (mode === "drop" && i === from) return null;
      continue;
    }
    pieces.push({ cell: i, usage: take });
    left -= take;
  }
  return left > 0 && mode !== "booked" ? null : pieces;
}

const book = (load: Load, pieces: Piece[]) => pieces.forEach((p) => ((load.used[p.cell] += p.usage), (load.count[p.cell] += 1)));

/** Books the stack into the days: first session with room, bigger-than-a-session tasks split over the next ones */
export function planWeek(tasks: ScheduledTask[], dayCount: number, sessionCount: number, now = { day: 0, session: 0 }, limit = 100, minPiece = 15) {
  const cells = dayCount * sessionCount;
  const load: Load = { used: new Array(cells).fill(0), count: new Array(cells).fill(0) };
  const part = (task: ScheduledTask, pieces: Piece[]): ScheduledPart[] =>
    pieces.map((p, k) => ({ task, day: Math.floor(p.cell / sessionCount), session: p.cell % sessionCount, usage: p.usage, part: k + 1, parts: pieces.length }));
  const booked: ScheduledPart[] = [];
  const placed: ScheduledPart[][] = [];
  const unplaced: ScheduledTask[] = [];
  for (const t of tasks) {
    if (!t.at) continue;
    const i = t.at.day * sessionCount + t.at.session;
    if (i < 0 || i >= cells) continue;
    const pieces = pour(t, i, load, limit, minPiece, "booked") ?? [];
    book(load, pieces);
    booked.push(...part(t, pieces));
  }
  const start = Math.max(0, now.day * sessionCount + now.session);
  for (const t of tasks) {
    if (t.at) continue;
    const pieces = pour(t, start, load, limit, minPiece);
    if (!pieces) unplaced.push(t);
    else book(load, pieces), placed.push(part(t, pieces));
  }
  return { booked, placed, unplaced, used: load.used };
}

/** A card in the days: one piece of a task, in one session */
type Card = { key: string; task: ScheduledTask; cell: number; usage: number; part: number; parts: number; booked?: boolean; manual?: boolean };
/** What's being dragged: a card between sessions, or a task out of the stack */
type Drag = { kind: "card"; key: string; from: number; usage: number } | { kind: "task"; id: string };

const pct = (n: number) => `${Math.round(n)}%`;
/** A task's share of one session – over 100% it's split, the pieces show 1/2, 2/2 */
const share = (usage: number, limit: number) => (Number.isFinite(usage) ? pct((Math.max(1, usage) / limit) * 100) : "–");
/** Counts in the third line – 12,840 reads as 12.8K */
const stat = (v: string | number) => (typeof v === "number" && v >= 10000 ? new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(v) : String(v));

export function ScheduledRuns({
  tasks,
  days = DAYS,
  sessions = SESSIONS,
  now = { day: 0, session: 0 },
  limit = 100,
  minPiece = 15,
  agents,
  defaultMode = "auto",
  autoRun = false,
  loop = false,
  title = "This week",
  note,
  onScheduled,
  onPlace,
  onMove,
  className,
}: ScheduledRunsProps) {
  const S = sessions.length;
  const cellCount = days.length * S;
  const nowIndex = now.day * S + now.session;
  const toPart = (c: Card): ScheduledPart => ({ task: c.task, day: Math.floor(c.cell / S), session: c.cell % S, usage: c.usage, part: c.part, parts: c.parts });

  // The booked tasks, as cards – where every reset starts from
  const start = useMemo(() => {
    const plan = planWeek(tasks.filter((t) => t.at), days.length, S, now, limit, minPiece);
    return plan.booked.map((p, k): Card => ({ key: `booked-${k}`, task: p.task, cell: p.day * S + p.session, usage: p.usage, part: p.part, parts: p.parts, booked: true }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasks, days.length, S, limit, minPiece]);
  const stack = useMemo(() => tasks.filter((t) => !t.at), [tasks]);

  const [cards, setCards] = useState<Card[]>(start);
  // Tasks that found no room; the one in the air (its first card is in the days already, hidden) and the rest of it
  const [nope, setNope] = useState<string[]>([]);
  const [flying, setFlying] = useState<{ id: string; key: string; rest: Card[] } | null>(null);
  const [running, setRunning] = useState(false);
  const [fresh, setFresh] = useState<string[]>([]);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [over, setOver] = useState<number | null>(null);
  const [touched, setTouched] = useState(false);
  const [mode, setMode] = useState(defaultMode);
  // The pointer is over the component – the demo loop waits, so nothing resets under someone's hand
  const [hover, setHover] = useState(false);
  const [agent, setAgent] = useState<string | null>(null);
  // The card whose details are open, and where they show – right under it
  const [info, setInfo] = useState<{ of: Drag; left: number; top: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  // Someone grabbed a card while Auto was sorting in: the card in the air lands, then it stops
  const halt = useRef(false);
  const timers = useRef<number[]>([]);
  const later = (fn: () => void, ms: number) => timers.current.push(window.setTimeout(fn, ms));
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const inDays = new Set(cards.map((c) => c.task.id));
  const waiting = stack.filter((t) => !inDays.has(t.id) && !nope.includes(t.id));
  const left = stack.filter((t) => !inDays.has(t.id)).length;

  const loadOf = (list: Card[], skip?: string): Load => {
    const load: Load = { used: new Array(cellCount).fill(0), count: new Array(cellCount).fill(0) };
    for (const c of list) if (c.key !== skip) (load.used[c.cell] += c.usage), (load.count[c.cell] += 1);
    return load;
  };
  const cardsOf = (task: ScheduledTask, pieces: Piece[]): Card[] =>
    pieces.map((p, k) => ({ key: `${task.id}#${k + 1}`, task, cell: p.cell, usage: p.usage, part: k + 1, parts: pieces.length }));

  const reset = useCallback(() => {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setRunning(false);
    setFlying(null);
    setCards(start);
    setNope([]);
    setFresh([]);
    setTouched(false);
    halt.current = false;
  }, [start]);
  // Other tasks start over
  useEffect(() => reset(), [reset]);

  // One task after another: the first session with room from now on, or "No room this week"
  const step = useRef<() => void>(() => {});
  step.current = () => {
    if (halt.current) return setRunning(false);
    const list = cards;
    const missed: string[] = [];
    for (const t of stack) {
      if (inDays.has(t.id) || nope.includes(t.id)) continue;
      const pieces = pour(t, Math.max(0, nowIndex), loadOf(list), limit, minPiece);
      if (!pieces) {
        missed.push(t.id);
        continue;
      }
      const made = cardsOf(t, pieces);
      if (missed.length) setNope((n) => [...n, ...missed]);
      setCards((c) => [...c, made[0]]);
      setFlying({ id: t.id, key: made[0].key, rest: made.slice(1) });
      return;
    }
    if (missed.length) setNope((n) => [...n, ...missed]);
    setRunning(false);
    onScheduled?.(list.map(toPart));
    setSaid("Auto-schedule is done");
  };

  // On its own, and again and again with `loop` – until someone drags a card
  const placedAny = stack.some((t) => inDays.has(t.id));
  useEffect(() => {
    if (mode !== "auto" || autoRun === false || running || placedAny || touched) return;
    const id = window.setTimeout(() => step.current && (setRunning(true), step.current()), autoRun === true ? 800 : autoRun);
    return () => window.clearTimeout(id);
  }, [mode, autoRun, running, placedAny, touched]);
  useEffect(() => {
    if (!loop || mode !== "auto" || running || touched || hover || waiting.length > 0 || !placedAny) return;
    const id = window.setTimeout(reset, 3200);
    return () => window.clearTimeout(id);
  }, [loop, mode, running, touched, hover, waiting.length, placedAny, reset]);

  // Auto sorts in what's left; Manual puts back what Auto sorted in – booked cards and cards placed by hand stay.
  // Both work mid-run: Manual stops at once (the card in the air goes back), Auto picks up where it stopped
  const switchTo = (next: "auto" | "manual") => {
    if (next === mode) return;
    setMode(next);
    setTouched(true);
    if (next === "auto") {
      halt.current = false;
      // Still landing a card from before a grab – it carries on by itself after that
      if (!running && waiting.length > 0) (setRunning(true), step.current());
      return;
    }
    halt.current = true;
    timers.current.forEach(clearTimeout);
    timers.current = [];
    setRunning(false);
    setFlying(null);
    setNope([]);
    setFresh([]);
    setCards((list) => {
      const kept = new Set(list.filter((c) => c.manual).map((c) => c.task.id));
      return list.filter((c) => c.booked || kept.has(c.task.id));
    });
  };

  // The agents in the head: from the prop, or every task's agent in order
  const crew = useMemo<ScheduledAgent[]>(
    () => agents ?? [...new Set(tasks.map((t) => t.agent).filter((a): a is string => !!a))].map((name) => ({ name })),
    [agents, tasks],
  );
  const pick = (name: string) => {
    setTouched(true);
    setAgent((a) => (a === name ? null : name));
  };
  const dim = (t: ScheduledTask) => agent !== null && t.agent !== agent;
  const count = agent ? tasks.filter((t) => t.agent === agent).length : tasks.length;

  // The flight: from the card in the stack to its first place in the days, then the next task
  useLayoutEffect(() => {
    if (!flying) return;
    const el = root.current;
    const card = el?.querySelector<HTMLElement>(`[data-card="${CSS.escape(flying.id)}"]`);
    const chip = el?.querySelector<HTMLElement>(`[data-chip="${CSS.escape(flying.key)}"]`);
    const land = () => {
      setCards((c) => [...c, ...flying.rest]);
      setFresh(flying.rest.map((r) => r.key));
      setFlying(null);
      later(() => step.current(), GAP);
    };
    if (!el || !card || !chip || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      later(land, 120);
      return;
    }
    const box = el.getBoundingClientRect();
    const a = card.getBoundingClientRect();
    const b = chip.getBoundingClientRect();
    const flier = document.createElement("div");
    flier.className = "ui-sch__tile ui-sch__flier";
    flier.innerHTML = card.innerHTML;
    el.append(flier);
    const frame = (r: DOMRect) => ({ left: `${r.left - box.left}px`, top: `${r.top - box.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    const anim = flier.animate(
      [
        { ...frame(a), borderRadius: "10px", boxShadow: "0 12px 28px -10px rgba(166, 81, 240, 0.28), 0 0 0 1px rgba(166, 81, 240, 0.06)" },
        { offset: 0.55, borderRadius: "10px", boxShadow: "0 16px 32px -12px rgba(166, 81, 240, 0.3), 0 0 0 1px rgba(166, 81, 240, 0.06)" },
        { ...frame(b), borderRadius: "10px", boxShadow: "0 0 0 0.5px rgba(0,0,0,0.06), 0 1px 2px rgba(0,0,0,0.05)" },
      ],
      { duration: FLY, easing: "cubic-bezier(0.32, 0.72, 0.24, 1)", fill: "forwards" },
    );
    let done = false;
    // The copy stays put at its landing spot until the real card shows in the same update (the cleanup below) –
    // removing it here first would leave a frame with neither, a flicker
    const end = () => {
      if (done) return;
      done = true;
      land();
    };
    anim.onfinish = end;
    timers.current.push(window.setTimeout(end, FLY + 400));
    return () => {
      anim.cancel();
      flier.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flying]);

  // What sits in each session
  const cells = useMemo(() => {
    const list: Card[][] = Array.from({ length: cellCount }, () => []);
    for (const c of cards) list[c.cell]?.push(c);
    return list;
  }, [cards, cellCount]);
  const fill = (i: number) => Math.min(100, (cells[i].reduce((a, c) => a + (c.key === flying?.key ? 0 : c.usage), 0) / limit) * 100);

  // Where a dragged card or task would go if dropped on session j: from j on, split where a session runs out of room
  const landing = (j: number, d: Drag | null) => {
    if (!d || j < nowIndex) return null;
    if (d.kind === "card") {
      const c = cards.find((x) => x.key === d.key);
      if (!c || j === d.from) return null;
      return pour({ ...c.task, usage: c.usage }, j, loadOf(cards, d.key), limit, minPiece, "drop", nowIndex);
    }
    const task = stack.find((t) => t.id === d.id);
    return task ? pour(task, j, loadOf(cards), limit, minPiece, "drop", nowIndex) : null;
  };
  // Room for it: a session from now on with a free place and at least a piece's worth of its limit left
  const fits = (j: number, d: Drag | null) => landing(j, d) !== null;

  // A task's cards after a drop: pieces in the same session merge, then they're numbered 1/n, 2/n … in time order
  const regroup = (list: Card[], task: ScheduledTask) => {
    const mine = list.filter((c) => c.task.id === task.id);
    const byCell = new Map<number, Card>();
    for (const c of mine) {
      const had = byCell.get(c.cell);
      byCell.set(c.cell, had ? { ...had, usage: had.usage + c.usage, booked: had.booked || c.booked } : c);
    }
    const merged = [...byCell.values()].sort((a, b) => a.cell - b.cell);
    const next = merged.map((c, k) => ({ ...c, key: `${task.id}@${c.cell}`, part: k + 1, parts: merged.length, manual: true }));
    return { list: [...list.filter((c) => c.task.id !== task.id), ...next], made: next };
  };
  const live = useRef({ fits, over, drop: (_j: number, _d: Drag) => {} });
  live.current = {
    fits,
    over,
    drop: (j, d) => {
      const pieces = landing(j, d);
      if (!pieces) return;
      if (d.kind === "card") {
        const c = cards.find((x) => x.key === d.key)!;
        const moved = pieces.map((p, k) => ({ ...c, key: `${c.key}~${k}`, cell: p.cell, usage: p.usage }));
        const { list, made } = regroup([...cards.filter((x) => x.key !== d.key), ...moved], c.task);
        setCards(list);
        setFresh(made.filter((m) => pieces.some((p) => p.cell === m.cell)).map((m) => m.key));
        onMove?.(toPart(c), { day: Math.floor(j / S), session: j % S });
      } else {
        const task = stack.find((t) => t.id === d.id);
        if (!task || cards.some((c) => c.task.id === task.id)) return;
        const { list, made } = regroup([...cards, ...cardsOf(task, pieces)], task);
        setCards(list);
        setFresh(made.map((m) => m.key));
        onPlace?.(task, made.map(toPart));
      }
    },
  };

  const same = (a: Drag, b: Drag) => (a.kind === "card" && b.kind === "card" ? a.key === b.key : a.kind === "task" && b.kind === "task" && a.id === b.id);
  const toggleInfo = (target: HTMLElement, d: Drag) => {
    const el = root.current;
    if (!el) return;
    if (info && same(info.of, d)) return setInfo(null);
    setTouched(true);
    const box = el.getBoundingClientRect();
    const r = target.getBoundingClientRect();
    setInfo({ of: d, left: Math.max(0, Math.min(r.left - box.left, box.width - INFO_W)), top: r.bottom - box.top + 6 });
  };
  // Closes on Escape and on a press anywhere else
  useEffect(() => {
    if (!info) return;
    const away = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.closest(".ui-sch__tile")) setInfo(null);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setInfo(null);
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", esc);
    };
  }, [info]);

  // Dragging: a lifted copy follows the pointer and lands where there's room – Escape puts it back.
  // One drag at a time: a new press ends one that never got its release (e.g. let go outside the window)
  const active = useRef<((drop: boolean) => void) | null>(null);
  const runningNow = useRef(running);
  runningNow.current = running;
  const resume = useRef(() => {});
  resume.current = () => {
    if (!halt.current || mode !== "auto") return;
    halt.current = false;
    if (!running && waiting.length > 0) (setRunning(true), step.current());
  };
  const grab = (e: React.PointerEvent<HTMLElement>, d: Drag, movable: boolean) => {
    if (e.button !== 0) return;
    active.current?.(false);
    const el = root.current;
    const from = e.currentTarget;
    if (!el) return;
    // No text selection or native drag from the press
    e.preventDefault();
    // Holding a card in the stack while Auto runs: Auto doesn't pick it (or anything) until this press is over
    const paused = d.kind === "task" && runningNow.current && !halt.current;
    if (paused) halt.current = true;
    const r = from.getBoundingClientRect();
    const start = { x: e.clientX, y: e.clientY, ox: e.clientX - r.left, oy: e.clientY - r.top };
    let ghost: HTMLElement | null = null;
    const move = (ev: PointerEvent) => {
      if (!ghost) {
        if (!movable || Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 4) return;
        setInfo(null);
        // Taking a card while Auto sorts in hands over to Manual – what's in the air still lands
        if (runningNow.current || paused) {
          halt.current = true;
          setMode("manual");
        }
        ghost = from.cloneNode(true) as HTMLElement;
        ghost.removeAttribute("data-chip");
        ghost.removeAttribute("data-card");
        ghost.classList.add("ui-sch__ghost");
        ghost.style.width = `${r.width}px`;
        el.append(ghost);
        setDrag(d);
        setTouched(true);
      }
      ev.preventDefault();
      const box = el.getBoundingClientRect();
      ghost.style.transform = `translate(${ev.clientX - box.left - start.ox}px, ${ev.clientY - box.top - start.oy}px) rotate(-1.5deg)`;
      const cell = (document.elementFromPoint(ev.clientX, ev.clientY) as HTMLElement | null)?.closest<HTMLElement>("[data-cell]");
      setOver(cell && el.contains(cell) ? Number(cell.dataset.cell) : null);
    };
    const stop = (drop: boolean) => {
      active.current = null;
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", cancel);
      document.removeEventListener("keydown", esc);
      window.removeEventListener("blur", cancel);
      // Not moved: a click – the card's details open under it, or close again; Auto carries on
      if (!ghost) {
        if (paused) resume.current();
        if (drop) toggleInfo(from, d);
        return;
      }
      const j = live.current.over;
      const ok = drop && j !== null && live.current.fits(j, d);
      if (ok) {
        ghost.remove();
        live.current.drop(j, d);
      } else {
        // Not dropped where it fits: the card glides back to where it came from, so it's clear nothing moved
        const box = el.getBoundingClientRect();
        const back = from.getBoundingClientRect();
        const g = ghost;
        g.animate([{ transform: g.style.transform }, { transform: `translate(${back.left - box.left}px, ${back.top - box.top}px)` }], {
          duration: 260,
          easing: "cubic-bezier(0.32, 0.72, 0.24, 1)",
          fill: "forwards",
        }).onfinish = () => g.remove();
        window.setTimeout(() => g.remove(), 400);
      }
      setDrag(null);
      setOver(null);
    };
    const up = () => stop(true);
    const cancel = () => stop(false);
    const esc = (ev: KeyboardEvent) => ev.key === "Escape" && stop(false);
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", cancel);
    document.addEventListener("keydown", esc);
    window.addEventListener("blur", cancel);
    active.current = stop;
  };


  // Keyboard: Enter opens a card's details; Space picks it up, the arrows choose a session (left and right a day,
  // up and down a session), Space or Enter drops it there, Escape puts it back. A polite live region says where it is
  const uid = useId();
  const [said, setSaid] = useState("");
  const kbd = useRef<{ d: Drag; at: number; from: HTMLElement } | null>(null);
  const focusKey = useRef<string | null>(null);
  useEffect(() => {
    const key = focusKey.current;
    const el = key && root.current?.querySelector<HTMLElement>(`[data-chip="${CSS.escape(key)}"]`);
    if (el) {
      focusKey.current = null;
      el.focus();
    }
  });
  const dayName = (d: number) => {
    const x = days[d];
    return typeof x === "string" ? x : [x?.name, x?.date].filter((v) => v !== undefined).join(" ");
  };
  const placeName = (j: number) => `${dayName(Math.floor(j / S))}, ${sessions[j % S]}`;
  const whyNot = (j: number, d: Drag) =>
    d.kind === "card" && j === d.from
      ? "it's already here"
      : j < nowIndex
        ? "that session is over"
        : cells[j].filter((c) => !(d.kind === "card" && c.key === d.key)).length >= PER_CELL
          ? "it's full"
          : "not enough of its limit left";
  const taskOf = (d: Drag) => (d.kind === "card" ? cards.find((c) => c.key === d.key)?.task : stack.find((t) => t.id === d.id));
  const endKbd = () => {
    kbd.current = null;
    setDrag(null);
    setOver(null);
  };
  const pickUp = (d: Drag, el: HTMLElement) => {
    if (runningNow.current) {
      halt.current = true;
      setMode("manual");
    }
    setInfo(null);
    const firstOpen = Array.from({ length: cellCount }, (_, j) => j).find((j) => live.current.fits(j, d));
    const at = d.kind === "card" ? d.from : (firstOpen ?? Math.max(0, nowIndex));
    kbd.current = { d, at, from: el };
    setDrag(d);
    setOver(at);
    setTouched(true);
    setSaid(`Picked up ${taskOf(d)?.title ?? "the task"}. Arrow keys choose a session, Space drops it, Escape cancels. ${placeName(at)}.`);
  };
  useEffect(() => {
    if (!drag || !kbd.current) return;
    const onKey = (e: KeyboardEvent) => {
      const k = kbd.current;
      if (!k) return;
      const step = e.key === "ArrowRight" ? S : e.key === "ArrowLeft" ? -S : e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (step) {
        const j = k.at + step;
        if (j >= 0 && j < cellCount) {
          k.at = j;
          setOver(j);
          setSaid(`${placeName(j)} – ${live.current.fits(j, k.d) ? "room to drop" : `can't drop, ${whyNot(j, k.d)}`}`);
        }
      } else if (e.key === " " || e.key === "Enter") {
        if (live.current.fits(k.at, k.d)) {
          const task = taskOf(k.d);
          live.current.drop(k.at, k.d);
          if (task) focusKey.current = `${task.id}@${k.at}`;
          setSaid(`Moved to ${placeName(k.at)}`);
          endKbd();
        } else setSaid(`Can't drop here – ${whyNot(k.at, k.d)}`);
      } else if (e.key === "Escape" || e.key === "Tab") {
        if (e.key === "Escape") k.from.focus();
        setSaid("Cancelled – it's back where it was");
        endKbd();
        if (e.key === "Tab") return;
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag]);
  const keys = (e: React.KeyboardEvent<HTMLElement>, d: Drag, movable: boolean) => {
    if (e.target !== e.currentTarget || kbd.current) return;
    if (e.key === "Enter") {
      e.preventDefault();
      toggleInfo(e.currentTarget, d);
    } else if (e.key === " " && movable) {
      e.preventDefault();
      pickUp(d, e.currentTarget);
    }
  };

  // The details of the open card
  const details = () => {
    if (!info) return null;
    const of = info.of;
    const c = of.kind === "card" ? cards.find((x) => x.key === of.key) : undefined;
    const task = c?.task ?? (of.kind === "task" ? stack.find((t) => t.id === of.id) : undefined);
    if (!task) return null;
    const dayOf = (d: number) => {
      const x = days[d];
      return typeof x === "string" ? x : [x.name, x.date].filter((v) => v !== undefined).join(" ");
    };
    const past = c ? c.cell < nowIndex : false;
    const when = c ? `${dayOf(Math.floor(c.cell / S))} · ${sessions[c.cell % S]}` : "Not scheduled yet";
    const part = c && c.parts > 1 ? `Part ${c.part} of ${c.parts} · ${pct((c.usage / limit) * 100)} of the session` : c ? `${pct((c.usage / limit) * 100)} of the session` : null;
    const whole = size(task) / limit;
    const hint = past ? "This session is over" : c ? "Drag it to another session to move it" : nope.includes(task.id) ? "No session has room for it this week" : "Drag it into a session to book it";
    return (
      <div className="ui-sch__info" role="dialog" aria-label={task.title} style={{ left: info.left, top: info.top, width: INFO_W }}>
        <div className="ui-sch__info-head">
          <Mark logo={task.logo} title={task.title} />
          <span className="ui-sch__info-title">{task.title}</span>
        </div>
        {task.detail && <p className="ui-sch__info-text">{task.detail}</p>}
        <dl className="ui-sch__info-rows">
          {task.agent && (
            <>
              <dt>Agent</dt>
              <dd>{task.agent}</dd>
            </>
          )}
          <dt>Session</dt>
          <dd>{when}</dd>
          {(task.stats ?? []).slice(0, 2).map((st, k) => (
            <Fragment key={k}>
              <dt>{st.label ? st.label[0].toUpperCase() + st.label.slice(1) : st.icon[0].toUpperCase() + st.icon.slice(1)}</dt>
              <dd>{st.value}</dd>
            </Fragment>
          ))}
          <dt>Needs</dt>
          <dd>{part ?? (whole > 1 ? `${pct(whole * 100)} · split over ${Math.ceil(whole)} sessions` : `${pct(whole * 100)} of a session`)}</dd>
        </dl>
        <p className="ui-sch__info-hint">{hint}</p>
      </div>
    );
  };

  return (
    <div
      ref={root}
      className={["ui-sch", className].filter(Boolean).join(" ")}
      data-dragging={drag ? "" : undefined}
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      style={{ "--ui-sch-days": days.length } as CSSProperties}
    >
      {/* React 19 hoists this into <head> once, no matter how many instances render */}
      <p className="ui-sch__sr" aria-live="polite">
        {said}
      </p>
      <p id={`${uid}-help`} hidden>
        Enter shows the details. Space picks it up to move it.
      </p>
      <p id={`${uid}-help-past`} hidden>
        Enter shows the details. This session is over, so it can't be moved.
      </p>
      <style href="ui-scheduled-runs" precedence="default">
        {css}
      </style>

      <div className="ui-sch__bar">
        <div className="ui-sch__heading">
          <span className="ui-sch__title">{title}</span>
          {note && <span className="ui-sch__note">{note}</span>}
        </div>
        <div className="ui-sch__tools">
          {crew.length > 0 && (
            <div className="ui-sch__crew" data-open={agent !== null || undefined} role="group" aria-label="Show one agent's tasks">
              {crew.map((a, k) => (
                <button
                  key={a.name}
                  type="button"
                  className="ui-sch__agent"
                  data-on={agent === a.name || undefined}
                  aria-pressed={agent === a.name}
                  aria-label={a.name}
                  title={agent === a.name ? undefined : a.name}
                  style={{ zIndex: crew.length - k }}
                  onClick={() => pick(a.name)}
                >
                  <span className="ui-sch__agent-logo" aria-hidden="true">
                    {a.logo ?? Array.from(a.name.trim())[0]?.toUpperCase()}
                  </span>
                  <span className="ui-sch__agent-name" aria-hidden="true">
                    {a.name}
                  </span>
                </button>
              ))}
            </div>
          )}
          <span className="ui-sch__total">
            {count} {count === 1 ? "task" : "tasks"}
          </span>
          <div
            className="ui-sch__modes"
            role="radiogroup"
            aria-label="Scheduling"
            onKeyDown={(e) => {
              if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return;
              e.preventDefault();
              const next = mode === "auto" ? "manual" : "auto";
              switchTo(next);
              e.currentTarget.querySelector<HTMLElement>(`[data-mode="${next}"]`)?.focus();
            }}
          >
            {(["auto", "manual"] as const).map((m) => (
              <button key={m} type="button" role="radio" data-mode={m} aria-checked={mode === m} tabIndex={mode === m ? 0 : -1} onClick={() => switchTo(m)}>
                {m === "auto" && <SparkIcon />}
                {m === "auto" ? "Auto" : "Manual"}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="ui-sch__body">
        {/* The stack */}
        <section className="ui-sch__stack" aria-label="To schedule">
          <header className="ui-sch__stack-head">
            <span>To schedule</span>
            <span className="ui-sch__count">{left}</span>
          </header>
          <ul className="ui-sch__cards">
            {stack.map((t, ti) => {
              const gone = inDays.has(t.id) || flying?.id === t.id;
              const none = nope.includes(t.id);
              return (
                <li key={`${t.id}:${ti}`} className="ui-sch__slot" data-gone={gone || undefined}>
                  <div
                    className="ui-sch__tile ui-sch__card"
                    data-card={t.id}
                    data-dim={dim(t) || undefined}
                    data-flying={flying?.id === t.id || undefined}
                    data-held={(drag?.kind === "task" && drag.id === t.id) || undefined}
                    data-movable={!gone || undefined}
                    data-open={(info?.of.kind === "task" && info.of.id === t.id) || undefined}
                    onPointerDown={(e) => !gone && grab(e, { kind: "task", id: t.id }, true)}
                    tabIndex={gone ? -1 : 0}
                    role="button"
                    aria-describedby={`${uid}-help`}
                    aria-expanded={info?.of.kind === "task" && info.of.id === t.id}
                    onKeyDown={(e) => !gone && keys(e, { kind: "task", id: t.id }, true)}
                  >
                    <span className="ui-sch__tile-top">
                      <Mark logo={t.logo} title={t.title} />
                      <span className="ui-sch__tile-title" title={t.title}>
                        {t.title}
                      </span>
                    </span>
                    <span className="ui-sch__tile-meta" data-nope={none || undefined}>
                      {none ? (Number.isFinite(t.usage) ? "No room this week" : "No usage set – can't schedule") : [t.agent, t.detail].filter(Boolean).join(" · ")}
                    </span>
                    <Stats task={t} share={share(t.usage, limit)} />
                  </div>
                </li>
              );
            })}
          </ul>
          <p className="ui-sch__empty" data-show={left === 0 || undefined} aria-hidden={left > 0}>
            Everything's scheduled
          </p>
        </section>

        {/* The days */}
        <div className="ui-sch__scroll">
          <div className="ui-sch__week" role="grid" aria-label={title}>
            <div role="row" className="ui-sch__row ui-sch__row--head">
              <span aria-hidden="true" />
              {days.map((d, i) => {
                const name = typeof d === "string" ? d : d.name;
                const date = typeof d === "string" ? undefined : d.date;
                return (
                  <span key={i} role="columnheader" className="ui-sch__day" data-today={i === now.day || undefined}>
                    {name}
                    {date !== undefined && <b>{date}</b>}
                  </span>
                );
              })}
            </div>
            {sessions.map((s, si) => (
              <div role="row" key={si} className="ui-sch__row">
                <span role="rowheader" className="ui-sch__time">
                  {s}
                </span>
                {days.map((_, di) => {
                  const i = di * S + si;
                  const list = cells[i];
                  const used = fill(i);
                  const extra = list.length - PER_CELL;
                  const target = drag !== null && !(drag.kind === "card" && drag.from === i);
                  const open = target && fits(i, drag);
                  const free = Math.max(0, 100 - fill(i));
                  const why = !target || open ? null : i < nowIndex ? "Over" : list.length >= PER_CELL ? "Full" : free < 1 ? "Full" : `Only ${pct(free)} left`;
                  return (
                    <div
                      key={di}
                      role="gridcell"
                      className="ui-sch__cell"
                      data-cell={i}
                      data-past={i < nowIndex || undefined}
                      data-blocked={(target && !open) || undefined}
                      data-over={(open && over === i) || undefined}
                      title={`${pct(used)} of the session limit booked`}
                    >
                      <ul className="ui-sch__chips">
                        {list.slice(0, extra > 0 ? PER_CELL - 1 : PER_CELL).map((c, ci) => (
                          <li
                            key={`${c.key}:${ci}`}
                            className="ui-sch__tile ui-sch__chip"
                            data-chip={c.key}
                            data-dim={dim(c.task) || undefined}
                            data-landing={c.key === flying?.key || undefined}
                            data-fresh={fresh.includes(c.key) || undefined}
                            data-held={(drag?.kind === "card" && drag.key === c.key) || undefined}
                            data-movable={i >= nowIndex || undefined}
                            data-open={(info?.of.kind === "card" && info.of.key === c.key) || undefined}
                            onPointerDown={(e) => grab(e, { kind: "card", key: c.key, from: i, usage: c.usage }, i >= nowIndex)}
                            tabIndex={c.key === flying?.key ? -1 : 0}
                            role="button"
                            aria-describedby={i >= nowIndex ? `${uid}-help` : `${uid}-help-past`}
                            aria-expanded={info?.of.kind === "card" && info.of.key === c.key}
                            onKeyDown={(e) => keys(e, { kind: "card", key: c.key, from: i, usage: c.usage }, i >= nowIndex)}
                            title={`${c.task.title}${c.parts > 1 ? ` – part ${c.part} of ${c.parts}` : ""} · ${pct((c.usage / limit) * 100)}`}
                          >
                            <span className="ui-sch__tile-top">
                              <Mark logo={c.task.logo} title={c.task.title} />
                              <span className="ui-sch__tile-title">{c.task.title}</span>
                              {c.parts > 1 && (
                                <span className="ui-sch__tile-part">
                                  {c.part}/{c.parts}
                                </span>
                              )}
                            </span>
                            <span className="ui-sch__tile-meta" title={c.task.detail}>
                              {[c.task.agent, c.task.detail].filter(Boolean).join(" · ")}
                            </span>
                            <Stats task={c.task} share={pct((c.usage / limit) * 100)} />
                          </li>
                        ))}
                        {extra > 0 && <li className="ui-sch__more">+{extra + 1} more</li>}
                      </ul>
                      {/* While dragging: why this session can't take the card */}
                      {why && (
                        <span className="ui-sch__why" aria-hidden="true">
                          {why}
                        </span>
                      )}
                      {/* Now: a red line between the sessions that are over and the one running */}
                      {i === nowIndex && <span className="ui-sch__now" aria-hidden="true" />}
                      {/* How much of the session's limit is booked */}
                      <span className="ui-sch__use" aria-hidden="true">
                        <i style={{ width: `${used}%` }} />
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
      {info && details()}
    </div>
  );
}

/** The third line of a card: one or two counts with their icon, and the task's share of the session as a small tag */
function Stats({ task, share }: { task: ScheduledTask; share: string }) {
  return (
    <span className="ui-sch__tile-stats">
      {(task.stats ?? []).slice(0, 2).map((st, k) => (
        <span key={k} className="ui-sch__stat" aria-label={`${st.value} ${st.label ?? st.icon}`}>
          <StatIcon icon={st.icon} />
          {stat(st.value)}
        </span>
      ))}
      <span className="ui-sch__tag">{share}</span>
    </span>
  );
}

function StatIcon({ icon }: { icon: ScheduledStatIcon }) {
  const d: Record<ScheduledStatIcon, ReactNode> = {
    files: (
      <>
        <path d="M4 2.5h5l3 3v8H4z" />
        <path d="M9 2.5v3h3" />
      </>
    ),
    pr: (
      <>
        <circle cx="4.5" cy="3.75" r="1.5" />
        <circle cx="4.5" cy="12.25" r="1.5" />
        <circle cx="11.5" cy="12.25" r="1.5" />
        <path d="M4.5 5.25v5.5M11.5 10.75V8a2 2 0 0 0-2-2H7.5" />
      </>
    ),
    tests: (
      <>
        <circle cx="8" cy="8" r="5.5" />
        <path d="m5.75 8.25 1.5 1.5 3-3.25" />
      </>
    ),
    messages: <path d="M3 3.5h10v7.5H7.5L4.5 13.5V11H3z" />,
    issues: (
      <>
        <circle cx="8" cy="8" r="5.5" />
        <circle cx="8" cy="8" r="1" fill="currentColor" />
      </>
    ),
    links: <path d="m6.5 9.5 3-3M5.75 7.25l-1 1a2.12 2.12 0 0 0 3 3l1-1M10.25 8.75l1-1a2.12 2.12 0 0 0-3-3l-1 1" />,
  };
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
      {d[icon]}
    </svg>
  );
}

function Mark({ logo, title }: { logo?: ReactNode; title: string }) {
  return (
    <span className="ui-sch__mark" aria-hidden="true">
      {logo ?? Array.from(title.trim())[0]?.toUpperCase()}
    </span>
  );
}

function SparkIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.75c.3 2.9 1.35 3.95 4.25 4.25C9.35 6.3 8.3 7.35 8 10.25 7.7 7.35 6.65 6.3 3.75 6 6.65 5.7 7.7 4.65 8 1.75Z" fill="currentColor" />
      <path d="M12.25 9.5c.15 1.3.6 1.75 1.9 1.9-1.3.15-1.75.6-1.9 1.9-.15-1.3-.6-1.75-1.9-1.9 1.3-.15 1.75-.6 1.9-1.9Z" fill="currentColor" />
    </svg>
  );
}

const css = /* css */ `
/* Colors, sizes and motion as variables – override them on .ui-sch */
.ui-sch {
  --ui-sch-tray: var(--aui-subtle, #f0f0f0);
  --ui-sch-card: #ffffff;
  --ui-sch-strong: var(--aui-ink, #171717);
  --ui-sch-ink: var(--aui-ink, #171717);
  --ui-sch-text: var(--aui-muted, #6b6b6b);
  --ui-sch-muted: var(--aui-muted, #8a8a8a);
  --ui-sch-faint: var(--aui-placeholder, #b5b5b5);
  --ui-sch-line: var(--aui-border, #ececec);
  --ui-sch-lane: var(--aui-subtle, #f4f4f4);
  --ui-sch-well: var(--aui-subtle, #fafafa);
  --ui-sch-edge: #ececec;
  --ui-sch-accent: var(--aui-blue, #4fb0fe);
  --ui-sch-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-sch-accent-bg: #edf7ff;
  --ui-sch-drop: color-mix(in srgb, var(--aui-blue, #0190fe) 45%, transparent);
  --ui-sch-hatch: rgba(0, 0, 0, 0.05);
  --ui-sch-meter: #c2c2c2;
  --ui-sch-track: #ededed;
  --ui-sch-now: var(--aui-red, #f04438);
  --ui-sch-track-2: rgba(0, 0, 0, 0.06);
  --ui-sch-amber: var(--aui-warning, #b25e00);
  --ui-sch-shadow: 0 0 0 1px #ececec, 0 1px 2px rgba(0, 0, 0, 0.04);
  --ui-sch-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  position: relative;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  container: ui-sch / inline-size;
  padding: 4px;
  border-radius: calc(var(--aui-radius-lg, 16px) + 4px);
  background: var(--ui-sch-tray);
  font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  line-height: 20px;
  letter-spacing: -0.006em;
  color: var(--ui-sch-text);
  -webkit-font-smoothing: antialiased;
}
.ui-sch *, .ui-sch *::before, .ui-sch *::after { box-sizing: border-box; }
.ui-sch ul { margin: 0; padding: 0; list-style: none; }
:where(.ui-sch) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; letter-spacing: inherit; cursor: pointer; }
.ui-sch button:focus-visible { outline: 2px solid var(--ui-sch-focus); outline-offset: 2px; }

/* ----- Heading and the button ----- */
.ui-sch__bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; }
.ui-sch__heading { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ui-sch__title { font-size: 15px; font-weight: 500; line-height: 24px; color: var(--ui-sch-strong); white-space: nowrap; }
.ui-sch__note { overflow: hidden; font-size: 12px; color: var(--ui-sch-muted); white-space: nowrap; text-overflow: ellipsis; }
/* Right of the heading: the agents, the task count and Auto / Manual */
.ui-sch__bar { flex-wrap: wrap; }
.ui-sch__tools { display: flex; align-items: center; gap: 12px; margin-left: auto; }
.ui-sch__crew { display: flex; align-items: center; padding-left: 9px; }
.ui-sch__agent { position: relative; display: inline-flex; align-items: center; height: 26px; margin-left: -9px; padding: 0 5px; border-radius: var(--aui-radius-sm, 7px); background: var(--ui-sch-card) !important; box-shadow: var(--ui-sch-shadow); transition: margin-left 380ms var(--ui-sch-ease), transform 160ms ease, opacity 200ms ease; }
.ui-sch__crew[data-open] .ui-sch__agent { margin-left: 4px; }
.ui-sch__crew[data-open] .ui-sch__agent:not([data-on]) { opacity: 0.6; }
.ui-sch__agent:hover { transform: translateY(-1px); }
.ui-sch__agent-logo { display: grid; flex: none; place-items: center; width: 16px; height: 16px; font-size: 10px; font-weight: 500; color: var(--ui-sch-ink); }
.ui-sch__agent-logo > svg { width: 14px; height: 14px; }
/* The picked agent's name slides out of its logo */
.ui-sch__agent-name { max-width: 0; overflow: hidden; font-size: 12px; font-weight: 500; line-height: 16px; color: var(--ui-sch-ink); white-space: nowrap; opacity: 0; transition: max-width 380ms var(--ui-sch-ease), margin 380ms var(--ui-sch-ease), opacity 240ms ease; }
.ui-sch__agent[data-on] .ui-sch__agent-name { max-width: 120px; margin: 0 3px 0 6px; opacity: 1; }
.ui-sch__total { font-size: 12px; color: var(--ui-sch-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
/* Auto / Manual: a gray track with the picked one on white */
.ui-sch__modes { display: flex; padding: 2px; border-radius: 8px; background: var(--ui-sch-track-2); }
.ui-sch__modes > button { display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 10px; border-radius: 6px; font-size: 12.5px !important; font-weight: 500; color: var(--ui-sch-text) !important; transition: background-color 160ms ease, color 160ms ease, box-shadow 160ms ease; }
.ui-sch__modes > button > svg { width: 12px; height: 12px; }
.ui-sch__modes > button:focus-visible { outline-offset: -2px; }
.ui-sch__modes > button[aria-checked="true"] { background: var(--aui-surface, var(--ui-sch-card)) !important; color: var(--ui-sch-strong) !important; box-shadow: var(--ui-sch-shadow); }

.ui-sch__body { display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 12px; align-items: stretch; }

/* ----- The stack ----- */
/* The column keeps its size while the cards leave it */
.ui-sch__stack { position: relative; min-height: 240px; padding: 4px; overflow: hidden; border-radius: 14px; background: var(--ui-sch-lane); }
.ui-sch__stack-head { display: flex; align-items: center; justify-content: space-between; height: 30px; padding: 0 6px 0 8px; font-size: 11.5px; font-weight: 500; color: var(--ui-sch-muted); }
.ui-sch__count { display: grid; place-items: center; min-width: 20px; height: 18px; padding: 0 5px; border-radius: 6px; background: color-mix(in srgb, var(--aui-purple, #a651f0) 6%, transparent); font-size: 11px; color: var(--ui-sch-text); font-variant-numeric: tabular-nums; }
.ui-sch__cards { display: grid; }
/* Many tasks waiting: the stack scrolls inside, it never stretches the board */
.ui-sch__body > .ui-sch__stack { display: flex; flex-direction: column; height: 0; min-height: max(100%, 240px); }
/* A little room inside the scroller, so an opened card's edge, its shadow and the focus ring aren't cut */
.ui-sch__stack > .ui-sch__cards { flex: 1; min-height: 0; margin: 0 -4px -4px; padding: 4px; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.ui-sch__tile:focus-visible { outline: 2px solid var(--ui-sch-focus); outline-offset: 2px; }
.ui-sch__sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
/* A card that leaves folds its row away, so the ones below slide up */
.ui-sch__slot { height: 68px; transition: height 420ms var(--ui-sch-ease) 140ms; }
/* A card that left stays in the markup with no height – it must not catch presses meant for the card now under it */
.ui-sch__slot[data-gone] { height: 0; pointer-events: none; }
.ui-sch__slot[data-gone] > .ui-sch__card { opacity: 0; visibility: hidden; pointer-events: none; transition: opacity 160ms ease, visibility 0s linear 160ms; }
.ui-sch__card[data-flying] { visibility: hidden; }
.ui-sch__card[data-movable] { cursor: grab; touch-action: none; user-select: none; }
.ui-sch__card[data-held] { opacity: 0.35; }

/* A task – the same card in the stack and in the days: title, then who runs it and its share of a session */
.ui-sch__tile { display: grid; align-content: center; gap: 3px; height: 64px; padding: 0 8px 0 6px; overflow: hidden; border-radius: 7px; background: var(--aui-surface, var(--ui-sch-card)); box-shadow: var(--aui-shadow-card, var(--ui-sch-shadow)); }
.ui-sch__tile-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.ui-sch__tile-title { flex: 1; min-width: 0; overflow: hidden; font-size: 11.5px; font-weight: 500; line-height: 15px; color: var(--ui-sch-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-sch__tile-part { flex: none; font-size: 10px; line-height: 15px; color: var(--ui-sch-muted); font-variant-numeric: tabular-nums; }
.ui-sch__tile-meta { overflow: hidden; padding-left: 24px; font-size: 10.5px; line-height: 14px; color: var(--ui-sch-muted); white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.ui-sch__tile-meta[data-nope] { color: var(--ui-sch-amber); }
/* In the stack there's room for two lines under the title */
.ui-sch__card { height: 64px; }
/* Third line: counts with their icon, the share as a tag on the right */
.ui-sch__tile-stats { display: flex; align-items: center; gap: 10px; min-width: 0; height: 16px; padding-left: 24px; font-size: 10.5px; line-height: 16px; color: var(--ui-sch-muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.ui-sch__stat { display: inline-flex; align-items: center; gap: 3px; }
.ui-sch__stat > svg { flex: none; width: 12px; height: 12px; }
.ui-sch__tag { margin-left: auto; padding: 0 5px; border-radius: 4px; background: var(--ui-sch-track-2); font-size: 10px; line-height: 15px; color: var(--ui-sch-text); }
.ui-sch__tile[data-open] { box-shadow: 0 0 0 1.5px var(--ui-sch-drop), var(--ui-sch-shadow); }

/* The details of a card, right under it – nothing in it to press, so presses go through to the cards it covers */
.ui-sch__info { position: absolute; z-index: 7; display: grid; pointer-events: none; gap: 8px; padding: 12px; border-radius: 10px; background: var(--aui-overlay, var(--ui-sch-card)); box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.08), 0 14px 32px -10px color-mix(in srgb, var(--aui-purple, #a651f0) 24%, transparent), 0 2px 6px color-mix(in srgb, var(--aui-purple, #a651f0) 5%, transparent); transform-origin: top left; animation: ui-sch-pop 180ms var(--ui-sch-ease) both; }
.ui-sch__info-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.ui-sch__info-title { min-width: 0; font-size: 13px; font-weight: 500; line-height: 18px; color: var(--ui-sch-strong); overflow-wrap: anywhere; }
.ui-sch__info-text { margin: 0; font-size: 12px; line-height: 17px; color: var(--ui-sch-text); }
.ui-sch__info-rows { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; margin: 0; padding-top: 8px; border-top: 0.5px solid var(--ui-sch-line); font-size: 12px; line-height: 16px; }
.ui-sch__info-rows dt { color: var(--ui-sch-muted); }
.ui-sch__info-rows dd { margin: 0; color: var(--ui-sch-ink); font-variant-numeric: tabular-nums; }
.ui-sch__info-hint { margin: 0; font-size: 11px; line-height: 15px; color: var(--ui-sch-faint); }
@keyframes ui-sch-pop { from { opacity: 0; transform: translateY(-4px) scale(0.98); } }
/* Another agent's task while one is picked */
.ui-sch__tile { cursor: pointer; transition: opacity 240ms ease; }
.ui-sch__tile[data-dim] { opacity: 0.35; }
.ui-sch__tile .ui-sch__mark, .ui-sch__info .ui-sch__mark { width: 18px; height: 18px; border-radius: 5px; }
.ui-sch__tile .ui-sch__mark > svg, .ui-sch__info .ui-sch__mark > svg { width: 12px; height: 12px; }
.ui-sch__empty { position: absolute; inset: 34px 4px 4px; display: grid; place-items: center; margin: 0; font-size: 12px; color: var(--ui-sch-faint); opacity: 0; transition: opacity 300ms ease 300ms; pointer-events: none; }
.ui-sch__empty[data-show] { opacity: 1; }

/* A logo in a small white square */
.ui-sch__mark { display: grid; flex: none; place-items: center; width: 16px; height: 16px; overflow: hidden; border-radius: 4px; background: var(--ui-sch-card); box-shadow: var(--ui-sch-shadow); font-size: 9px; font-weight: 500; color: var(--ui-sch-ink); }
.ui-sch__mark > svg { width: 10px; height: 10px; }

/* The card in the air – sized by the animation, from the card to its place in the week */
.ui-sch__flier { position: absolute; z-index: 5; pointer-events: none; }

/* ----- The week ----- */
.ui-sch__scroll { min-width: 0; overflow-x: auto; user-select: none; }
.ui-sch__week { display: grid; gap: 4px; min-width: calc(38px + var(--ui-sch-days) * 128px); }
.ui-sch__row { display: grid; grid-template-columns: 34px repeat(var(--ui-sch-days), minmax(0, 1fr)); gap: 4px; }
.ui-sch__row--head { height: 30px; align-items: center; }
.ui-sch__day { display: flex; align-items: baseline; gap: 4px; height: 26px; padding: 5px 8px 0; border-radius: 8px; background: var(--ui-sch-well); box-shadow: inset 0 0 0 0.5px var(--ui-sch-line); font-size: 10px; font-weight: 500; line-height: 16px; letter-spacing: 0.5px; text-transform: uppercase; color: var(--ui-sch-muted); }
.ui-sch__day b { font-size: 12px; font-weight: 500; letter-spacing: 0; color: var(--ui-sch-text); font-variant-numeric: tabular-nums; }
.ui-sch__time { padding-top: 6px; font-size: 11px; line-height: 16px; color: var(--ui-sch-faint); font-variant-numeric: tabular-nums; }

.ui-sch__cell { position: relative; display: flex; flex-direction: column; min-width: 0; height: 156px; padding: 4px 4px 20px; border-radius: 10px; background: var(--ui-sch-well); box-shadow: inset 0 0 0 0.5px var(--ui-sch-line); }
.ui-sch__cell[data-past] { background: transparent; }
.ui-sch__cell[data-past] .ui-sch__chips { opacity: 0.45; }
/* While a card is dragged: sessions without room turn gray, the one under it lights up */
.ui-sch__cell { transition: background-color 160ms ease, box-shadow 160ms ease, opacity 160ms ease; }
.ui-sch__cell[data-blocked] { background: repeating-linear-gradient(135deg, var(--ui-sch-well) 0 6px, var(--ui-sch-hatch) 6px 7px); }
.ui-sch__cell[data-blocked] > :not(.ui-sch__why) { opacity: 0.45; }
.ui-sch__cell[data-over] { background: var(--ui-sch-accent-bg); box-shadow: inset 0 0 0 1px var(--ui-sch-drop); }
.ui-sch__chips { position: relative; z-index: 1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 3px; }
.ui-sch__chip[data-landing] { visibility: hidden; }
.ui-sch__chip[data-movable] { cursor: grab; touch-action: none; user-select: none; }
.ui-sch__chip[data-held] { opacity: 0.35; }
.ui-sch[data-dragging], .ui-sch[data-dragging] * { cursor: grabbing !important; }
/* The lifted copy that follows the pointer */
.ui-sch__ghost { position: absolute; top: 0; left: 0; z-index: 6; margin: 0; box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.08), 0 12px 24px -8px color-mix(in srgb, var(--aui-purple, #a651f0) 28%, transparent); pointer-events: none; animation: none; }
.ui-sch__chip[data-fresh] { animation: ui-sch-drop 460ms var(--ui-sch-ease) both; }
.ui-sch__more { height: 64px; padding-left: 6px; font-size: 11px; line-height: 64px; color: var(--ui-sch-muted); }

/* Now: a red line in the gap above the running session, with a dot on its left edge */
.ui-sch__now { position: absolute; top: -2px; right: 0; left: 0; z-index: 2; height: 1.5px; margin-top: -0.75px; background: var(--ui-sch-now); pointer-events: none; }
.ui-sch__now::before { content: ""; position: absolute; top: 50%; left: -4px; width: 8px; height: 8px; border-radius: 50%; background: var(--ui-sch-now); transform: translateY(-50%); }

/* How much of the session's limit is booked – one bar at the foot of the session */
.ui-sch__use { position: absolute; right: 8px; bottom: 9px; left: 8px; height: 4px; overflow: hidden; border-radius: 2px; background: var(--ui-sch-track); }
.ui-sch__use > i { display: block; height: 100%; border-radius: inherit; background: var(--ui-sch-meter); transition: width 520ms var(--ui-sch-ease); }
.ui-sch__cell[data-past] .ui-sch__use > i { opacity: 0.5; }

.ui-sch__why { position: absolute; top: 50%; left: 50%; z-index: 3; padding: 2px 8px; border-radius: 6px; background: var(--ui-sch-card); box-shadow: var(--ui-sch-shadow); font-size: 11px; font-weight: 500; line-height: 16px; color: var(--ui-sch-text); white-space: nowrap; transform: translate(-50%, -50%); pointer-events: none; animation: ui-sch-pop 140ms ease both; }

@keyframes ui-sch-drop { from { opacity: 0; transform: translateY(-6px) scale(0.96); } }

/* Narrow: the stack on top, the week scrolls sideways */
@container ui-sch (max-width: 640px) {
  .ui-sch__body > .ui-sch__stack { height: auto; min-height: 0; }
  .ui-sch__stack > .ui-sch__cards { max-height: 320px; }
  .ui-sch__body { grid-template-columns: minmax(0, 1fr); }
  .ui-sch__cards { grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); column-gap: 4px; }
}

/* ----- Classic: the heading and tools sit on the gray tray, the stack and the days on one white card ----- */
.ui-sch__bar { min-height: 48px; margin-bottom: 0; padding: 6px 8px 8px 12px; }
.ui-sch__title { font-weight: 600; }
.ui-sch__note { font-size: 12.5px; }
.ui-sch__body { padding: 10px; border-radius: var(--aui-radius-lg, 16px); background: var(--aui-surface, var(--ui-sch-card)); box-shadow: var(--aui-shadow-card, var(--ui-sch-shadow)); }
.ui-sch__stack { border-radius: calc(var(--aui-radius-lg, 16px) - 4px); }
.ui-sch__tile { border-radius: calc(var(--aui-radius-lg, 16px) - 6px); }
.ui-sch__tile-title { font-size: 12px; }
.ui-sch__tile-meta, .ui-sch__tile-stats { font-size: 11.5px; }
.ui-sch__mark { box-shadow: inset 0 0 0 1px var(--ui-sch-line); }
.ui-sch__cell { border-radius: calc(var(--aui-radius-lg, 16px) - 4px); background: var(--ui-sch-well); box-shadow: inset 0 0 0 1px var(--aui-border, #f0f0f0); }
.ui-sch__day { border-radius: calc(var(--aui-radius-lg, 16px) - 6px); background: var(--ui-sch-well); box-shadow: inset 0 0 0 1px var(--aui-border, #f0f0f0); font-size: 10.5px; }
.ui-sch__tag { border-radius: 999px; }
.ui-sch__modes { padding: 3px; border-radius: var(--aui-radius, 10px); background: rgba(0, 0, 0, 0.06); }
.ui-sch__modes > button { height: 26px; padding: 0 11px; border-radius: calc(var(--aui-radius, 10px) - 3px); font-size: 13px !important; }
.ui-sch__modes > button[aria-checked="true"] { box-shadow: 0 0 0 1px var(--aui-border, #e4e4e4), 0 1px 2px rgba(0, 0, 0, 0.06); }
.ui-sch__count { border-radius: 999px; }
.ui-sch__info { border-radius: calc(var(--aui-radius-lg, 16px) - 2px); box-shadow: 0 0 0 1px var(--aui-border, #ececec), 0 14px 32px -10px color-mix(in srgb, var(--aui-purple, #a651f0) 22%, transparent); }
.ui-sch__why { border-radius: 999px; }

@media (prefers-reduced-motion: reduce) {
  .ui-sch *, .ui-sch *::before, .ui-sch *::after { animation: none !important; transition: none !important; }
}

/* Dark mode: switches when an ancestor (usually <html>) has the class dark or data-theme="dark" */
:where(.dark, [data-theme="dark"]) .ui-sch {
  --ui-sch-tray: var(--aui-subtle, #141416);
  --ui-sch-card: #1c1c1f;
  --ui-sch-strong: var(--aui-ink, #ffffff);
  --ui-sch-ink: var(--aui-ink, rgba(255, 255, 255, 0.9));
  --ui-sch-text: var(--aui-muted, rgba(255, 255, 255, 0.62));
  --ui-sch-muted: var(--aui-muted, rgba(255, 255, 255, 0.45));
  --ui-sch-faint: var(--aui-placeholder, rgba(255, 255, 255, 0.28));
  --ui-sch-line: var(--aui-border, rgba(255, 255, 255, 0.08));
  --ui-sch-lane: var(--aui-subtle, #161618);
  --ui-sch-well: var(--aui-subtle, rgba(255, 255, 255, 0.03));
  --ui-sch-edge: #2c2c31;
  --ui-sch-accent: var(--aui-blue, #4fb0fe);
  --ui-sch-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-sch-accent-bg: color-mix(in srgb, var(--aui-blue, #4fb0fe) 10%, transparent);
  --ui-sch-drop: color-mix(in srgb, var(--aui-blue, #4fb0fe) 50%, transparent);
  --ui-sch-hatch: rgba(255, 255, 255, 0.06);
  --ui-sch-meter: #55555c;
  --ui-sch-track: rgba(255, 255, 255, 0.06);
  --ui-sch-now: var(--aui-red, #ff6b5f);
  --ui-sch-track-2: rgba(255, 255, 255, 0.07);
  --ui-sch-amber: var(--aui-amber, #e6c24d);
  --ui-sch-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.1), 0 1px 2px 0 rgba(0, 0, 0, 0.4);
}
:where(.dark, [data-theme="dark"]) .ui-sch__count { background: rgba(255, 255, 255, 0.08); }
:where(.dark, [data-theme="dark"]) .ui-sch__cell, :where(.dark, [data-theme="dark"]) .ui-sch__day { box-shadow: inset 0 0 0 1px var(--aui-border, rgba(255, 255, 255, 0.06)); }
:where(.dark, [data-theme="dark"]) .ui-sch__modes { background: rgba(255, 255, 255, 0.07); }
`;
