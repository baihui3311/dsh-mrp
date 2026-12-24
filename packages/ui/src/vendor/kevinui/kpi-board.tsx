"use client";

import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { TrendChart } from "@/components/ui/trend-chart";
import { StatCard } from "@/components/ui/stat-card";

/*
 * KPI Board – the top of a dashboard in one self-contained file: one date range for everything, three small trend cards, one large overview chart
 * that compares this period with the last, and a focus card for one product or plan.
 * Built from the library's own Stat Card and Trend Chart, so its cards and charts behave as they do everywhere else:
 *   · hover a small card and the day under the pointer gets a dot and its value in a small tag
 *   · hover the overview and a tooltip compares this period with the last at that day
 *   · hover the focus card's line and its big number turns to that day's value
 *   · switch the range and every number rolls while the lines glide to the new data; the filter inside the
 *     overview does the same for that one card only
 *   · on first view the cards rise in and the lines are drawn from the left
 * The styles are injected below, so no extra files are needed.
 */

export type KpiStat = {
  id: string;
  label: string;
  /** "money" runs the value through formatMoney, "count" shows a whole number */
  kind?: "money" | "count";
  /** One label per point, e.g. "17 Aug" */
  labels: string[];
  values: number[];
  /** Total of the period before – shown as the change on the right */
  previous?: number;
  /** Set when a smaller number is the good news, e.g. refunds */
  lowerIsBetter?: boolean;
};

export type KpiBoardData = {
  /** The small cards in the first row – three fit best */
  stats: KpiStat[];
  overview: {
    title: string;
    labels: string[];
    current: number[];
    previous: number[];
    /** The same two lines per segment id – picked with the filter inside this card, which changes nothing else */
    segments?: Record<string, { current: number[]; previous: number[] }>;
  };
  focus: {
    title: string;
    note?: string;
    /** What is counted, e.g. "Product sales rate" */
    metric: string;
    /** Word after the number, e.g. "items" */
    unit?: string;
    /** Word after the number when it is exactly 1, e.g. "person" – left out, `unit` loses its plural s ("licenses" → "license") */
    unitOne?: string;
    labels: string[];
    values: number[];
    /** Total of the period before */
    previous: number;
  };
};

export type KpiBoardProps = {
  /** One data set per range id */
  data: Record<string, KpiBoardData>;
  ranges: { id: string; label: string }[];
  /** Controlled range id */
  range?: string;
  defaultRange?: string;
  onRangeChange?: (id: string) => void;
  /** A filter inside the overview card, e.g. All items / Pro / Team – it only switches the overview's lines (see overview.segments) */
  segments?: { id: string; label: string }[];
  segment?: string;
  defaultSegment?: string;
  onSegmentChange?: (id: string) => void;
  /** Words after every change, e.g. "vs. last month" */
  compareLabel?: string;
  /** Names of the two lines in the overview tooltip */
  currentLabel?: string;
  previousLabel?: string;
  formatMoney?: (value: number) => string;
  /** Icon in the focus card */
  icon?: ReactNode;
  /** Heading on the left of the bar above the cards */
  title?: string;
  /** The small button at the top right of the focus card, e.g. Set up */
  setup?: { label: string; onClick: () => void };
  /** The button at the bottom of the focus card */
  action?: { label: string; onClick: () => void };
  className?: string;
};

/* ---------- Helpers ---------- */

/** Points without a usable number (NaN, null from an API) count as 0 in sums */
const sum = (a: number[]) => a.reduce((x, y) => x + (Number.isFinite(y) ? y : 0), 0);
const whole = (n: number) => (Number.isFinite(n) ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(n)) : "—");
const money = (n: number) =>
  `${n < 0 ? "−" : ""}$${new Intl.NumberFormat("en-US", { minimumFractionDigits: Math.abs(n) < 10000 ? 2 : 0, maximumFractionDigits: Math.abs(n) < 10000 ? 2 : 0 }).format(Math.abs(n))}`;
/** A change in percent with separators – a tiny previous period can give "12,400%" */
const percent = (n: number, digits: number) => new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Math.abs(n));
/** The change against the period before in percent – none without a previous total, instead of "+0%" or "Infinity%" */
const changeOf = (now: number, before: number | undefined) => (before && Number.isFinite(before) ? ((now - before) / before) * 100 : undefined);
const ease = (t: number) => 1 - Math.pow(1 - t, 4);
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const reduced = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Tweens from the data that was shown to the data that is asked for – the focus card's numbers roll with it (the
 * Stat Cards roll their own). Returns the old data (null on first view, which reads as "everything at zero") and how
 * far along the move is, 0–1 and already eased.
 */
function useBlend<T>(value: T, key: string, duration = 760) {
  const from = useRef<T | null>(null);
  const to = useRef(value);
  const shownKey = useRef<string | null>(null);
  const [state, setState] = useState<{ key: string | null; t: number }>({ key: null, t: 0 });
  if (shownKey.current !== key) {
    if (shownKey.current !== null) from.current = to.current;
    shownKey.current = key;
  }
  to.current = value;
  useEffect(() => {
    if (reduced()) return setState({ key, t: 1 });
    const start = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const p = Math.min(1, (now - start) / duration);
      setState({ key, t: ease(p) });
      if (p < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [key, duration]);
  return { from: from.current, t: state.key === key ? state.t : 0 };
}

/** Shown when `data` has no entry at all, so the board renders empty instead of crashing */
const NO_DATA: KpiBoardData = {
  stats: [],
  overview: { title: "", labels: [], current: [], previous: [] },
  focus: { title: "", metric: "", labels: [], values: [], previous: 0 },
};

/* ---------- Small parts ---------- */

const ChevronIcon = () => (
  <svg width="10" height="10" viewBox="0 10" fill="none" aria-hidden="true">
    <path d="m2.5 3.8 2.5 2.5-2.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const CheckIcon = () => (
  <svg width="12" height="12" viewBox="0 12" fill="none" aria-hidden="true">
    <path d="m2.6 6.3 2.2 4.6-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);
const GearIcon = () => (
  <svg width="13" height="13" viewBox="0 14" fill="none" aria-hidden="true">
    <path d="M2 4.2h5.2M10.2 4.2H12M2 9.8h1.8M6.8 9.8H12" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    <circle cx="8.7" cy="4.2" r="1.5" stroke="currentColor" strokeWidth="1.3" />
    <circle cx="5.3" cy="9.8" r="1.5" stroke="currentColor" strokeWidth="1.3" />
  </svg>
);
const BoxIcon = () => (
  <svg width="16" height="16" viewBox="0 16" fill="none" aria-hidden="true">
    <path d="M8 1.9 13.3 4.8v6.4L8 14.1 2.7 11.2V4.8L8 1.9Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    <path d="M2.9 4.9 8 7.7l5.1-2.8M8 7.7V14" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
  </svg>
);

/** "▲ 12%" in green or red; `good` decides the color, `up` the direction of the arrow */
function Change({ up, good, children }: { up: boolean; good: boolean; children: ReactNode }) {
  return (
    <span className="ui-kb__change" data-good={good ? "" : undefined}>
      <svg width="8" height="8" viewBox="0 8" aria-hidden="true" style={up ? undefined : { transform: "scaleY(-1)" }}>
        <path d="M4 1.2 7.2 6.4H.8L4 1.2Z" fill="currentColor" />
      </svg>
      {children}
    </span>
  );
}

/** A bordered button with its own small menu – arrow keys move, Enter picks, Escape or a press outside closes */
function Pick({ label, value, options, onChange }: { label: string; value: string; options: { id: string; label: string }[]; onChange: (id: string) => void }) {
  const uid = useId();
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const selected = Math.max(0, options.findIndex((o) => o.id === value));

  useEffect(() => {
    if (!open) return;
    const down = (e: globalThis.PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", down);
    return () => document.removeEventListener("pointerdown", down);
  }, [open]);

  const show = () => {
    setActive(selected);
    setOpen(true);
  };
  const choose = (index: number) => {
    setOpen(false);
    if (options[index] && options[index].id !== value) onChange(options[index].id);
    ref.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (!open) {
      // Enter, Space and the arrows open the menu – handled here, so the button's own click doesn't toggle it back
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === "") {
        e.preventDefault();
        show();
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a + (e.key === "ArrowDown" ? 1 : -1) + options.length) % options.length);
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      setActive(e.key === "Home" ? 0 : options.length - 1);
    } else if (e.key === "Enter" || e.key === "") {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div ref={ref} className="ui-kb__pick" data-open={open ? "" : undefined} onKeyDown={onKeyDown}>
      <button
        type="button"
        className="ui-kb__pick-button"
        role="combobox"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${uid}-list`}
        aria-activedescendant={open ? `${uid}-${active}` : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyUp={(e) => e.key === "" && e.preventDefault()}
      >
        <span title={options[selected]?.label}>{options[selected]?.label}</span>
        <ChevronIcon />
      </button>
      {open && (
        <ul id={`${uid}-list`} className="ui-kb__menu" role="listbox" aria-label={label}>
          {options.map((o, i) => (
            <li
              key={o.id}
              id={`${uid}-${i}`}
              role="option"
              aria-selected={i === selected}
              className="ui-kb__option"
              data-active={i === active ? "" : undefined}
              onPointerEnter={() => setActive(i)}
              onClick={() => choose(i)}
            >
              <span title={o.label}>{o.label}</span>
              {i === selected && <CheckIcon />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A plain English plural without its s – "licenses" → "license", "seats" → "seat"; "access" and "bonus" stay */
const singular = (unit?: string) => (unit && /[^s]s$/i.test(unit) && !/(us|is)$/i.test(unit) ? unit.slice(0, -1) : unit);

export function KpiBoard({
  data,
  ranges,
  range,
  defaultRange,
  onRangeChange,
  segments,
  segment,
  defaultSegment,
  onSegmentChange,
  compareLabel = "vs. last period",
  currentLabel = "This period",
  previousLabel = "Last period",
  formatMoney = money,
  icon,
  title,
  setup,
  action,
  className,
}: KpiBoardProps) {
  const [innerRange, setInnerRange] = useState(defaultRange ?? ranges[0]?.id);
  const rangeId = range ?? innerRange ?? ranges[0]?.id;
  const [innerSegment, setInnerSegment] = useState(defaultSegment ?? segments?.[0]?.id);
  const segmentId = segment ?? innerSegment;
  const d = data[rangeId] ?? Object.values(data)[0] ?? NO_DATA;

  const { from, t } = useBlend(d, rangeId);
  // The overview follows the range and its own filter; nothing else reacts to that filter
  const ov = (segmentId && d.overview.segments?.[segmentId]) || d.overview;
  /** A number on its way from the old data to the new */
  const roll = (pick: (data: KpiBoardData) => number) => mix(from ? pick(from) : 0, pick(d), t);
  const show = (kind: KpiStat["kind"], n: number | undefined) => (n === undefined || !Number.isFinite(n) ? "—" : kind === "count" ? whole(n) : formatMoney(n));
  const showMoney = (n: number) => show("money", n);

  /** The focus card's day under the pointer or the keys – its big number shows that day while it is set */
  const [focusIndex, setFocusIndex] = useState<number | null>(null);

  const setRange = (id: string) => {
    setInnerRange(id);
    setFocusIndex(null);
    onRangeChange?.(id);
  };
  const setSegment = (id: string) => {
    setInnerSegment(id);
    onSegmentChange?.(id);
  };

  /* ---------- Focus ---------- */

  const fTotal = roll((x) => sum(x.focus.values));
  const fChange = changeOf(sum(d.focus.values), d.focus.previous) ?? null;
  const fIndex = focusIndex !== null && focusIndex < d.focus.values.length ? focusIndex : null;
  const fShown = fIndex === null ? fTotal : d.focus.values[fIndex];
  const unitFor = (n: number) => (Math.round(n) === 1 ? (d.focus.unitOne ?? singular(d.focus.unit)) : d.focus.unit);
  const fUnit = unitFor(fShown);

  return (
    <div className={["ui-kb", className].filter(Boolean).join("")}>
      <style href="ui-kpi-board" precedence="default">
        {css}
      </style>

      {/* The date range sits above everything, because it changes every card */}
      <div className="ui-kb__bar">
        {title && (
          <h2 className="ui-kb__heading" title={title}>
            {title}
          </h2>
        )}
        {ranges.length > 0 && <Pick label="Date range" value={rangeId} options={ranges} onChange={setRange} />}
      </div>

      {/* Row 1 – small trend cards; each Stat Card is the card itself, the slot around it only places it and lets it rise in */}
      {d.stats.map((s, i) => (
        <div key={s.id} className="ui-kb__slot" style={{ ["--n" as string]: i }}>
          <StatCard
            label={s.label}
            value={sum(s.values)}
            format={(n) => show(s.kind, n)}
            change={changeOf(sum(s.values), s.previous)}
            changeLabel={compareLabel}
            lowerIsBetter={s.lowerIsBetter}
            chart={
              <TrendChart
                variant="sparkline"
                axis="x"
                height={56}
                labels={s.labels}
                series={[{ label: s.label, values: s.values, color: "var(--ui-kb-accent)" }]}
                format={(n) => show(s.kind, n)}
                label={`${s.label}, by day`}
              />
            }
          />
        </div>
      ))}

      {/* Row 2 – the overview: this period against the last */}
      <div className="ui-kb__slot ui-kb__overview" style={{ ["--n" as string]: 3 }}>
        <StatCard
          label={d.overview.title}
          value={sum(ov.current)}
          format={showMoney}
          change={changeOf(sum(ov.current), sum(ov.previous))}
          changeLabel={compareLabel}
          action={segments && segments.length > 0 && segmentId ? <Pick label="Segment" value={segmentId} options={segments} onChange={setSegment} /> : undefined}
          chart={
            <TrendChart
              variant="area"
              axis="x"
              height={190}
              labels={d.overview.labels}
              series={[
                { label: currentLabel, values: ov.current, color: "var(--ui-kb-accent)" },
                { label: previousLabel, values: ov.previous, color: "var(--ui-kb-soft)", previous: true },
              ]}
              format={showMoney}
              label={`${d.overview.title || "Overview"}, ${currentLabel} against ${previousLabel}`}
            />
          }
        />
      </div>

      {/* Row 2 – the focus card: one product, plan or channel */}
      <section className="ui-kb__card ui-kb__focus" aria-label={d.focus.title} style={{ ["--n" as string]: 4 }}>
        <header className="ui-kb__row ui-kb__row--top">
          <div className="ui-kb__product">
            <span className="ui-kb__icon">{icon ?? <BoxIcon />}</span>
            <span className="ui-kb__pair">
              <b title={d.focus.title}>{d.focus.title}</b>
              {d.focus.note && <span title={d.focus.note}>{d.focus.note}</span>}
            </span>
          </div>
          {setup && (
            <button type="button" className="ui-kb__setup" onClick={setup.onClick}>
              <GearIcon />
              <span title={setup.label}>{setup.label}</span>
            </button>
          )}
        </header>
        <div className="ui-kb__label" title={d.focus.metric}>
          {d.focus.metric}
        </div>
        <div className="ui-kb__figure ui-kb__figure--small">
          <b>
            {whole(fShown)}
            {fUnit ? ` ${fUnit}` : ""}
          </b>
          {fIndex === null ? (
            fChange !== null && (
              <span className="ui-kb__vs">
                <Change up={fChange >= 0} good={fChange >= 0}>
                  {percent(fChange, 0)}%
                </Change>{""}
                <span className="ui-kb__vs-text" title={compareLabel}>
                  {compareLabel}
                </span>
              </span>
            )
          ) : (
            <span className="ui-kb__vs">{d.focus.labels[fIndex]}</span>
          )}
        </div>
        {/* The chart has no tag of its own here – the big number above shows the day; this line reads it out */}
        <span className="ui-kb__sr" role="status">
          {fIndex === null ? "" : `${d.focus.labels[fIndex] ?? ""}: ${whole(d.focus.values[fIndex])}${d.focus.unit ? ` ${unitFor(d.focus.values[fIndex])}` : ""}`}
        </span>
        <div className="ui-kb__trend">
          <TrendChart
            variant="sparkline"
            axis={false}
            tooltip={false}
            labels={d.focus.labels}
            series={[{ label: d.focus.metric || d.focus.title, values: d.focus.values, color: "var(--ui-kb-accent)" }]}
            format={whole}
            index={fIndex}
            onIndexChange={setFocusIndex}
            label={`${d.focus.metric || d.focus.title}, by day`}
          />
        </div>
        <div className="ui-kb__legend">
          <span>{previousLabel}</span>
          <b data-soft="">{whole(roll((x) => x.focus.previous))}</b>
          <span>{currentLabel}</span>
          <b>{whole(fTotal)}</b>
        </div>
        {action && (
          <button type="button" className="ui-kb__action" onClick={action.onClick}>
            <span title={action.label}>{action.label}</span>
          </button>
        )}
      </section>
    </div>
  );
}

const css = /* css */ `
.ui-kb {
  --ui-kb-card: var(--aui-surface, #ffffff);
  --ui-kb-line: var(--aui-border, #e7e7ea);
  --ui-kb-ink: var(--aui-ink, #26262b);
  --ui-kb-text: var(--aui-muted, #55555c);
  --ui-kb-muted: var(--aui-muted, #96969e);
  --ui-kb-well: #f6f6f8;
  --ui-kb-accent: var(--aui-blue, #4fb0fe);
  --ui-kb-soft: #a9d9ff;
  --ui-kb-good: var(--aui-success, #1e8a4f);
  --ui-kb-bad: var(--aui-red, #f04438);
  --ui-kb-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-kb-ease: cubic-bezier(0.32, 0.72, 0.24, 1);
  box-sizing: border-box;
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 8px;
  width: 100%;
  min-width: 0;
  container-type: inline-size;
  font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  font-size: 13.5px;
  line-height: 20px;
  color: var(--ui-kb-text);
  text-align: left;
  -webkit-font-smoothing: antialiased;
}
.ui-kb *, .ui-kb *::before, .ui-kb *::after { box-sizing: border-box; }
:where(.ui-kb) button { margin: 0; padding: 0; border: 0; background: none; font: inherit; color: inherit; cursor: pointer; -webkit-tap-highlight-color: transparent; }
.ui-kb button:focus-visible { outline: 2px solid var(--ui-kb-focus); outline-offset: 2px; }
.ui-kb svg { display: block; }
/* Only the block's own figures – the Trend Chart's tag keeps its own colors */
.ui-kb :is(.ui-kb__product, .ui-kb__figure, .ui-kb__legend) b { font-weight: 600; color: var(--ui-kb-ink); }

/* ----- The bar above the cards: a heading, and the date range for all of them ----- */
.ui-kb__bar { grid-column: 1 / -1; display: flex; align-items: center; justify-content: flex-end; gap: 12px; min-height: 30px; }
.ui-kb__heading { flex: 1; min-width: 0; margin: 0; overflow: hidden; font-size: 17px; font-weight: 600; line-height: 24px; letter-spacing: -0.01em; color: var(--ui-kb-ink); white-space: nowrap; text-overflow: ellipsis; }

/* ----- Cards: white, a hairline, a whisper of shadow. The Stat Cards bring their own; a slot only places them ----- */
.ui-kb__slot, .ui-kb__card { grid-column: span 2; display: flex; flex-direction: column; min-width: 0; animation: ui-kb-rise 620ms var(--ui-kb-ease) both; animation-delay: calc(var(--n) * 60ms); }
.ui-kb__slot > * { flex: 1; }
/* The focus card takes the Stat Cards' corner, so the row reads as one set */
.ui-kb__card { padding: 16px; border: 1px solid var(--ui-kb-line); border-radius: calc(var(--aui-radius-lg, 16px) + 4px); background: var(--ui-kb-card); box-shadow: 0 1px 2px color-mix(in srgb, var(--aui-purple, #a651f0) 4%, transparent); }
.ui-kb__overview { grid-column: span 4; }
.ui-kb__row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; min-width: 0; }
.ui-kb__pair { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; font-variant-numeric: tabular-nums; }
.ui-kb__pair > * { max-width: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-kb__pair b { font-size: 14px; }
.ui-kb__pair span { color: var(--ui-kb-muted); }
.ui-kb__change { display: inline-flex; align-items: center; gap: 5px; font-size: 14px; font-weight: 600; color: var(--ui-kb-bad); font-variant-numeric: tabular-nums; }
.ui-kb__change[data-good] { color: var(--ui-kb-good); }

/* ----- Figures ----- */
.ui-kb__row--top { padding-bottom: 14px; border-bottom: 1px solid var(--ui-kb-line); }
.ui-kb__label { overflow: hidden; font-size: 13px; color: var(--ui-kb-text); white-space: nowrap; text-overflow: ellipsis; }
.ui-kb__figure { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 10px; margin-top: 4px; font-variant-numeric: tabular-nums; }
.ui-kb__figure b { font-size: 24px; line-height: 30px; letter-spacing: -0.02em; }
.ui-kb__figure--small b { font-size: 19px; line-height: 26px; }
.ui-kb__vs { display: inline-flex; align-items: baseline; gap: 5px; min-width: 0; max-width: 100%; font-size: 13px; color: var(--ui-kb-muted); white-space: nowrap; }
.ui-kb__vs-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ui-kb__vs .ui-kb__change { font-size: 13px; }
/* A long option label ends in an ellipsis instead of pushing the picker out of its card */
.ui-kb__pick { position: relative; flex: 0 1 auto; min-width: 0; max-width: 60%; }
/* Inside the overview's Stat Card it sits in the corner slot; the title gives way to it */
.ui-kb__overview .ui-kb__pick { max-width: 220px; }
.ui-kb__pick-button { display: inline-flex; align-items: center; gap: 8px; height: 30px; padding: 0 9px 0 11px; border: 1px solid var(--ui-kb-line); border-radius: calc(var(--aui-radius, 10px) - 2px); background: var(--ui-kb-card); box-shadow: 0 1px 1px color-mix(in srgb, var(--aui-purple, #a651f0) 4%, transparent); font-size: 12.5px; color: var(--ui-kb-ink); white-space: nowrap; transition: border-color 160ms ease, background-color 160ms ease; }
.ui-kb__pick-button { max-width: 100%; }
.ui-kb__pick-button > span, .ui-kb__option > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ui-kb__pick-button svg, .ui-kb__option svg { flex: none; }
.ui-kb__pick-button:hover, .ui-kb__pick[data-open] .ui-kb__pick-button { border-color: var(--aui-border-strong, #cfcfd6); }
.ui-kb__pick[data-open] .ui-kb__pick-button { background: var(--aui-subtle, var(--ui-kb-well)); }
.ui-kb__pick-button svg { color: var(--ui-kb-muted); transition: transform 240ms var(--ui-kb-ease); }
.ui-kb__pick[data-open] .ui-kb__pick-button svg { transform: rotate(180deg); }
.ui-kb__menu { position: absolute; top: calc(100% + 6px); right: 0; z-index: 10; min-width: max(100%, 148px); max-width: min(320px, 86vw); margin: 0; padding: 4px; border: 1px solid var(--ui-kb-line); border-radius: calc(var(--aui-radius-lg, 16px) - 6px); background: var(--aui-overlay, var(--ui-kb-card)); box-shadow: var(--aui-shadow-popover, 0 10px 28px color-mix(in srgb, var(--aui-purple, #a651f0) 10%, transparent), 0 2px 6px color-mix(in srgb, var(--aui-purple, #a651f0) 5%, transparent)); list-style: none; transform-origin: 100% 0; animation: ui-kb-menu 200ms var(--ui-kb-ease) both; }
.ui-kb__option { display: flex; align-items: center; justify-content: space-between; gap: 14px; height: 30px; padding: 0 8px 0 9px; border-radius: var(--aui-radius-sm, 7px); font-size: 12.5px; color: var(--ui-kb-text); white-space: nowrap; cursor: pointer; }
.ui-kb__option[data-active] { background: var(--aui-subtle, var(--ui-kb-well)); color: var(--ui-kb-ink); }
.ui-kb__option[aria-selected="true"] { font-weight: 500; color: var(--ui-kb-ink); }
.ui-kb__option svg { color: var(--ui-kb-accent); }

/* ----- Focus card ----- */
.ui-kb__focus .ui-kb__row--top { align-items: center; min-height: 69px; margin-bottom: 16px; }
/* The line fills whatever height the row gives the card – at least 64px */
.ui-kb__trend { display: grid; grid-template-rows: minmax(0, 1fr); flex: 1; min-height: 64px; margin-top: 16px; }
.ui-kb .ui-kb__trend > .ui-tr { --ui-tr-h: minmax(64px, 1fr); }
.ui-kb__product { display: flex; align-items: center; gap: 12px; min-width: 0; }
.ui-kb__product b { font-size: 14.5px; font-weight: 500; }
.ui-kb__icon { display: grid; flex: none; place-items: center; width: 36px; height: 36px; border: 1px solid var(--ui-kb-line); border-radius: 9px; box-shadow: 0 1px 1px color-mix(in srgb, var(--aui-purple, #a651f0) 4%, transparent); color: var(--ui-kb-text); }
.ui-kb__focus .ui-kb__label { font-size: 12.5px; color: var(--ui-kb-muted); }
.ui-kb__legend { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; margin-top: 12px; font-size: 12.5px; color: var(--ui-kb-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ui-kb__legend b { margin-right: 6px; font-weight: 500; color: var(--ui-kb-accent); }
.ui-kb__legend b[data-soft] { color: var(--ui-kb-soft); }
.ui-kb__setup { display: inline-flex; flex: 0 1 auto; min-width: 0; max-width: 50%; align-items: center; gap: 6px; height: 30px; padding: 0 11px 0 9px; border: 1px solid var(--ui-kb-line); border-radius: calc(var(--aui-radius, 10px) - 2px); background: var(--ui-kb-card); box-shadow: 0 1px 1px color-mix(in srgb, var(--aui-purple, #a651f0) 4%, transparent); font-size: 12.5px; color: var(--ui-kb-ink); white-space: nowrap; transition: border-color 160ms ease, background-color 160ms ease; }
.ui-kb__setup:hover { border-color: var(--aui-border-strong, #cfcfd6); background: var(--aui-subtle, var(--ui-kb-well)); }
.ui-kb__setup svg { color: var(--ui-kb-muted); }
.ui-kb__action { height: 34px; margin-top: auto; border: 1px solid var(--ui-kb-line); border-radius: calc(var(--aui-radius, 10px) - 2px); background: var(--ui-kb-card); box-shadow: 0 1px 2px color-mix(in srgb, var(--aui-purple, #a651f0) 6%, transparent); font-size: 13px; font-weight: 500; color: var(--ui-kb-ink); transition: background-color 160ms ease; }
.ui-kb__legend + .ui-kb__action { margin-top: 16px; }
.ui-kb__action:hover { background: var(--aui-subtle, var(--ui-kb-well)); }
.ui-kb__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

/* Long button labels end in an ellipsis; the full text is in the title */
.ui-kb__setup svg { flex: none; }
.ui-kb__setup > span, .ui-kb__action > span { display: block; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-kb__action { min-width: 0; padding: 0 12px; }

@keyframes ui-kb-rise { from { opacity: 0; transform: translateY(8px); } }
@keyframes ui-kb-menu { from { opacity: 0; transform: translateY(-4px) scale(0.97); } }

/* Narrower containers: the overview and the focus card take a full row, then everything stacks */
@container (max-width: 820px) {
  .ui-kb__overview, .ui-kb__focus { grid-column: span 6; }
}
@container (max-width: 600px) {
  .ui-kb { gap: 8px; }
  .ui-kb__slot, .ui-kb__card { grid-column: span 6; }
  .ui-kb__row--top { flex-wrap: wrap; }
}

@media (pointer: coarse) {
  .ui-kb__pick-button, .ui-kb__setup { height: 36px; }
  .ui-kb__option { height: 38px; }
  .ui-kb__action { height: 40px; }
}

@media (prefers-reduced-motion: reduce) {
  .ui-kb *, .ui-kb *::before, .ui-kb *::after { animation: none !important; transition: none !important; }
}

/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-kb {
  --ui-kb-card: var(--aui-surface, #19191b);
  --ui-kb-line: var(--aui-border, #2a2a2e);
  --ui-kb-ink: var(--aui-ink, #ededed);
  --ui-kb-text: var(--aui-muted, #b9b9bf);
  --ui-kb-muted: var(--aui-muted, #84848c);
  --ui-kb-well: #202024;
  --ui-kb-accent: var(--aui-blue, #4fb0fe);
  --ui-kb-soft: #0070d6;
  --ui-kb-good: var(--aui-green, #5fc88a);
  --ui-kb-bad: var(--aui-danger, #ff8a7a);
  --ui-kb-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
}
:where(.dark, [data-theme="dark"]) .ui-kb__pick-button:hover, :where(.dark, [data-theme="dark"]) .ui-kb__pick[data-open] .ui-kb__pick-button { border-color: var(--aui-border-strong, #45454c); }
:where(.dark, [data-theme="dark"]) .ui-kb__menu { box-shadow: var(--aui-shadow-popover, 0 12px 30px rgba(0, 0, 0, 0.5)); }
`;
