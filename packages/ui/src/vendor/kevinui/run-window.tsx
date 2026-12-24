"use client";

import { useRef, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";

/*
 * Run Window – when an agent may run, as a block on a time ruler, in a single self-contained file.
 *   · a soft gray tray with the title and an Open button; a white card on it with the times on top, a quiet ruler with
 *     quarter-hour ticks and the window on it as a block running from pink into red – the agent's pixel mark and
 *     name in it, a white grip at its end – and a line under it with how long it is and when it starts
 *   · a thin line marks now: while the run is on, the part behind it is strong and a light sweeps over it, the part
 *     still ahead is lighter
 *   · with onChange the window can be moved: drag the block, or the grips at both ends to change start and end – it
 *     snaps to the step; the keyboard does the same with the arrow keys
 * Times are minutes from midnight. The styles are injected below.
 */

export type RunWindowProps = {
  /** The ruler, in minutes from midnight – e.g. [510, 690] for 08:30 to 11:30 */
  range: [number, number];
  /** The window – start and end in minutes from midnight */
  start: number;
  end: number;
  /** Now, in minutes from midnight – a thin line on the ruler */
  now?: number;
  /** The window moved – drag or keys; without it the window stays put */
  onChange?: (start: number, end: number) => void;
  /** What the window snaps to, in minutes (default 5) */
  step?: number;
  /** The agent that runs in it – its id picks the pixel mark */
  agent?: { id: string; name: string };
  /** What runs – under the ruler, e.g. "Nightly reindex" */
  label?: string;
  title?: string;
  /** A small mark before the title – defaults to a calendar */
  icon?: ReactNode;
  /** The button on the top right – it shows when onAction is given */
  actionLabel?: string;
  onAction?: () => void;
  className?: string;
};

/* ---------- Helpers ---------- */

const ok = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n);
/** 09:05 – minutes past midnight, around the clock */
const clock = (min: number) => {
  const m = ((Math.round(min) % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
};
/** 1h 05m, 45m */
const span = (min: number) => {
  const m = Math.max(0, Math.round(min));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
};

/** Twinkle order – a diagonal wave, as in Collaboration Stream */
const WAVE = [0, 120, 240, 120, 240, 360, 240, 360, 480];
/** An agent's own 3×3 pattern, mirrored left to right, from its id – never fewer than five squares */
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
function Mark({ id, busy }: { id: string; busy?: boolean }) {
  return (
    <span className="ui-rwn__mark" data-busy={busy ? "" : undefined} aria-hidden="true">
      {pattern(id).map((on, i) => (
        <i key={i} data-on={on ? "" : undefined} style={{ animationDelay: `${WAVE[i]}ms` }} />
      ))}
    </span>
  );
}

/* ---------- Icons ---------- */

/* A calendar (drawn for affectUI) */
const CalendarIcon = () => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <rect x="2" y="3" width="12" height="11" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
    <path d="M5.25 1.75v2.5M10.75 1.75v2.5M2 6.75h12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    <rect x="5" y="9" width="6" height="2.5" rx="1" fill="currentColor" />
  </svg>
);
/* Arrow: Hugeicons Free (MIT, © Hugeicons, hugeicons.com) */
const ArrowIcon = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M20 12L4 12M20 12L15 17M20 12L15 7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

export function RunWindow({ range, start: rawStart, end: rawEnd, now, onChange, step = 5, agent, label, title = "Run Window", icon, actionLabel = "Open", onAction, className }: RunWindowProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ kind: "move" | "start" | "end"; x: number; s: number; e: number } | null>(null);

  // A sound ruler and a window inside it, at least two steps long
  const snap = Math.max(1, ok(step) ? step : 5);
  const lo = ok(range[0]) ? range[0] : 0;
  const hi = ok(range[1]) && range[1] > lo ? range[1] : lo + 60;
  const total = hi - lo;
  const least = Math.min(snap * 2, total);
  const s0 = Math.max(lo, Math.min(hi - least, ok(rawStart) ? rawStart : lo));
  const e0 = Math.max(s0 + least, Math.min(hi, ok(rawEnd) ? rawEnd : s0 + least));
  const at = (min: number) => ((min - lo) / total) * 100;
  const live = ok(now) && now >= s0 && now < e0;
  const state = !ok(now) ? "planned" : now < s0 ? "ahead" : now < e0 ? "running" : "done";
  const editable = !!onChange;

  /* ---------- Moving it: pointer and keys ---------- */

  const put = (kind: "move" | "start" | "end", s: number, e: number, by: number) => {
    const d = Math.round(by / snap) * snap;
    let ns = s;
    let ne = e;
    if (kind === "move") {
      const len = e - s;
      ns = Math.max(lo, Math.min(hi - len, s + d));
      ne = ns + len;
    } else if (kind === "start") ns = Math.max(lo, Math.min(e - least, s + d));
    else ne = Math.min(hi, Math.max(s + least, e + d));
    if (ns !== s0 || ne !== e0) onChange?.(ns, ne);
  };
  const down = (kind: "move" | "start" | "end") => (e: ReactPointerEvent<HTMLElement>) => {
    if (!editable || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { kind, x: e.clientX, s: s0, e: e0 };
  };
  const move = (e: ReactPointerEvent<HTMLElement>) => {
    const g = drag.current;
    const track = trackRef.current;
    if (!g || !track) return;
    const w = track.getBoundingClientRect().width || 1;
    put(g.kind, g.s, g.e, ((e.clientX - g.x) / w) * total);
  };
  const up = () => {
    drag.current = null;
  };
  const key = (kind: "move" | "start" | "end") => (e: KeyboardEvent<HTMLElement>) => {
    const by = { ArrowLeft: -1, ArrowRight: 1, ArrowDown: -1, ArrowUp: 1 }[e.key];
    if (by === undefined || !editable) return;
    e.preventDefault();
    put(kind, s0, e0, by * (e.shiftKey ? 30 : snap));
  };

  /* ---------- The times on top: the ruler's ends step aside when the window's are close ---------- */

  const near = total * 0.12;
  // A short window gets one time for both ends, so they never run into each other
  const joined = e0 - s0 < total * 0.16;
  // A time near either end of the ruler leans inwards, so it never runs past the card
  const lean = (t: number) => (at(t) < 6 ? "start" : at(t) > 94 ? "end" : undefined);
  const marks: { t: number; text: string; strong?: boolean; edge?: string; hide?: boolean }[] = [
    { t: lo, text: clock(lo), edge: "start", hide: s0 - lo < near },
    ...(joined
      ? [{ t: (s0 + e0) / 2, text: `${clock(s0)}–${clock(e0)}`, strong: true, edge: at((s0 + e0) / 2) < 14 ? "start" : at((s0 + e0) / 2) > 86 ? "end" : undefined }]
      : [
          { t: s0, text: clock(s0), strong: true, edge: lean(s0) },
          { t: e0, text: clock(e0), strong: true, edge: lean(e0) },
        ]),
    { t: hi, text: clock(hi), edge: "end", hide: hi - e0 < near || (joined && hi - (s0 + e0) / 2 < total * 0.2) },
  ];
  // Ticks on the ruler: quarter hours on a short one, hours on a day, every three hours past that
  const tick = total <= 360 ? 15 : total <= 1440 ? 60 : 180;
  const minors: number[] = [];
  for (let m = Math.ceil(lo / tick) * tick; m <= hi; m += tick) minors.push(m);

  const status =
    state === "ahead" ? `Starts in ${span(s0 - now!)}` : state === "running" ? `Running · ${span(e0 - now!)} left` : state === "done" ? "Done" : `${clock(s0)} – ${clock(e0)}`;

  return (
    <div className={["ui-rwn", className].filter(Boolean).join(" ")} data-state={state} data-editable={editable ? "" : undefined}>
      <style href="ui-run-window" precedence="default">
        {css}
      </style>

      <header className="ui-rwn__head">
        <span className="ui-rwn__icon">{icon ?? <CalendarIcon />}</span>
        <span className="ui-rwn__title" title={title}>
          {title}
        </span>
        {onAction && (
          <button type="button" className="ui-rwn__btn" onClick={onAction}>
            {actionLabel}
            <ArrowIcon />
          </button>
        )}
      </header>

      <div className="ui-rwn__panel">
        <div className="ui-rwn__times" aria-hidden="true">
          {marks.map((m, i) =>
            m.hide ? null : (
              <span key={i} className="ui-rwn__time" data-strong={m.strong ? "" : undefined} data-edge={m.edge} style={{ "--x": `${at(m.t)}%` } as CSSProperties}>
                {m.text}
              </span>
            ),
          )}
        </div>

        <div ref={trackRef} className="ui-rwn__track" onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
          {minors.map((m) => (
            <span key={m} className="ui-rwn__minor" data-hour={m % (tick === 15 ? 60 : tick * 6) === 0 ? "" : undefined} style={{ "--x": `${at(m)}%` } as CSSProperties} aria-hidden="true" />
          ))}
          {ok(now) && now >= lo && now <= hi && <span className="ui-rwn__now" style={{ "--x": `${at(now)}%` } as CSSProperties} aria-hidden="true" />}

          {/* The window: drag it to move it, the grips to change its ends */}
          <div
            className="ui-rwn__block"
            style={{ "--a": `${at(s0)}%`, "--b": `${at(e0)}%`, "--cut": live ? `${((now! - s0) / (e0 - s0)) * 100}%` : state === "done" ? "100%" : "0%" } as CSSProperties}
            role={editable ? "slider" : undefined}
            tabIndex={editable ? 0 : undefined}
            aria-label={editable ? `Move the window, ${clock(s0)} to ${clock(e0)}` : undefined}
            aria-valuemin={editable ? lo : undefined}
            aria-valuemax={editable ? hi - (e0 - s0) : undefined}
            aria-valuenow={editable ? s0 : undefined}
            aria-valuetext={editable ? `${clock(s0)} to ${clock(e0)}` : undefined}
            onPointerDown={down("move")}
            onKeyDown={key("move")}
          >
            <span className="ui-rwn__fill" aria-hidden="true" />
            <span className="ui-rwn__who">
              <Mark id={agent?.id ?? "agent"} busy={live} />
              {agent?.name && (
                <span className="ui-rwn__name" dir="auto">
                  {agent.name}
                </span>
              )}
            </span>
            {editable && (
              <span
                className="ui-rwn__grip"
                data-side="start"
                role="slider"
                tabIndex={0}
                aria-label="Start"
                aria-valuemin={lo}
                aria-valuemax={e0 - least}
                aria-valuenow={s0}
                aria-valuetext={clock(s0)}
                onPointerDown={down("start")}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  key("start")(e);
                }}
              />
            )}
            <span
              className="ui-rwn__grip"
              data-side="end"
              role={editable ? "slider" : undefined}
              tabIndex={editable ? 0 : undefined}
              aria-label={editable ? "End" : undefined}
              aria-hidden={editable ? undefined : true}
              aria-valuemin={editable ? s0 + least : undefined}
              aria-valuemax={editable ? hi : undefined}
              aria-valuenow={editable ? e0 : undefined}
              aria-valuetext={editable ? clock(e0) : undefined}
              onPointerDown={down("end")}
              onKeyDown={(e) => {
                e.stopPropagation();
                key("end")(e);
              }}
            />
          </div>
        </div>

        <div className="ui-rwn__foot">
          <span className="ui-rwn__what" dir="auto">
            {label || "Run"}
            <span className="ui-rwn__sep"> · </span>
            <span className="ui-rwn__len">{span(e0 - s0)}</span>
          </span>
          <span className="ui-rwn__status" key={state}>
            {status}
          </span>
        </div>
      </div>
    </div>
  );
}

const css = /* css */ `
/* Colors, sizes and motion as variables – override them on .ui-rwn – the classic style: a gray tray, a white card */
.ui-rwn {
  --ui-rwn-frame: var(--aui-subtle, #f0f0f0);
  --ui-rwn-card: #ffffff;
  --ui-rwn-strong: var(--aui-ink, #171717);
  --ui-rwn-ink: var(--aui-ink, #171717);
  --ui-rwn-text: var(--aui-muted, #6b6b6b);
  --ui-rwn-muted: var(--aui-muted, #8a8a8a);
  --ui-rwn-faint: var(--aui-placeholder, #b8b8b8);
  --ui-rwn-line: var(--aui-border, #ececec);
  --ui-rwn-rail: rgba(0, 0, 0, 0.03);
  --ui-rwn-tick: rgba(0, 0, 0, 0.1);
  --ui-rwn-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  /* The library's loud accents: the window runs from pink into red */
  --ui-rwn-pink: #ee3e9e;
  /* This card's accent for its icon – every agent chart card has one of its own */
  --ui-rwn-icon: #f04438;
  /* The library's pink running into its red */
  --ui-rwn-from: #ee3e9e;
  --ui-rwn-to: #f04438;
  /* The part of a running window still ahead of now – lighter on a light card, darker on a dark one */
  --ui-rwn-ahead: rgba(255, 255, 255, 0.42);
  --ui-rwn-shadow: var(--aui-shadow-card, 0 0 0 1px #ececec, 0 1px 2px rgba(0, 0, 0, 0.04));
  /* Every agent chart card has the same white card height, so they line up in a grid */
  --ui-rwn-panel: 150px;
  --ui-rwn-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  position: relative;
  box-sizing: border-box;
  display: grid;
  width: 100%;
  min-width: 0;
  padding: 4px;
  border-radius: var(--aui-radius-lg, 16px);
  background: var(--ui-rwn-frame);
  container: ui-rwn / inline-size;
  font-family: var(--aui-font, "Inter", "InterVariable", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  font-weight: 400;
  line-height: 20px;
  letter-spacing: -0.006em;
  color: var(--ui-rwn-text);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
.ui-rwn *, .ui-rwn *::before, .ui-rwn *::after { box-sizing: border-box; }
:where(.ui-rwn) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.ui-rwn button:focus-visible { outline: 2px solid var(--ui-rwn-focus); outline-offset: 2px; }
.ui-rwn svg { display: block; flex: none; }

/* ----- On the frame: a small mark, the title and Open – as in Run Transit ----- */
.ui-rwn__head { display: flex; align-items: center; gap: 10px; min-width: 0; height: 48px; padding: 0 10px 0 12px; }
.ui-rwn__icon { display: grid; flex: none; place-items: center; width: 28px; height: 28px; border-radius: 8px; background: var(--aui-surface, var(--ui-rwn-card)); box-shadow: var(--ui-rwn-shadow); color: var(--ui-rwn-icon); }
.ui-rwn__title { min-width: 0; overflow: hidden; font-size: 14px; font-weight: 600; color: var(--ui-rwn-strong); white-space: nowrap; text-overflow: ellipsis; }
.ui-rwn__btn { display: inline-flex; flex: none; align-items: center; gap: 6px; height: 28px; margin-left: auto; padding: 0 8px 0 10px; border-radius: 999px; background: var(--aui-surface, var(--ui-rwn-card)); box-shadow: var(--ui-rwn-shadow); font-size: 13px; font-weight: 500; color: var(--ui-rwn-strong); transition: background-color 160ms ease; }
.ui-rwn__btn svg { color: var(--ui-rwn-muted); transition: transform 200ms var(--ui-rwn-ease); }
.ui-rwn__btn:hover { background: color-mix(in srgb, var(--aui-surface, var(--ui-rwn-card)) 96%, var(--ui-rwn-strong)); }
.ui-rwn__btn:hover svg { transform: translateX(2px); }
.ui-rwn__btn:active { transform: scale(0.97); }

/* ----- The white card: the times, the ruler with the window, a line under it ----- */
.ui-rwn__panel { display: grid; align-content: center; gap: 6px; min-width: 0; height: var(--ui-rwn-panel); padding: 0 18px; border-radius: calc(var(--aui-radius-lg, 16px) - 4px); background: var(--aui-surface, var(--ui-rwn-card)); box-shadow: var(--ui-rwn-shadow); }

/* The times on top, each with a small tick under it */
.ui-rwn__times { position: relative; height: 26px; }
.ui-rwn__time { position: absolute; top: 0; left: var(--x); padding-bottom: 8px; font-size: 11px; line-height: 14px; color: var(--ui-rwn-muted); font-variant-numeric: tabular-nums; white-space: nowrap; transform: translateX(-50%); transition: left 260ms var(--ui-rwn-ease); }
.ui-rwn__time::after { content: ""; position: absolute; bottom: 0; left: 50%; width: 1px; height: 5px; background: var(--ui-rwn-faint); }
.ui-rwn__time[data-strong] { font-weight: 500; color: var(--ui-rwn-ink); }
.ui-rwn__time[data-strong]::after { background: var(--ui-rwn-ink); }
.ui-rwn__time[data-edge="start"] { transform: none; }
.ui-rwn__time[data-edge="start"]::after { left: 0; }
.ui-rwn__time[data-edge="end"] { transform: translateX(-100%); }
.ui-rwn__time[data-edge="end"]::after { right: 0; left: auto; }

/* The ruler: a quiet rail with quarter-hour ticks, fading out at both ends */
.ui-rwn__track { position: relative; height: 38px; border-radius: 8px; touch-action: none; }
.ui-rwn__track::before { content: ""; position: absolute; inset: 0; border-radius: inherit; background: linear-gradient(90deg, transparent, var(--ui-rwn-rail) 8%, var(--ui-rwn-rail) 92%, transparent); }
.ui-rwn__minor { position: absolute; top: 13px; left: var(--x); width: 1px; height: 12px; background: var(--ui-rwn-tick); }
.ui-rwn__minor[data-hour] { top: 10px; height: 18px; }
.ui-rwn__now { position: absolute; z-index: 2; top: -4px; bottom: -4px; left: var(--x); width: 1.5px; margin-left: -0.75px; border-radius: 1px; background: var(--ui-rwn-ink); pointer-events: none; }

/* The window: pink into red; while it runs the part ahead of now is lighter, and a light sweeps the part behind */
.ui-rwn__block { position: absolute; z-index: 1; top: 2px; bottom: 2px; left: var(--a); width: calc(var(--b) - var(--a)); border-radius: 7px; outline: none; transition: left 200ms var(--ui-rwn-ease), width 200ms var(--ui-rwn-ease); }
.ui-rwn[data-editable] .ui-rwn__block { cursor: grab; }
.ui-rwn[data-editable] .ui-rwn__block:active { cursor: grabbing; }
.ui-rwn__block:focus-visible { outline: 2px solid var(--ui-rwn-focus); outline-offset: 2px; }
.ui-rwn__fill { position: absolute; inset: 0; overflow: hidden; border-radius: inherit; background: linear-gradient(90deg, var(--ui-rwn-from), var(--ui-rwn-to)); box-shadow: inset 0 0 0 0.5px rgba(0, 0, 0, 0.06), 0 4px 14px -6px color-mix(in srgb, var(--ui-rwn-to) 70%, transparent); }
.ui-rwn[data-state="running"] .ui-rwn__fill::before { content: ""; position: absolute; inset: 0 auto 0 var(--cut); right: 0; background: var(--ui-rwn-ahead); }
.ui-rwn[data-state="running"] .ui-rwn__fill::after { content: ""; position: absolute; inset: 0 calc(100% - var(--cut)) 0 0; background: linear-gradient(100deg, transparent 30%, rgba(255, 255, 255, 0.5) 50%, transparent 70%) 0 0 / 220% 100%; animation: ui-rwn-sweep 2000ms linear infinite; }
.ui-rwn[data-state="done"] .ui-rwn__fill { filter: saturate(0.6); opacity: 0.75; }
/* The agent in the window, in white */
.ui-rwn__who { position: absolute; inset: 0 22px 0 10px; display: flex; align-items: center; gap: 7px; min-width: 0; overflow: hidden; color: #ffffff; pointer-events: none; }
.ui-rwn__name { min-width: 0; overflow: hidden; font-size: 12px; font-weight: 500; line-height: 16px; white-space: nowrap; text-overflow: ellipsis; text-shadow: 0 0 6px rgba(0, 0, 0, 0.12); }
/* The grips: a white bar at the end, and – when it can be moved – a lighter one at the start */
.ui-rwn__grip { position: absolute; top: 50%; width: 14px; height: 26px; margin-top: -13px; border-radius: 4px; outline: none; }
.ui-rwn__grip::before { content: ""; position: absolute; top: 5px; bottom: 5px; left: 50%; width: 3px; margin-left: -1.5px; border-radius: 2px; background: #ffffff; box-shadow: 0 0 0 0.5px rgba(0, 0, 0, 0.08), 0 1px 2px rgba(0, 0, 0, 0.15); }
.ui-rwn__grip[data-side="end"] { right: 2px; }
.ui-rwn__grip[data-side="start"] { left: 2px; }
.ui-rwn__grip[data-side="start"]::before { opacity: 0; transition: opacity 160ms ease; }
.ui-rwn__block:hover .ui-rwn__grip[data-side="start"]::before, .ui-rwn__grip[data-side="start"]:focus-visible::before { opacity: 0.85; }
.ui-rwn[data-editable] .ui-rwn__grip { cursor: ew-resize; }
.ui-rwn__grip:focus-visible { outline: 2px solid var(--ui-rwn-focus); outline-offset: 2px; }
/* With a grip at the start, the agent moves over a little */
.ui-rwn[data-editable] .ui-rwn__who { left: 14px; }

/* The pixel mark – a 3×3 pattern of the agent's own */
.ui-rwn__mark { display: grid; flex: none; grid-template-columns: repeat(3, 2.5px); grid-auto-rows: 2.5px; gap: 1px; place-content: center; width: 12px; height: 12px; }
.ui-rwn__mark i { border-radius: 0.6px; background: currentColor; opacity: 0; }
.ui-rwn__mark i[data-on] { opacity: 1; }
.ui-rwn__mark[data-busy] i[data-on] { animation: ui-rwn-pixel 1.2s ease-in-out infinite both; }

/* The line under the ruler */
.ui-rwn__foot { display: flex; align-items: center; gap: 12px; min-width: 0; margin-top: 4px; font-size: 12px; line-height: 16px; }
.ui-rwn__what { min-width: 0; overflow: hidden; color: var(--ui-rwn-ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-rwn__sep { color: var(--ui-rwn-faint); }
.ui-rwn__len { color: var(--ui-rwn-muted); font-variant-numeric: tabular-nums; }
.ui-rwn__status { flex: none; margin-left: auto; color: var(--ui-rwn-muted); font-variant-numeric: tabular-nums; white-space: nowrap; animation: ui-rwn-in 220ms var(--ui-rwn-ease) both; }
.ui-rwn[data-state="running"] .ui-rwn__status { color: var(--ui-rwn-pink); }

/* ----- Narrow: a little tighter – the card keeps its height ----- */
@container ui-rwn (max-width: 420px) {
  .ui-rwn__panel { padding: 0 14px; }
  .ui-rwn__name { display: none; }
  /* Only the window's own times – the ruler's ends would crowd them */
  .ui-rwn__time[data-edge] { display: none; }
}

@keyframes ui-rwn-sweep { from { background-position: 120% 0; } to { background-position: -120% 0; } }
@keyframes ui-rwn-pixel { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }
@keyframes ui-rwn-in { from { opacity: 0; transform: translateY(2px); } }

@media (prefers-reduced-motion: reduce) {
  .ui-rwn *, .ui-rwn *::before, .ui-rwn *::after { animation: none !important; transition: none !important; }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-rwn {
  --ui-rwn-frame: var(--aui-subtle, #1a1a1c);
  --ui-rwn-card: #232326;
  --ui-rwn-strong: var(--aui-ink, #f5f5f5);
  --ui-rwn-ink: var(--aui-ink, #f0f0f0);
  --ui-rwn-text: var(--aui-muted, #a1a1a1);
  --ui-rwn-muted: var(--aui-muted, #8a8a8a);
  --ui-rwn-faint: var(--aui-placeholder, #5c5c5c);
  --ui-rwn-line: var(--aui-border, #2e2e31);
  --ui-rwn-rail: rgba(255, 255, 255, 0.04);
  --ui-rwn-tick: rgba(255, 255, 255, 0.14);
  --ui-rwn-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-rwn-pink: #f45cae;
  --ui-rwn-icon: #ff6b5f;
  --ui-rwn-from: #e2449c;
  --ui-rwn-to: #f25a4e;
  --ui-rwn-ahead: rgba(28, 28, 31, 0.5);
  --ui-rwn-shadow: var(--aui-shadow-card, 0 0 0 1px #2e2e31, 0 1px 2px rgba(0, 0, 0, 0.3));
}
`;
