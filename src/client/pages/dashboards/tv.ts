import { createContext, useContext } from "react";

// TV mode (docs/dashboards.md, "TV mode"): the panels draw their figures and rows larger, for a screen
// read across a room. Provided by TvDashboard; everywhere else the panels keep the console's sizes.
export const TvModeContext = createContext(false);

export function useTvMode(): boolean {
  return useContext(TvModeContext);
}

// Whether the screen as a whole stopped getting figures: then the header says so once, and a card does
// not repeat it under its title, where it would take the room its figure sizes itself to.
export const TvOfflineContext = createContext(false);

export function useTvOffline(): boolean {
  return useContext(TvOfflineContext);
}

// How a TV list pages through rows that do not fit its card: the pages share the stop's `seconds`,
// counted from `startedAt` (when the stop came on screen). Provided by TvDashboard; without it, a list
// counts from when it first drew.
export interface TvPaging {
  seconds: number;
  startedAt: number | null;
}

export const TvPagingContext = createContext<TvPaging>({
  seconds: 30,
  startedAt: null,
});

export function useTvPaging(): TvPaging {
  return useContext(TvPagingContext);
}

// What a TV number compares with, said once in the header instead of on every card (docs/dashboards.md,
// "TV mode"). Each number reports its comparison's words; the header names the one most numbers of the
// layer share, and a card says its own only when it differs. Provided per card by TvDashboard's grid.
export interface TvComparison {
  header: string | null;
  report: (label: string | null) => void;
}

export const TvComparisonContext = createContext<TvComparison | null>(null);

export function useTvComparison(): TvComparison | null {
  return useContext(TvComparisonContext);
}

// The comparison the header names: the one most numbers report, the earliest panel's on a tie.
export function headerComparison(
  labels: ReadonlyArray<string | null>,
): string | null {
  const counts = new Map<string, { n: number; first: number }>();
  labels.forEach((label, i) => {
    if (label === null) return;
    const c = counts.get(label);
    if (c) c.n += 1;
    else counts.set(label, { n: 1, first: i });
  });
  let best: string | null = null;
  let top = { n: 0, first: Number.POSITIVE_INFINITY };
  for (const [label, c] of counts)
    if (c.n > top.n || (c.n === top.n && c.first < top.first)) {
      best = label;
      top = c;
    }
  return best;
}
