import type { TFunction } from "i18next";
import {
  ArrowDownRight,
  ArrowUpRight,
  ExternalLink,
  Flame,
  TriangleAlert,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Badge, Skeleton, Tooltip } from "@/client/components";
import { importWithReload, lazyWithReload } from "@/client/lib/staleBuild";
import { cn } from "@/client/lib/utils";
import {
  heldPhrase,
  usualNumber,
  windowTitle,
} from "@/client/pages/resources/occurrenceWords";
import type {
  EpisodeRow,
  GroupRow,
  MappingProblem,
  PanelResult,
  PreviousWindowOut,
  ThemeRow,
} from "@/modules/dashboards/query";
import type {
  PanelQuery,
  PanelVisualization,
} from "@/modules/dashboards/query-schema";
import { useFlagLabel } from "./flagLabel";
import { useOpenRowThemes } from "./RowThemes";
import type SeriesChartView from "./SeriesChart";
import { bucketFullLabel, hasNoPrice } from "./series";
import { useOpenThemeConversations } from "./ThemeConversations";
import { useTvComparison, useTvMode, useTvPaging } from "./tv";
import { tvFirstTurnMs, tvPageClock, tvPages } from "./tv-layout";

// One panel's figures, drawn as its visualization. Pure: the data arrives from PanelCard.

// The chart library loads with the first chart, not with the app: this module is reached from
// the app's routes, and a static import would put it on the login screen too.
const LazySeriesChart = lazyWithReload(() => import("./SeriesChart"));
// The same module, asked for ahead of a chart: the TV waits on it before a stop comes in. Once it is
// here the chart renders it directly, since a lazy component suspends on its first render even with
// its module already loaded, and the stop would come in showing the placeholder.
let loadedSeriesChart: typeof SeriesChartView | null = null;
export const loadSeriesChart = () =>
  importWithReload(() => import("./SeriesChart")).then((m) => {
    loadedSeriesChart = m.default;
    return m;
  });
function SeriesChart(props: Parameters<typeof SeriesChartView>[0]) {
  const Loaded = loadedSeriesChart;
  return Loaded ? <Loaded {...props} /> : <LazySeriesChart {...props} />;
}

export interface ValueFormat {
  // The panel counts money (USD) instead of things.
  money: boolean;
  // Cost per conversation is cents and fractions of a cent: four digits, as the operator dashboard.
  fine?: boolean;
  // A figure an HTTP source answered: any number, so its fractions are kept.
  decimal?: boolean;
}

export function valueFormatOf(query: PanelQuery | null): ValueFormat {
  if (query?.source === "http") return { money: false, decimal: true };
  if (query?.source !== "usage") return { money: false };
  if (query.measure === "cost_per_conversation") {
    return { money: true, fine: true };
  }
  return { money: query.measure === "cost" };
}

export function useFormatValue(format: ValueFormat) {
  const { i18n } = useTranslation();
  return useMemo(() => {
    const money = new Intl.NumberFormat(i18n.language, {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: format.fine ? 4 : 2,
    });
    const count = new Intl.NumberFormat(i18n.language, {
      maximumFractionDigits: format.decimal ? 4 : 0,
    });
    return (v: number) => (format.money ? money.format(v) : count.format(v));
  }, [format.money, format.fine, format.decimal, i18n.language]);
}

// A row's name, as a link when the panel gives its rows one. A name read from another attribute is
// followed by the value it names, so two rows of one name stay apart.
const NAME_WRAP = "min-w-0 line-clamp-2 [overflow-wrap:anywhere]";

function RowName({
  row,
  labelOf,
  showKey,
  className,
}: {
  row: GroupRow;
  labelOf: (row: GroupRow) => string;
  showKey: boolean;
  className?: string;
}) {
  const name = labelOf(row);
  const key =
    showKey && row.key !== null && row.key !== name ? (
      <span className="text-text-muted ml-1.5 text-xs tabular-nums">
        {row.key}
      </span>
    ) : null;
  // Up to two lines, then cut: a long name (a caixa with its account after it) reads whole where one
  // line would leave three letters of it.
  if (!row.href) {
    return (
      <span className={cn(NAME_WRAP, className)}>
        {name}
        {key}
      </span>
    );
  }
  return (
    <a
      href={row.href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "hover:text-accent inline-flex min-w-0 items-center gap-1 hover:underline",
        className,
      )}
    >
      <span className={NAME_WRAP}>
        {name}
        {key}
      </span>
      <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
    </a>
  );
}

function showsKey(query: PanelQuery | null): boolean {
  return query?.source === "conversations" && query.groupBy.kind === "attribute"
    ? !!query.groupBy.labelKey
    : false;
}

// How a group is named on screen: its label, else a word for "none" by grouping.
export function useGroupLabel(query: PanelQuery | null) {
  const { t } = useTranslation();
  return (row: GroupRow): string => {
    if (
      query?.source === "conversations" &&
      query.groupBy.kind === "outcome" &&
      row.key
    ) {
      const outcomes: Record<string, string> = {
        handoff: t("dashboards.outcome.handoff", "Handed off"),
        unresolved: t("dashboards.outcome.unresolved", "Not resolved"),
        resolved_by_agent: t(
          "dashboards.outcome.resolvedByAgent",
          "Resolved by the agent",
        ),
        resolved_before_tracking: t(
          "dashboards.outcome.resolvedBeforeTracking",
          "Resolved before tracking",
        ),
        resolved_by_other: t(
          "dashboards.outcome.resolvedByOther",
          "Resolved by someone else",
        ),
        agent_not_involved: t(
          "dashboards.outcome.agentNotInvolved",
          "The agent did not take part",
        ),
      };
      return outcomes[row.key] ?? row.key;
    }
    if (row.label && row.account) {
      // Two inboxes of this name in two accounts: the account tells them apart.
      const account =
        row.account.name ??
        t("dashboards.accountNumber", "Account {{id}}", { id: row.account.id });
      return `${row.label} · ${account}`;
    }
    if (row.label) return row.label;
    if (row.key === null) {
      if (query?.source === "occurrences")
        return t("dashboards.noReference", "No reference");
      return query?.source === "usage" && query.groupBy.kind === "agent"
        ? t("dashboards.noAgent", "No agent")
        : t("dashboards.noInbox", "No inbox");
    }
    return `#${row.key}`;
  };
}

// What the previous period is, in the viewer's own days, from the window the server read it over:
// "the day before, up to 10:00", "the 7 days before", "the 24 hours before". The title carries the
// two instants, so the figure can be checked. None for a figure with no window (a source's own).
function comparedWith(
  window: PreviousWindowOut | undefined,
  t: TFunction,
  language: string,
): { label: string; title: string } | null {
  if (!window) return null;
  const since = new Date(window.since);
  const until = new Date(window.until);
  if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime()))
    return null;
  const at = (d: Date) =>
    new Intl.DateTimeFormat(language, {
      dateStyle: "short",
      timeStyle: "short",
    }).format(d);
  const title = t("dashboards.comparedWindow", "{{from}} to {{to}}", {
    from: at(since),
    to: at(until),
  });
  // Calendar or rolling is the server's to say: where a clock jumps at midnight a day starts at 01:00.
  if (window.days === undefined) {
    const hours = Math.round((until.getTime() - since.getTime()) / 3_600_000);
    return {
      label: t("dashboards.vsHoursBefore", "vs. the {{count}} hours before", {
        count: hours,
      }),
      title,
    };
  }
  const time = window.partial
    ? new Intl.DateTimeFormat(language, { timeStyle: "short" }).format(until)
    : null;
  const label = time
    ? t(
        "dashboards.vsDaysBeforeUpTo",
        "vs. the {{count}} days before, up to {{time}}",
        { count: window.days, time },
      )
    : t("dashboards.vsDaysBefore", "vs. the {{count}} days before", {
        count: window.days,
      });
  return { label, title };
}

function Delta({
  value,
  previous,
  window,
}: {
  value: number;
  previous: number | null;
  window?: PreviousWindowOut;
}) {
  const { t, i18n } = useTranslation();
  const tv = useTvMode();
  const header = useTvComparison();
  const compared =
    previous === null || previous === 0
      ? null
      : comparedWith(window, t, i18n.language);
  // What this number compares with, in the words its badge would use: a source's own previous has no
  // window and reads "vs. previous period".
  const label =
    previous === null || previous === 0
      ? null
      : (compared?.label ??
        t("dashboards.vsPreviousLabel", "vs. previous period"));
  const report = header?.report;
  useEffect(() => {
    if (!report) return;
    report(label);
    return () => report(null);
  }, [report, label]);
  // TV: the state without a change says so in the same badge as the others, wrapping like a badge
  // that keeps its own words, so the number never stands alone without saying why.
  const tvBadge =
    "inline-flex w-fit max-w-full items-center gap-0.5 bg-bg-tertiary px-[0.75em] py-[0.25em] text-[clamp(0.8rem,0.85vw,1.5rem)] text-text-secondary";
  const tvWords = cn(tvBadge, "rounded-[0.75em] whitespace-normal");
  if (previous === null || previous === 0) {
    const state =
      previous === null
        ? t("dashboards.notResolvedNow", "Not resolved right now")
        : t("dashboards.noPrevious", "Nothing in the previous period");
    return (
      <span className={tv ? tvWords : "text-text-muted text-xs"}>{state}</span>
    );
  }
  // Over the previous figure's size: a source's figures can be negative, and -100 to -50 went up.
  const change = (value - previous) / Math.abs(previous);
  // A change that rounds to nothing is drawn as "0%" with no arrow: "-0%" with a down arrow reads as a
  // drop that did not happen.
  const flat = Math.round(change * 100) === 0;
  const Icon = flat ? null : change > 0 ? ArrowUpRight : ArrowDownRight;
  const percent = new Intl.NumberFormat(undefined, {
    style: "percent",
    maximumFractionDigits: 0,
    signDisplay: "exceptZero",
  }).format(flat ? 0 : change);
  // TV: the header says the comparison once (TvDashboard); the badge keeps only the change, and its
  // own words when they are not the header's, so a narrow card never cuts them off.
  const inHeader = tv && header !== null && header.header === label;
  const className = tv
    ? inHeader
      ? // The change alone fits on one line in any card.
        cn(tvBadge, "truncate rounded-full whitespace-nowrap")
      : // Its own words wrap rather than being cut off: the numbers band's row grows with its
        // tallest card.
        tvWords
    : "inline-flex items-center gap-0.5 text-text-secondary text-xs";
  const body = (
    <>
      {Icon && (
        <Icon
          className={tv ? "h-[1em] w-[1em]" : "h-3.5 w-3.5"}
          aria-hidden="true"
        />
      )}
      {inHeader
        ? percent
        : compared
          ? `${percent} ${compared.label}`
          : t("dashboards.vsPrevious", "{{percent}} vs. previous period", {
              percent,
            })}
    </>
  );
  // NOTE: neutral on purpose: more conversations or more cost is not good or bad by itself.
  if (!compared) return <span className={className}>{body}</span>;
  // The two instants behind the label, on hover and on keyboard focus, so the figure can be checked.
  return (
    <Tooltip content={compared.title}>
      <button type="button" className={cn(className, "w-fit text-left")}>
        {body}
      </button>
    </Tooltip>
  );
}

// TV: the box a number's figure sizes itself by, the height its card leaves under the title and over
// the comparison. Elsewhere the figure needs no box.
function TvFigureBox({ tv, children }: { tv: boolean; children: ReactNode }) {
  if (!tv) return <>{children}</>;
  return (
    <div className="[container-type:size] flex min-h-[2rem] flex-1 items-start">
      {children}
    </div>
  );
}

function NumberView({
  result,
  format,
  http = false,
}: {
  result: Extract<PanelResult, { kind: "value" }>;
  format: (v: number) => string;
  // A source's number with no previous path has nothing to compare: no line under it, rather than the
  // "not resolved right now" a conversation count's null means.
  http?: boolean;
}) {
  const { t } = useTranslation();
  const tv = useTvMode();
  if (result.priced === 0 && (result.unpriced ?? 0) > 0) {
    return (
      <span className="text-text-muted text-xl font-semibold">
        {t("dashboards.noPrice", "No price")}
      </span>
    );
  }
  if (result.value === null) {
    return (
      <span className="text-text-muted text-xl font-semibold">
        {result.problems
          ? t("dashboards.http.noFigure", "No figure")
          : t("dashboards.noConversations", "No conversations")}
      </span>
    );
  }
  const figure = format(result.value);
  return (
    <div
      // TV: the figure on top and the comparison at the foot, so the comparisons of a row line up. Only
      // the figure's box is a query container: the figure takes the height the comparison leaves, and a
      // comparison that wraps (a badge that keeps its words) makes the card taller instead of being
      // clipped by a box that does not grow with its content.
      className={cn(
        "flex flex-col",
        tv
          ? // Never shorter than the smallest figure and its comparison, so a notice under the title
            // makes the card taller instead of clipping them.
            "min-h-[calc(2rem+1.75*clamp(0.9rem,1vw,1.6rem))] flex-1 justify-between gap-2"
          : "gap-1",
      )}
    >
      <TvFigureBox tv={tv}>
        <span
          className={cn(
            "text-text-primary font-semibold tabular-nums",
            tv
              ? "text-[clamp(1.5rem,var(--tv-fit),7.5rem)] leading-none tracking-tight whitespace-nowrap"
              : "text-3xl",
          )}
          // TV: as large as the card allows, so "US$ 1.234,56" fits a third of the screen as "42" does.
          style={
            tv
              ? ({
                  "--tv-fit": `min(${Math.floor(150 / Math.max(figure.length, 3))}cqi, 100cqh)`,
                } as CSSProperties)
              : undefined
          }
          data-panel-value
        >
          {figure}
        </span>
      </TvFigureBox>
      {(result.unpriced ?? 0) > 0 || (result.previousUnpriced ?? 0) > 0 ? (
        <span className="text-text-muted text-xs">
          {t(
            "dashboards.notCompared",
            "Not compared with the previous period: calls with no price in one of them.",
          )}
        </span>
      ) : result.previous === null && result.priced !== undefined ? (
        // A usage figure always has a previous period; null there is a ratio with nothing to divide.
        <span className="text-text-muted text-xs">
          {t("dashboards.noPrevious", "Nothing in the previous period")}
        </span>
      ) : http && result.previous === null ? null : (
        <Delta
          value={result.value}
          previous={result.previous}
          window={result.previousWindow}
        />
      )}
    </div>
  );
}

function SeriesTableView({
  result,
  format,
}: {
  result: Extract<PanelResult, { kind: "series" }>;
  format: (v: number) => string;
}) {
  const { t, i18n } = useTranslation();
  const tv = useTvMode();
  const cellY = tv ? TV_CELL_Y : "py-1.5";
  const { box, off, paging } = useTvRowPages(result.points.length, result);
  const table = (
    <table className={cn("w-full", tv ? TV_ROW_TEXT : "text-sm")}>
      <thead className={cn(tv && TV_HEAD_STICKY)}>
        <tr
          className={cn(
            "border-border text-text-muted border-b text-left",
            tv ? TV_HEAD_TEXT : "text-xs",
          )}
        >
          <th className={cn("pr-3 font-medium", cellY)}>
            {result.bucket === "hour"
              ? t("dashboards.column.hour", "Hour")
              : result.bucket === "instant"
                ? t("dashboards.column.instant", "When")
                : t("dashboards.column.day", "Day")}
          </th>
          <th className={cn("text-right font-medium whitespace-nowrap", cellY)}>
            {t("dashboards.column.value", "In the period")}
          </th>
        </tr>
      </thead>
      <tbody>
        {result.points.map((p, i) => (
          <tr
            // biome-ignore lint/suspicious/noArrayIndexKey: a source may give two points at one instant, and its place tells them apart; the rows hold no state.
            key={`${i}:${p.t}`}
            className={cn(
              "border-border border-b last:border-b-0",
              off(i) && TV_ROW_OFF,
            )}
            data-tv-row={tv || undefined}
            data-tv-off={off(i) || undefined}
          >
            <td className={cn("text-text-primary pr-3 tabular-nums", cellY)}>
              {bucketFullLabel(p.t, result.bucket, i18n.language)}
            </td>
            <td
              className={cn("text-text-primary text-right tabular-nums", cellY)}
            >
              {figureOf(p, format, t)}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  // TV: the rows that fit the card, a page at a time; the console scrolls a long series inside it.
  if (tv) {
    return (
      <TvListFrame box={box} paging={paging}>
        {table}
      </TvListFrame>
    );
  }
  return <div className="max-h-72 overflow-auto">{table}</div>;
}

// A row's or bucket's figure: "No price" when none of its calls is priced, and for cost per
// conversation "No conversations" when it has no figure for any other reason.
function figureOf(
  row: { value: number | null; priced?: number; unpriced?: number },
  format: (v: number) => string,
  t: TFunction,
): string {
  if (hasNoPrice(row)) return t("dashboards.noPrice", "No price");
  if (row.value === null) {
    return t("dashboards.noConversations", "No conversations");
  }
  return format(row.value);
}

function RatioCell({ row }: { row: GroupRow }) {
  const { t } = useTranslation();
  if (row.ratio === null || row.ratio === undefined) {
    return (
      <Badge variant="secondary">
        {t("dashboards.noHistory", "No history")}
      </Badge>
    );
  }
  return (
    <span
      className={cn("inline-flex items-center gap-1 tabular-nums", {
        "text-warning font-semibold": !!row.hot,
      })}
    >
      {row.hot && <Flame className="h-3.5 w-3.5" aria-hidden="true" />}
      {`${row.ratio.toLocaleString(undefined, { maximumFractionDigits: 1 })}×`}
    </span>
  );
}

function ProjectedNote({
  result,
}: {
  result: Extract<PanelResult, { kind: "groups" }>;
}) {
  const { t } = useTranslation();
  if (!result.compare?.projected) return null;
  return (
    <p className="text-text-muted mt-2 text-xs" data-projected-note>
      {t(
        "dashboards.projectedNote",
        "The period is still running: each ratio compares the pace so far, projected to whole days, with the usual per day.",
      )}
    </p>
  );
}

function BarsView({
  result,
  format,
  labelOf,
  showKey,
}: {
  result: Extract<PanelResult, { kind: "groups" }>;
  format: (v: number) => string;
  labelOf: (row: GroupRow) => string;
  showKey: boolean;
}) {
  const { t } = useTranslation();
  const tv = useTvMode();
  // The longest bar is the largest value, however small: costs under a dollar are the usual case.
  // Only an all-zero panel falls back, so no bar divides by zero.
  // A source's rows can be negative: a bar is the size of the value, and a negative one is drawn muted
  // so it never reads as the same as its positive.
  const max =
    Math.max(...result.rows.map((r) => Math.abs(r.value ?? 0)), 0) || 1;
  const { box, off, paging } = useTvRowPages(result.rows.length, result);
  const notes = useTvListNotes(result, format);
  const barClass = (row: GroupRow) =>
    cn("rounded-full", {
      "bg-accent-solid": !row.hot && (row.value ?? 0) >= 0,
      "bg-text-muted": !row.hot && (row.value ?? 0) < 0,
      "bg-warning": !!row.hot,
    });
  const barWidth = (row: GroupRow) => ({
    width: `${(Math.abs(row.value ?? 0) / max) * 100}%`,
  });
  const footer = (
    <>
      {result.other !== 0 && (
        <li className="text-text-muted text-xs">
          {t("dashboards.other", "Others: {{value}}", {
            value: format(result.other),
          })}
        </li>
      )}
      {result.compare?.projected && (
        <li>
          <ProjectedNote result={result} />
        </li>
      )}
    </>
  );
  if (tv) {
    // TV: one line a row, the name, its bar and its figure side by side, so a card holds ten rows
    // and more; the rows that do not fit come a page at a time (useTvRowPages). The columns belong to
    // the list, not to each row (subgrid): every bar starts and spans the same, so its length is on one
    // scale whatever the width of its row's figure.
    return (
      <TvListFrame box={box} paging={paging} notes={notes}>
        <ul
          className={cn(
            "grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] gap-x-[0.75em] gap-y-[clamp(0.3rem,0.4vw,0.8rem)]",
            TV_ROW_TEXT,
          )}
        >
          {result.rows.map((row, i) => (
            <li
              key={row.key ?? "none"}
              className={cn(
                "col-span-3 grid grid-cols-subgrid items-center",
                off(i) && TV_ROW_OFF,
              )}
              data-tv-row
              data-tv-off={off(i) || undefined}
            >
              <RowName
                row={row}
                labelOf={labelOf}
                showKey={showKey}
                className={cn("text-text-primary", {
                  "text-warning font-medium": !!row.hot,
                })}
              />
              <div className="bg-bg-tertiary h-[0.6em] w-full rounded-full">
                <div
                  className={cn("h-full", barClass(row))}
                  style={barWidth(row)}
                  data-negative={(row.value ?? 0) < 0 || undefined}
                />
              </div>
              <span className="text-text-primary shrink-0 text-right font-semibold tabular-nums">
                {figureOf(row, format, t)}
                {result.compare && row.ratio !== undefined && (
                  <span className="text-text-muted ml-2 text-xs font-normal">
                    <RatioCell row={row} />
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      </TvListFrame>
    );
  }
  return (
    <ul className="flex flex-col gap-2">
      {result.rows.map((row) => (
        <li key={row.key ?? "none"} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <RowName
              row={row}
              labelOf={labelOf}
              showKey={showKey}
              className={cn("text-text-secondary", {
                "text-warning font-medium": !!row.hot,
              })}
            />
            <span className="text-text-primary shrink-0 tabular-nums">
              {figureOf(row, format, t)}
              {result.compare && row.ratio !== undefined && (
                <span className="text-text-muted ml-2 text-xs">
                  <RatioCell row={row} />
                </span>
              )}
            </span>
          </div>
          <div className="bg-bg-tertiary h-1.5 w-full rounded-full">
            <div
              className={cn("h-1.5", barClass(row))}
              style={barWidth(row)}
              data-negative={(row.value ?? 0) < 0 || undefined}
            />
          </div>
        </li>
      ))}
      {footer}
    </ul>
  );
}

function TableView({
  result,
  format,
  labelOf,
  showKey,
}: {
  result: Extract<PanelResult, { kind: "groups" }>;
  format: (v: number) => string;
  labelOf: (row: GroupRow) => string;
  showKey: boolean;
}) {
  const { t } = useTranslation();
  const tv = useTvMode();
  const avg = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
  const cellY = tv ? TV_CELL_Y : "py-1.5";
  // The period's order on a TV too: a hot row is marked where it stands, never moved up, since a
  // small group that doubled would otherwise sit above ten times its volume. The TV pages through
  // every row within the stop's time (useTvRowPages), so no row goes unseen.
  const ordered = result.rows;
  const { box, off, paging } = useTvRowPages(ordered.length, result);
  // A row of a panel grouped by an attribute opens the occurrence themes of its conversations, when a
  // monitor reads the panel's inboxes (docs/dashboards.md, "Themes of a row"); a TV has no dialog.
  const openRowHere = useOpenRowThemes();
  const openRow = !tv && result.rowThemes ? openRowHere : null;
  const open = (row: GroupRow) =>
    openRow && row.key !== null
      ? () => openRow({ value: row.key as string, name: labelOf(row) })
      : null;
  return (
    <TvListFrame
      box={box}
      paging={paging}
      notes={useTvListNotes(result, format)}
    >
      <table className={cn("w-full", tv ? TV_ROW_TEXT : "text-sm")}>
        <thead className={cn(tv && TV_HEAD_STICKY)}>
          <tr
            className={cn(
              "border-border text-text-muted border-b text-left",
              tv ? TV_HEAD_TEXT : "text-xs",
            )}
          >
            <th className={cn("pr-3 font-medium", cellY)}>
              {t("dashboards.column.group", "Group")}
            </th>
            <th
              className={cn(
                tv ? TV_HEAD_WRAP : "whitespace-nowrap",
                "pr-3 text-right font-medium",
                cellY,
              )}
            >
              {result.now
                ? t("dashboards.column.now", "Not resolved now")
                : t("dashboards.column.value", "In the period")}
            </th>
            {result.compare && (
              <>
                <th
                  className={cn(
                    "hidden pr-3 text-right font-medium sm:table-cell",
                    tv ? TV_HEAD_WRAP : "whitespace-nowrap",
                    cellY,
                  )}
                >
                  {t("dashboards.column.usual", "Usual per day")}
                </th>
                <th
                  className={cn(
                    tv ? TV_HEAD_WRAP : "whitespace-nowrap",
                    "text-right font-medium",
                    cellY,
                  )}
                >
                  {t("dashboards.column.ratio", "Vs. usual")}
                </th>
              </>
            )}
          </tr>
        </thead>
        <tbody>
          {ordered.map((row, i) => {
            const opens = open(row);
            return (
              <tr
                key={row.key ?? "none"}
                data-hot={row.hot ? "true" : undefined}
                data-tv-row={tv || undefined}
                data-tv-off={off(i) || undefined}
                data-row-opens={opens ? "true" : undefined}
                onClick={
                  opens
                    ? (e) => {
                        // The row's own link opens its page, not the dialog.
                        if ((e.target as HTMLElement).closest("a, button"))
                          return;
                        opens();
                      }
                    : undefined
                }
                className={cn(
                  "border-border border-b last:border-b-0",
                  off(i) && TV_ROW_OFF,
                  opens && "hover:bg-bg-tertiary cursor-pointer",
                  {
                    "bg-warning-soft": !!row.hot,
                  },
                )}
              >
                <td
                  // The name takes what the figures leave, and never less than a short name's width:
                  // in TV the headers wrap so the figures' columns are no wider than their figures.
                  className={cn(
                    "text-text-primary w-full max-w-0 min-w-[7em] pr-3",
                    cellY,
                  )}
                >
                  <div className="flex min-w-0 items-center gap-1">
                    {opens ? (
                      <>
                        <button
                          type="button"
                          onClick={opens}
                          className="min-w-0 text-left hover:underline focus-visible:underline"
                          aria-label={t(
                            "dashboards.rowThemes.open",
                            "{{name}}: see the occurrence themes of its conversations",
                            { name: labelOf(row) },
                          )}
                        >
                          <RowName
                            row={{ ...row, href: undefined }}
                            labelOf={labelOf}
                            showKey={showKey}
                          />
                        </button>
                        {row.href && (
                          <a
                            href={row.href}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="hover:text-accent shrink-0"
                            aria-label={t(
                              "dashboards.rowThemes.page",
                              "{{name}}: open its page",
                              { name: labelOf(row) },
                            )}
                          >
                            <ExternalLink
                              className="h-3 w-3"
                              aria-hidden="true"
                            />
                          </a>
                        )}
                      </>
                    ) : (
                      <RowName row={row} labelOf={labelOf} showKey={showKey} />
                    )}
                  </div>
                </td>
                <td
                  className={cn(
                    "text-text-primary pr-3 text-right whitespace-nowrap tabular-nums",
                    cellY,
                  )}
                >
                  {figureOf(row, format, t)}
                </td>
                {result.compare && (
                  <>
                    <td
                      className={cn(
                        "text-text-secondary hidden pr-3 text-right whitespace-nowrap tabular-nums sm:table-cell",
                        cellY,
                      )}
                    >
                      {avg.format(row.usualDaily ?? 0)}
                    </td>
                    <td className={cn("text-right whitespace-nowrap", cellY)}>
                      <RatioCell row={row} />
                    </td>
                  </>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      {!tv && result.other !== 0 && (
        <p className="text-text-muted mt-2 text-xs">
          {t("dashboards.other", "Others: {{value}}", {
            value: format(result.other),
          })}
        </p>
      )}
      {!tv && <ProjectedNote result={result} />}
    </TvListFrame>
  );
}

// TV: the size a list's rows are read at. Below the TV's figures, so ten rows fit a list's card on a
// 1080p screen, and never below the console's own size for the same rows.
const TV_ROW_TEXT = "text-[clamp(1rem,0.95vw,1.9rem)] leading-tight";
// TV: a row of another page. It keeps its place, so the columns and the rows' heights stay those the
// pages were measured with, and the list scrolls its page to the top under a header that stays.
const TV_ROW_OFF = "invisible";
const TV_HEAD_STICKY = "sticky top-0 z-10 bg-bg-secondary";
const TV_CELL_Y = "py-[0.12em]";
// A figure's header on one line, the room a row of the list needs: only a card too narrow for it (a
// third of a 1280px screen) lets it wrap, so the figures' columns stay as narrow as their figures and
// the names keep their room.
const TV_HEAD_WRAP = "whitespace-nowrap @max-[30rem]:whitespace-normal";
const TV_HEAD_TEXT =
  "text-[clamp(0.75rem,0.75vw,1.25rem)] uppercase tracking-wider";

// TV: a list's rows a page at a time, each page the rows that fit whole in its card, so none shows cut
// in half and none is hidden for good (docs/dashboards.md, "TV mode"). Every new answer, and every
// change of the band's size, measures again with every row in; that pass happens before the browser
// paints, so the cut never shows. The card is watched too: a notice in its header (offline, stale)
// takes room from the rows without the band changing size. The pages share the screen's stop time
// (TvPagingContext), so each one shows before the screen moves on. Off the TV every row is shown, as
// the console always did.
interface TvPageState {
  room: number;
  page: number;
  pages: number;
  from: number;
  to: number;
  total: number;
  seconds: number;
}

function useTvRowPages(total: number, answer: unknown) {
  const tv = useTvMode();
  const { seconds, startedAt } = useTvPaging();
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(0);
  const [fit, setFit] = useState<{
    answer: unknown;
    size: number;
    starts: number[];
    // How far the list scrolls for each page: its first row right under what sits above the rows.
    offsets: number[];
    // The box's height, the room left under the last row so the last page can scroll to the top.
    room: number;
  } | null>(null);
  const measured = fit !== null && fit.answer === answer && fit.size === size;
  // When this list first drew, the clock of a screen that does not say when its stop started.
  const [drawnAt] = useState(() => Date.now());
  const origin = startedAt ?? drawnAt;
  const [now, setNow] = useState(() => Date.now());
  // When its rows first came on screen in this stop: a list whose figures arrive late opens on its
  // first page and shares what is left of the stop.
  const [shown, setShown] = useState<{ origin: number; at: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    if (!tv) return;
    // NOTE: Rows already measured when a stop starts (a preloaded layer, a restarted stop) were on
    // screen from its start, and a later refresh does not move that.
    if (measured) {
      if (shown?.origin !== origin) setShown({ origin, at: origin });
      return;
    }
    const el = box.current;
    if (!el) return;
    el.scrollTop = 0;
    let starts = [0];
    let offsets = [0];
    if (el.scrollHeight > el.clientHeight + 0.5) {
      const top = el.getBoundingClientRect().top;
      const rects = [...el.querySelectorAll<HTMLElement>("[data-tv-row]")].map(
        (r) => r.getBoundingClientRect(),
      );
      const tops = rects.map((r) => r.top - top);
      starts = tvPages(
        tops,
        rects.map((r) => r.bottom - top),
        el.clientHeight,
      );
      offsets = starts.map((s) => (tops[s] ?? 0) - (tops[0] ?? 0));
    }
    setFit({ answer, size, starts, offsets, room: el.clientHeight });
    if (shown?.origin !== origin) setShown({ origin, at: Date.now() });
  });
  useEffect(() => {
    if (!tv) return;
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setSize((n) => n + 1));
    for (const target of [
      el,
      el.closest("[data-panel-id]"),
      el.closest("[data-tv-band]"),
    ]) {
      if (target) observer.observe(target);
    }
    return () => observer.disconnect();
  }, [tv]);
  const starts = tv && measured ? fit.starts.filter((s) => s < total) : [0];
  const pages = Math.max(1, starts.length);
  const since = Math.max(origin, shown?.origin === origin ? shown.at : origin);
  const firstMs = tvFirstTurnMs(since - origin, seconds);
  const { page } = tvPageClock(now - since, firstMs, seconds, pages);
  // NOTE: A new count of pages (a refresh, a resize) or a new stop reads the clock again before the
  // browser paints, so the page shown is the one the stop's time is on, not the one of the last turn.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each of these is a reason to read the clock again.
  useLayoutEffect(() => {
    if (tv) setNow(Date.now());
  }, [tv, since, seconds, pages]);
  // NOTE: The next page at its own time, read off the clock rather than counted, so a refresh or a
  // slow render never shifts the pages out of the stop's time.
  useEffect(() => {
    const wait = tvPageClock(now - since, firstMs, seconds, pages).next;
    if (!tv || wait === null) return;
    // A timer may fire a millisecond early: the clock it sets is never before the page it was for.
    const at = now + wait;
    const handle = setTimeout(
      () => setNow(Math.max(Date.now(), at)),
      Math.max(0, at - Date.now()),
    );
    return () => clearTimeout(handle);
  }, [tv, since, firstMs, seconds, pages, now]);
  const start = tv && measured ? (starts[page] ?? 0) : 0;
  const end = tv && measured ? (starts[page + 1] ?? total) : total;
  const offset = tv && measured ? (fit.offsets[page] ?? 0) : 0;
  // NOTE: Every row stays laid out and the page is where the list is scrolled to, so the pages keep
  // the geometry they were measured with.
  useLayoutEffect(() => {
    const el = box.current;
    if (tv && el && el.scrollTop !== offset) el.scrollTop = offset;
  });
  const off = (i: number) => i < start || i >= end;
  if (!tv || !measured) return { box, off, paging: null as TvPageState | null };
  return {
    box,
    off,
    paging:
      pages > 1
        ? ({
            room: fit.room,
            page: page + 1,
            pages,
            from: start + 1,
            to: end,
            total,
            seconds,
          } satisfies TvPageState)
        : null,
  };
}

// TV: a list's rows in the room its card leaves them, with which page of them it is under them.
// Off the TV, the console's frame: a table that scrolls sideways on a narrow screen.
function TvListFrame({
  box,
  paging,
  notes = [],
  children,
}: {
  box: RefObject<HTMLDivElement | null>;
  paging: TvPageState | null;
  // TV: what the console writes under a list (its others, a projected ratio), in the page's line.
  notes?: string[];
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const tv = useTvMode();
  const { seconds } = useTvPaging();
  if (!tv) return <div className="overflow-x-auto">{children}</div>;
  const line = [
    ...(paging
      ? [
          t("dashboards.tv.rowsPage", "{{from}}-{{to}} of {{total}}", {
            from: paging.from,
            to: paging.to,
            total: paging.total,
          }),
        ]
      : []),
    ...notes,
  ];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={box} className="min-h-0 flex-1 overflow-hidden">
        {children}
        {/* Room under the last row, so a short last page still scrolls its first row to the top. Only
          once the pages are measured: the rows are measured without it. */}
        {paging && (
          <div
            aria-hidden="true"
            data-tv-room
            style={{ height: paging.room }}
          />
        )}
      </div>
      {/* Always there and always one line tall, empty when there is nothing to say: the rows are
        measured with this line in, so the page that appears in it never pushes the last row out.
        Its height is its line's (leading-tight) with the padding outside it, written out rather than
        left to the text. */}
      <p
        className="text-text-muted box-content h-[1.25em] shrink-0 truncate pt-[0.4em] text-[clamp(0.8rem,0.8vw,1.4rem)] leading-tight"
        data-tv-page={paging?.page}
        data-tv-pages={paging?.pages}
        data-tv-cycle={seconds}
        data-tv-list-notes
      >
        {line.join(" · ")}
      </p>
    </div>
  );
}

// TV: a list's others and its projected ratio, short enough to share the line under its rows.
function useTvListNotes(
  result: Extract<PanelResult, { kind: "groups" }>,
  format: (v: number) => string,
): string[] {
  const { t } = useTranslation();
  return [
    ...(result.other !== 0
      ? [
          t("dashboards.other", "Others: {{value}}", {
            value: format(result.other),
          }),
        ]
      : []),
    ...(result.compare?.projected
      ? [t("dashboards.tv.projected", "Ratios at the pace so far")]
      : []),
  ];
}

// A flag kind as a theme row says it.

// The occurrence monitor's open themes, each read from the window that flags it (docs/dashboards.md):
// the window's count beside what the same span usually holds, which is the comparison the flag is
// decided on; the reference only when the window is concentrated on it ("<reference> · M of N"), and
// otherwise that it is spread; the theme's whole count and first conversation as secondary text; why it
// is flagged; and the window's latest conversations in Chatwoot. A click opens the window's
// conversations, so the count on the row is the count the dialog opens on.
function ThemesView({
  rows,
  referenceField,
  windowMinutes,
}: {
  rows: ThemeRow[];
  referenceField: { key: string; name: string } | null;
  windowMinutes: number | null;
}) {
  const { t, i18n } = useTranslation();
  const tv = useTvMode();
  const day = (iso: string | null) =>
    iso
      ? new Date(iso).toLocaleDateString(i18n.language, {
          day: "2-digit",
          month: "2-digit",
        })
      : "";
  const flagLabel = useFlagLabel();
  // A row opens the theme's conversations in a dialog, in a panel card; a TV has no one to click it.
  const openThemeHere = useOpenThemeConversations();
  const openTheme = tv ? null : openThemeHere;
  const cell = "py-1.5 pr-3 align-top";
  // A TV card can be a third of a 1366px screen and `TvListFrame` clips what overflows, so there the
  // rows read at the lists' size and the headers and badges wrap as a narrow card needs.
  const nowrap = tv ? TV_HEAD_WRAP : "whitespace-nowrap";
  const minutes = windowMinutes ?? rows[0]?.window.minutes ?? null;
  // A critical theme stands out only once flagged (docs/dashboards.md, "Critical themes"): the mark is
  // there before, and the highlight waits for the numbers to show something is happening.
  const alarm = (r: ThemeRow) => r.critical && r.flags.length > 0;
  const total = (r: ThemeRow) =>
    t("dashboards.themes.total", "{{n}} since {{first}}", {
      n: r.conversations,
      first: day(r.firstSeenAt),
    });
  const reference = (r: ThemeRow) => {
    const w = r.window;
    if (w.concentrated && w.top)
      return (
        <span data-theme-reference="concentrated" className="text-text-primary">
          {t("dashboards.themes.concentrated", "{{name}} · {{m}} of {{n}}", {
            name: w.top.name,
            m: w.top.conversations,
            n: w.conversations,
          })}
        </span>
      );
    if (w.conversations === 0)
      return (
        <span data-theme-reference="empty" className="text-text-muted">
          {t("dashboards.themes.windowEmpty", "None in the window")}
        </span>
      );
    if (w.references === 0)
      return (
        <span data-theme-reference="none" className="text-text-muted">
          {t("dashboards.themes.noReference", "No reference in the window")}
        </span>
      );
    return (
      <span data-theme-reference="spread" className="flex flex-col gap-0.5">
        <span className="text-text-secondary">
          {t("dashboards.themes.spread", "Spread across {{count}} references", {
            count: w.references,
          })}
        </span>
        {w.top && (
          <span
            data-theme-top
            className={cn("text-text-muted", tv ? "text-[0.8em]" : "text-xs")}
          >
            {t("dashboards.themes.topHint", "most cited: {{name}} ({{m}})", {
              name: w.top.name,
              m: w.top.conversations,
            })}
          </span>
        )}
      </span>
    );
  };
  // TV: the themes that fit the card, and the count of the rest under them, as every list does. The live
  // mode says so above the table, as the past one does; a TV keeps the room for rows and names its period.
  const { box, off, paging } = useTvRowPages(rows.length, rows);
  return (
    <TvListFrame box={box} paging={paging}>
      {!tv && (
        <p className="text-text-muted text-xs" data-themes-mode="live">
          {t(
            "dashboards.themesLive.mode",
            "Open themes as they are now. Yesterday and the last 7 or 30 days list the themes flagged in that period.",
          )}
        </p>
      )}
      <table className={cn("w-full", tv ? TV_ROW_TEXT : "text-sm")}>
        <thead className={cn(tv && TV_HEAD_STICKY)}>
          <tr
            className={cn(
              "border-border text-text-muted border-b text-left",
              tv ? TV_HEAD_TEXT : "text-xs",
            )}
          >
            <th className={cn(cell, "font-medium")}>
              {t("dashboards.column.theme", "Theme")}
            </th>
            <th className={cn(cell, nowrap, "text-right font-medium")}>
              {minutes === null
                ? t("dashboards.column.window", "Window")
                : windowTitle(t, minutes)}
            </th>
            {/* Below sm the reference goes under the theme: four columns do not fit a phone. */}
            {referenceField && (
              <th
                className={cn(
                  cell,
                  "font-medium",
                  !tv && "hidden sm:table-cell",
                )}
              >
                {referenceField.name}
              </th>
            )}
            <th className={cn(cell, "font-medium")}>
              {t("dashboards.column.flags", "Why")}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr
              key={r.id}
              onClick={
                openTheme
                  ? (e) => {
                      // The row's own links open the conversation, not the dialog.
                      if ((e.target as HTMLElement).closest("a, button"))
                        return;
                      openTheme(r);
                    }
                  : undefined
              }
              data-tv-row
              data-tv-off={off(i) || undefined}
              data-flagged={r.flags.length > 0 ? "true" : undefined}
              data-critical={alarm(r) ? "true" : undefined}
              data-held={r.heldSince ? "true" : undefined}
              className={cn(
                "border-border border-b last:border-b-0",
                off(i) && TV_ROW_OFF,
                openTheme && "hover:bg-bg-tertiary cursor-pointer",
                {
                  // A held theme keeps its place, drawn muted: cooling down, not out of the usual now.
                  "bg-warning-soft":
                    r.flags.length > 0 && !r.heldSince && !alarm(r),
                  // A critical flagged theme has its own color, apart from the other flagged ones.
                  "bg-error-soft": alarm(r) && !r.heldSince,
                  "opacity-60": !!r.heldSince,
                },
              )}
            >
              <td className={cn(cell, "text-text-primary")}>
                <div className="flex flex-col gap-0.5">
                  {openTheme ? (
                    <button
                      type="button"
                      onClick={() => openTheme(r)}
                      className={cn(
                        "text-left hover:underline focus-visible:underline",
                        // Its title bold too, so it reads apart without the color.
                        alarm(r) && "font-semibold",
                      )}
                      aria-label={t(
                        "dashboards.themeList.openTheme",
                        "{{title}}: see its conversations",
                        { title: r.title },
                      )}
                    >
                      {r.title}
                    </button>
                  ) : (
                    <span className={cn(alarm(r) && "font-semibold")}>
                      {r.title}
                    </span>
                  )}
                  {referenceField && !tv && (
                    <span
                      data-theme-reference-narrow
                      className="text-xs sm:hidden"
                    >
                      {reference(r)}
                    </span>
                  )}
                  <span
                    className={cn(
                      "text-text-muted flex flex-wrap items-center gap-2",
                      tv ? "text-[0.8em]" : "text-xs",
                    )}
                  >
                    <span data-theme-total>{total(r)}</span>
                    {r.links.map((l) => (
                      <a
                        key={l.url}
                        href={l.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-accent inline-flex items-center gap-0.5 hover:underline"
                      >
                        {`#${l.chatwootConversationId}`}
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </a>
                    ))}
                  </span>
                </div>
              </td>
              <td className={cn(cell, "text-right whitespace-nowrap")}>
                <div className="flex flex-col items-end gap-0.5">
                  <span
                    data-theme-window
                    className={cn(
                      "text-text-primary font-semibold tabular-nums",
                      tv ? "text-[1.25em]" : "text-base",
                    )}
                  >
                    {r.window.conversations}
                  </span>
                  <span
                    data-theme-usual
                    className={cn(
                      "text-text-muted tabular-nums",
                      tv ? "text-[0.8em]" : "text-xs",
                    )}
                  >
                    {r.window.usual === null
                      ? t("dashboards.themes.noUsual", "no history yet")
                      : t("dashboards.themes.usual", "usual {{n}}", {
                          n: usualNumber(r.window.usual, i18n.language),
                        })}
                  </span>
                </div>
              </td>
              {referenceField && (
                <td className={cn(cell, !tv && "hidden text-sm sm:table-cell")}>
                  {reference(r)}
                </td>
              )}
              <td className={cell}>
                <span className="flex flex-wrap gap-1">
                  {alarm(r) && (
                    // Solid, not a tint, so the word reads apart from its own tinted row.
                    <span
                      data-critical-badge
                      className={cn(
                        "inline-flex items-center rounded-sm px-1.5 py-0.5 text-xs leading-none font-semibold",
                        r.heldSince
                          ? "bg-bg-hover text-text-secondary"
                          : "bg-error text-bg-primary",
                        tv && "leading-tight",
                      )}
                    >
                      {t("dashboards.themes.critical", "Critical")}
                    </span>
                  )}
                  {r.flags.map((f) => (
                    <Badge
                      key={f}
                      variant={r.heldSince ? "secondary" : "warning"}
                      className={tv ? "leading-tight" : undefined}
                    >
                      {flagLabel(f)}
                    </Badge>
                  ))}
                </span>
                {r.heldSince && (
                  <span
                    data-held-since
                    className={cn(
                      "text-text-muted mt-0.5 block",
                      tv ? "text-[0.8em]" : "text-xs",
                    )}
                  >
                    {heldPhrase(t, i18n.language, r.flags, r.heldSince)}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TvListFrame>
  );
}

// The themes flagged during the period (docs/occurrences.md, "Flag history"): the title each had then,
// its reference and first conversations, how many conversations it held, from when to when (or still
// flagged), its peak and why it was flagged. `past`: a themes panel read over a past period
// (docs/dashboards.md, "Themes over a past period"), which says so above the rows, says in words when
// nothing was flagged, and opens each row's conversations on that episode's span.
function EpisodesView({
  rows,
  past = false,
}: {
  rows: EpisodeRow[];
  past?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const tv = useTvMode();
  const flagLabel = useFlagLabel();
  const openThemeHere = useOpenThemeConversations();
  const openTheme = past && !tv ? openThemeHere : null;
  const open = (r: EpisodeRow) =>
    openTheme?.({
      id: r.themeId,
      title: r.title,
      episode: { id: r.id, startedAt: r.startedAt, endedAt: r.endedAt },
    });
  const when = (iso: string) =>
    new Date(iso).toLocaleString(i18n.language, {
      dateStyle: "short",
      timeStyle: "short",
    });
  const span = (r: EpisodeRow) =>
    r.endedAt
      ? t("occurrences.episodeSpan", "{{from}} to {{to}}", {
          from: when(r.startedAt),
          to: when(r.endedAt),
        })
      : t("occurrences.episodeOpen", "{{from}}, still flagged", {
          from: when(r.startedAt),
        });
  const cell = "py-1.5 pr-3";
  const nowrap = tv ? TV_HEAD_WRAP : "whitespace-nowrap";
  const { box, off, paging } = useTvRowPages(rows.length, rows);
  const mode = past && (
    <p className="text-text-muted text-xs" data-themes-mode="past">
      {t(
        "dashboards.themesPast.mode",
        "Themes flagged during the selected period. Today and the last 24 hours show the themes as they are now.",
      )}
    </p>
  );
  // Inside the frame like the table, so a TV keeps measuring it when a refresh brings rows.
  if (past && rows.length === 0)
    return (
      <TvListFrame box={box} paging={paging}>
        {mode}
        <p className="text-text-secondary py-2 text-sm" data-themes-past-empty>
          {t(
            "dashboards.themesPast.empty",
            "No theme was flagged during this period.",
          )}
        </p>
      </TvListFrame>
    );
  return (
    <TvListFrame box={box} paging={paging}>
      {mode}
      <table className={cn("w-full", tv ? TV_ROW_TEXT : "text-sm")}>
        <thead className={cn(tv && TV_HEAD_STICKY)}>
          <tr
            className={cn(
              "border-border text-text-muted border-b text-left",
              tv ? TV_HEAD_TEXT : "text-xs",
            )}
          >
            <th className={cn(cell, "font-medium")}>
              {t("dashboards.column.theme", "Theme")}
            </th>
            <th className={cn(cell, nowrap, "text-right font-medium")}>
              {t("dashboards.column.conversations", "Conversations")}
            </th>
            <th className={cn(cell, nowrap, "text-right font-medium")}>
              {t("dashboards.column.peak", "Peak")}
            </th>
            <th className={cn(cell, "font-medium")}>
              {t("dashboards.column.flagged", "Flagged")}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr
              key={r.id}
              data-tv-row
              data-tv-off={off(i) || undefined}
              data-open={r.endedAt === null ? "true" : undefined}
              onClick={
                openTheme
                  ? (e) => {
                      // The row's own links open the conversation, not the dialog.
                      if ((e.target as HTMLElement).closest("a, button"))
                        return;
                      open(r);
                    }
                  : undefined
              }
              className={cn(
                "border-border border-b last:border-b-0",
                off(i) && TV_ROW_OFF,
                r.endedAt === null && "bg-warning-soft",
                openTheme && "hover:bg-bg-tertiary cursor-pointer",
              )}
            >
              <td className={cn(cell, "text-text-primary")}>
                <div className="flex flex-col gap-0.5">
                  {openTheme ? (
                    <button
                      type="button"
                      onClick={() => open(r)}
                      className="text-left hover:underline focus-visible:underline"
                      aria-label={t(
                        "dashboards.themeList.openTheme",
                        "{{title}}: see its conversations",
                        { title: r.title },
                      )}
                    >
                      {r.title}
                    </button>
                  ) : (
                    <span>{r.title}</span>
                  )}
                  <span className="text-text-muted flex flex-wrap items-center gap-2 text-xs">
                    {r.reference && <span>{r.reference}</span>}
                    {r.links.map((l) => (
                      <a
                        key={l.url}
                        href={l.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-accent inline-flex items-center gap-0.5 hover:underline"
                      >
                        {`#${l.chatwootConversationId}`}
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </a>
                    ))}
                  </span>
                </div>
              </td>
              <td
                className={cn(
                  cell,
                  "text-text-primary text-right whitespace-nowrap tabular-nums",
                )}
              >
                {r.conversations}
              </td>
              <td
                className={cn(
                  cell,
                  "text-text-secondary text-right whitespace-nowrap tabular-nums",
                )}
              >
                {r.peak}
              </td>
              <td className={cell}>
                <span className="flex flex-wrap gap-1">
                  {r.kinds.map((f) => (
                    <Badge
                      key={f}
                      variant={r.endedAt === null ? "warning" : "secondary"}
                      className={tv ? "leading-tight" : undefined}
                    >
                      {flagLabel(f)}
                    </Badge>
                  ))}
                </span>
                <span
                  data-episode-span
                  className="text-text-muted mt-0.5 block text-xs"
                >
                  {span(r)}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TvListFrame>
  );
}

export function isEmptyResult(
  result: PanelResult,
  query?: PanelQuery | null,
): boolean {
  // A mapping that read nothing says what it could not read, which is not an empty answer.
  if ((result.problems ?? []).length > 0) return false;
  // An HTTP source's figures are what it answered: a zero there is a figure, and only no points or no
  // rows at all is nothing.
  if (query?.source === "http") {
    if (result.kind === "series") return result.points.length === 0;
    if (result.kind === "groups") return result.rows.length === 0;
    return false;
  }
  // NOTE: calls with no price are records: the panel shows "No price" and how many, not "nothing".
  if ((result.unpriced ?? 0) > 0) return false;
  switch (result.kind) {
    case "value":
      // Nothing in the period nor in the one before is a query that matches nothing (a removed inbox,
      // a value no conversation has), which a bare "0" would not say. A cost of free calls is a zero
      // with calls behind it.
      // What is not resolved now is a count of this instant, and zero there is a figure.
      // Cost per conversation with no conversation in either period has no figure at all.
      if (result.value === null) {
        return (
          result.previous === null &&
          !result.priced &&
          !result.previousPriced &&
          !result.previousUnpriced
        );
      }
      return (
        result.value === 0 &&
        result.previous === 0 &&
        !result.priced &&
        !result.previousPriced &&
        !result.previousUnpriced
      );
    case "series":
      // NOTE: a cost bucket of free-model calls is zero with calls behind it, which is a figure.
      return result.points.every(
        (p) => (p.value ?? 0) === 0 && !p.priced && !p.unpriced,
      );
    case "groups":
    case "themes":
      return result.rows.length === 0;
    case "episodes":
      // A past themes read says in words that nothing was flagged, under its mode line.
      return result.rows.length === 0 && result.past !== true;
  }
}

// What a chart's tooltip calls the figure it plots: the measure, never the data key.
function useSeriesName(query: PanelQuery | null): string {
  const { t } = useTranslation();
  if (query?.source === "usage") {
    switch (query.measure) {
      case "cost":
        return t("dashboards.series.cost", "Cost");
      case "cost_per_conversation":
        return t(
          "dashboards.series.costPerConversation",
          "Cost per conversation",
        );
      case "calls":
        return t("dashboards.series.calls", "Model calls");
      case "tokens":
        return t("dashboards.series.tokens", "Tokens");
    }
  }
  if (query?.source === "conversations") {
    return t("dashboards.series.conversations", "Conversations");
  }
  return t("dashboards.series.value", "Figure");
}

export function PanelView({
  result,
  visualization,
  query,
}: {
  result: PanelResult;
  visualization: PanelVisualization;
  query: PanelQuery | null;
}) {
  const format = useFormatValue(valueFormatOf(query));
  const labelOf = useGroupLabel(query);
  const showKey = showsKey(query);
  const tv = useTvMode();
  const seriesName = useSeriesName(query);
  return (
    <div className={cn("flex flex-col gap-2", tv && "min-h-0 flex-1")}>
      {result.kind === "value" ? (
        <NumberView
          result={result}
          format={format}
          http={query?.source === "http"}
        />
      ) : result.kind === "series" ? (
        visualization === "table" ? (
          <SeriesTableView result={result} format={format} />
        ) : (
          <Suspense fallback={<Skeleton className="h-48 w-full" />}>
            <SeriesChart result={result} format={format} name={seriesName} />
          </Suspense>
        )
      ) : result.kind === "themes" ? (
        <ThemesView
          rows={result.rows}
          referenceField={result.referenceField ?? null}
          windowMinutes={result.windowMinutes ?? null}
        />
      ) : result.kind === "episodes" ? (
        <EpisodesView rows={result.rows} past={result.past === true} />
      ) : visualization === "bars" ? (
        <BarsView
          result={result}
          format={format}
          labelOf={labelOf}
          showKey={showKey}
        />
      ) : (
        <TableView
          result={result}
          format={format}
          labelOf={labelOf}
          showKey={showKey}
        />
      )}
      <UnpricedNote count={result.unpriced ?? 0} />
      <ProblemsNote problems={result.problems ?? []} />
    </div>
  );
}

// What an HTTP source's mapping could not read, by path: those items are left out, never drawn as 0.
function ProblemsNote({ problems }: { problems: MappingProblem[] }) {
  const { t } = useTranslation();
  if (problems.length === 0) return null;
  return (
    <div
      className="text-text-muted flex items-start gap-1.5 text-xs"
      data-mapping-problems
    >
      <TriangleAlert
        className="text-warning mt-0.5 h-3.5 w-3.5 shrink-0"
        aria-hidden="true"
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <span>
          {t(
            "dashboards.http.problems",
            "Some of the source's answer could not be read:",
          )}
        </span>
        <ul className="flex flex-col gap-0.5">
          {problems.map((p) => (
            <li
              key={`${p.path}:${p.issue}`}
              className="font-mono break-all"
              data-mapping-problem={p.issue}
            >
              <ProblemText problem={p} />
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

// One problem in the viewer's language; the path stays as written, since it is the source's own.
function ProblemText({ problem }: { problem: MappingProblem }) {
  const { t } = useTranslation();
  const path = problem.path;
  const count = problem.rows ?? 0;
  switch (problem.issue) {
    case "missing":
      return t(
        "dashboards.http.issue.missing",
        "{{path}}: nothing at this path",
        { path },
      );
    case "notArray":
      return t("dashboards.http.issue.notArray", "{{path}}: not a list", {
        path,
      });
    case "notNumber":
      return problem.rows === undefined
        ? t("dashboards.http.issue.notNumber", "{{path}}: not a number", {
            path,
          })
        : t(
            "dashboards.http.issue.notNumberIn",
            "{{path}}: not a number in {{count}} rows",
            { path, count },
          );
    case "notInstant":
      return t(
        "dashboards.http.issue.notInstantIn",
        "{{path}}: not an instant with its offset in {{count}} rows",
        { path, count },
      );
    case "notName":
      return t(
        "dashboards.http.issue.notNameIn",
        "{{path}}: not a name in {{count}} rows",
        { path, count },
      );
    case "notLink":
      return t(
        "dashboards.http.issue.notLinkIn",
        "{{path}}: not an https link in {{count}} rows",
        { path, count },
      );
  }
}

// The figures above leave these calls out: their models have no price, so their cost is unknown.
function UnpricedNote({ count }: { count: number }) {
  const { t } = useTranslation();
  if (count === 0) return null;
  return (
    <p className="text-text-muted flex items-center gap-1.5 text-xs">
      <TriangleAlert
        className="text-warning h-3.5 w-3.5 shrink-0"
        aria-hidden="true"
      />
      {t(
        "dashboards.unpriced",
        "{{count}} calls in the period have no price; their cost is not in these figures.",
        { count },
      )}
    </p>
  );
}
