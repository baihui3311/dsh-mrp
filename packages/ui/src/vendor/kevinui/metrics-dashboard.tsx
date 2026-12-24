"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { TrendChart } from "@/components/ui/trend-chart";
import { StatCard } from "@/components/ui/stat-card";

/*
 * Metrics Dashboard – a compact sales overview.
 * A period switch and four KPI cards (Stat Card) that pick the charted metric; one chart (Trend Chart) that switches
 * between a line with a soft fill and bars, with an optional previous-period comparison and a hover / keyboard tooltip;
 * top products and sales channels below.
 * Figures roll to their new values and the chart glides when the range or metric changes.
 * The layout follows the block's own width. The styles are injected below, no extra files needed.
 */

export type MetricKey = "revenue" | "orders" | "aov" | "refunds";
export type RangeKey = "7d" | "30d" | "90d";

export type MetricsDashboardProps = {
  /** Title in the bar on top */
  title?: string;
  /** Site or workspace shown under the title */
  site?: string;
  /** Range to start on */
  defaultRange?: RangeKey;
  /** Metric to start on */
  defaultMetric?: MetricKey;
  /** Called when Export is pressed, with the current range and metric */
  onExport?: (range: RangeKey, metric: MetricKey) => void;
  /** One entry per day, oldest first – twice the longest range (180 days) gives every range a previous period. Sample data when left out */
  data?: MetricsDay[];
  /** Rows of the Top products list, with their share of revenue (0–1) */
  products?: MetricsShare[];
  /** Rows of the Channels list, with their share of revenue (0–1) */
  channels?: MetricsShare[];
  /** ISO currency code for revenue and order values */
  currency?: string;
  className?: string;
};

export type MetricsDay = { date: Date; revenue: number; orders: number; refunded: number };
export type MetricsShare = { name: string; share: number };

const RANGES: { key: RangeKey; label: string; days: number }[] = [
  { key: "7d", label: "Week", days: 7 },
  { key: "30d", label: "Month", days: 30 },
  { key: "90d", label: "Quarter", days: 90 },
];

type MetricMeta = {
  key: MetricKey;
  label: string;
  /** "rate" changes are shown in points, the others in percent */
  kind: "count" | "money" | "rate";
  /** Averages and rates zoom the axis around their values instead of starting at zero */
  zoom: boolean;
  goodWhen: "up" | "down";
};

const METRICS: MetricMeta[] = [
  { key: "revenue", label: "Revenue", kind: "money", zoom: false, goodWhen: "up" },
  { key: "orders", label: "Orders", kind: "count", zoom: false, goodWhen: "up" },
  { key: "aov", label: "Avg. order", kind: "money", zoom: true, goodWhen: "up" },
  { key: "refunds", label: "Refund rate", kind: "rate", zoom: true, goodWhen: "down" },
];

const PRODUCTS: MetricsShare[] = [
  { name: "Linen overshirt", share: 0.22 },
  { name: "Everyday tote", share: 0.16 },
  { name: "Merino crew", share: 0.13 },
  { name: "Canvas sneaker", share: 0.09 },
  { name: "Wool beanie", share: 0.06 },
];
const CHANNELS: MetricsShare[] = [
  { name: "Online store", share: 0.46 },
  { name: "Instagram", share: 0.21 },
  { name: "Marketplace", share: 0.14 },
  { name: "Wholesale", share: 0.11 },
  { name: "Pop-up", share: 0.05 },
];

/* ---------- Sample data: 180 days, so every range has a previous period to compare with ---------- */

type Day = MetricsDay;

function sampleDays(): Day[] {
  let seed = 7;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  return Array.from({ length: 180 }, (_, i) => {
    const date = new Date(today);
    date.setDate(today.getDate() - (179 - i));
    const trend = 92 + i * 0.32;
    // Shops sell most at the weekend
    const week = [1.22, 0.82, 0.86, 0.9, 0.96, 1.1, 1.3][date.getDay()];
    const orders = Math.round(trend * week * (0.88 + rand() * 0.24));
    const aov = 61 + i * 0.03 + (rand() - 0.5) * 8;
    const revenue = Math.round(orders * aov);
    const refunded = Math.round(orders * (0.026 - i * 0.00003 + (rand() - 0.5) * 0.012));
    return { date, revenue, orders, refunded };
  });
}

type Point = { label: string; tip: string; value: number; previous: number | null };

/** A day without a usable number (NaN, null from an import) counts as 0 */
const fin = (n: number) => (Number.isFinite(n) ? n : 0);

function aggregate(days: Day[], key: MetricKey) {
  const revenue = days.reduce((s, d) => s + fin(d.revenue), 0);
  const orders = days.reduce((a, d) => a + fin(d.orders), 0);
  const refunded = days.reduce((a, d) => a + fin(d.refunded), 0);
  if (key === "revenue") return revenue;
  if (key === "orders") return orders;
  if (key === "aov") return orders ? revenue / orders : 0;
  return orders ? (refunded / orders) * 100 : 0;
}

const dayLabel = (d: Date) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
const longDay = (d: Date) => d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

/** Points for the chart: daily for 7 / 30 days, weekly buckets for 90; a day before the data starts has no previous value */
function seriesFor(all: Day[], days: number, key: MetricKey): Point[] {
  const current = all.slice(-days);
  const previous = all.slice(-days * 2, -days);
  const bucket = days > 31 ? 7 : 1;
  const out: Point[] = [];
  for (let i = 0; i < current.length; i += bucket) {
    const cur = current.slice(i, i + bucket);
    const prev = previous.slice(i, i + bucket);
    const date = cur[0].date;
    out.push({
      label: dayLabel(date),
      tip: bucket > 1 ? `Week of ${dayLabel(date)}` : longDay(date),
      value: aggregate(cur, key),
      previous: prev.length ? aggregate(prev, key) : null,
    });
  }
  return out;
}

/* ---------- Formatting ---------- */

/** Formatters per currency, made once */
const formats = new Map<string, Record<"money" | "cents" | "count" | "tick" | "moneyTick" | "short" | "moneyShort", Intl.NumberFormat>>();
function formatsFor(currency: string) {
  let f = formats.get(currency);
  if (!f) {
    const money = (o: Intl.NumberFormatOptions) => {
      try {
        return new Intl.NumberFormat("en-US", { style: "currency", currency, ...o });
      } catch {
        return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", ...o });
      }
    };
    f = {
      money: money({ maximumFractionDigits: 0, minimumFractionDigits: 0 }),
      cents: money({ minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      count: new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }),
      tick: new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }),
      moneyTick: money({ notation: "compact", maximumFractionDigits: 1, minimumFractionDigits: 0 }),
      short: new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }),
      moneyShort: money({ notation: "compact", maximumFractionDigits: 2, minimumFractionDigits: 0 }),
    };
    formats.set(currency, f);
  }
  return f;
}

/** Values in full: "$296,117", "4,491", "$65.94", "2.1%" – "—" when there is no number */
const fmt = (key: MetricKey, n: number, currency = "USD") => {
  if (!Number.isFinite(n)) return "—";
  const f = formatsFor(currency);
  return key === "refunds" ? `${n.toFixed(1)}%` : key === "aov" ? f.cents.format(n) : key === "revenue" ? f.money.format(Math.round(n)) : f.count.format(Math.round(n));
};

/** KPI figures from a million up read short – "$12.35M", "1.28M" – so they never run out of their card */
const isBig = (key: MetricKey, n: number) => key !== "refunds" && Math.abs(n) >= 1e6;
const short = (key: MetricKey, n: number, currency = "USD") => {
  const f = formatsFor(currency);
  return key === "orders" ? f.short.format(n) : f.moneyShort.format(n);
};
/** One decimal with separators: "12.4", "1,240.0" */
const oneDecimal = new Intl.NumberFormat("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

/** Arrow keys, Home and End move the choice in a radio group or tab list and take the focus along – one tab stop for the group */
function moveChoice<T extends string>(e: KeyboardEvent<HTMLElement>, keys: readonly T[], current: T, set: (key: T) => void) {
  const i = keys.indexOf(current);
  const n = keys.length;
  const next =
    e.key === "ArrowRight" || e.key === "ArrowDown" ? (i + 1) % n
    : e.key === "ArrowLeft" || e.key === "ArrowUp" ? (i - 1 + n) % n
    : e.key === "Home" ? 0
    : e.key === "End" ? n - 1
    : -1;
  if (next < 0) return;
  e.preventDefault();
  set(keys[next]);
  e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"], [role="tab"]')[next]?.focus();
}

/** Axis labels: "$12K", "140", "2.5%" */
const tickLabel = (key: MetricKey, n: number, currency = "USD") => {
  const f = formatsFor(currency);
  const v = Math.abs(n) < 10 ? Math.round(n * 10) / 10 : Math.round(n);
  if (key === "refunds") return `${f.tick.format(v)}%`;
  return key === "revenue" || key === "aov" ? f.moneyTick.format(v) : f.tick.format(v);
};

/** Counts from the last shown value to the new one */
function useCountUp(target: number, ms = 600) {
  const [value, setValue] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      from.current = target;
      setValue(target);
      return;
    }
    const start = performance.now();
    const a = from.current;
    let raf = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / ms);
      const eased = 1 - Math.pow(1 - t, 3);
      const v = a + (target - a) * eased;
      from.current = v;
      setValue(v);
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return value;
}

/* ---------- Block ---------- */

export function MetricsDashboard({
  title = "Sales",
  site = "Northwind Store",
  defaultRange = "30d",
  defaultMetric = "revenue",
  onExport,
  data,
  products = PRODUCTS,
  channels = CHANNELS,
  currency = "USD",
  className,
}: MetricsDashboardProps) {
  const uid = "ui-md" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const sample = useMemo(sampleDays, []);
  const all = data ?? sample;
  const [range, setRange] = useState<RangeKey>(defaultRange);
  const [metric, setMetric] = useState<MetricKey>(defaultMetric);
  const [compare, setCompare] = useState(false);
  const [chart, setChart] = useState<"line" | "bars">("line");
  const [exported, setExported] = useState(false);

  const days = RANGES.find((r) => r.key === range)!.days;
  const current = all.slice(-days);
  const previous = all.slice(-days * 2, -days);
  const points = useMemo(() => seriesFor(all, days, metric), [all, days, metric]);
  const meta = METRICS.find((m) => m.key === metric)!;
  const revenueTotal = aggregate(current, "revenue");
  // A change needs a whole previous period of the same length – otherwise the cards show none
  const comparable = previous.length > 0 && previous.length === current.length;

  const labels = useMemo(() => points.map((p) => p.label), [points]);
  const tips = useMemo(() => points.map((p) => p.tip), [points]);
  // The previous period goes first, so its line lies under the current one and its bar stands left of it
  const series = useMemo(
    () => [
      ...(compare ? [{ label: "Previous period", values: points.map((p) => p.previous), previous: true }] : []),
      { label: meta.label, values: points.map((p) => p.value), color: "var(--ui-md-accent)" },
    ],
    [points, compare, meta.label],
  );

  const rangeIndex = RANGES.findIndex((r) => r.key === range);

  return (
    <div className={["ui-md", className].filter(Boolean).join("")}>
      <style href="ui-metrics-dashboard" precedence="default">
        {css}
      </style>

      {/* Bar on the gray tray */}
      <div className="ui-md__bar">
        <div className="ui-md__heading">
          <span className="ui-md__title" title={title}>
            {title}
          </span>
          <span className="ui-md__site" title={site ? `${site} · Last ${days} days` : undefined}>
            {site ? `${site} · ` : ""}Last {days} days
          </span>
        </div>
        <div className="ui-md__actions">
          <div className="ui-md__range" role="radiogroup" aria-label="Period" onKeyDown={(e) => moveChoice(e, RANGES.map((r) => r.key), range, setRange)}>
            <span className="ui-md__range-thumb" aria-hidden="true" style={{ transform: `translateX(${rangeIndex * 100}%)` }} />
            {RANGES.map((r) => (
              <button key={r.key} type="button" role="radio" aria-checked={range === r.key} tabIndex={range === r.key ? 0 : -1} onClick={() => setRange(r.key)}>
                {r.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="ui-md__export"
            onClick={() => {
              onExport?.(range, metric);
              setExported(true);
              window.setTimeout(() => setExported(false), 1600);
            }}
          >
            <svg viewBox="0 24" aria-hidden="true">
              {exported ? <path d="m5 12.5 4.5 4.5L19 7.5" /> : <path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19.5h14" />}
            </svg>
            <span aria-live="polite">{exported ? "Exported" : "Export"}</span>
          </button>
        </div>
      </div>

      {/* KPI cards on the tray pick the charted metric – the chosen one in full, the others dimmed */}
      <div className="ui-md__kpis" role="tablist" aria-label="Metric" onKeyDown={(e) => moveChoice(e, METRICS.map((m) => m.key), metric, setMetric)}>
        {METRICS.map((m) => {
          const value = aggregate(current, m.key);
          const before = comparable ? aggregate(previous, m.key) : null;
          const rate = m.kind === "rate";
          // Rates change in points, the others in percent – without a previous period (or one at 0) there is no change
          const change = before === null || (!rate && before === 0) ? undefined : rate ? value - before : ((value - before) / before) * 100;
          // From a million up the figure reads short – "$12.35M" – so it never runs out of its card
          const big = isBig(m.key, value);
          const selected = metric === m.key;
          return (
            <StatCard
              key={m.key}
              label={m.label}
              value={value}
              format={(n) => (big ? short(m.key, n, currency) : fmt(m.key, n, currency))}
              change={change}
              changeFormat={rate ? (n) => `${oneDecimal.format(n)} pts` : undefined}
              lowerIsBetter={m.goodWhen === "down"}
              selected={selected}
              onClick={() => setMetric(m.key)}
              hitProps={{
                role: "tab",
                id: `${uid}-tab-${m.key}`,
                "aria-selected": selected,
                "aria-controls": `${uid}-chart`,
                tabIndex: selected ? 0 : -1,
              }}
            />
          );
        })}
      </div>

      <div className="ui-md__card">
        <div className="ui-md__chart" id={`${uid}-chart`} role="tabpanel" aria-labelledby={`${uid}-tab-${metric}`}>
          <div className="ui-md__chart-head">
            <span className="ui-md__legend">
              <i aria-hidden="true" />
              {meta.label}
            </span>
            <div className="ui-md__chart-tools">
            <div className="ui-md__kind" role="radiogroup" aria-label="Chart type" onKeyDown={(e) => moveChoice(e, ["line", "bars"] as const, chart, setChart)}>
              <span className="ui-md__kind-thumb" aria-hidden="true" style={{ transform: chart === "bars" ? "translateX(100%)" : undefined }} />
              <button type="button" role="radio" aria-checked={chart === "line"} tabIndex={chart === "line" ? 0 : -1} aria-label="Line chart" onClick={() => setChart("line")}>
                <svg viewBox="0 24" aria-hidden="true">
                  <path d="M3.5 16.5 9 11l4 3.5 7.5-8" />
                  <circle cx="9" cy="11" r="1.6" />
                  <circle cx="13" cy="14.5" r="1.6" />
                </svg>
              </button>
              <button type="button" role="radio" aria-checked={chart === "bars"} tabIndex={chart === "bars" ? 0 : -1} aria-label="Bar chart" onClick={() => setChart("bars")}>
                <svg viewBox="0 24" aria-hidden="true">
                  <path d="M5.5 19.5v-6M10 19.5V8M14.5 19.5v-9M19 19.5V5" />
                </svg>
              </button>
            </div>
            <label className="ui-md__compare">
              <input type="checkbox" role="switch" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
              <span className="ui-md__switch" aria-hidden="true" />
              Compare to previous period
            </label>
            </div>
          </div>

          {/* The chart itself is Trend Chart: the line with its soft fill or bars, gliding when range or metric change */}
          <TrendChart
            className="ui-md__trend"
            variant={chart === "bars" ? "bar" : "area"}
            labels={labels}
            tooltipLabels={tips}
            series={series}
            format={(n) => fmt(metric, n, currency)}
            axisFormat={(n) => tickLabel(metric, n, currency)}
            zero={!meta.zoom}
            label={`${meta.label} over the last ${days} days`}
            emptyText="No data for this period"
          />
        </div>

        <div className="ui-md__lists">
          <List title="Top products" rows={products} total={revenueTotal} currency={currency} empty="No products yet" />
          <List title="Channels" rows={channels} total={revenueTotal} currency={currency} empty="No channels yet" />
        </div>
      </div>
    </div>
  );
}

function List({ title, rows, total, currency, empty }: { title: string; rows: MetricsShare[]; total: number; currency: string; empty: string }) {
  // Bars are relative to the largest share, whatever the order of the rows
  const top = Math.max(0, ...rows.map((r) => fin(r.share)));
  return (
    <div className="ui-md__list">
      <div className="ui-md__list-head">
        <span>{title}</span>
        <span>Revenue</span>
      </div>
      {rows.length === 0 ? (
        <p className="ui-md__empty">{empty}</p>
      ) : (
        <ul>
          {rows.map(({ name, share }, i) => (
            <ListRow key={`${i}-${name}`} name={name} value={total * fin(share)} width={top > 0 ? Math.min(100, Math.max(0, (fin(share) / top) * 100)) : 0} currency={currency} />
          ))}
        </ul>
      )}
    </div>
  );
}

function ListRow({ name, value, width, currency }: { name: string; value: number; width: number; currency: string }) {
  const shown = useCountUp(value);
  return (
    <li className="ui-md__row">
      <span className="ui-md__row-bar" style={{ width: `${width}%` }} aria-hidden="true" />
      <span className="ui-md__row-name" title={name}>
        {name}
      </span>
      <span className="ui-md__row-value">{fmt("revenue", shown, currency)}</span>
    </li>
  );
}

/* ---------- Styles ---------- */

const css = /* css */ `
.ui-md {
  --ui-md-focus: var(--aui-focus, rgba(0, 96, 226, 0.7));
  --ui-md-tray: var(--aui-subtle, #f0f0f0);
  --ui-md-card: #ffffff;
  --ui-md-card-line: var(--aui-border, #e5e5e5);
  --ui-md-line: #ececec;
  --ui-md-ink: var(--aui-ink, #171717);
  --ui-md-text: var(--aui-ink, #404040);
  --ui-md-muted: var(--aui-muted, #8f8f8f);
  --ui-md-accent: var(--aui-blue, #4fb0fe);
  --ui-md-bar: #f3f6ff;
  --ui-md-chip: var(--aui-surface, #ffffff);
  --ui-md-thumb: #ffffff;
  --ui-md-hover: rgba(0, 0, 0, 0.04);
  --ui-md-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
  --ui-md-ease: cubic-bezier(0.65, 0, 0.25, 1);
  --ui-md-spring: cubic-bezier(0.34, 1.3, 0.64, 1);
  container-type: inline-size;
  padding: 0 6px 6px;
  border-radius: calc(var(--aui-radius-lg, 16px) + 8px);
  background: var(--ui-md-tray);
  font-family: var(--aui-font, "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  color: var(--ui-md-ink);
  -webkit-font-smoothing: antialiased;
}
.ui-md *, .ui-md *::before, .ui-md *::after { box-sizing: border-box; }
.ui-md button { font: inherit; color: inherit; margin: 0; cursor: pointer; -webkit-tap-highlight-color: transparent; }
/* The block's own controls; Stat Card and Trend Chart draw the same ring themselves */
.ui-md__range button:focus-visible, .ui-md__kind button:focus-visible, .ui-md__export:focus-visible { outline: 2px solid var(--ui-md-focus); outline-offset: 2px; }

/* ---------- Bar ---------- */

.ui-md__bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 8px 12px 14px;
}
.ui-md__heading { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
/* Long titles and workspace names end in an ellipsis; the full text is in the title */
.ui-md__title, .ui-md__site { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.ui-md__title { font-size: 15px; font-weight: 600; letter-spacing: -0.01em; }
.ui-md__site { font-size: 12.5px; color: var(--ui-md-muted); }
.ui-md__actions { display: flex; flex: none; align-items: center; gap: 8px; }

.ui-md__range {
  position: relative;
  display: grid;
  grid-template-columns: repeat(3, 64px);
  padding: 3px;
  border-radius: var(--aui-radius, 10px);
  background: var(--aui-subtle, rgba(0, 0, 0, 0.05));
}
.ui-md__range-thumb {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 64px;
  height: calc(100% - 6px);
  border-radius: calc(var(--aui-radius, 10px) - 3px);
  background: var(--ui-md-thumb);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08), 0 0 0 1px rgba(0, 0, 0, 0.04);
  transition: transform 420ms var(--ui-md-spring);
}
.ui-md__range button {
  position: relative;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: calc(var(--aui-radius, 10px) - 3px);
  background: none;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ui-md-muted);
  transition: color 200ms ease;
}
.ui-md__range button[aria-checked="true"] { color: var(--ui-md-ink); }

.ui-md__export {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px 0 10px;
  border: 0;
  border-radius: var(--aui-radius, 10px);
  background: var(--ui-md-chip);
  box-shadow: 0 0 0 1px var(--ui-md-card-line), var(--ui-md-shadow);
  font-size: 13px;
  font-weight: 500;
  transition: background-color 160ms ease;
}
.ui-md__export:hover { background: color-mix(in srgb, var(--ui-md-chip) 92%, var(--ui-md-ink)); }
.ui-md__export svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }

/* ---------- Card ---------- */

.ui-md__card {
  overflow: hidden;
  border: 1px solid var(--ui-md-card-line);
  border-radius: calc(var(--aui-radius-lg, 16px) + 4px);
  background: var(--aui-surface, var(--ui-md-card));
  box-shadow: var(--ui-md-shadow);
}

/* KPI cards: Stat Cards on the tray; the chosen one in full, the others fade (Stat Card's selected) */
.ui-md__kpis {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  margin-bottom: 6px;
}

/* Chart */
.ui-md__chart { padding: 16px 18px; border-bottom: 1px solid var(--aui-border, var(--ui-md-line)); }
.ui-md__chart-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px; margin-bottom: 14px; }
.ui-md__legend { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; font-weight: 500; color: var(--ui-md-text); }
.ui-md__legend i { width: 14px; height: 2.5px; border-radius: 2px; background: var(--ui-md-accent); }
.ui-md__chart-tools { display: flex; align-items: center; gap: 14px; }
.ui-md__kind {
  position: relative;
  display: grid;
  grid-template-columns: 30px 30px;
  padding: 2px;
  border-radius: calc(var(--aui-radius, 10px) - 1px);
  background: var(--aui-subtle, rgba(0, 0, 0, 0.05));
}
.ui-md__kind-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 30px;
  height: calc(100% - 4px);
  border-radius: calc(var(--aui-radius, 10px) - 3px);
  background: var(--ui-md-thumb);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08), 0 0 0 1px rgba(0, 0, 0, 0.04);
  transition: transform 380ms var(--ui-md-spring);
}
.ui-md__kind button {
  position: relative;
  display: grid;
  place-items: center;
  height: 24px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--ui-md-muted);
  transition: color 200ms ease;
}
.ui-md__kind button[aria-checked="true"] { color: var(--ui-md-ink); }
.ui-md__kind svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.ui-md__kind circle { fill: var(--ui-md-thumb); }
.ui-md__compare { display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--ui-md-muted); cursor: pointer; user-select: none; }
.ui-md__compare input { position: absolute; opacity: 0; pointer-events: none; }
.ui-md__switch {
  position: relative;
  width: 28px;
  height: 16px;
  border-radius: 999px;
  background: #d9d9d9;
  transition: background-color 200ms ease;
}
.ui-md__switch::after {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.2);
  transition: transform 300ms var(--ui-md-spring);
}
.ui-md__compare input:checked + .ui-md__switch { background: var(--ui-md-accent); }
.ui-md__compare input:checked + .ui-md__switch::after { transform: translateX(12px); }
.ui-md__compare input:focus-visible + .ui-md__switch { outline: 2px solid var(--ui-md-focus); outline-offset: 2px; }

/* The plot's height – Trend Chart reads it from this variable */
.ui-md .ui-md__trend { --ui-tr-h: 200px; }

/* Lists */
.ui-md__lists { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.ui-md__list { min-width: 0; padding: 14px 12px 12px; }
.ui-md__list + .ui-md__list { border-left: 1px solid var(--aui-border, var(--ui-md-line)); }
.ui-md__list-head { display: flex; justify-content: space-between; padding: 0 8px 8px; font-size: 12.5px; font-weight: 500; }
.ui-md__list-head span + span { font-weight: 400; color: var(--ui-md-muted); }
.ui-md__list ul { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; margin: 0; padding: 0; list-style: none; }
.ui-md__row {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  /* Grows when a long name takes a second line */
  min-height: 32px;
  padding: 6px 8px;
  font-size: 13px;
  line-height: 20px;
}
.ui-md__row-bar {
  position: absolute;
  inset: 0 auto 0 0;
  border-radius: 8px;
  background: var(--ui-md-bar);
  transition: width 600ms var(--ui-md-ease);
}
.ui-md__row-name { position: relative; display: -webkit-box; min-width: 0; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow-wrap: anywhere; color: var(--ui-md-text); }
.ui-md__row-value { position: relative; flex: none; font-variant-numeric: tabular-nums; color: var(--ui-md-ink); }
.ui-md__empty { margin: 0; padding: 6px 8px 8px; font-size: 13px; color: var(--ui-md-muted); }

/* ---------- Follows the block's own width ---------- */

@container (max-width: 640px) {
  .ui-md__kpis { grid-template-columns: 1fr 1fr; }
  .ui-md__lists { grid-template-columns: minmax(0, 1fr); }
  .ui-md__list + .ui-md__list { border-left: 0; border-top: 1px solid var(--aui-border, var(--ui-md-line)); }
  .ui-md__compare { font-size: 0; gap: 0; }
  .ui-md__compare::after { content: "Compare"; font-size: 12.5px; margin-left: 8px; }
}
@container (max-width: 460px) {
  .ui-md__bar { flex-wrap: wrap; padding: 12px 4px 12px 10px; }
  .ui-md__actions { width: 100%; }
  .ui-md__range { flex: 1; grid-template-columns: repeat(3, 1fr); }
  .ui-md__range-thumb { width: calc((100% - 6px) / 3); }
  .ui-md__chart { padding: 14px 12px 10px; }
  .ui-md .ui-md__trend { --ui-tr-h: 168px; }
}

/* Touch: larger targets */
@media (pointer: coarse) {
  .ui-md__range button { height: 30px; }
  .ui-md__export { height: 36px; }
  .ui-md__kind { grid-template-columns: 34px 34px; }
  .ui-md__kind-thumb { width: 34px; }
  .ui-md__kind button { height: 32px; }
  .ui-md__compare { min-height: 36px; }
  .ui-md__switch { width: 36px; height: 20px; }
  .ui-md__switch::after { width: 16px; height: 16px; }
  .ui-md__compare input:checked + .ui-md__switch::after { transform: translateX(16px); }
  .ui-md__row { min-height: 36px; padding-block: 8px; }
}

@media (prefers-reduced-motion: reduce) {
  .ui-md__range-thumb, .ui-md__kind-thumb, .ui-md__row-bar, .ui-md__switch::after { transition: none; }
}


/* Text fields: no focus box while typing – also against global :focus-visible rules of the host page */
.ui-md input:not([type="checkbox"]):not([type="radio"]):focus-visible,
.ui-md textarea:focus-visible,
.ui-md [contenteditable]:focus-visible { outline: none; }
/* Dark mode: follows a .dark class or data-theme="dark" on any ancestor, e.g. <html> */
:where(.dark, [data-theme="dark"]) .ui-md {
  --ui-md-focus: var(--aui-focus, rgba(77, 141, 255, 0.8));
  --ui-md-tray: var(--aui-subtle, #161618);
  --ui-md-card: #232326;
  --ui-md-card-line: var(--aui-border, rgba(255, 255, 255, 0.08));
  --ui-md-line: rgba(255, 255, 255, 0.07);
  --ui-md-ink: var(--aui-ink, #ededed);
  --ui-md-text: var(--aui-ink, #c4c4c4);
  --ui-md-muted: var(--aui-muted, #8f8f8f);
  --ui-md-accent: var(--aui-blue, #4fb0fe);
  --ui-md-bar: color-mix(in srgb, var(--aui-blue, #4fb0fe) 12%, transparent);
  --ui-md-chip: var(--aui-surface, #2a2a2d);
  --ui-md-thumb: #313135;
  --ui-md-hover: rgba(255, 255, 255, 0.04);
  --ui-md-shadow: 0 1px 2px rgba(0, 0, 0, 0.4);
}
:where(.dark, [data-theme="dark"]) .ui-md__range,
:where(.dark, [data-theme="dark"]) .ui-md__kind { background: var(--aui-subtle, rgba(255, 255, 255, 0.06)); }
:where(.dark, [data-theme="dark"]) .ui-md__switch { background: #3a3a3e; }
`;
