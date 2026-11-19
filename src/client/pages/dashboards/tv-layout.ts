import type { PanelVisualization } from "@/modules/dashboards/query-schema";

// How a TV lays a dashboard out (docs/dashboards.md, "TV mode"). A screen across a room needs lists
// tall and numbers short, which the console's grid cannot give: there every panel of a row takes the
// same height, so a table gets a number card's and shows two or three rows. The TV composes the
// dashboard in three bands instead, each keeping the panels' order: the numbers in a short band on
// top, the lists (tables and bars) side by side in the band that takes the rest of the height, and the
// time series in a band of their own at the bottom. The admin's widths keep the console's layout.
// The lists band balances its rows (four lists are two rows of two, never three and one), and a list
// whose rows do not fit its card pages through them within the screen's time.

export type TvBandKind = "numbers" | "lists" | "series";

export interface TvBand<P> {
  kind: TvBandKind;
  panels: P[];
  // The band's grid tracks; the band wraps into more rows past them.
  columns: number;
  rows: number;
  // How many tracks each panel takes, in the panels' order: one, except in a lists band whose rows
  // hold different counts, where a shorter row's cards share its whole width.
  spans: number[];
  // The band that takes the height the others leave: the lists when there are any.
  grows: boolean;
}

// The most panels a row of each band holds on a TV: six numbers read at a glance, three lists keep a
// row's text whole, two charts keep their curves wide.
const MAX_COLUMNS: Record<TvBandKind, number> = {
  numbers: 6,
  lists: 3,
  series: 2,
};

export function tvBandOf(visualization: PanelVisualization): TvBandKind {
  switch (visualization) {
    case "number":
      return "numbers";
    case "timeseries":
      return "series";
    case "table":
    case "bars":
      return "lists";
  }
}

export function tvComposition<P extends { visualization: PanelVisualization }>(
  panels: P[],
): TvBand<P>[] {
  const order: TvBandKind[] = ["numbers", "lists", "series"];
  const present = order
    .map((kind) => ({
      kind,
      panels: panels.filter((p) => tvBandOf(p.visualization) === kind),
    }))
    .filter((b) => b.panels.length > 0);
  // The lists grow when there are any; otherwise the series, otherwise the numbers fill the screen.
  const grower = (["lists", "series", "numbers"] as const).find((k) =>
    present.some((b) => b.kind === k),
  );
  return present.map(({ kind, panels: ps }) => {
    const grows = kind === grower;
    if (kind !== "lists") {
      const columns = Math.min(ps.length, MAX_COLUMNS[kind]);
      return {
        kind,
        panels: ps,
        columns,
        rows: Math.ceil(ps.length / columns),
        spans: ps.map(() => 1),
        grows,
      };
    }
    // As few rows as the row's limit allows, the lists dealt over them as evenly as they go: the first
    // rows take one more when they do not divide.
    const rows = Math.ceil(ps.length / MAX_COLUMNS.lists);
    const base = Math.floor(ps.length / rows);
    const extra = ps.length % rows;
    const perRow = Array.from({ length: rows }, (_, i) =>
      i < extra ? base + 1 : base,
    );
    const columns = perRow.reduce(lcm, 1);
    return {
      kind,
      panels: ps,
      columns,
      rows,
      spans: perRow.flatMap((count) =>
        Array.from({ length: count }, () => columns / count),
      ),
      grows,
    };
  });
}

// A size that follows the screen between two bounds, as CSS `clamp(min, fluid, max)`: the bounds in
// rem, the fluid part in hundredths of the viewport's height or width.
export interface TvSize {
  min: number;
  fluid: number;
  max: number;
}

// The height a TV row keeps: a number read at a glance, a list a room can read, a chart whose plot
// stays above 200px on a 1080p screen. Past what fits, the screen pages through rows of cards rather
// than squeezing them.
export const TV_ROW: Record<TvBandKind, TvSize> = {
  numbers: { min: 8, fluid: 12, max: 17 },
  lists: { min: 14, fluid: 30, max: 32 },
  series: { min: 15, fluid: 27, max: 34 },
};

// How narrow a number card gets before the numbers band puts fewer in a row.
export const TV_NUMBER_MIN_WIDTH: TvSize = { min: 12, fluid: 14, max: 24 };

// How many numbers a row of their band holds on a screen `width` pixels wide, as its CSS grid lays
// them (as many as keep their least width, never more than six).
export function tvNumberColumns(
  width: number,
  gap: number,
  rem: number,
): number {
  const least = tvSizePx(TV_NUMBER_MIN_WIDTH, width, rem);
  return Math.max(
    1,
    Math.min(MAX_COLUMNS.numbers, Math.floor((width + gap) / (least + gap))),
  );
}

// The gap between bands, rows and cards.
export const TV_GAP: TvSize = { min: 0.75, fluid: 1, max: 2 };

export function tvSizeCss(size: TvSize, unit: "dvh" | "vw"): string {
  return `clamp(${size.min}rem,${size.fluid}${unit},${size.max}rem)`;
}

// The same size in pixels, for a viewport `side` pixels along the fluid part's axis.
export function tvSizePx(size: TvSize, side: number, rem: number): number {
  return Math.min(
    size.max * rem,
    Math.max(size.min * rem, (size.fluid / 100) * side),
  );
}

// The row of its band each panel of a band sits in, in the panels' order.
export function tvRowsOf<P>(band: TvBand<P>): number[] {
  let row = 0;
  let used = 0;
  return band.spans.map((span) => {
    if (used + span > band.columns) {
      row++;
      used = 0;
    }
    used += span;
    return row;
  });
}

// The rows of cards below the numbers (the lists' rows, then the series'), split into pages that each
// fit `room`, as the index of each page's first row: a row needs at least `heights[i]`, and a gap
// sits between two rows. A row taller than the room gets a page of its own, where it shrinks to the
// room rather than ending below the screen. With no room measured (a phone's screen that scrolls, a
// test), every row is on one page.
export function tvRowPages(
  heights: number[],
  gap: number,
  room: number,
): number[] {
  const starts = [0];
  if (room <= 0) return starts;
  let used = heights[0] ?? 0;
  for (let i = 1; i < heights.length; i++) {
    const next = used + gap + (heights[i] ?? 0);
    if (next > room + 0.5) {
      starts.push(i);
      used = heights[i] ?? 0;
    } else used = next;
  }
  return starts;
}

// How the screen's rows page: `numbers` and `below` are the least heights of the numbers' rows and of
// the rows of cards under them, `room` the screen's height under its header. The numbers stay on
// every page while they leave room for a row under them, and the rows under them page in what they
// leave; when the numbers do not, they page with the rest as rows like any other. `starts` indexes
// every row, the numbers' first.
export function tvScreenPages(
  numbers: number[],
  below: number[],
  gap: number,
  room: number,
): { pinned: boolean; starts: number[] } {
  const sum = (hs: number[]) =>
    hs.reduce((a, h) => a + h, 0) + gap * Math.max(0, hs.length - 1);
  const first = numbers.length;
  if (room <= 0 || first === 0)
    return {
      pinned: true,
      starts: tvRowPages(below, gap, room).map((s) => s + first),
    };
  const least = below.length > 0 ? gap + Math.min(...below) : 0;
  if (sum(numbers) + least <= room + 0.5) {
    const left = room - sum(numbers) - (below.length > 0 ? gap : 0);
    return {
      pinned: true,
      starts:
        below.length > 0
          ? tvRowPages(below, gap, left).map((s) => s + first)
          : [0],
    };
  }
  return {
    pinned: false,
    starts: tvRowPages([...numbers, ...below], gap, room),
  };
}

function lcm(a: number, b: number): number {
  let x = a;
  let y = b;
  while (y !== 0) [x, y] = [y, x % y];
  return (a * b) / x;
}

// A list's rows split into pages that each fit whole in its box, as the index of each page's first
// row, given each row's top and bottom edge measured from the top of the box when all of them are in.
// What sits above the first row (a table's header) repeats on every page. A row ends inside the box
// with half a pixel of slack, since sub-pixel layout can end a row a fraction past an edge it touches;
// a row taller than the box gets a page of its own rather than stopping the pages there.
export function tvPages(
  tops: number[],
  bottoms: number[],
  available: number,
): number[] {
  const head = tops[0] ?? 0;
  const starts = [0];
  let start = 0;
  for (let i = 1; i < bottoms.length; i++) {
    const end = (bottoms[i] ?? 0) - (tops[start] ?? 0) + head;
    if (end > available + 0.5) {
      start = i;
      starts.push(i);
    }
  }
  return starts;
}

// The page a list shows `elapsed` milliseconds into the screen's stop: the pages share the stop's
// `seconds`, so every row shows before the screen moves on, and start over past it (a paused screen, or
// one with no rotation, keeps turning them).
export function pageAt(
  elapsed: number,
  seconds: number,
  pages: number,
): number {
  if (pages <= 1 || elapsed < 0) return 0;
  return Math.floor(elapsed / ((seconds * 1000) / pages)) % pages;
}

// How long until the page after the one `elapsed` milliseconds in, or null when there is one page.
export function nextPageIn(
  elapsed: number,
  seconds: number,
  pages: number,
): number | null {
  if (pages <= 1) return null;
  const each = (seconds * 1000) / pages;
  return each - (Math.max(0, elapsed) % each);
}

// The page a list shows `elapsed` milliseconds after its rows first came on screen in the stop, and
// how long until the next: the first turn shares `firstMs`, what was left of the stop when they came,
// so rows that arrived late still open on the first page and all show before the screen moves on;
// past it the pages share the whole stop time.
export function tvPageClock(
  elapsed: number,
  firstMs: number,
  seconds: number,
  pages: number,
): { page: number; next: number | null } {
  if (pages <= 1) return { page: 0, next: null };
  if (elapsed < firstMs) {
    return {
      page: pageAt(elapsed, firstMs / 1000, pages),
      next: nextPageIn(elapsed, firstMs / 1000, pages),
    };
  }
  return {
    page: pageAt(elapsed - firstMs, seconds, pages),
    next: nextPageIn(elapsed - firstMs, seconds, pages),
  };
}

// How long a list's first turn of pages takes when its rows came on screen `late` milliseconds into a
// stop of `seconds`: what is left of the stop, however short, so the pages end with it; rows that came
// after the stop's time (a paused screen, one with no rotation) take a whole stop.
export function tvFirstTurnMs(late: number, seconds: number): number {
  const left = seconds * 1000 - Math.max(0, late);
  return left > 0 ? left : seconds * 1000;
}
