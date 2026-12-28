"use client";

/*
 * AI Chat / Overview – the start of an AI workspace with your numbers under the composer, in a single file.
 * Your logo over the composer instead of a greeting, no quick prompts: the library's Chat Composer, and under it a calm board of what happened – how
 * active you were day by day, the chats you had last, what you have used of this month's credits, the files the
 * assistant made for you and how this month compares to the last. Writing in the composer starts a chat like on
 * AI Chat / Start; the board fades away for the thread.
 * Built on AI Chat / Start; sits in the affectUI App Shell; icons from the Hugeicons free set.
 */

import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { Activity01Icon, BubbleChatIcon, Calendar03Icon, ChatEdit01Icon, Clock01Icon, File01Icon } from "@hugeicons/core-free-icons";
import { Button } from "./button-clean";
import { AssistantHomeScreen, recentChats, type AssistantHomeScreenProps } from "./assistant-home";
import { EmptyState, Icon, Loading, Skeleton, fileGlyph } from "./app-shell";

/** Sample content – replace with your own data */
const WEEKS = 40;
/** Chats per day for the last 40 weeks, oldest first – quiet at the weekends, busier towards now */
const demoDays = Array.from({ length: WEEKS * 7 }, (_, i) => {
  const week = Math.floor(i / 7);
  const weekday = i % 7;
  const noise = (Math.sin(i * 12.9898) * 43758.5453) % 1;
  const base = (week / WEEKS) * 5 + (weekday >= 5 ? -2.5 : 1);
  return Math.max(0, Math.round(base + Math.abs(noise) * 4 - 1.5));
});
const filesTotalDemo = 11;
const dayLabel = new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" });
const chatsLabel = (n: number) => (n === 0 ? "No chats" : n === 1 ? "1 chat" : `${n} chats`);
const level = (n: number) => (n <= 0 ? 0 : n <= 2 ? 1 : n <= 4 ? 2 : n <= 6 ? 3 : 4);

const demoRecent = [
  { title: recentChats[0]?.title ?? "Q3 launch messaging", at: "2 hours ago" },
  { title: recentChats[1]?.title ?? "Ad hooks for the linen overshirt", at: "Yesterday" },
  { title: recentChats[3]?.title ?? "Logo usage on partner sites", at: "3 days ago" },
];
const demoFiles = [
  { name: "q3-launch-plan.md", at: "1 hour ago", where: "Q3 Campaign" },
  { name: "budget-by-channel.csv", at: "Yesterday", where: "Q3 Campaign" },
  { name: "competitor-pricing.csv", at: "Tue", where: "Research" },
];
const demoUsage = { used: 1284, limit: 2000, resets: "Dec 1" };
const demoMonth = [
  { label: "Chats", value: 36, delta: 12 },
  { label: "Files made", value: 14, delta: -3 },
];

const number = new Intl.NumberFormat("en-US");
/** A file name as its part that may shorten and the extension that always shows – files that differ at the end stay apart */
const splitName = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 && name.length - dot <= 6 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
};

/** The brand over the composer – the affectUI mark and name; put your own here */
const Brand = () => (
  <span className="ui-ov-brand">
    <svg width="22" height="22" viewBox="0 0 107 107" fill="currentColor" aria-hidden="true">
      <path d="M106.447 67.3367C106.447 69.7104 104.523 71.6348 102.149 71.6348H75.928C73.5542 71.6348 71.6299 73.5591 71.6299 75.9329V102.16C71.6299 104.534 69.7056 106.458 67.3318 106.458H35.8198C35.8185 106.458 35.8174 106.459 35.8174 106.46C35.8174 106.462 35.8163 106.463 35.8149 106.463H4.29811C1.92433 106.463 0 104.539 0 102.165V39.1262C0 36.7525 1.92433 34.8281 4.29811 34.8281H30.5193C32.8931 34.8281 34.8174 32.9038 34.8174 30.53V4.29812C34.8174 1.92433 36.7417 0 39.1155 0H102.149C104.523 0 106.447 1.92433 106.447 4.29811V67.3367ZM35.8174 66.3425C35.8174 68.7163 37.7417 70.6406 40.1155 70.6406H66.3318C68.7056 70.6406 70.6299 68.7163 70.6299 66.3425V40.1155C70.6299 37.7417 68.7056 35.8174 66.3318 35.8174H40.1155C37.7417 35.8174 35.8174 37.7417 35.8174 40.1155V66.3425Z" />
    </svg>
    affectUI
  </span>
);
const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : "±"}${number.format(Math.abs(n))}`;

export type AssistantOverviewScreenProps = Omit<AssistantHomeScreenProps, "title" | "below" | "loading"> & {
  /** While your data loads: the board under the composer shows gray placeholders in the shape of the real activity, chats, usage, files and numbers */
  loading?: boolean;
  /** A new workspace: the composer stays, the board under it gives way to one empty state with a Start a chat button that puts the cursor in the composer */
  empty?: boolean;
  /* ── 批22（doc 114）数据接线：以下 props 缺省 = 原模块级演示常量（逐字保留）；接线即作者预期（源码自注 Sample content – replace with your own data）。
        结构/样式/布局零改动：仅把消费点从常量改为 props。 */
  /** Chats per day for the activity heat grid, oldest first（缺省 = 演示 40 周） */
  readonly activity?: readonly number[];
  /** 最近对话行（title/at 形状与演示一致） */
  readonly recent?: readonly { title: string; at: string }[];
  /** 本月用量（used/limit/resets——MRP 映射为完成数/月运算总数/月标签） */
  readonly usage?: { used: number; limit: number; resets: string };
  /** 给助手生成的文件（无真实数据源时传 [] —— 列表诚实空，more 角标随 total 缺省隐藏） */
  readonly files?: readonly { name: string; at: string; where: string }[];
  /** files 卡「N more」角标总数（缺省 = 演示 11；MRP 无文件总数时传 0 → 角标隐藏） */
  readonly filesTotal?: number;
  /** This month 双统计（label/value/delta；无上月基线时 delta 传 0 → ±0） */
  readonly month?: readonly { label: string; value: number; delta: number }[];
};

/** A gray bar centered in the text line it stands in for – the line keeps its height */
const SkelLine = ({ width, height = 10, className }: { width: number | string; height?: number; className?: string }) => (
  <span className={className ? `ui-ov-skel-line ${className}` : "ui-ov-skel-line"}>
    <Skeleton width={width} height={height} />
  </span>
);
/** A list row while the data loads: the mark, the title and the time as gray shapes, at the real row's height */
const SkelRows = ({ label, widths }: { label: string; widths: number[] }) => (
  <Loading label={label} className="ui-ov-list">
    {widths.map((w, i) => (
      <div key={i} className="ui-ov-row" data-skel="">
        <Skeleton width={18} height={18} radius={6} />
        <SkelLine className="ui-ov-row__title" width={w} />
        <SkelLine className="ui-ov-row__meta" width={[40, 48, 36][i % 3]} height={8} />
      </div>
    ))}
  </Loading>
);

export function AssistantOverviewScreen({
  loading,
  empty: emptyProp,
  activity: activityProp,
  recent: recentProp,
  usage: usageProp,
  files: filesProp,
  filesTotal = filesTotalDemo,
  month: monthProp,
  ...props
}: AssistantOverviewScreenProps) {
  // 批22（doc 114）数据接线：props 缺省回落演示常量（结构/样式零改动）
  const activity = activityProp ?? demoDays;
  // The last day of the grid – use today in your app（接线后以今天为最后一格）
  const lastDay = new Date();
  const dayOf = (i: number) => new Date(lastDay.getFullYear(), lastDay.getMonth(), lastDay.getDate() - (activity.length - 1 - i));
  const recent = recentProp ?? demoRecent;
  const usage = usageProp ?? demoUsage;
  const files = filesProp ?? demoFiles;
  const month = monthProp ?? demoMonth;
  // Loading wins over empty
  const empty = !!emptyProp && !loading;
  const total = activity.reduce((a: number, b: number) => a + b, 0);
  const share = usage.limit > 0 ? Math.min(1, usage.used / usage.limit) : 1;
  const over = usage.used > usage.limit;
  const open = (label: string) => props.onNavigate?.(label);
  // The square under the pointer: its count and day in a small tip above it, kept inside the card
  const activityRef = useRef<HTMLElement>(null);
  const [tip, setTip] = useState<{ i: number; x: number; y: number } | null>(null);
  const show = (cell: HTMLElement | null) => {
    const card = activityRef.current;
    if (!cell || !card) return setTip(null);
    const c = cell.getBoundingClientRect();
    const box = card.getBoundingClientRect();
    // Measured in layout pixels – a scaled preview stays exact
    const scale = box.width / card.offsetWidth || 1;
    setTip({ i: Number(cell.dataset.i), x: (c.left + c.width / 2 - box.left) / scale, y: (c.top - box.top) / scale });
  };
  const onHeat = (e: PointerEvent<HTMLDivElement>) => show((e.target as HTMLElement).closest<HTMLElement>("i[data-i]"));
  // The keyboard walks the days: ← → a week, ↑ ↓ a day, Home and End the first and the last – the tip follows
  const cellAt = (i: number) => activityRef.current?.querySelector<HTMLElement>(`i[data-i="${i}"]`) ?? null;
  const onHeatKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = tip?.i ?? activity.length - 1;
    const step = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 }[e.key];
    const to = e.key === "Home" ? 0 : e.key === "End" ? activity.length - 1 : e.key === "Escape" ? -1 : step !== undefined ? at + step : null;
    if (to === null) return;
    e.preventDefault();
    if (to < 0) return setTip(null);
    show(cellAt(Math.max(0, Math.min(activity.length - 1, to))));
  };
  return (
    <AssistantHomeScreen
      {...props}
      title={<Brand />}
      below={
        <div className="ui-ov">
          <style href="ui-screen-assistant-overview" precedence="default">
            {css}
          </style>

          {empty ? (
            <EmptyState
              icon={Activity01Icon}
              title="Nothing here yet"
              text="Your activity, recent chats, usage and the files made for you show up here after your first chat."
              action={
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Icon icon={ChatEdit01Icon} size={15} />}
                  // The composer right above is where a chat starts – the button puts the cursor in it
                  onClick={(e) => e.currentTarget.closest(".ui-as-start")?.querySelector<HTMLTextAreaElement>("textarea")?.focus()}
                >
                  Start a chat
                </Button>
              }
            />
          ) : (
          <>

          <section ref={activityRef} className="ui-ov-card ui-ov-card--activity" aria-labelledby="ui-ov-activity">
            <h2 className="ui-ov-head" id="ui-ov-activity">
              <Icon icon={Calendar03Icon} size={14} />
              Activity
            </h2>
            {/* Newest weeks on the right; the weeks share the card's width */}
            {loading ? (
              <Loading label="Loading activity" className="ui-ov-heat ui-ov-skel-heat">
                {/* The real grid of squares, unseen, keeps the size – one gray block lies over it */}
                {Array.from({ length: Math.ceil(activity.length / 7) }, (_, w) => (
                  <span key={w} className="ui-ov-heat__week" aria-hidden="true">
                    {Array.from({ length: 7 }, (_, d) => (
                      <i key={d} />
                    ))}
                  </span>
                ))}
                <Skeleton width="100%" height="100%" radius={4} />
              </Loading>
            ) : (
            <div
              className="ui-ov-heat"
              role="img"
              tabIndex={0}
              aria-label={`${number.format(total)} chats over the last ${WEEKS} weeks, more of them lately – arrow keys go through the days`}
              data-hovering={tip ? "" : undefined}
              onPointerMove={onHeat}
              // A tap shows the tip too – on touch there is no hover
              onPointerDown={onHeat}
              onPointerLeave={(e) => e.currentTarget !== document.activeElement && setTip(null)}
              onFocus={() => tip === null && show(cellAt(activity.length - 1))}
              onBlur={() => setTip(null)}
              onKeyDown={onHeatKey}
            >
              {Array.from({ length: Math.ceil(activity.length / 7) }, (_, w) => (
                <span key={w} className="ui-ov-heat__week">
                  {activity.slice(w * 7, w * 7 + 7).map((n, d) => (
                    <i key={d} data-i={w * 7 + d} data-level={level(n)} data-on={tip?.i === w * 7 + d ? "" : undefined} />
                  ))}
                </span>
              ))}
            </div>
            )}
            {/* Said once a day is picked from the keyboard */}
            <span className="ui-ov-sr" aria-live="polite">
              {tip ? `${chatsLabel(activity[tip.i])}, ${dayLabel.format(dayOf(tip.i))}` : ""}
            </span>
            {tip && (
              <span className="ui-ov-tip" aria-hidden="true" style={{ "--tip-x": `${tip.x}px`, "--tip-y": `${tip.y}px` } as CSSProperties}>
                <b>{chatsLabel(activity[tip.i])}</b> · {dayLabel.format(dayOf(tip.i))}
              </span>
            )}
            {loading ? (
              <p className="ui-ov-foot" data-skel="">
                <SkelLine width={180} height={8} />
                <SkelLine width={56} height={8} />
              </p>
            ) : (
              <p className="ui-ov-foot">
                <span>{number.format(total)} chats · 214 files · 38 automations</span>
                <span className="ui-ov-muted">Feb – Nov</span>
              </p>
            )}
          </section>

          <section className="ui-ov-card ui-ov-card--recent" aria-labelledby="ui-ov-recent">
            <div className="ui-ov-top">
              <h2 className="ui-ov-head" id="ui-ov-recent">
                <Icon icon={Clock01Icon} size={14} />
                Recent chats
              </h2>
              {!loading && recentChats.length > recent.length && (
                <button type="button" className="ui-ov-more" onClick={() => open("Chat")}>
                  {recentChats.length - recent.length} more
                </button>
              )}
            </div>
            {loading ? (
              <SkelRows label="Loading recent chats" widths={[180, 212, 156]} />
            ) : (
            <ul className="ui-ov-list">
              {recent.map((c) => (
                <li key={c.title}>
                  <button type="button" className="ui-ov-row" onClick={() => open("Chat")}>
                    <span className="ui-ov-row__mark" aria-hidden="true">
                      <Icon icon={BubbleChatIcon} size={12} />
                    </span>
                    <span className="ui-ov-row__title" title={c.title}>
                      {c.title}
                    </span>
                    <span className="ui-ov-row__meta">{c.at}</span>
                  </button>
                </li>
              ))}
            </ul>
            )}
          </section>

          <section className="ui-ov-card ui-ov-card--usage" aria-labelledby="ui-ov-usage">
            <h2 className="ui-ov-head" id="ui-ov-usage">
              <Icon icon={Activity01Icon} size={14} />
              Usage
            </h2>
            {loading ? (
              <Loading label="Loading usage" className="ui-ov-skel-usage">
                <p className="ui-ov-big" data-skel="">
                  <SkelLine width={136} height={14} />
                </p>
                <Skeleton width="100%" height={4} radius={2} />
                <p className="ui-ov-small" data-skel="">
                  <SkelLine width={72} height={8} />
                </p>
              </Loading>
            ) : (
            <>
            <p className="ui-ov-big">
              {number.format(usage.used)} <span className="ui-ov-muted">/ {number.format(usage.limit)} credits</span>
            </p>
            <span
              className="ui-ov-meter"
              role="meter"
              aria-label="Credits used this month"
              aria-valuemin={0}
              aria-valuemax={usage.limit}
              aria-valuenow={Math.min(usage.used, usage.limit)}
              aria-valuetext={`${number.format(usage.used)} of ${number.format(usage.limit)} credits${over ? " – over the limit" : ""}`}
              data-over={over ? "" : undefined}
            >
              <i style={{ "--ov-share": share } as CSSProperties} />
            </span>
            <p className="ui-ov-muted ui-ov-small">
              {over ? "Over the limit · " : ""}Resets {usage.resets}
            </p>
            </>
            )}
          </section>

          <section className="ui-ov-card ui-ov-card--files" aria-labelledby="ui-ov-files">
            <div className="ui-ov-top">
              <h2 className="ui-ov-head" id="ui-ov-files">
                <Icon icon={File01Icon} size={14} />
                Files made for you
              </h2>
              {!loading && (
                <button type="button" className="ui-ov-more" onClick={() => open("Folders")}>
                  {String(filesTotal - files.length)} more
                </button>
              )}
            </div>
            {loading ? (
              <SkelRows label="Loading files" widths={[136, 164, 148]} />
            ) : (
            <ul className="ui-ov-list">
              {files.map((f) => (
                <li key={f.name}>
                  <button type="button" className="ui-ov-row" onClick={() => open("Folders")}>
                    <span className="ui-ov-row__mark ui-ov-row__mark--file" aria-hidden="true">
                      {fileGlyph(f.name)}
                    </span>
                    <span className="ui-ov-row__title ui-ov-row__title--file" title={`${f.name} · ${f.where}`}>
                      <span>{splitName(f.name)[0]}</span>
                      {splitName(f.name)[1]}
                    </span>
                    <span className="ui-ov-row__meta">{f.at}</span>
                  </button>
                </li>
              ))}
            </ul>
            )}
          </section>

          <section className="ui-ov-card ui-ov-card--month" aria-labelledby="ui-ov-month">
            <h2 className="ui-ov-head" id="ui-ov-month">
              <Icon icon={Calendar03Icon} size={14} />
              This month
            </h2>
            <dl className="ui-ov-stats">
              {month.map((m) => (
                <div key={m.label}>
                  <dt title={m.label}>{m.label}</dt>
                  {loading ? (
                    <dd data-skel="">
                      <SkelLine className="ui-ov-stat" width={[36, 28][month.indexOf(m) % 2]} height={14} />
                    </dd>
                  ) : (
                  <dd>
                    <span className="ui-ov-stat">{number.format(m.value)}</span>
                    <span className="ui-ov-delta" data-dir={m.delta > 0 ? "up" : m.delta < 0 ? "down" : undefined} aria-label={`${signed(m.delta)} on last month`}>
                      {signed(m.delta)}
                    </span>
                  </dd>
                  )}
                </div>
              ))}
            </dl>
          </section>
          </>
          )}
        </div>
      }
    />
  );
}

const css = /* css */ `
/* The board under the composer: five quiet cards in a grid of four columns */
/* The board's blue – the activity squares and the usage bar */
.ui-ov { --ov-blue: var(--aui-blue, #0190fe); --ui-ov-focus: var(--aui-focus, rgba(0, 96, 226, 0.7)); display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; width: 100%; }
/* A new workspace: one empty state across the board's full width */
.ui-ov > .ui-as-empty { grid-column: 1 / -1; margin-top: 0; }
/* The brand over the composer, in the heading's place */
.ui-ov-brand { display: inline-flex; align-items: center; gap: 9px; font-size: 22px; font-weight: 600; line-height: 28px; letter-spacing: -0.02em; color: var(--ink); }
.ui-ov-card { display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 10px 12px; border: 1px solid var(--line); border-radius: calc(var(--aui-radius-lg, 10px) + 2px); background: var(--panel); text-align: left; }
.ui-ov-card--activity, .ui-ov-card--recent, .ui-ov-card--files { grid-column: span 2; }
.ui-ov-head { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 12px; font-weight: 500; line-height: 16px; color: var(--ink); }
.ui-ov-head svg { color: var(--muted); }
.ui-ov-muted { color: var(--muted); }
.ui-ov-small { margin: 0; font-size: 11.5px; line-height: 16px; }
.ui-ov-foot { display: flex; justify-content: space-between; gap: 8px; margin: auto 0 0; font-size: 11.5px; line-height: 16px; color: var(--text); font-variant-numeric: tabular-nums; }
.ui-ov-foot > span:first-child { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }

/* Activity: a week per column, newest on the right – the weeks share the card's width, every day a square */
.ui-ov-heat { display: grid; grid-template-columns: repeat(${WEEKS}, minmax(0, 1fr)); gap: 2px; }
.ui-ov-heat__week { display: grid; grid-template-rows: repeat(7, auto); gap: 2px; }
.ui-ov-heat i { aspect-ratio: 1; border-radius: 2px; background: var(--chip); }
.ui-ov-heat i[data-level="1"] { background: color-mix(in srgb, var(--ov-blue) 22%, var(--panel)); }
.ui-ov-heat i[data-level="2"] { background: color-mix(in srgb, var(--ov-blue) 45%, var(--panel)); }
.ui-ov-heat i[data-level="3"] { background: color-mix(in srgb, var(--ov-blue) 70%, var(--panel)); }
.ui-ov-heat i[data-level="4"] { background: var(--ov-blue); }
/* Hovering a square: it gets a ring, the tip above it says how many chats on which day */
.ui-ov-card--activity { position: relative; }
.ui-ov-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.ui-ov-heat { border-radius: 4px; }
.ui-ov-heat:focus { outline: none; }
.ui-ov-heat:focus-visible { outline: 2px solid var(--ui-ov-focus); outline-offset: 2px; }
.ui-ov-heat i[data-on] { box-shadow: 0 0 0 1.5px var(--panel), 0 0 0 2.5px var(--ink); }
.ui-ov-tip {
  position: absolute;
  z-index: 2;
  top: var(--tip-y);
  left: clamp(70px, var(--tip-x), calc(100% - 70px));
  translate: -50% calc(-100% - 6px);
  padding: 3px 8px;
  border-radius: 6px;
  background: var(--ink);
  font-size: 11px;
  line-height: 16px;
  color: var(--panel);
  white-space: nowrap;
  pointer-events: none;
  font-variant-numeric: tabular-nums;
  box-shadow: 0 4px 12px -4px rgba(0, 0, 0, 0.25);
}
.ui-ov-tip b { font-weight: 500; }

/* Loading: the same cards, rows and boxes with gray shapes in place of the numbers – nothing moves when the data lands */
.ui-ov [data-skel] { pointer-events: none; }
/* A bar centered in the line it stands in for, at that line's own height */
.ui-ov-skel-line { display: flex; align-items: center; min-width: 0; height: 1lh; }
/* Activity: the grid of squares keeps its size unseen, one gray block over it */
.ui-ov-skel-heat { position: relative; }
.ui-ov-skel-heat i { visibility: hidden; }
.ui-ov-skel-heat > .ui-as-skel { position: absolute; inset: 0; }
/* Usage: the number, the meter and the reset line, spaced like the real ones */
.ui-ov-skel-usage { display: flex; flex-direction: column; gap: 8px; margin-top: auto; }

/* Lists: chats and files – a line each, the rest behind "N more" in the card's head */
.ui-ov-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.ui-ov-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; margin: 0 -6px; padding: 0; list-style: none; }
.ui-ov-row { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; padding: 3px 6px; border-radius: calc(var(--aui-radius-sm, 5px) + 3px); text-align: left; transition: background-color 120ms ease; }
.ui-ov-row:hover { background: var(--hover); }
.ui-ov-row__mark { display: grid; flex: none; place-items: center; width: 18px; height: 18px; border-radius: 6px; background: var(--chip); color: var(--muted); }
.ui-ov-row__title--file { display: flex; }
.ui-ov-row__title--file > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.ui-ov-row__title { flex: 1; min-width: 0; overflow: hidden; font-size: 12.5px; line-height: 18px; color: var(--ink); white-space: nowrap; text-overflow: ellipsis; }
.ui-ov-row__meta { flex: none; font-size: 11px; line-height: 15px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.ui-ov-more { flex: none; margin: -2px -6px -2px 0; padding: 2px 6px; border-radius: calc(var(--aui-radius-sm, 5px) + 1px); font-size: 11.5px; line-height: 16px; color: var(--text); transition: background-color 120ms ease, color 120ms ease; }
.ui-ov-more:hover { background: var(--hover); color: var(--ink); }

/* Usage: the number, a thin meter, when it starts over */
.ui-ov-big { margin: auto 0 0; font-size: 18px; font-weight: 500; line-height: 24px; letter-spacing: -0.01em; color: var(--ink); font-variant-numeric: tabular-nums; }
.ui-ov-big .ui-ov-muted { font-size: 12px; font-weight: 400; letter-spacing: 0; }
.ui-ov-meter { display: block; height: 4px; overflow: hidden; border-radius: 2px; background: var(--chip); }
.ui-ov-meter[data-over] i { background: var(--aui-danger, #c4320a); }
:where(.dark, [data-theme="dark"]) .ui-ov { --ui-ov-focus: var(--aui-focus, rgba(77, 141, 255, 0.8)); }
:where(.dark, [data-theme="dark"]) .ui-ov-meter[data-over] i { background: var(--aui-danger, #ff8a7a); }
.ui-ov-meter i { display: block; width: calc(var(--ov-share) * 100%); height: 100%; border-radius: inherit; background: var(--ov-blue); }

/* This month: two numbers, each with how it moved since last month – the only other color on the board */
.ui-ov-stats { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; margin: auto 0 0; }
.ui-ov-stats > div { min-width: 0; }
.ui-ov-stats dt { overflow: hidden; font-size: 11.5px; line-height: 16px; color: var(--muted); white-space: nowrap; text-overflow: ellipsis; }
.ui-ov-stats dd { display: flex; flex-wrap: wrap; align-items: baseline; column-gap: 6px; margin: 2px 0 0; }
.ui-ov-stat { font-size: 18px; font-weight: 500; line-height: 24px; color: var(--ink); font-variant-numeric: tabular-nums; }
.ui-ov-delta { font-size: 11px; line-height: 16px; color: var(--muted); font-variant-numeric: tabular-nums; }
.ui-ov-delta[data-dir="up"] { color: var(--aui-success, #1e8a4f); }
.ui-ov-delta[data-dir="down"] { color: var(--aui-danger, #c4320a); }
:where(.dark, [data-theme="dark"]) .ui-ov-delta[data-dir="up"] { color: var(--aui-green, #5fc88a); }
:where(.dark, [data-theme="dark"]) .ui-ov-delta[data-dir="down"] { color: var(--aui-danger, #ff8a7a); }

/* Touch: rows and links big enough for a finger */
@media (pointer: coarse) {
  .ui-ov-row { min-height: 40px; }
  .ui-ov-more { min-height: 32px; margin-top: -8px; margin-bottom: -8px; }
}

/* Narrower: two columns – the wide cards stay wide, usage and this month share a row; a phone stacks them all.
   Measured on AI Chat / Start's column (ui-start), the board's parent – a container can't restyle itself */
@container ui-start (max-width: 640px) {
  .ui-ov { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .ui-ov-card--files { order: 1; }
}
@container ui-start (max-width: 420px) {
  .ui-ov { grid-template-columns: minmax(0, 1fr); }
  .ui-ov-card--activity, .ui-ov-card--recent, .ui-ov-card--files { grid-column: auto; }
}
`;
