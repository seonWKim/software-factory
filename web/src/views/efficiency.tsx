import { type ReactNode, useRef, useState } from "react";
import {
  type EfficiencyChart, type EfficiencyFigure, type EfficiencyItem, type EfficiencyOwner, type EfficiencyPeriod, type EfficiencyRange, type EfficiencyTierMerges,
  type EfficiencyTrendPoint, type EfficiencyView, useEfficiency,
} from "../api/efficiency.js";
import { CARD_INTRO, Card, CardSection } from "../components/ui/card.js";
import { Chart } from "../components/ui/chart.js";
import { type Column, DataTable } from "../components/ui/data-table.js";
import { Field } from "../components/ui/field.js";
import { Input } from "../components/ui/input.js";
import { LINK_CLASS } from "../components/ui/link-style.js";
import { EmptyState } from "../components/ui/notice.js";
import { ErrorNote, Loading } from "../components/ui/parts.js";
import { SegmentedControl } from "../components/ui/segmented-control.js";
import { Select } from "../components/ui/select.js";
import { STAT_LABEL, STAT_TILE, STAT_VALUE } from "../components/ui/stat-tile.js";
import type { MessageKey } from "../i18n/en.js";
import { locale, t } from "../i18n/index.js";
import { duration, localDateTime, localHour, tokens, utcDayShort } from "../lib/format.js";
import { Link } from "../nav.js";
import { itemPath } from "../pages.js";

// Health's Efficiency tab (design 06-efficiency): finished items per hour, day and week as small bar charts with their
// totals, then the chosen period's tokens and time per finished item (median and 90th percentile) with the change from
// the period of the same length before it, the medians step by step over the period, and its slowest and costliest
// items. The period is a quick choice (24 hours, 7 days, 30 days, 90 days), a Custom number of hours or days, or a
// week picked by its bar in Last 8 weeks; it is kept in the browser only. Charts are the shared Chart: every value is
// also text, and in a tooltip on hover and focus. The period also shows what its finished items took from the owner:
// asks per item, the median wait and the revert rate. Last, the per-tier merge record and whether each tier meets the
// auto-merge rule (read-only: nothing merges on it yet).

/** A change in whole percent, signed, with a true minus sign: "−18%", "+5%", "0%". */
export const changeText = (n: number): string => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n)}%`;

const usd = (n: number): string => new Intl.NumberFormat(locale(), { style: "currency", currency: "USD" }).format(n);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** The longest period the server takes (src/core/time-range.ts TIME_RANGE_MAX_DAYS). */
const MAX_DAYS = 365;

/** A length in words: whole days from 3 days on ("7 days"), else hours ("24 hours", "1 hour"). */
export function lengthText(ms: number): string {
  if (ms >= 3 * DAY && ms % DAY === 0) return t("efficiency.days", { count: ms / DAY });
  const hours = Math.max(1, Math.round(ms / HOUR));
  return hours === 1 ? t("efficiency.hourOne") : t("efficiency.hoursN", { count: hours });
}

/** The change beside a figure, against the period of the same length before; nothing when that period has no figure. */
function Change({ value, length }: { value: number | null; length: string }) {
  if (value === null) return null;
  return <span data-change className="ml-1 text-xs text-text-2 tabular-nums">{t("efficiency.changeVs", { change: changeText(value), period: length })}</span>;
}

/** One small chart: its title and total as text over the shared Chart, one bar per period. */
function MiniChart({ title, chart, label, axisTitle, selected, onSelect }: {
  title: string;
  chart: EfficiencyChart;
  label(start: string): string;
  /** The full text for an axis end's title, when the short label hides it. */
  axisTitle?(start: string): string;
  selected?: string | undefined;
  onSelect?(start: string): void;
}) {
  return (
    <div className={STAT_TILE}>
      <p className={STAT_LABEL}>{title}</p>
      <p className={STAT_VALUE}>{t("efficiency.total", { count: chart.total })}</p>
      <div className="mt-2">
        <Chart
          label={title}
          height="sm"
          selected={selected}
          {...(onSelect ? { onSelect } : {})}
          points={chart.bars.map((b) => ({
            key: b.start, value: b.count, caption: label(b.start), ...(axisTitle ? { captionTitle: axisTitle(b.start) } : {}),
            text: t("efficiency.bar", { when: label(b.start), count: b.count }),
          }))}
        />
      </div>
    </div>
  );
}

const hourLabel = localHour;
const dayLabel = (s: string): string => utcDayShort(s.slice(0, 10));

interface Row { key: MessageKey; fig: EfficiencyFigure; format(n: number): string }

/** The period's token and time figures, each with its change from the period of the same length before. */
function PeriodFigures({ week, length }: { week: EfficiencyPeriod; length: string }) {
  const cell = (f: EfficiencyFigure, which: "median" | "p90", format: (n: number) => string) => {
    const v = f[which];
    if (v === null) return <span className="text-text-2">{t("efficiency.noData")}</span>;
    return <>{format(v)}<Change value={f[which === "median" ? "median_change" : "p90_change"]} length={length} /></>;
  };
  const rows: Row[] = [
    { key: "efficiency.tokens", fig: week.tokens, format: (n) => tokens(Math.round(n)) },
    { key: "efficiency.totalTime", fig: week.total, format: duration },
    { key: "efficiency.agentTime", fig: week.agent, format: duration },
    { key: "efficiency.waitingTime", fig: week.waiting, format: duration },
  ];
  const columns: Column<Row>[] = [
    { key: "figure", header: t("efficiency.figure"), render: (r) => t(r.key) },
    { key: "median", header: t("efficiency.median"), numeric: true, render: (r) => cell(r.fig, "median", r.format) },
    { key: "p90", header: t("efficiency.p90"), numeric: true, render: (r) => cell(r.fig, "p90", r.format) },
  ];
  return (
    <>
      <p data-finished className="mb-2 text-sm tabular-nums">
        {t("efficiency.finishedWeek", { count: week.finished })}
        <Change value={week.finished_change} length={length} />
      </p>
      <DataTable label={t("efficiency.perItem")} columns={columns} rows={rows} rowKey={(r) => r.key} empty={t("efficiency.noData")} />
      {week.tokens.not_counted > 0 && <p className="mt-2 text-sm text-text-2 tabular-nums">{t("efficiency.notCountedTokens", { count: week.tokens.not_counted })}</p>}
      {week.agent.not_counted > 0 && <p className="mt-2 text-sm text-text-2 tabular-nums">{t("efficiency.notCountedTime", { count: week.agent.not_counted })}</p>}
    </>
  );
}

/** A week's listed items, each linking to its page with its title and the figure it is ranked by. */
function ItemList({ label, items, figure, empty }: { label: string; items: EfficiencyItem[]; figure(i: EfficiencyItem): string; empty: string }) {
  if (items.length === 0) return <EmptyState title={empty} />;
  return (
    <ol aria-label={label} className="space-y-1 text-sm">
      {items.map((i) => (
        <li key={i.work_item_id} className="flex items-baseline gap-3">
          <Link href={itemPath(i.work_item_id)} className={`min-w-0 flex-1 truncate ${LINK_CLASS}`}>{i.title ?? t("efficiency.untitled")}</Link>
          <span className="tabular-nums text-text-2">{figure(i)}</span>
        </li>
      ))}
    </ol>
  );
}

/** A share (0–1) as a plain-element bar on token colours, as in Spend; the text beside it carries the number. */
function ShareBar({ share }: { share: number }) {
  return (
    <span aria-hidden className="mt-1 block h-2 w-full overflow-hidden rounded-control bg-surface-2">
      <span className="block h-full bg-accent" style={{ width: `${Math.min(1, share) * 100}%` }} />
    </span>
  );
}

/** Human touches per merged item, median hours waiting on the owner and the revert/fix-forward rate of the period. */
function OwnerSection({ owner }: { owner: EfficiencyOwner }) {
  if (owner.merged === 0) return <EmptyState title={t("efficiency.noItems")} />;
  const noData = <span className="text-text-2">{t("efficiency.noData")}</span>;
  const percent = (n: number) => `${Math.round(n * 100)}%`;
  const rows: { key: string; label: MessageKey; value: ReactNode; share?: number | null }[] = [
    {
      key: "touches", label: "efficiency.touches",
      value: owner.touches_per_merged === null ? noData : t("efficiency.touchesValue", { value: owner.touches_per_merged.toFixed(2), asks: owner.asks, merged: owner.merged }),
    },
    { key: "wait", label: "efficiency.ownerWait", value: owner.wait_hours_median === null ? noData : t("efficiency.hours", { value: owner.wait_hours_median.toFixed(1) }) },
    {
      key: "revert", label: "efficiency.revertRate", share: owner.revert_rate,
      value: owner.revert_rate === null ? noData : t("efficiency.revertValue", { value: percent(owner.revert_rate), count: owner.reverted_or_fixed, merged: owner.merged }),
    },
  ];
  return (
    <>
      <p className={CARD_INTRO}>{t("efficiency.ownerNote")}</p>
      <ul className="space-y-3 text-sm">
        {rows.map((r) => (
          <li key={r.key} data-owner={r.key}>
            <div className="flex items-baseline gap-3">
              <span className="min-w-0 flex-1">{t(r.label)}</span>
              <span className="tabular-nums">{r.value}</span>
            </div>
            {r.share !== undefined && r.share !== null && <ShareBar share={r.share} />}
          </li>
        ))}
      </ul>
    </>
  );
}

const RULE_KEY: Record<EfficiencyTierMerges["rule"], MessageKey> = {
  met: "efficiency.ruleMet",
  not_met: "efficiency.ruleNotMet",
  too_few: "efficiency.ruleTooFew",
  never: "efficiency.ruleNever",
};

/** Tiers 1–5 and untiered: merges in the last 30 days, reverted or fixed forward, verdicts other than accept, the rule. */
function TierMerges({ rows }: { rows: EfficiencyTierMerges[] }) {
  if (rows.every((r) => r.sample === 0)) return <EmptyState title={t("efficiency.noMerges")} />;
  const columns: Column<EfficiencyTierMerges>[] = [
    { key: "tier", header: t("efficiency.tier"), render: (r) => (r.tier === null ? t("efficiency.untiered") : t("efficiency.tierN", { tier: r.tier })) },
    { key: "merged", header: t("efficiency.merged30d"), numeric: true },
    { key: "reverted_or_fixed", header: t("efficiency.revertedOrFixed"), numeric: true },
    { key: "not_accept", header: t("efficiency.notAccept"), numeric: true },
    { key: "rule", header: t("efficiency.rule"), render: (r) => <span data-rule={r.rule}>{t(RULE_KEY[r.rule], { count: r.sample, bad: r.sample_bad, critical: r.sample_critical })}</span> },
  ];
  return (
    <>
      <p className={CARD_INTRO}>{t("efficiency.mergesNote")}</p>
      <DataTable label={t("efficiency.merges")} columns={columns} rows={rows} rowKey={(r) => String(r.tier)} empty={t("efficiency.noMerges")} />
    </>
  );
}

const PRESETS = ["24h", "7d", "30d", "90d"] as const;
type Preset = (typeof PRESETS)[number];
const PRESET_KEY: Record<Preset, MessageKey> = { "24h": "efficiency.preset.24h", "7d": "efficiency.preset.7d", "30d": "efficiency.preset.30d", "90d": "efficiency.preset.90d" };
const TREND_KEY: Record<EfficiencyPeriod["trend"]["step"], MessageKey> = { hour: "efficiency.trend.hour", day: "efficiency.trend.day", week: "efficiency.trend.week" };
/** The period picked: a quick choice, Custom, or a week by its bar. */
type Choice = { kind: "preset"; id: Preset } | { kind: "custom" } | { kind: "week"; start: string };
/** The default period (the server's too). */
const DEFAULT: Choice = { kind: "preset", id: "7d" };

/** A Custom amount and unit as a duration ("36h", "14d"), or null when it is not a whole number from 1 up to MAX_DAYS. */
export function customRange(amount: string, unit: "h" | "d"): string | null {
  if (!/^\d+$/.test(amount)) return null;
  const n = Number(amount);
  return n >= 1 && n * (unit === "h" ? HOUR : DAY) <= MAX_DAYS * DAY ? `${n}${unit}` : null;
}

/** Custom's amount and unit; a value that is not a valid duration says so and keeps the last valid one. */
function CustomPeriod({ amount, unit, onAmount, onUnit, valid }: { amount: string; unit: "h" | "d"; onAmount(v: string): void; onUnit(v: "h" | "d"): void; valid: boolean }) {
  return (
    <div data-custom-period className="mb-4 flex flex-wrap items-end gap-3">
      <Field label={t("efficiency.customAmount")} htmlFor="efficiency-custom-amount">
        <Input id="efficiency-custom-amount" type="number" inputMode="numeric" min={1} value={amount} onChange={(e) => onAmount(e.target.value)} className="w-24" aria-invalid={!valid} />
      </Field>
      <Field label={t("efficiency.customUnit")} htmlFor="efficiency-custom-unit">
        <Select id="efficiency-custom-unit" value={unit} onChange={(e) => onUnit(e.target.value === "h" ? "h" : "d")} wrapperClassName="w-28">
          <option value="h">{t("efficiency.unitHours")}</option>
          <option value="d">{t("efficiency.unitDays")}</option>
        </Select>
      </Field>
      {!valid && <p role="alert" className="w-full text-sm text-failed">{t("efficiency.customInvalid", { max: MAX_DAYS })}</p>}
    </div>
  );
}

/** The trend's step label: the local hour, or the UTC day. */
const stepLabel = (step: EfficiencyPeriod["trend"]["step"], start: string): string => (step === "hour" ? localHour(start) : utcDayShort(start.slice(0, 10)));

/** The period's medians step by step, one small Chart per figure; each bar's tooltip names its step and its value. */
function Trend({ trend }: { trend: EfficiencyPeriod["trend"] }) {
  const rows: { key: MessageKey; pick(p: EfficiencyTrendPoint): number | null; format(n: number): string }[] = [
    { key: "efficiency.tokens", pick: (p) => p.tokens, format: (n) => tokens(Math.round(n)) },
    { key: "efficiency.totalTime", pick: (p) => p.total, format: duration },
    { key: "efficiency.agentTime", pick: (p) => p.agent, format: duration },
    { key: "efficiency.waitingTime", pick: (p) => p.waiting, format: duration },
  ];
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {rows.map((r) => (
        <div key={r.key} data-trend={r.key} className={STAT_TILE}>
          <p className={STAT_LABEL}>{t(r.key)}</p>
          <div className="mt-2">
            <Chart
              label={t(r.key)}
              height="sm"
              points={trend.points.map((p) => {
                const v = r.pick(p);
                const when = stepLabel(trend.step, p.start);
                return {
                  key: p.start, value: v ?? 0, caption: when, ...(trend.step === "hour" ? { captionTitle: localDateTime(p.start) } : {}),
                  text: t("efficiency.trendPoint", { when, value: v === null ? t("efficiency.noData") : r.format(v), count: p.finished }),
                };
              })}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

/** The period's title: "Last 7 days", "Last 36 hours", "Week of Nov 16" (", so far" while it runs). */
function periodTitle(choice: Choice, v: EfficiencyView): string {
  const from = Date.parse(v.range.from);
  const to = Date.parse(v.range.to);
  if (choice.kind === "week") return t(to < from + WEEK ? "efficiency.weekSoFar" : "efficiency.week", { week: utcDayShort(choice.start.slice(0, 10)) });
  return t("efficiency.lastPeriod", { period: lengthText(to - from) });
}

/** The Efficiency tab: one Card. */
export function EfficiencyTab() {
  const [choice, choose] = useState<Choice>(DEFAULT);
  const [amount, setAmount] = useState("14");
  const [unit, setUnit] = useState<"h" | "d">("d");
  // The last valid Custom duration: an invalid entry keeps it.
  const [custom, setCustom] = useState("14d");
  const typed = customRange(amount, unit);
  const edit = (a: string, u: "h" | "d") => {
    setAmount(a);
    setUnit(u);
    const r = customRange(a, u);
    if (r) setCustom(r);
  };
  const range: EfficiencyRange = choice.kind === "preset" ? { range: choice.id } : choice.kind === "custom" ? { range: custom }
    : { from: choice.start, to: new Date(Date.parse(choice.start) + WEEK).toISOString() };
  const q = useEfficiency(range);
  // While a new period loads, the last figures stay in view (the controls keep their place and focus).
  const shown = useRef<EfficiencyView | undefined>(undefined);
  if (q.data) shown.current = q.data;
  const v = q.data ?? shown.current;
  const pickWeek = (start: string) => choose(choice.kind === "week" && choice.start === start ? DEFAULT : { kind: "week", start });
  const segment = choice.kind === "preset" ? choice.id : choice.kind === "custom" ? "custom" : "week";
  const periodControl = (
    <SegmentedControl
      label={t("efficiency.period")}
      options={[...PRESETS.map((id) => ({ id, label: t(PRESET_KEY[id]) })), { id: "custom" as const, label: t("efficiency.custom") }]}
      value={segment as Preset | "custom"}
      onChange={(id) => choose(id === "custom" ? { kind: "custom" } : { kind: "preset", id })}
    />
  );
  return (
    <Card id="efficiency" title={t("efficiency.title")}>
      {q.isError ? <ErrorNote error={q.error} /> : !v ? <Loading rows={4} label="loading.efficiency" onRetry={() => void q.refetch()} /> : (() => {
        const period = v.period;
        const length = lengthText(Date.parse(v.range.to) - Date.parse(v.range.from));
        return (
          <>
            <CardSection title={t("efficiency.finished")}>
              <p className={CARD_INTRO}>{t("efficiency.finishedNote")}</p>
              <div className="grid gap-3 lg:grid-cols-3">
                <MiniChart title={t("efficiency.last24h")} chart={v.hours} label={hourLabel} axisTitle={localDateTime} />
                <MiniChart title={t("efficiency.last14d")} chart={v.days} label={dayLabel} />
                <MiniChart title={t("efficiency.last8w")} chart={v.weeks} label={dayLabel} selected={choice.kind === "week" ? choice.start : undefined} onSelect={pickWeek} />
              </div>
              {v.left_out.total > 0 && <p data-left-out className="mt-2 text-sm text-pretty tabular-nums">{t("efficiency.leftOut", v.left_out)}</p>}
              {v.runs_without_usage > 0 && <p className="mt-2 text-sm text-pretty text-text-2 tabular-nums">{t("efficiency.runsWithoutUsage", { count: v.runs_without_usage })}</p>}
            </CardSection>
            <CardSection title={periodTitle(choice, v)} action={periodControl}>
              <p className={CARD_INTRO}>{t("efficiency.pickPeriod")}</p>
              {choice.kind === "custom" && <CustomPeriod amount={amount} unit={unit} valid={typed !== null} onAmount={(a) => edit(a, unit)} onUnit={(u) => edit(amount, u)} />}
              <PeriodFigures week={period} length={length} />
            </CardSection>
            {period.trend.points.length > 1 && (
              <CardSection title={t(TREND_KEY[period.trend.step])}>
                <Trend trend={period.trend} />
              </CardSection>
            )}
            <CardSection title={t("efficiency.owner")}>
              <OwnerSection owner={period.owner} />
            </CardSection>
            <CardSection title={t("efficiency.slowest")}>
              <ItemList label={t("efficiency.slowest")} items={period.slowest} figure={(i) => duration(i.total_ms)} empty={t("efficiency.noItems")} />
            </CardSection>
            <CardSection title={t("efficiency.costliest")}>
              <ItemList label={t("efficiency.costliest")} items={period.costliest} figure={(i) => (i.cost_usd === null ? "" : usd(i.cost_usd))} empty={t("efficiency.noCost")} />
            </CardSection>
            <CardSection title={t("efficiency.merges")}>
              <TierMerges rows={v.merges} />
            </CardSection>
          </>
        );
      })()}
    </Card>
  );
}
