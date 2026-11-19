import { useTranslation } from "react-i18next";
import type { DashboardRange } from "@/modules/dashboards/query-schema";

// The period a dashboard view reads, cut in the viewer's own day (docs/ui.md, "A day is defined by
// the viewer's browser timezone"). "24h" is a rolling window ending now; "today" starts at the local
// midnight; "yesterday" is the whole local day before, ending at midnight; "7d" and "30d" start at the
// local midnight of the first day and end now.

export const RANGE_OPTIONS: DashboardRange[] = [
  "24h",
  "today",
  "yesterday",
  "7d",
  "30d",
];

export interface PeriodWindow {
  since: string;
  until: string;
  tz: string;
  // The last 24 hours keep their length, so the server compares them with the 24 hours before even
  // when they start on a day boundary.
  rolling?: "true";
}

export function browserTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

// The first instant of the local day `daysBack` days before `d`, built from that day's own date. Shifting
// today's start by whole days would carry today's hour along: where clocks jump at midnight today starts
// at 01:00, and the day before would then start at 01:00 too, losing its first hour.
function localDayStart(d: Date, daysBack = 0): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysBack);
}

export function periodWindow(
  range: DashboardRange,
  now: Date = new Date(),
): PeriodWindow {
  let until = now;
  let since: Date;
  switch (range) {
    case "24h":
      since = new Date(now.getTime() - 24 * 3_600_000);
      break;
    case "today":
      since = localDayStart(now);
      break;
    case "yesterday":
      // The whole of the day before, closed: the one period on the selector that is not running.
      until = localDayStart(now);
      since = localDayStart(now, 1);
      break;
    case "7d":
      since = localDayStart(now, 6);
      break;
    case "30d":
      since = localDayStart(now, 29);
      break;
  }
  // Right at midnight "today" is empty; a one-second window keeps the API's since < until.
  const end =
    until.getTime() > since.getTime()
      ? until
      : new Date(since.getTime() + 1000);
  return {
    since: since.toISOString(),
    until: end.toISOString(),
    tz: browserTimeZone(),
    ...(range === "24h" ? { rolling: "true" as const } : {}),
  };
}

export function useRangeLabels(): Record<DashboardRange, string> {
  const { t } = useTranslation();
  return {
    "24h": t("dashboards.range.24h", "Last 24 hours"),
    today: t("dashboards.range.today", "Today"),
    yesterday: t("dashboards.range.yesterday", "Yesterday"),
    "7d": t("dashboards.range.7d", "Last 7 days"),
    "30d": t("dashboards.range.30d", "Last 30 days"),
  };
}
