"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

/*
 * Critical Path – what decides when an agent run ends, and what happens if a step gets faster, in a single
 * self-contained file. The classic style: rounder card with a hairline border, pill-shaped buttons and pills, firmer type. Every agent is a lane, every span a tinted bar on a shared timeline; thin curves show which
 * span waits for which. A span starts when everything it depends on has ended and the span before it on its lane
 * is done – the chain that ends last is the critical path: its spans in full tint and its arrows solid, the rest
 * fades back. A quiet line on top says how much of the run it is.
 *   · what-if: drag the end of any span to make it shorter or longer – every span that waits for it slides along,
 *     the end of the run moves, and the critical path hops to another chain when that one now ends last
 *   · drag a span up or down onto another lane to run it on that agent – it stops waiting for its old lane
 *   · a pill at the end says what it did ("Run ends 3.4 s earlier"), a faint line keeps the original end;
 *     edited spans keep a small dot, Reset brings everything back
 *   · click a span (or press Enter) for its card: name, agent, the duration before and after, its slack, what it
 *     waits for and unblocks – click it again, click elsewhere or press Esc to close it
 *   · keyboard: one tab stop, ←/→ along a lane, ↑/↓ across lanes, Enter selects, ⇧←/⇧→ shorten and lengthen in
 *     0.5 s steps, ⌥↑/⌥↓ move it to another lane, Esc deselects, R resets
 * The timeline always fits its width – it never scrolls sideways; narrow, the lanes keep only their pixel marks.
 * Cycles in the dependencies are broken, unknown ids are ignored. The styles are injected below.
 */

export type CriticalSpanKind = "llm" | "tool" | "agent";

export type CriticalSpan = {
  id: string;
  name: string;
  /** The lane (agent) it ran on */
  lane: string;
  kind: CriticalSpanKind;
  /** How long it took, in ms */
  duration: number;
  /**
   * When it started, in ms from the start of the run. Time it sat waiting after it could have started (a handoff,
   * a queue) is kept when the spans before it change. Leave it out and it starts as soon as it can.
   */
  start?: number;
  /** Ids of the spans it waits for – it starts when the last of them ends */
  deps?: string[];
  /** A small mark on the bar, e.g. the tool's logo */
  logo?: ReactNode;
  /** A few words shown on its card – the query, the file, the target */
  detail?: string;
  /** Tints it red */
  failed?: boolean;
};

export type CriticalLane = {
  id: string;
  name: string;
  /** The model it runs on – shown on the cards */
  model?: string;
  /** The model maker's logo, shown after the name */
  logo?: ReactNode;
  /** The pixel mark's color – the first lane is blue, the others take a palette */
  color?: string;
  /** A person: the full 9-square mark in the ink color */
  person?: boolean;
};

export type CriticalWhatIf = {
  /** Durations that differ from the original, by span id */
  durations: Record<string, number>;
  /** Spans moved to another lane, by span id */
  lanes: Record<string, string>;
  /** When the run ends now, and when it ended */
  end: number;
  baseEnd: number;
  /** The ids on the critical path, in order */
  critical: string[];
};

export type CriticalPathProps = {
  lanes: CriticalLane[];
  spans: CriticalSpan[];
  title?: string;
  /** The keyboard step for ⇧← / ⇧→, in ms (default 500) */
  step?: number;
  /** A quiet hint until the first edit – false hides it */
  hint?: ReactNode | false;
  /** Called after every edit and on reset */
  onChange?: (whatIf: CriticalWhatIf) => void;
  /** Formats every duration – defaults to "3.4 s", "1m 42s" */
  formatDuration?: (ms: number) => string;
  className?: string;
};

/* ---------- Helpers ---------- */

/* Geometry, px */
const LANE = 36;
const AXIS = 28;
const FOOT = 36;
const BAR = 22;
/* Lines: corners round up to 6px, down to 2px – tighter than that, the line drops onto the target's edge */
const LINE_R = 6;
const MIN_R = 2;
/* Motion: a step cascades span by span; a drag follows closely, the deeper spans a little later */
const STEP_MS = 560;
const STEP_STAGGER = 46;
const DRAG_MS = 170;
const DRAG_DEPTH = 45;
const SNAP = 100;

const KIND: Record<CriticalSpanKind, string> = { llm: "LLM call", tool: "Tool call", agent: "Agent step" };
const COLORS = ["rgba(166, 81, 240, 0.85)", "rgba(20, 160, 150, 0.85)", "rgba(238, 62, 158, 0.8)", "rgba(222, 135, 20, 0.88)", "rgba(94, 106, 210, 0.85)", "rgba(95, 190, 120, 0.9)"];
/** Steps between ticks, in seconds */
const STEPS = [0.5, 1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];

const num = (v: unknown, min = 0) => (typeof v === "number" && Number.isFinite(v) ? Math.max(min, v) : min);
const trim = (n: number) => n.toFixed(1).replace(/\.0$/, "");
const seconds = (ms: number) => {
  const s = Math.max(0, ms) / 1000;
  if (s < 59.95) return `${trim(s)} s`;
  const r = Math.round(s);
  const m = Math.floor(r / 60);
  if (m < 60) return `${m}m ${String(r % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  const d = Math.floor(h / 24);
  return d < 1000 ? `${d}d ${h % 24}h` : `${d.toLocaleString("en-US")}d`;
};
const tickLabel = (ms: number) => {
  const s = Math.round(ms / 100) / 10;
  if (s < 60) return `${trim(s)}s`;
  const r = Math.round(s);
  if (r < 3600) return r % 60 ? `${Math.floor(r / 60)}m ${r % 60}s` : `${r / 60}m`;
  if (r < 86400) return r % 3600 ? `${Math.floor(r / 3600)}h ${Math.floor((r % 3600) / 60)}m` : `${r / 3600}h`;
  return `${Math.round(r / 86400)}d`;
};
const reduced = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const easeOut = (p: number) => 1 - Math.pow(1 - p, 3);
const easeStep = (p: number) => 1 - Math.pow(1 - p, 4);

/** Twinkle-free pixel mark: a 3×3 pattern, mirrored left to right, from the agent's id – never fewer than five squares */
const pattern = (id: string) => {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  for (let k = 0; k < 64; k++) {
    const bits = (h >> (k % 26)) & 63;
    const cells = [0, 1, 2].flatMap((r) => {
      const a = (bits >> (r * 2)) & 1;
      const b = (bits >> (r * 2 + 1)) & 1;
      return [a, b, a];
    });
    if (cells.filter(Boolean).length >= 5) return cells;
    h = (h * 1103515245 + 12345) >>> 0;
  }
  return [1, 0, 1, 0, 1, 0, 1, 0, 1];
};

function Mark({ id, color, person }: { id: string; color: string; person?: boolean }) {
  const cells = person ? Array(9).fill(1) : pattern(id);
  return (
    <span className="ui-crp__mark" style={{ "--c": person ? "var(--ui-crp-ink)" : color } as CSSProperties} aria-hidden="true">
      {cells.map((on, i) => (
        <i key={i} data-on={on ? "" : undefined} />
      ))}
    </span>
  );
}

/* Reset: Hugeicons Free (MIT, © Hugeicons, hugeicons.com), redrawn at 14px */
const ResetIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    <path d="M4.5 4.5v4h4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

/* ---------- The schedule: earliest starts over the dependencies, the longest chain, and the slack ---------- */

type Span = CriticalSpan & { index: number; key: number };
type Schedule = {
  start: Map<string, number>;
  end: Map<string, number>;
  /** What each span really waits for – after cycles are broken */
  preds: Map<string, string[]>;
  succs: Map<string, string[]>;
  /** Time it sat waiting after it was ready */
  delay: Map<string, number>;
  slack: Map<string, number>;
  /** The spans of each lane, in order */
  rows: Map<string, string[]>;
  chain: string[];
  end_: number;
};

function schedule(spans: Span[], laneOf: (s: Span) => string, durOf: (s: Span) => number, fixedDelay?: Map<string, number>): Schedule {
  const byId = new Map(spans.map((s) => [s.id, s]));
  // Lanes are sequential: each span waits for the one before it on its lane
  const rows = new Map<string, string[]>();
  for (const s of [...spans].sort((a, b) => a.key - b.key || a.index - b.index)) {
    const l = laneOf(s);
    if (!rows.has(l)) rows.set(l, []);
    rows.get(l)!.push(s.id);
  }
  const lanePrev = new Map<string, string>();
  for (const ids of rows.values()) ids.forEach((id, i) => i > 0 && lanePrev.set(id, ids[i - 1]));
  const raw = (s: Span) => {
    const out = (s.deps ?? []).filter((d, i, a) => d !== s.id && byId.has(d) && a.indexOf(d) === i);
    const p = lanePrev.get(s.id);
    if (p && !out.includes(p)) out.push(p);
    return out;
  };
  // A depth-first walk gives the order; an edge back into the walk would close a cycle, so it is left out
  const state = new Map<string, 1 | 2>();
  const preds = new Map<string, string[]>();
  const order: string[] = [];
  const visit = (root: Span) => {
    const stack: { s: Span; ps: string[]; i: number; kept: string[] }[] = [{ s: root, ps: raw(root), i: 0, kept: [] }];
    state.set(root.id, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (top.i < top.ps.length) {
        const p = top.ps[top.i++];
        const st = state.get(p);
        if (st === 1) continue;
        top.kept.push(p);
        if (!st) {
          const ps = byId.get(p)!;
          state.set(p, 1);
          stack.push({ s: ps, ps: raw(ps), i: 0, kept: [] });
        }
        continue;
      }
      state.set(top.s.id, 2);
      preds.set(top.s.id, top.kept);
      order.push(top.s.id);
      stack.pop();
    }
  };
  for (const s of spans) if (!state.has(s.id)) visit(s);

  const start = new Map<string, number>();
  const end = new Map<string, number>();
  const delay = new Map<string, number>();
  for (const id of order) {
    const s = byId.get(id)!;
    const ready = Math.max(0, ...preds.get(id)!.map((p) => end.get(p)!));
    const wait = fixedDelay ? (fixedDelay.get(id) ?? 0) : Math.max(0, (s.start ?? ready) - ready);
    delay.set(id, wait);
    start.set(id, ready + wait);
    end.set(id, ready + wait + durOf(s));
  }
  const runEnd = Math.max(0, ...end.values());

  const succs = new Map<string, string[]>(order.map((id) => [id, []]));
  for (const id of order) for (const p of preds.get(id)!) succs.get(p)!.push(id);

  // The critical path: back from the span that ends last, always through what it waited for longest
  const chain: string[] = [];
  let at = order.reduce<string | undefined>((best, id) => (best === undefined || end.get(id)! > end.get(best)! + 1e-6 ? id : best), undefined);
  while (at !== undefined) {
    chain.unshift(at);
    const ps = preds.get(at)!;
    at = ps.length ? ps.reduce((a, b) => (end.get(b)! > end.get(a)! + 1e-6 ? b : a)) : undefined;
  }

  // Slack: how much longer a span could take before the end moves
  const latest = new Map<string, number>();
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i];
    let lf = runEnd;
    for (const n of succs.get(id)!) lf = Math.min(lf, latest.get(n)! - durOf(byId.get(n)!) - delay.get(n)!);
    latest.set(id, lf);
  }
  const slack = new Map(order.map((id) => [id, Math.max(0, latest.get(id)! - end.get(id)!)]));
  return { start, end, preds, succs, delay, slack, rows, chain, end_: runEnd };
}

/** A path through the points with round corners – each corner as round as its shorter side allows */
const route = (pts: [number, number][], R: number) => {
  const p = pts.filter((q, i) => i === 0 || Math.abs(q[0] - pts[i - 1][0]) + Math.abs(q[1] - pts[i - 1][1]) > 0.01);
  const f = (n: number) => Math.round(n * 100) / 100;
  let d = `M${f(p[0][0])} ${f(p[0][1])}`;
  for (let i = 1; i < p.length - 1; i++) {
    const [ax, ay] = p[i - 1];
    const [cx, cy] = p[i];
    const [bx, by] = p[i + 1];
    const l1 = Math.hypot(cx - ax, cy - ay);
    const l2 = Math.hypot(bx - cx, by - cy);
    const r = Math.max(0, Math.min(R, i === 1 ? l1 : l1 / 2, i === p.length - 2 ? l2 : l2 / 2));
    d += `L${f(cx - ((cx - ax) / l1) * r)} ${f(cy - ((cy - ay) / l1) * r)}Q${f(cx)} ${f(cy)} ${f(cx + ((bx - cx) / l2) * r)} ${f(cy + ((by - cy) / l2) * r)}`;
  }
  const last = p[p.length - 1];
  return `${d}L${f(last[0])} ${f(last[1])}`;
};

/* ---------- Motion: every span glides from where it is to where it should be ---------- */

type Pos = { s: number; d: number; y: number };
type Tween = { from: Pos; to: Pos; t0: number; ms: number; ease: (p: number) => number };
const posAt = (t: Tween, now: number): Pos => {
  if (t.ms <= 0 || now >= t.t0 + t.ms) return t.to;
  if (now <= t.t0) return t.from;
  const e = t.ease((now - t.t0) / t.ms);
  return { s: t.from.s + (t.to.s - t.from.s) * e, d: t.from.d + (t.to.d - t.from.d) * e, y: t.from.y + (t.to.y - t.from.y) * e };
};
const same = (a: Pos, b: Pos) => Math.abs(a.s - b.s) < 1e-3 && Math.abs(a.d - b.d) < 1e-3 && Math.abs(a.y - b.y) < 1e-4;

type Drag =
  | { mode: "edge"; id: string; x0: number; d0: number; perMs: number; max: number; ms: number; moved: boolean }
  | { mode: "lane"; id: string; x0: number; y0: number; lane0: number; y: number; moved: boolean };

export function CriticalPath({ lanes: laneProp, spans: spanProp, title = "Agent run", step = 500, hint = "Drag the end of a span to try a what-if", onChange, formatDuration = seconds, className }: CriticalPathProps) {
  const fmt = formatDuration;
  const rootRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const spanEls = useRef(new Map<string, HTMLDivElement>());

  /* ---------- The data, made safe: unique ids, numbers that are numbers, every lane known ---------- */

  const { spans, lanes } = useMemo(() => {
    const seen = new Set<string>();
    let lastKey = 0;
    const list: Span[] = (Array.isArray(spanProp) ? spanProp : []).map((s, index) => {
      let id = String(s.id ?? index);
      for (let n = 2; seen.has(id); n++) id = `${s.id}~${n}`;
      seen.add(id);
      const start = s.start === undefined ? undefined : num(s.start);
      lastKey = start ?? lastKey;
      return { ...s, id, index, name: String(s.name ?? ""), lane: String(s.lane ?? ""), duration: num(s.duration), start, key: lastKey };
    });
    const ls = (Array.isArray(laneProp) ? laneProp : []).filter((l, i, a) => a.findIndex((x) => x.id === l.id) === i);
    // A span on a lane that wasn't passed gets a lane of its own
    for (const s of list) if (!ls.some((l) => l.id === s.lane)) ls.push({ id: s.lane, name: s.lane || "Unknown" });
    return { spans: list, lanes: ls };
  }, [spanProp, laneProp]);
  const byId = useMemo(() => new Map(spans.map((s) => [s.id, s])), [spans]);
  const laneIndex = useMemo(() => new Map(lanes.map((l, i) => [l.id, i])), [lanes]);
  const colorOf = (i: number) => lanes[i]?.color ?? (i === 0 ? "var(--ui-crp-agent)" : COLORS[(i - 1) % COLORS.length]);

  /* ---------- The what-if: durations and lanes that differ from the run ---------- */

  const [durs, setDurs] = useState<Record<string, number>>({});
  const [moved, setMoved] = useState<Record<string, string>>({});
  // A new run starts clean
  const lastSpans = useRef(spans);
  useEffect(() => {
    if (lastSpans.current === spans) return;
    lastSpans.current = spans;
    setDurs({});
    setMoved({});
  }, [spans]);

  const base = useMemo(() => schedule(spans, (s) => s.lane, (s) => s.duration), [spans]);
  const durOf = (s: Span) => durs[s.id] ?? s.duration;
  const laneOf = (s: Span) => moved[s.id] ?? s.lane;
  const cur = useMemo(
    () => schedule(spans, (s) => moved[s.id] ?? s.lane, (s) => durs[s.id] ?? s.duration, base.delay),
    [spans, durs, moved, base],
  );
  const chainSet = new Set(cur.chain);
  const edited = (id: string) => (durs[id] !== undefined && Math.abs(durs[id] - byId.get(id)!.duration) > 0.5) || (moved[id] !== undefined && moved[id] !== byId.get(id)!.lane);
  const anyEdit = spans.some((s) => edited(s.id));
  const delta = cur.end_ - base.end_;
  const work = cur.chain.reduce((sum, id) => sum + durOf(byId.get(id)!), 0);

  /* ---------- Width, and the range of the axis ---------- */

  const [W, setW] = useState(0);
  useLayoutEffect(() => {
    const el = plotRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.offsetWidth));
    ro.observe(el);
    setW(el.offsetWidth);
    return () => ro.disconnect();
  }, []);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;
  // Room to lengthen spans; the range holds still while a span is dragged, so the edge stays under the pointer
  const baseRange = Math.max(1000, base.end_ * 1.18);
  const wantRange = Math.max(baseRange, cur.end_ * 1.06);
  const heldRange = useRef(wantRange);
  if (!drag) heldRange.current = wantRange;
  const range = drag ? heldRange.current : wantRange;

  /* ---------- Motion ---------- */

  const tweens = useRef(new Map<string, Tween>());
  const rangeTween = useRef<{ from: number; to: number; t0: number; ms: number } | null>(null);
  const [, setFrame] = useState(0);
  const raf = useRef(0);
  const cause = useRef<{ id?: string; kind: "drag" | "step" } | null>(null);
  const mountDelay = useRef(new Map<string, number>());
  const now = typeof performance !== "undefined" ? performance.now() : 0;
  // Mount: the bars grow in from the left, one after another – set once, before the first paint, never changed
  if (spans.some((s) => !mountDelay.current.has(s.id))) {
    let n = 0;
    for (const s of [...spans].sort((a, b) => (base.start.get(a.id) ?? 0) - (base.start.get(b.id) ?? 0))) {
      if (!mountDelay.current.has(s.id)) mountDelay.current.set(s.id, mountDelay.current.size && !n ? 0 : Math.min(700, 80 + n++ * 32));
    }
  }

  const targetOf = (s: Span): Pos => ({ s: cur.start.get(s.id) ?? 0, d: durOf(s), y: laneIndex.get(laneOf(s)) ?? 0 });
  const shownOf = (s: Span): Pos => {
    const t = tweens.current.get(s.id);
    const p = t ? posAt(t, now) : targetOf(s);
    if (drag?.id === s.id) return drag.mode === "edge" ? { ...p, d: durOf(s) } : { ...p, y: drag.y };
    return p;
  };
  const rt = rangeTween.current;
  const shownRange = !rt || rt.ms <= 0 || now >= rt.t0 + rt.ms ? range : rt.from + (rt.to - rt.from) * easeStep(Math.max(0, (now - rt.t0) / rt.ms));

  useLayoutEffect(() => {
    const t = performance.now();
    const quiet = reduced();
    const c = cause.current;
    cause.current = null;
    // How far each span is from the one that changed – deeper ones follow a beat later
    const depth = new Map<string, number>();
    if (c?.id) {
      const q = [c.id];
      depth.set(c.id, 0);
      while (q.length) {
        const id = q.shift()!;
        for (const n of cur.succs.get(id) ?? []) if (!depth.has(n)) (depth.set(n, depth.get(id)! + 1), q.push(n));
      }
    }
    const changed: { s: Span; from: Pos; to: Pos }[] = [];
    for (const s of spans) {
      const to = targetOf(s);
      const tw = tweens.current.get(s.id);
      if (!tw) {
        tweens.current.set(s.id, { from: to, to, t0: t, ms: 0, ease: easeOut });
        continue;
      }
      if (same(tw.to, to)) continue;
      const from = { ...posAt(tw, t) };
      if (drag?.id === s.id && drag.mode === "edge") from.d = to.d;
      changed.push({ s, from, to });
    }
    changed.sort((a, b) => a.to.s - b.to.s);
    changed.forEach(({ s, from, to }, i) => {
      const dragging = c?.kind === "drag";
      const d = depth.get(s.id) ?? 1;
      tweens.current.set(s.id, {
        from,
        to,
        t0: t + (quiet || dragging || s.id === c?.id ? 0 : Math.min(500, i * STEP_STAGGER)),
        ms: quiet ? 0 : dragging ? DRAG_MS + d * DRAG_DEPTH : STEP_MS,
        ease: dragging ? easeOut : easeStep,
      });
    });
    for (const id of [...tweens.current.keys()]) if (!byId.has(id)) tweens.current.delete(id);
    const r = rangeTween.current;
    if (!r || Math.abs(r.to - range) > 1e-6) {
      rangeTween.current = { from: r ? shownRange : range, to: range, t0: t, ms: !r || quiet ? 0 : STEP_MS };
    }
    // Keep drawing while anything still moves
    const busy = () => {
      const t2 = performance.now();
      for (const tw of tweens.current.values()) if (t2 < tw.t0 + tw.ms) return true;
      const rr = rangeTween.current;
      return !!rr && t2 < rr.t0 + rr.ms;
    };
    if (busy() && !raf.current) {
      const frame = () => {
        raf.current = 0;
        setFrame((f) => f + 1);
        if (busy()) raf.current = requestAnimationFrame(frame);
        else setFrame((f) => f + 1);
      };
      raf.current = requestAnimationFrame(frame);
    }
  });
  useEffect(() => () => cancelAnimationFrame(raf.current), []);

  /* ---------- Edits ---------- */

  const [live, setLive] = useState("");
  const [tried, setTried] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const setDur = (id: string, ms: number, kind: "drag" | "step") => {
    const s = byId.get(id);
    if (!s) return;
    cause.current = { id, kind };
    setTried(true);
    setDurs((d) => {
      const next = { ...d };
      if (Math.abs(ms - s.duration) < 0.5) delete next[id];
      else next[id] = ms;
      return next;
    });
  };
  const setLane = (id: string, laneId: string) => {
    const s = byId.get(id);
    if (!s) return;
    cause.current = { id, kind: "step" };
    setTried(true);
    setMoved((m) => {
      const next = { ...m };
      if (laneId === s.lane) delete next[id];
      else next[id] = laneId;
      return next;
    });
  };
  const reset = () => {
    cause.current = { kind: "step" };
    setDurs({});
    setMoved({});
  };

  // Tell the outside world (and screen readers) once an edit lands – not on every pointer move
  const seen = useRef({ durs, moved });
  useEffect(() => {
    if (drag || (seen.current.durs === durs && seen.current.moved === moved)) return;
    seen.current = { durs, moved };
    const d: Record<string, number> = {};
    for (const [k, v] of Object.entries(durs)) d[k] = v;
    onChange?.({ durations: d, lanes: { ...moved }, end: cur.end_, baseEnd: base.end_, critical: cur.chain });
    const names = cur.chain.map((id) => byId.get(id)?.name).join(", ");
    setLive(`${Math.abs(delta) < 50 ? "Run ends at the same time" : `Run ends ${fmt(Math.abs(delta))} ${delta < 0 ? "earlier" : "later"}`}. Critical path: ${names}.`);
  }, [durs, moved, drag === null]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------- Pointer: the end of a span resizes it, the span itself moves to another lane ---------- */

  const lastPointer = useRef("");
  const dragged = useRef(false);
  const clickSpan = (id: string) => {
    setActive(id);
    // Focus for the keyboard to carry on from – without the focus ring a pointer never shows
    spanEls.current.get(id)?.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
    setSelected((x) => (x === id ? null : id));
  };
  const scaleOf = () => {
    const el = plotRef.current;
    return el && el.offsetWidth ? el.getBoundingClientRect().width / el.offsetWidth : 1;
  };
  const startDrag = (e: ReactPointerEvent<HTMLElement>, s: Span, mode: "edge" | "lane") => {
    lastPointer.current = e.pointerType;
    if (e.button !== 0) return;
    if (mode === "lane" && e.pointerType === "touch") return; // a finger on a bar scrolls the page – a tap opens its card
    // No focus and no selection from the pointer: a drag only changes the what-if
    e.preventDefault();
    e.stopPropagation();
    const perMs = W / range;
    const d: Drag =
      mode === "edge"
        ? { mode, id: s.id, x0: e.clientX, d0: durOf(s), perMs, max: durOf(s) + Math.max(0, range * 0.995 - cur.end_), ms: durOf(s), moved: false }
        : { mode, id: s.id, x0: e.clientX, y0: e.clientY, lane0: laneIndex.get(laneOf(s)) ?? 0, y: laneIndex.get(laneOf(s)) ?? 0, moved: false };
    dragRef.current = d;
    setDrag(d);
    const sc = scaleOf();
    const move = (ev: PointerEvent) => {
      const cd = dragRef.current;
      if (!cd) return;
      if (cd.mode === "edge") {
        const dx = (ev.clientX - cd.x0) / sc;
        if (!cd.moved && Math.abs(dx) < 3) return;
        const ms = Math.min(cd.max, Math.max(0, Math.round((cd.d0 + dx / (cd.perMs || 1)) / SNAP) * SNAP));
        if (cd.moved && ms === cd.ms) return;
        if (!cd.moved) setSelected(null);
        const next = { ...cd, ms, moved: true };
        dragRef.current = next;
        setDrag(next);
        setDur(cd.id, ms, "drag");
      } else {
        const dy = (ev.clientY - cd.y0) / sc;
        if (!cd.moved && Math.abs(dy) < 6) return;
        const y = Math.max(0, Math.min(lanes.length - 1, cd.lane0 + dy / LANE));
        if (!cd.moved) setSelected(null);
        const next = { ...cd, y, moved: true };
        dragRef.current = next;
        setDrag(next);
      }
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      const cd = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!cd) return;
      if (!cd.moved) {
        // A click: it opens the span's card, or closes it when it is open – a touch does that in its click
        if (ev.type === "pointerup" && ev.pointerType !== "touch") clickSpan(cd.id);
        return;
      }
      // The click the browser sends after a drag counts for nothing
      dragged.current = true;
      window.setTimeout(() => (dragged.current = false), 0);
      if (cd.mode === "lane") {
        // It glides from where it was let go into its lane – no jump, no replayed animation
        const tw = tweens.current.get(cd.id);
        const span = byId.get(cd.id)!;
        const at = tw ? posAt(tw, performance.now()) : targetOf(span);
        const p = { ...at, y: cd.y };
        tweens.current.set(cd.id, { from: p, to: p, t0: performance.now(), ms: 0, ease: easeOut });
        const target = lanes[Math.round(cd.y)];
        if (target && ev.type === "pointerup") setLane(cd.id, target.id);
        else setFrame((f) => f + 1);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  /* ---------- Keyboard: one tab stop; arrows move along and across lanes ---------- */

  const rowOf = (id: string) => cur.rows.get(laneOf(byId.get(id)!)) ?? [];
  const focusId = active && byId.has(active) ? active : (cur.chain[0] ?? spans[0]?.id ?? null);
  const focusSpan = (id?: string) => {
    if (!id) return;
    setActive(id);
    spanEls.current.get(id)?.focus();
  };
  const across = (id: string, dir: 1 | -1) => {
    const s = byId.get(id)!;
    const mid = (cur.start.get(id)! + cur.end.get(id)!) / 2;
    for (let i = (laneIndex.get(laneOf(s)) ?? 0) + dir; i >= 0 && i < lanes.length; i += dir) {
      const row = cur.rows.get(lanes[i].id);
      if (!row?.length) continue;
      return row.reduce((a, b) => (Math.abs((cur.start.get(b)! + cur.end.get(b)!) / 2 - mid) < Math.abs((cur.start.get(a)! + cur.end.get(a)!) / 2 - mid) ? b : a));
    }
  };
  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>, s: Span) => {
    const row = rowOf(s.id);
    const i = row.indexOf(s.id);
    const li = laneIndex.get(laneOf(s)) ?? 0;
    let handled = true;
    if (e.shiftKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      setDur(s.id, Math.max(0, durOf(s) + (e.key === "ArrowLeft" ? -step : step)), "step");
    } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const to = lanes[li + (e.key === "ArrowUp" ? -1 : 1)];
      if (to) setLane(s.id, to.id);
    } else if (e.key === "ArrowLeft") focusSpan(row[i - 1]);
    else if (e.key === "ArrowRight") focusSpan(row[i + 1]);
    else if (e.key === "Home") focusSpan(row[0]);
    else if (e.key === "End") focusSpan(row[row.length - 1]);
    else if (e.key === "ArrowUp") focusSpan(across(s.id, -1));
    else if (e.key === "ArrowDown") focusSpan(across(s.id, 1));
    else if (e.key === "Enter" || e.key === " ") setSelected((x) => (x === s.id ? null : s.id));
    else if (e.key === "Escape") {
      handled = !!selected;
      setSelected(null);
    }
    else if ((e.key === "r" || e.key === "R") && !e.metaKey && !e.ctrlKey && !e.altKey) reset();
    else handled = false;
    if (handled) e.preventDefault();
  };

  /* ---------- The card: opens on a click or Enter, closes on another click, a click elsewhere or Esc ---------- */

  const cardId = drag?.moved || !selected || !byId.has(selected) ? null : selected;
  useEffect(() => {
    if (!selected) return;
    const away = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setSelected(null);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !rootRef.current?.contains(e.target as Node)) setSelected(null);
    };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("keydown", esc);
    };
  }, [selected]);
  const cardSpan = cardId ? byId.get(cardId) : undefined;

  // The card follows its span while the page scrolls
  useEffect(() => {
    if (!cardId) return;
    const again = () => setFrame((f) => f + 1);
    window.addEventListener("scroll", again, true);
    window.addEventListener("resize", again);
    return () => {
      window.removeEventListener("scroll", again, true);
      window.removeEventListener("resize", again);
    };
  }, [cardId]);
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const el = cardSpan ? spanEls.current.get(cardSpan.id) : undefined;
    if (!el) {
      if (card.matches?.(":popover-open")) card.hidePopover();
      return;
    }
    if ("showPopover" in card && !card.matches(":popover-open")) card.showPopover();
    const r = el.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || window.innerWidth;
    const vh = window.innerHeight;
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    // The card stays inside the component (and the window): below the span, above it only when there's no room below
    const box = rootRef.current?.getBoundingClientRect();
    const minY = Math.max(8, (box?.top ?? 0) + 8);
    const maxY = Math.min(vh - 8, (box?.bottom ?? vh) - 8);
    let top = r.bottom + 8;
    let side = "below";
    if (top + h > maxY) {
      const up = r.top - h - 8;
      if (up >= minY || r.top - minY > maxY - r.bottom) {
        top = up;
        side = "above";
      }
    }
    top = Math.max(minY, Math.min(top, maxY - h));
    const left = Math.max(Math.max(8, (box?.left ?? 0) + 8), Math.min(r.left, Math.min(vw, box?.right ?? vw) - w - 8));
    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
    card.dataset.side = side;
  });

  /* ---------- Geometry for this frame ---------- */

  const X = (t: number) => (W ? (t / shownRange) * W : 0);
  const shown = new Map(spans.map((s) => [s.id, shownOf(s)]));
  const shownEnd = Math.max(0, ...[...shown.values()].map((p) => p.s + p.d));
  const yMid = (y: number) => AXIS + y * LANE + LANE / 2;
  const sel = selected && byId.has(selected) ? selected : null;
  const related = new Set<string>();
  if (sel) {
    related.add(sel);
    for (const d of byId.get(sel)!.deps ?? []) related.add(d);
    for (const s of spans) if (s.deps?.includes(sel)) related.add(s.id);
  }
  const dropLane = drag?.mode === "lane" && drag.moved ? Math.round(drag.y) : -1;

  // Ticks, as many as fit
  const fit = Math.max(2, Math.floor((W || 600) / 84));
  const stepS = STEPS.find((v) => (shownRange / 1000) / v <= fit) ?? Math.ceil(shownRange / 1000 / fit / 86400) * 86400;
  const ticks: number[] = [];
  for (let v = 0; v <= shownRange && ticks.length < 200; v += stepS * 1000) ticks.push(v);

  // The arrows: from the end of what it waits for to its own start – a lane's own order needs none.
  // Only straight runs with round corners: out of the end, down (or up) in a free gap, into the start
  const bars = new Map<number, { id: string; l: number; r: number }[]>();
  for (const s of spans) {
    const p = shown.get(s.id)!;
    const li = Math.round(p.y);
    if (!bars.has(li)) bars.set(li, []);
    bars.get(li)!.push({ id: s.id, l: X(p.s), r: X(p.s + p.d) });
  }
  const edges: { key: string; from: string; to: string; d: string; head: string; critical: boolean; hidden: boolean; dim: boolean }[] = [];
  const chainLinks = new Set(cur.chain.slice(1).map((id, i) => `${cur.chain[i]}>${id}`));
  for (const s of spans) {
    for (const dep of new Set(s.deps ?? [])) {
      if (dep === s.id || !byId.has(dep)) continue;
      const a = shown.get(dep)!;
      const b = shown.get(s.id)!;
      const x1 = Math.round(X(a.s + a.d)) + 0.5;
      const x2 = Math.round(X(b.s)) - 0.5;
      const y1 = yMid(a.y);
      const y2 = yMid(b.y);
      const xe = x2 - 6;
      const flat = Math.abs(y1 - y2) < 0.5;
      let pts: [number, number][];
      let head = `M${x2 - 7} ${y2 - 4}L${x2} ${y2}L${x2 - 7} ${y2 + 4}Z`;
      if (flat) pts = [[x1, y1], [xe, y2]];
      else if (xe - 1 - (x1 + 3) >= 2 * MIN_R) {
        // The vertical sits in the first spot that is free on both lanes – after the source's end, before the target's start
        const r = Math.min(LINE_R, (xe - 1 - (x1 + 3)) / 2);
        const next = Math.min(Infinity, ...(bars.get(Math.round(a.y)) ?? []).filter((o) => o.id !== dep && o.l >= x1 - 1).map((o) => o.l));
        const prev = Math.max(-Infinity, ...(bars.get(Math.round(b.y)) ?? []).filter((o) => o.id !== s.id && o.r <= x2 + 1).map((o) => o.r));
        const lo = x1 + 3 + r;
        const hi = xe - 1 - r;
        const want = Math.max(lo, prev + 2);
        const mx = Math.round(want <= Math.min(hi, next - 2) ? want : lo) + 0.5;
        pts = [[x1, y1], [mx, y1], [mx, y2], [xe, y2]];
      } else {
        // No room for two corners: out of the end, one corner, and down (or up) onto the target's edge near its start
        const dir = y2 > y1 ? 1 : -1;
        const w = X(b.s + b.d) - X(b.s);
        const xv = Math.round(Math.max(x1 + 3 + LINE_R, Math.min(x2 + 8, x2 + w / 2))) + 0.5;
        const tip = y2 - (dir * BAR) / 2 - dir * 0.5;
        pts = [[x1, y1], [xv, y1], [xv, tip - dir * 6]];
        head = `M${xv - 4} ${tip - dir * 7}L${xv} ${tip}L${xv + 4} ${tip - dir * 7}Z`;
      }
      const d = route(pts, LINE_R);
      // Wrong way round (a broken cycle) or too short to see on one lane – drawn, but not shown
      const hidden = !(cur.preds.get(s.id) ?? []).includes(dep) || (flat && x2 - x1 < 14);
      edges.push({ key: `${dep}>${s.id}`, from: dep, to: s.id, d, head, critical: chainLinks.has(`${dep}>${s.id}`), hidden, dim: !!sel && dep !== sel && s.id !== sel });
    }
  }

  const resultText = Math.abs(delta) < 50 ? "Run ends at the same time" : `Run ends ${fmt(Math.abs(delta))} ${delta < 0 ? "earlier" : "later"}`;
  const result = !anyEdit ? "none" : Math.abs(delta) < 50 ? "same" : delta < 0 ? "earlier" : "later";
  // The pill sits on the end line, kept inside the timeline
  useLayoutEffect(() => {
    const p = pillRef.current;
    if (!p) return;
    const w = p.offsetWidth;
    p.style.left = `${Math.round(Math.max(0, Math.min(X(shownEnd) - w / 2, W - w)))}px`;
  });

  const plotH = AXIS + lanes.length * LANE + FOOT;
  const info = cardSpan ? cardInfo(cardSpan) : null;
  function cardInfo(s: Span) {
    const l = lanes[laneIndex.get(laneOf(s)) ?? 0];
    const was = moved[s.id] && moved[s.id] !== s.lane ? lanes[laneIndex.get(s.lane) ?? 0] : undefined;
    const deps = (s.deps ?? []).filter((d, i, a) => d !== s.id && byId.has(d) && a.indexOf(d) === i).map((d) => byId.get(d)!.name);
    const unblocks = spans.filter((x) => x.id !== s.id && x.deps?.includes(s.id)).map((x) => x.name);
    const slack = cur.slack.get(s.id) ?? 0;
    return { l, li: laneIndex.get(l.id) ?? 0, was, deps, unblocks, slack, critical: chainSet.has(s.id), d0: s.duration, d1: durOf(s) };
  }

  return (
    <div
      ref={rootRef}
      className={["ui-crp", className].filter(Boolean).join(" ")}
      data-selecting={sel ? "" : undefined}
      data-dragging={drag?.moved ? drag.mode : undefined}
      onPointerDown={(e) => {
        // A click on the empty timeline clears the selection
        if (sel && !(e.target as Element).closest?.(".ui-crp__span, .ui-crp__reset")) setSelected(null);
      }}
    >
      <style href="ui-critical-path" precedence="default">
        {css}
      </style>

      <header className="ui-crp__head">
        <div className="ui-crp__titles">
          <span className="ui-crp__title" dir="auto" title={title}>
            {title}
          </span>
          <span className="ui-crp__sum">
            <span className="ui-crp__sum-key">Critical path</span>
            {` · ${cur.chain.length.toLocaleString("en-US")} ${cur.chain.length === 1 ? "span" : "spans"} · ${fmt(work)} of ${fmt(cur.end_)}`}
          </span>
        </div>
        <button
          type="button"
          className="ui-crp__reset"
          disabled={!anyEdit}
          onClick={(e) => {
            reset();
            // The button turns off – focus goes on to the timeline instead of falling to the page (a ring only for the keyboard)
            const id = focusId;
            if (id) spanEls.current.get(id)?.focus({ preventScroll: true, focusVisible: e.detail === 0 } as FocusOptions);
          }}
        >
          <ResetIcon />
          Reset
        </button>
      </header>

      <div className="ui-crp__body" role="group" aria-label={`${title} – timeline`} style={{ height: plotH }}>
        <div className="ui-crp__axis-l" aria-hidden="true">
          Agent
        </div>
        {lanes.map((l, i) => (
          <div key={l.id} className="ui-crp__lane" data-last={i === lanes.length - 1 ? "" : undefined} data-drop={dropLane === i && drag?.mode === "lane" && Math.round(drag.y) !== drag.lane0 ? "" : undefined} style={{ top: AXIS + i * LANE }}>
            <div className="ui-crp__lab" title={l.model ? `${l.name} · ${l.model}` : l.name}>
              <Mark id={l.id} color={colorOf(i)} person={l.person} />
              <span className="ui-crp__lane-name" dir="auto">
                {l.name}
              </span>
              {l.logo && <span className="ui-crp__logo">{l.logo}</span>}
            </div>
          </div>
        ))}

        <div ref={plotRef} className="ui-crp__plot" style={{ height: plotH }}>
          {/* The axis and its grid lines */}
          <div className="ui-crp__ticks" aria-hidden="true">
            {ticks.map((v) => (
              <span key={v} className="ui-crp__tick" data-zero={v === 0 ? "" : undefined} style={{ transform: `translateX(${Math.round(X(v))}px)`, height: lanes.length * LANE }}>
                {X(v) < W - 34 && <span>{tickLabel(v)}</span>}
              </span>
            ))}
          </div>

          {/* The original end, once something changed, and the end as it is now */}
          <span className="ui-crp__ghost" data-show={anyEdit && Math.abs(delta) >= 50 ? "" : undefined} style={{ transform: `translateX(${Math.round(X(base.end_))}px)`, height: lanes.length * LANE + 10 }} aria-hidden="true" />
          {spans.length > 0 && <span className="ui-crp__end" style={{ transform: `translateX(${Math.round(X(shownEnd))}px)`, height: lanes.length * LANE + 10 }} aria-hidden="true" />}

          <svg className="ui-crp__lines" width={W} height={plotH} aria-hidden="true">
            {edges.map((e) => (
              <g key={e.key} className="ui-crp__edge" data-critical={e.critical ? "" : undefined} data-hidden={e.hidden ? "" : undefined} data-dim={e.dim ? "" : undefined}>
                <path d={e.d} />
                <path className="ui-crp__head-tip" d={e.head} />
              </g>
            ))}
          </svg>

          {spans.map((s) => {
            const p = shown.get(s.id)!;
            const x = Math.round(X(p.s));
            const w = Math.max(3, Math.round(X(p.s + p.d)) - x);
            const crit = chainSet.has(s.id);
            const isEdited = edited(s.id);
            const slack = cur.slack.get(s.id) ?? 0;
            const l = lanes[laneIndex.get(laneOf(s)) ?? 0];
            return (
              <div
                key={s.id}
                ref={(el) => {
                  if (el) spanEls.current.set(s.id, el);
                  else spanEls.current.delete(s.id);
                }}
                className="ui-crp__span"
                role="button"
                tabIndex={focusId === s.id ? 0 : -1}
                aria-pressed={sel === s.id}
                aria-label={`${s.name}, ${l?.name ?? ""}, ${fmt(durOf(s))}${isEdited && Math.abs(durOf(s) - s.duration) > 0.5 ? `, was ${fmt(s.duration)}` : ""}, ${crit ? "on the critical path" : `${fmt(slack)} slack`}`}
                data-kind={s.kind}
                data-failed={s.failed ? "" : undefined}
                data-critical={crit ? "" : undefined}
                data-selected={sel === s.id ? "" : undefined}
                data-dim={sel && !related.has(s.id) ? "" : undefined}
                data-drag={drag?.id === s.id && drag.moved ? drag.mode : undefined}
                data-label={w < 18 ? "none" : s.logo && w < 60 ? "logo" : w < 42 ? "none" : undefined}
                style={{ transform: `translate(${x}px, ${Math.round(yMid(p.y) - BAR / 2)}px)`, width: w, "--i": crit ? cur.chain.indexOf(s.id) : 0, "--in": `${mountDelay.current.get(s.id) ?? 0}ms` } as CSSProperties}
                onKeyDown={(e) => onKey(e, s)}
                onFocus={() => setActive(s.id)}
                onPointerDown={(e) => startDrag(e, s, "lane")}
                onClick={() => {
                  // A tap on a touch screen opens the card – the mouse already did on pointer up, a drag does nothing
                  if (dragged.current) return;
                  if (lastPointer.current === "touch") clickSpan(s.id);
                }}
              >
                <span className="ui-crp__fill" />
                <span className="ui-crp__label" dir="auto">
                  {s.logo && <span className="ui-crp__logo">{s.logo}</span>}
                  <span className="ui-crp__name">{s.name}</span>
                </span>
                {isEdited && <span className="ui-crp__edited" aria-hidden="true" />}
                <span className="ui-crp__grip" aria-hidden="true" onPointerDown={(e) => startDrag(e, s, "edge")} />
              </div>
            );
          })}

          {/* A hollow dot where an arrow leaves its span – on top of the bar's edge */}
          <svg className="ui-crp__lines ui-crp__dots" width={W} height={plotH} aria-hidden="true">
            {[...new Map(edges.filter((e) => !e.hidden).map((e) => [e.from, e])).values()].map((e) => {
              const a = shown.get(e.from)!;
              return <circle key={e.from} cx={Math.round(X(a.s + a.d)) + 0.5} cy={yMid(a.y)} r={3.25} data-critical={edges.some((o) => o.from === e.from && o.critical) ? "" : undefined} data-dim={sel && !related.has(e.from) ? "" : undefined} />;
            })}
          </svg>

          {!spans.length && <p className="ui-crp__empty">No spans in this run yet</p>}

          <div className="ui-crp__foot" style={{ top: AXIS + lanes.length * LANE }}>
            {hint !== false && spans.length > 0 && (
              <span className="ui-crp__hint" data-gone={tried ? "" : undefined}>
                {hint}
              </span>
            )}
            <span ref={pillRef} className="ui-crp__pill" data-result={result} aria-hidden="true">
              {resultText}
            </span>
          </div>
        </div>
      </div>

      <p className="ui-crp__sr" aria-live="polite">
        {live}
      </p>

      <div ref={cardRef} popover="manual" className="ui-crp__card" aria-hidden="true">
        {cardSpan && info && (
          <>
            <div className="ui-crp__card-top">
              <span className="ui-crp__card-name" dir="auto">
                {cardSpan.name}
              </span>
              <span className="ui-crp__card-kind">{KIND[cardSpan.kind] ?? ""}</span>
            </div>
            <div className="ui-crp__card-who">
              <Mark id={info.l.id} color={colorOf(info.li)} person={info.l.person} />
              <span dir="auto">{info.l.name}</span>
              {info.l.model && (
                <>
                  <span className="ui-crp__card-sep">·</span>
                  {info.l.logo && <span className="ui-crp__logo">{info.l.logo}</span>}
                  <span dir="auto">{info.l.model}</span>
                </>
              )}
              {info.was && <span className="ui-crp__card-was">was {info.was.name}</span>}
            </div>
            {cardSpan.detail && (
              <p className="ui-crp__card-detail" dir="auto">
                {cardSpan.detail}
              </p>
            )}
            <dl className="ui-crp__card-rows">
              <div>
                <dt>Duration</dt>
                <dd>
                  {Math.abs(info.d1 - info.d0) > 0.5 ? (
                    <>
                      <s>{fmt(info.d0)}</s> → {fmt(info.d1)}
                    </>
                  ) : (
                    fmt(info.d1)
                  )}
                </dd>
              </div>
              <div>
                <dt>Slack</dt>
                <dd data-critical={info.critical ? "" : undefined}>
                  {info.critical ? "None – it is on the critical path" : info.slack < 50 ? "None – as long as the critical path" : `Could take ${fmt(info.slack)} longer without delaying the run`}
                </dd>
              </div>
              {info.deps.length > 0 && (
                <div>
                  <dt>After</dt>
                  <dd dir="auto">{info.deps.join(", ")}</dd>
                </div>
              )}
              {info.unblocks.length > 0 && (
                <div>
                  <dt>Unblocks</dt>
                  <dd dir="auto">{info.unblocks.join(", ")}</dd>
                </div>
              )}
            </dl>
          </>
        )}
      </div>
    </div>
  );
}

export default CriticalPath;

const css = /* css */ `
/* Colors, sizes and motion as variables – override them on .ui-crp */
.ui-crp {
  --ui-crp-card: #ffffff;
  --ui-crp-strong: var(--aui-ink, rgba(0, 0, 0, 0.88));
  --ui-crp-ink: var(--aui-ink, rgba(0, 0, 0, 0.88));
  --ui-crp-text: var(--aui-muted, rgba(0, 0, 0, 0.61));
  --ui-crp-muted: var(--aui-muted, rgba(0, 0, 0, 0.45));
  --ui-crp-faint: var(--aui-placeholder, rgba(0, 0, 0, 0.27));
  --ui-crp-line: var(--aui-border, rgba(0, 0, 0, 0.06));
  --ui-crp-grid: rgba(0, 0, 0, 0.045);
  --ui-crp-zero: rgba(0, 0, 0, 0.1);
  --ui-crp-wash: rgba(0, 0, 0, 0.025);
  --ui-crp-drop: rgba(0, 96, 226, 0.05);
  --ui-crp-agent: rgba(0, 96, 226, 0.78);
  --ui-crp-accent: rgba(0, 96, 226, 0.78);
  /* The end of the run: a dark gray line, and the original end as a faint one */
  --ui-crp-end: rgba(0, 0, 0, 0.5);
  --ui-crp-ghost: rgba(0, 0, 0, 0.22);
  /* Arrows: the critical ones solid and darker, the others light and dashed */
  --ui-crp-arrow: rgba(0, 0, 0, 0.18);
  --ui-crp-arrow-critical: rgba(0, 0, 0, 0.5);
  /* Bars by kind: a tint, its edge and the ink on it */
  --ui-crp-agent-bg: rgba(0, 0, 0, 0.045);
  --ui-crp-agent-edge: rgba(0, 0, 0, 0.1);
  --ui-crp-agent-ink: rgba(0, 0, 0, 0.61);
  --ui-crp-llm-bg: rgba(91, 91, 214, 0.1);
  --ui-crp-llm-edge: rgba(91, 91, 214, 0.3);
  --ui-crp-llm-ink: #4a4ac2;
  --ui-crp-tool-bg: rgba(0, 123, 172, 0.085);
  --ui-crp-tool-edge: rgba(0, 123, 172, 0.28);
  --ui-crp-tool-ink: #006a94;
  --ui-crp-error-bg: #f52b0018;
  --ui-crp-error-edge: rgba(215, 36, 0, 0.34);
  --ui-crp-error-ink: #d72400da;
  /* The result: earlier is green, later amber */
  --ui-crp-ok-bg: #00a43319;
  --ui-crp-ok-fg: #007d2ee0;
  --ui-crp-late-bg: #ff9c0029;
  --ui-crp-late-fg: var(--aui-warning, #b25e00);
  --ui-crp-fill: var(--aui-subtle, rgba(0, 0, 0, 0.06));
  --ui-crp-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-crp-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.06), 0 1px 1px -1px rgba(0, 0, 0, 0.1), 0 1px 2px 0 rgba(0, 0, 0, 0.05);
  --ui-crp-pop: 0 0 0 0.5px rgba(0, 0, 0, 0.08), 0 12px 28px -10px rgba(0, 0, 0, 0.18), 0 1px 2px rgba(0, 0, 0, 0.05);
  --ui-crp-lab: 168px;
  --ui-crp-gap: 12px;
  --ui-crp-end-pad: 18px;
  --ui-crp-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  position: relative;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  border-radius: calc(var(--aui-radius-lg, 10px) + 4px);
  background: var(--aui-surface, var(--ui-crp-card));
  box-shadow: var(--aui-shadow-card, var(--ui-crp-shadow));
  container: ui-crp / inline-size;
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 13px;
  font-weight: 400;
  line-height: 20px;
  color: var(--ui-crp-text);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
.ui-crp *, .ui-crp *::before, .ui-crp *::after { box-sizing: border-box; }
:where(.ui-crp) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; text-align: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.ui-crp button:focus-visible { outline: 2px solid var(--ui-crp-focus); outline-offset: 2px; }
.ui-crp :is(p, dl, dd) { margin: 0; }
.ui-crp svg { display: block; flex: none; }

/* ----- The head: what this is, the critical path in one quiet line, and Reset ----- */
.ui-crp__head { display: flex; align-items: center; gap: 12px; min-width: 0; padding: 12px 12px 12px 16px; border-bottom: 0.5px solid var(--ui-crp-line); }
.ui-crp__titles { display: grid; flex: 1; min-width: 0; }
.ui-crp__title { overflow: hidden; font-weight: 500; color: var(--ui-crp-strong); white-space: nowrap; text-overflow: ellipsis; }
.ui-crp__sum { overflow: hidden; font-size: 12px; line-height: 16px; color: var(--ui-crp-muted); white-space: nowrap; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
.ui-crp__sum-key { color: var(--ui-crp-text); }
.ui-crp__reset { display: inline-flex; flex: none; align-items: center; gap: 6px; height: 28px; padding: 0 10px 0 8px; border-radius: 6px; background: var(--aui-surface, var(--ui-crp-card)); box-shadow: var(--aui-shadow-card, var(--ui-crp-shadow)); font-size: 13px; font-weight: 500; line-height: 20px; color: var(--ui-crp-ink); transition: opacity 200ms ease, background-color 140ms ease; }
.ui-crp__reset:hover:not(:disabled) { background: color-mix(in srgb, var(--aui-surface, var(--ui-crp-card)) 96%, #000); }
.ui-crp__reset > svg { color: var(--ui-crp-muted); }
:where(.ui-crp) .ui-crp__reset:disabled { cursor: default; opacity: 0.45; }

/* ----- The body: lane labels on the left, the timeline over the rest ----- */
.ui-crp__body { position: relative; user-select: none; -webkit-user-select: none; }
.ui-crp__axis-l { position: absolute; top: 0; left: 0; display: flex; align-items: center; width: var(--ui-crp-lab); height: ${AXIS}px; padding-left: 16px; font-size: 10px; font-weight: 500; line-height: 16px; letter-spacing: 0.5px; text-transform: uppercase; color: var(--ui-crp-muted); }
.ui-crp__lane { position: absolute; left: 0; right: 0; height: ${LANE}px; border-top: 0.5px solid var(--ui-crp-line); transition: background-color 160ms ease; }
.ui-crp__lane[data-last] { border-bottom: 0.5px solid var(--ui-crp-line); }
.ui-crp__lane[data-drop] { background: var(--ui-crp-drop); }
.ui-crp__lab { display: flex; align-items: center; gap: 8px; width: var(--ui-crp-lab); height: 100%; padding: 0 10px 0 16px; }
.ui-crp__lane-name { flex: 1; min-width: 0; overflow: hidden; color: var(--ui-crp-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-crp__logo { display: grid; flex: none; place-items: center; width: 14px; height: 14px; color: var(--ui-crp-ink); }
.ui-crp__logo > svg { width: 100%; height: 100%; }
.ui-crp__mark { display: grid; flex: none; grid-template-columns: repeat(3, 3px); grid-auto-rows: 3px; gap: 1.5px; place-content: center; width: 16px; height: 16px; }
.ui-crp__mark i { border-radius: 0.75px; background: var(--c); opacity: 0; }
.ui-crp__mark i[data-on] { opacity: 1; }

.ui-crp__plot { position: absolute; top: 0; left: calc(var(--ui-crp-lab) + var(--ui-crp-gap)); right: var(--ui-crp-end-pad); }
.ui-crp__ticks { position: absolute; inset: 0; pointer-events: none; }
.ui-crp__tick { position: absolute; top: ${AXIS}px; left: 0; width: 0.5px; background: var(--ui-crp-grid); }
.ui-crp__tick[data-zero] { background: var(--ui-crp-zero); }
.ui-crp__tick > span { position: absolute; bottom: 100%; left: 5px; margin-bottom: 6px; font-size: 12px; line-height: 16px; color: var(--ui-crp-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ui-crp__end, .ui-crp__ghost { position: absolute; top: ${AXIS - 4}px; left: 0; width: 1px; margin-left: -0.5px; pointer-events: none; }
.ui-crp__end { z-index: 4; background: var(--ui-crp-end); }
.ui-crp__end::before { content: ""; position: absolute; top: -2px; left: -2px; width: 5px; height: 5px; border-radius: 50%; background: var(--ui-crp-end); }
.ui-crp__ghost { background: repeating-linear-gradient(180deg, var(--ui-crp-ghost) 0 3px, transparent 3px 6px); opacity: 0; transition: opacity 240ms ease; }
.ui-crp__ghost[data-show] { opacity: 1; }

/* ----- Arrows: thin curves, a hollow dot where they leave and a small filled head ----- */
.ui-crp__lines { position: absolute; top: 0; left: 0; z-index: 1; overflow: visible; pointer-events: none; animation: ui-crp-fade 400ms ease 520ms backwards; }
.ui-crp__dots { z-index: 3; }
.ui-crp__edge { color: var(--ui-crp-arrow); transition: color 320ms ease, opacity 240ms ease; }
.ui-crp__edge path { fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; stroke-dasharray: 3 4; }
.ui-crp__edge path.ui-crp__head-tip { fill: currentColor; stroke: none; }
.ui-crp__edge[data-critical] { color: var(--ui-crp-arrow-critical); }
.ui-crp__edge[data-critical] path { stroke-dasharray: none; }
.ui-crp__edge:is([data-hidden], [data-dim]) { opacity: 0; }
.ui-crp[data-selecting] .ui-crp__edge[data-dim]:not([data-hidden]) { opacity: 0.25; }
.ui-crp__dots circle { fill: var(--aui-surface, var(--ui-crp-card)); stroke: var(--ui-crp-arrow); stroke-width: 1.5; transition: stroke 320ms ease, opacity 240ms ease; }
.ui-crp__dots circle[data-critical] { stroke: var(--ui-crp-arrow-critical); }
.ui-crp__dots circle[data-dim] { opacity: 0.25; }

/* ----- A span: a tinted bar on the card's color, so arrows pass behind it ----- */
.ui-crp [data-kind] { --k-bg: var(--ui-crp-agent-bg); --k-edge: var(--ui-crp-agent-edge); --k-ink: var(--ui-crp-agent-ink); }
.ui-crp [data-kind="llm"] { --k-bg: var(--ui-crp-llm-bg); --k-edge: var(--ui-crp-llm-edge); --k-ink: var(--ui-crp-llm-ink); }
.ui-crp [data-kind="tool"] { --k-bg: var(--ui-crp-tool-bg); --k-edge: var(--ui-crp-tool-edge); --k-ink: var(--ui-crp-tool-ink); }
.ui-crp [data-kind][data-failed] { --k-bg: var(--ui-crp-error-bg); --k-edge: var(--ui-crp-error-edge); --k-ink: var(--ui-crp-error-ink); }
.ui-crp__span {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 2;
  height: ${BAR}px;
  border-radius: 4px;
  background: var(--aui-surface, var(--ui-crp-card));
  outline: none;
  cursor: pointer;
  touch-action: pan-y;
  animation: ui-crp-grow 560ms var(--ui-crp-ease) var(--in) backwards;
}
.ui-crp__span:focus-visible { outline: 2px solid var(--ui-crp-focus); outline-offset: 2px; }
.ui-crp__span[data-drag="lane"] { z-index: 5; cursor: grabbing; box-shadow: 0 6px 16px -6px rgba(0, 0, 0, 0.22); }
.ui-crp__fill { position: absolute; inset: 0; border-radius: inherit; background: var(--k-bg); box-shadow: inset 0 0 0 0.5px var(--k-edge); opacity: 0.5; transition: opacity 320ms ease, box-shadow 320ms ease; }
.ui-crp__label { position: absolute; inset: 0 6px; display: flex; align-items: center; gap: 5px; overflow: hidden; font-size: 12px; line-height: 16px; color: var(--k-ink); white-space: nowrap; opacity: 0.6; transition: opacity 320ms ease; }
.ui-crp__label .ui-crp__logo { width: 12px; height: 12px; }
.ui-crp__name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ui-crp__span[data-label="logo"] .ui-crp__name, .ui-crp__span[data-label="none"] .ui-crp__label { display: none; }
.ui-crp__span[data-label] .ui-crp__label { justify-content: center; inset: 0 2px; }
/* On the critical path: full tint and a touch stronger edge – hopping along the chain, span by span */
.ui-crp__span[data-critical] .ui-crp__fill { opacity: 1; box-shadow: inset 0 0 0 1px var(--k-edge); transition-delay: calc(var(--i) * 45ms); }
.ui-crp__span[data-critical] .ui-crp__label { opacity: 1; transition-delay: calc(var(--i) * 45ms); }
.ui-crp:not([data-dragging]) .ui-crp__span:hover .ui-crp__fill, .ui-crp__span:is([data-selected], [data-drag]) .ui-crp__fill { opacity: 1; transition-delay: 0ms; }
.ui-crp:not([data-dragging]) .ui-crp__span:hover .ui-crp__label, .ui-crp__span:is([data-selected], [data-drag]) .ui-crp__label { opacity: 1; transition-delay: 0ms; }
.ui-crp__span[data-selected] .ui-crp__fill { box-shadow: inset 0 0 0 1px var(--k-edge); }
/* Selected: the others step back – the critical path only to where the rest normally is */
.ui-crp__span[data-dim] .ui-crp__fill { opacity: 0.22; transition-delay: 0ms; }
.ui-crp__span[data-dim] .ui-crp__label { opacity: 0.3; transition-delay: 0ms; }
.ui-crp__span[data-dim][data-critical] .ui-crp__fill { opacity: 0.5; }
.ui-crp__span[data-dim][data-critical] .ui-crp__label { opacity: 0.6; }
/* Edited: a small dot on its corner */
.ui-crp__edited { position: absolute; top: -3px; right: -3px; width: 7px; height: 7px; border-radius: 50%; background: var(--ui-crp-accent); box-shadow: 0 0 0 1.5px var(--aui-surface, var(--ui-crp-card)); pointer-events: none; animation: ui-crp-pop 220ms var(--ui-crp-ease) both; }
/* The end of a bar is a handle – wider than it looks, wider still on touch screens */
.ui-crp__grip { position: absolute; top: -4px; right: -6px; bottom: -4px; z-index: 1; width: 12px; cursor: ew-resize; touch-action: none; }
.ui-crp__grip::after { content: ""; position: absolute; top: 9px; left: 5px; width: 2px; height: 12px; border-radius: 1px; background: var(--k-ink); opacity: 0; transition: opacity 140ms ease; }
.ui-crp__span:is(:hover, [data-selected], [data-drag="edge"]) .ui-crp__grip::after { opacity: 0.55; }
.ui-crp[data-dragging="edge"], .ui-crp[data-dragging="edge"] * { cursor: ew-resize; }
.ui-crp[data-dragging="lane"], .ui-crp[data-dragging="lane"] * { cursor: grabbing; }

/* ----- The foot: a quiet hint until the first edit, then what the edit did ----- */
.ui-crp__foot { position: absolute; left: 0; right: 0; height: ${FOOT}px; pointer-events: none; }
.ui-crp__hint { position: absolute; top: 10px; left: 0; overflow: hidden; max-width: 60%; font-size: 12px; line-height: 16px; color: var(--ui-crp-faint); white-space: nowrap; text-overflow: ellipsis; transition: opacity 300ms ease; }
.ui-crp__hint[data-gone] { opacity: 0; }
.ui-crp__pill { position: absolute; top: 8px; left: 0; display: inline-flex; align-items: center; height: 20px; padding: 0 7px; border-radius: 5px; background: var(--ui-crp-fill); font-size: 12px; font-weight: 500; line-height: 16px; color: var(--ui-crp-text); white-space: nowrap; font-variant-numeric: tabular-nums; transition: opacity 200ms ease, transform 200ms var(--ui-crp-ease), background-color 200ms ease, color 200ms ease; }
.ui-crp__pill[data-result="none"] { opacity: 0; transform: translateY(-3px) scale(0.96); }
.ui-crp__pill[data-result="earlier"] { background: var(--ui-crp-ok-bg); color: var(--ui-crp-ok-fg); }
.ui-crp__pill[data-result="later"] { background: var(--ui-crp-late-bg); color: var(--ui-crp-late-fg); }
.ui-crp__empty { position: absolute; top: ${AXIS}px; left: 0; right: 0; padding-top: 8px; font-size: 12px; line-height: 16px; color: var(--ui-crp-muted); text-align: center; }
.ui-crp__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

/* ----- The card: in the top layer, so no edge cuts it ----- */
.ui-crp__card { position: fixed; inset: auto; margin: 0; border: 0; overflow: visible; display: grid; gap: 8px; width: min(264px, calc(100vw - 16px)); padding: 10px 12px 11px; border-radius: var(--aui-radius-lg, 10px); background: var(--aui-overlay, var(--ui-crp-card)); box-shadow: var(--aui-shadow-popover, var(--ui-crp-pop)); color: var(--ui-crp-text); font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif); font-size: 12px; line-height: 16px; text-align: left; -webkit-font-smoothing: antialiased; pointer-events: none; transition: opacity 140ms ease, transform 160ms var(--ui-crp-ease); }
.ui-crp__card:not(:popover-open) { display: none; }
@starting-style { .ui-crp__card:popover-open { opacity: 0; transform: translateY(3px) scale(0.98); } }
.ui-crp__card[data-side="below"] { transform-origin: 24px top; }
.ui-crp__card-top { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ui-crp__card-name { flex: 1; min-width: 0; overflow: hidden; font-size: 13px; font-weight: 500; line-height: 20px; color: var(--ui-crp-strong); white-space: nowrap; text-overflow: ellipsis; }
.ui-crp__card-kind { flex: none; color: var(--ui-crp-muted); }
.ui-crp__card-who { display: flex; align-items: center; gap: 6px; min-width: 0; margin-top: -4px; color: var(--ui-crp-text); white-space: nowrap; }
.ui-crp__card-who > span:not(.ui-crp__mark, .ui-crp__logo, .ui-crp__card-sep) { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ui-crp__card-who .ui-crp__logo { width: 12px; height: 12px; }
.ui-crp__card-sep { color: var(--ui-crp-faint); }
.ui-crp__card-was { flex: none; margin-left: auto; padding: 0 5px; border-radius: 4px; background: var(--ui-crp-fill); font-size: 11px; color: var(--ui-crp-text); }
.ui-crp__card-detail { overflow-wrap: anywhere; color: var(--ui-crp-muted); display: -webkit-box; overflow: hidden; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.ui-crp__card-rows { display: grid; gap: 4px; padding-top: 8px; border-top: 0.5px solid var(--ui-crp-line); }
.ui-crp__card-rows > div { display: grid; grid-template-columns: 64px minmax(0, 1fr); gap: 8px; }
.ui-crp__card-rows dt { color: var(--ui-crp-muted); }
.ui-crp__card-rows dd { display: -webkit-box; overflow: hidden; overflow-wrap: anywhere; color: var(--ui-crp-ink); font-variant-numeric: tabular-nums; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.ui-crp__card-rows dd s { color: var(--ui-crp-muted); text-decoration-color: var(--ui-crp-faint); }

/* ----- Narrow: the lanes keep only their pixel marks ----- */
@container ui-crp (max-width: 520px) {
  .ui-crp__head { padding: 10px 10px 10px 12px; }
  .ui-crp__body { --ui-crp-lab: 36px; --ui-crp-gap: 6px; --ui-crp-end-pad: 12px; }
  .ui-crp__axis-l { visibility: hidden; }
  .ui-crp__lab { justify-content: center; padding: 0 0 0 4px; }
  .ui-crp__lane-name, .ui-crp__lab .ui-crp__logo { display: none; }
  .ui-crp__hint { display: none; }
}
@media (pointer: coarse) {
  .ui-crp__grip { right: -12px; width: 24px; top: -7px; bottom: -7px; }
  .ui-crp__grip::after { left: 11px; top: 12px; }
}

@keyframes ui-crp-grow { from { clip-path: inset(0 100% 0 0 round 4px); } to { clip-path: inset(0 0 0 0 round 4px); } }
@keyframes ui-crp-fade { from { opacity: 0; } }
@keyframes ui-crp-pop { from { opacity: 0; transform: scale(0.4); } }

@media (prefers-reduced-motion: reduce) {
  .ui-crp *, .ui-crp *::before, .ui-crp *::after { animation: none !important; transition: none !important; }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-crp {
  --ui-crp-card: #1c1c1f;
  --ui-crp-strong: var(--aui-ink, rgba(255, 255, 255, 0.92));
  --ui-crp-ink: var(--aui-ink, rgba(255, 255, 255, 0.9));
  --ui-crp-text: var(--aui-muted, rgba(255, 255, 255, 0.62));
  --ui-crp-muted: var(--aui-muted, rgba(255, 255, 255, 0.45));
  --ui-crp-faint: var(--aui-placeholder, rgba(255, 255, 255, 0.28));
  --ui-crp-line: var(--aui-border, rgba(255, 255, 255, 0.08));
  --ui-crp-grid: rgba(255, 255, 255, 0.05);
  --ui-crp-zero: rgba(255, 255, 255, 0.12);
  --ui-crp-wash: rgba(255, 255, 255, 0.03);
  --ui-crp-drop: rgba(77, 141, 255, 0.08);
  --ui-crp-agent: rgba(77, 141, 255, 0.85);
  --ui-crp-accent: rgba(77, 141, 255, 0.9);
  --ui-crp-end: rgba(255, 255, 255, 0.55);
  --ui-crp-ghost: rgba(255, 255, 255, 0.24);
  --ui-crp-arrow: rgba(255, 255, 255, 0.2);
  --ui-crp-arrow-critical: rgba(255, 255, 255, 0.55);
  --ui-crp-agent-bg: rgba(255, 255, 255, 0.07);
  --ui-crp-agent-edge: rgba(255, 255, 255, 0.14);
  --ui-crp-agent-ink: rgba(255, 255, 255, 0.7);
  --ui-crp-llm-bg: rgba(132, 132, 255, 0.16);
  --ui-crp-llm-edge: rgba(132, 132, 255, 0.4);
  --ui-crp-llm-ink: #b9b9ff;
  --ui-crp-tool-bg: rgba(40, 170, 225, 0.14);
  --ui-crp-tool-edge: rgba(40, 170, 225, 0.38);
  --ui-crp-tool-ink: #74c8ee;
  --ui-crp-error-bg: #ff35232b;
  --ui-crp-error-edge: rgba(255, 107, 95, 0.4);
  --ui-crp-error-ink: var(--aui-danger, #ff8a7a);
  --ui-crp-ok-bg: #00f04a1f;
  --ui-crp-ok-fg: var(--aui-green, #5fc88a);
  --ui-crp-late-bg: #fb6a0025;
  --ui-crp-late-fg: var(--aui-warning, #ffb35c);
  --ui-crp-fill: var(--aui-subtle, rgba(255, 255, 255, 0.08));
  --ui-crp-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-crp-shadow: 0 0 0 0.5px rgba(255, 255, 255, 0.1), 0 1px 2px 0 rgba(0, 0, 0, 0.4);
  --ui-crp-pop: 0 0 0 0.5px rgba(255, 255, 255, 0.12), 0 12px 28px -10px rgba(0, 0, 0, 0.6);
}
:where(.dark, [data-theme="dark"]) .ui-crp__reset:hover:not(:disabled) { background: color-mix(in srgb, var(--aui-surface, var(--ui-crp-card)) 92%, #fff); }
:where(.dark, [data-theme="dark"]) .ui-crp__span[data-drag="lane"] { box-shadow: 0 6px 16px -6px rgba(0, 0, 0, 0.6); }
/* ----- The classic style ----- */
.ui-crp {
  --ui-crp-strong: var(--aui-ink, #171717);
  --ui-crp-ink: var(--aui-ink, #171717);
  --ui-crp-text: var(--aui-muted, #6b6b6b);
  --ui-crp-muted: var(--aui-muted, #8a8a8a);
  --ui-crp-faint: var(--aui-placeholder, #b4b4b4);
  --ui-crp-line: var(--aui-border, #ececec);
  --ui-crp-shadow: 0 0 0 1px var(--ui-crp-line), 0 1px 2px rgba(0, 0, 0, 0.04);
  --ui-crp-pop: var(--aui-shadow-popover, 0 0 0 1px var(--ui-crp-line), 0 16px 32px -12px rgba(0, 0, 0, 0.2));
  border-radius: var(--aui-radius-lg, 16px);
  font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  letter-spacing: -0.006em;
}
.ui-crp__title, .ui-crp__card-name { font-weight: 600; }
.ui-crp__reset { border-radius: 999px; padding: 0 12px 0 10px; }
.ui-crp__pill { border-radius: 999px; padding: 0 9px; }
.ui-crp__card { border-radius: 14px; padding: 12px 14px 13px; font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif); }
.ui-crp__card-was { border-radius: 999px; padding: 0 7px; }
.ui-crp__span, .ui-crp__fill { border-radius: 6px; }
@keyframes ui-crp-grow { from { clip-path: inset(0 100% 0 0 round 6px); } to { clip-path: inset(0 0 0 0 round 6px); } }
:where(.dark, [data-theme="dark"]) .ui-crp {
  --ui-crp-card: #232326;
  --ui-crp-strong: var(--aui-ink, #ededed);
  --ui-crp-ink: var(--aui-ink, #ededed);
  --ui-crp-text: var(--aui-muted, #a1a1a6);
  --ui-crp-muted: var(--aui-muted, #7c7c82);
  --ui-crp-faint: var(--aui-placeholder, #56565c);
  --ui-crp-line: var(--aui-border, #2a2a2e);
  --ui-crp-shadow: 0 0 0 1px var(--ui-crp-line), 0 1px 2px rgba(0, 0, 0, 0.3);
  --ui-crp-pop: var(--aui-shadow-popover, 0 0 0 1px var(--ui-crp-line), 0 16px 32px -12px rgba(0, 0, 0, 0.6));
}
`;
