import { Pause, Play, WifiOff, X } from "lucide-react";
import {
  type CSSProperties,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Link,
  useInRouterContext,
  useLocation,
  useNavigate,
} from "react-router";
import { Logo } from "@/client/components/Logo";
import { cn } from "@/client/lib/utils";
import type { DashboardRange } from "@/modules/dashboards/query-schema";
import {
  type KeptFiguresStore,
  PanelCard,
  type PanelDataFetcher,
} from "./PanelCard";
import { loadSeriesChart } from "./PanelView";
import { periodWindow, RANGE_OPTIONS, useRangeLabels } from "./period";
import {
  headerComparison,
  type TvComparison,
  TvComparisonContext,
  TvModeContext,
  TvOfflineContext,
  type TvPaging,
  TvPagingContext,
  useTvPaging,
} from "./tv";
import {
  nextPageIn,
  pageAt,
  TV_GAP,
  TV_ROW,
  tvComposition,
  tvNumberColumns,
  tvRowPages,
  tvRowsOf,
  tvScreenPages,
  tvSizeCss,
  tvSizePx,
} from "./tv-layout";
import type { Dashboard } from "./types";

// TV MODE (docs/dashboards.md, "TV mode"): a dashboard on a screen across a room. No console chrome
// and no editing; large type; the name, the period and the last refresh always on screen. It
// refreshes on the dashboard's interval (every 60 s when it has none) and alternates the dashboards of
// its rotation, with a bar that fills until the next one and the rotation's names to jump to or pause
// on. A read that fails keeps the last figures, marked with since when they are old.

// The chart code, loaded with the first chart: a stop with a chart comes in only once it is here
// (or past the wait for its figures), or a chart would spend its time on screen as a placeholder. A seam for the tests, which hold it back.
export const tvChart = {
  ready: (): Promise<unknown> => loadSeriesChart(),
};

export const TV_DEFAULT_REFRESH_SECONDS = 60;

// The wall clock without seconds: read from across the room, a second hand is noise.
function wallClock(at: number, lang: string): string {
  return new Date(at).toLocaleTimeString(lang, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

const reducedMotion = () =>
  typeof matchMedia === "function" &&
  matchMedia("(prefers-reduced-motion: reduce)").matches;

// The wall clock, its separator blinking once a second: the page is alive as long as it blinks, which
// "Updated" alone cannot say, since a frozen page freezes that text too.
// The way out of TV mode: hidden on a wall nobody touches, it shows while the pointer moves or the
// button has the focus, and Escape leaves too, so a screen opened by mistake is not a trap.
// The screen's controls show while the pointer moves and hide 3 seconds after it stops; one that has
// the keyboard's focus shows regardless, so a screen driven by keys can still see what it changes.
function usePointerShown() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    let hide: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      setShown(true);
      clearTimeout(hide);
      hide = setTimeout(() => setShown(false), EXIT_SHOWN_MS);
    };
    globalThis.addEventListener("pointermove", show);
    return () => {
      clearTimeout(hide);
      globalThis.removeEventListener("pointermove", show);
    };
  }, []);
  return shown;
}

function TvExit({ to, shown }: { to: string; shown: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") void navigate(to);
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [navigate, to]);
  return (
    <Link
      to={to}
      className={cn(
        "bg-bg-tertiary text-text-secondary hover:bg-bg-hover inline-flex items-center gap-[0.4em] rounded-full px-[0.8em] py-[0.25em] shadow-sm transition-opacity focus-visible:opacity-100 motion-reduce:transition-none",
        shown ? "opacity-100" : "pointer-events-none opacity-0",
      )}
      data-tv-exit
    >
      <X className="h-[1em] w-[1em]" aria-hidden="true" />
      {t("dashboards.tv.exit", "Exit TV mode")}
    </Link>
  );
}

// The period on screen, chosen on the screen itself: the dashboard's five, under the console's names.
// Its keys stay its own: the arrows move between the periods and the space bar picks one, where on
// the rest of the screen they change the dashboard and pause the rotation.
function TvPeriodChoice({
  value,
  onChange,
  shown,
}: {
  value: DashboardRange;
  onChange: (range: DashboardRange) => void;
  shown: boolean;
}) {
  const { t } = useTranslation();
  const rangeLabels = useRangeLabels();
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a group of toggle buttons, as the console's period control.
    <div
      role="group"
      aria-label={t("dashboards.period", "Period")}
      className={cn(
        "bg-bg-tertiary inline-flex items-center gap-[0.2em] rounded-full p-[0.15em] shadow-sm transition-opacity has-focus-visible:pointer-events-auto has-focus-visible:opacity-100 motion-reduce:transition-none",
        shown ? "opacity-100" : "pointer-events-none opacity-0",
      )}
      onKeyDown={(e) => {
        if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== " ")
          return;
        e.stopPropagation();
        if (e.key === " ") return;
        e.preventDefault();
        const at = buttons.current.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        const next =
          (at + (e.key === "ArrowRight" ? 1 : -1) + RANGE_OPTIONS.length) %
          RANGE_OPTIONS.length;
        buttons.current[next]?.focus();
      }}
      data-tv-period-choice
    >
      {RANGE_OPTIONS.map((r, i) => (
        <button
          key={r}
          ref={(el) => {
            buttons.current[i] = el;
          }}
          type="button"
          className={cn(
            "rounded-full px-[0.7em] py-[0.15em] transition-colors",
            r === value
              ? "bg-accent-solid text-accent-foreground"
              : "text-text-secondary hover:bg-bg-hover",
          )}
          aria-pressed={r === value}
          onClick={() => onChange(r)}
          data-tv-period-option={r}
        >
          {rangeLabels[r]}
        </button>
      ))}
    </div>
  );
}

// The chosen period written to the address through the router, replacing the entry: a sign-in that
// returns to the address the router knows returns to this period, not the one the screen opened on.
function TvPeriodInAddress({ period }: { period: DashboardRange | null }) {
  const navigate = useNavigate();
  const location = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new choice writes the address.
  useEffect(() => {
    if (!period) return;
    const params = new URLSearchParams(location.search);
    if (params.get("period") === period) return;
    params.set("period", period);
    void navigate(
      {
        pathname: location.pathname,
        search: `?${params}`,
        hash: location.hash,
      },
      { replace: true, state: location.state },
    );
  }, [period]);
  return null;
}

function TvClock({ at, lang }: { at: number; lang: string }) {
  const separators = useRef<(HTMLSpanElement | null)[]>([]);
  const parts = new Intl.DateTimeFormat(lang, {
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  // A timer on the page's own thread, not an animation: the compositor runs an animation on while the
  // page is hung, and a separator that blinks on a frozen page says the opposite of the truth.
  useEffect(() => {
    if (reducedMotion()) return;
    let dim = false;
    const handle = setInterval(() => {
      dim = !dim;
      for (const el of separators.current) {
        if (el) el.style.opacity = dim ? "0.15" : "1";
      }
    }, 500);
    return () => clearInterval(handle);
  }, []);
  separators.current = [];
  return (
    <span
      className="text-text-primary font-semibold tabular-nums"
      aria-hidden="true"
      data-tv-clock
    >
      {parts.map((part, i) =>
        part.type === "literal" && part.value.trim() === ":" ? (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: a clock's parts have no identity but their place.
            key={i}
            data-tv-separator
            ref={(el) => {
              separators.current.push(el);
            }}
          >
            {part.value}
          </span>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: a clock's parts have no identity but their place.
          <span key={i}>{part.value}</span>
        ),
      )}
    </span>
  );
}

// The status dot. A ripple goes out from it each time a read works, so a screen that is still being
// fed shows it without anything blinking all the time.
function TvStatusDot({
  offline,
  lastOk,
}: {
  offline: boolean;
  lastOk: number | null;
}) {
  const ripple = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ripple.current;
    if (!el || lastOk === null || offline || reducedMotion()) return;
    if (typeof el.animate !== "function") return;
    const run = el.animate(
      [
        { transform: "scale(1)", opacity: 0.7 },
        { transform: "scale(3)", opacity: 0 },
      ],
      { duration: 1200, easing: "ease-out" },
    );
    run.finished?.catch(() => undefined);
    return () => run.cancel();
  }, [lastOk, offline]);
  const color = offline
    ? "bg-warning"
    : lastOk === null
      ? "bg-text-muted"
      : "bg-success";
  return (
    <span
      className="relative inline-flex h-[0.55em] w-[0.55em]"
      aria-hidden="true"
    >
      <span
        ref={ripple}
        className={cn("absolute inset-0 rounded-full opacity-0", color)}
        data-tv-ripple
      />
      <span className={cn("relative h-full w-full rounded-full", color)} />
    </span>
  );
}

// How long ago, rounded so the text changes only when something stalled: with the usual refresh it
// stays at "less than a minute".
function useAgo() {
  const { t, i18n } = useTranslation();
  return (at: number, now: number) => {
    const minutes = Math.floor(Math.max(0, now - at) / 60_000);
    if (minutes < 1) {
      return t(
        "dashboards.tv.updatedJustNow",
        "Updated less than a minute ago",
      );
    }
    const rtf = new Intl.RelativeTimeFormat(i18n.language, {
      numeric: "always",
    });
    return t("dashboards.tv.updatedAgo", "Updated {{ago}}", {
      ago:
        minutes < 60
          ? rtf.format(-minutes, "minute")
          : rtf.format(-Math.floor(minutes / 60), "hour"),
    });
  };
}

export function TvDashboard({
  dashboard: first,
  fetchDataFor,
  loadDashboard,
  exitTo,
}: {
  dashboard: Dashboard;
  // Where leaving TV mode goes for the dashboard on screen: its page in the console, or its public
  // page at /d/. Without it the screen has no way out but the browser's own.
  exitTo?: (dashboard: Dashboard) => string;
  // How a panel of `dashboard` reads its figures: by id in the console, by address at /d/.
  fetchDataFor: (dashboard: Dashboard) => PanelDataFetcher | undefined;
  // A dashboard of the rotation by its address; null when it cannot be read, and the rotation skips it.
  // By its address, and by its id where the reader has one: the console reads by id, so a slug the
  // console changed while the screen was on does not lose the dashboard. "gone" is an answer that it
  // no longer exists: a stop on screen that is gone leaves it, where null keeps it as offline.
  loadDashboard: (
    slug: string,
    id: string,
  ) => Promise<Dashboard | null | "gone">;
}) {
  const { t, i18n } = useTranslation();
  const rangeLabels = useRangeLabels();
  const ago = useAgo();
  const controlsShown = usePointerShown();
  // The period chosen on this screen, in its address (`?period=7d`): it outlives the screen's refreshes
  // and a reload, another screen keeps its own, and the dashboard's saved default stays as it is. With
  // a rotation it is every stop's. A value that is not one of the five is no choice.
  // Read and written on the address itself, not through the router: the screen is the same at the
  // console's address and the public one, and changing the period is not a navigation.
  const [chosen, setChosen] = useState<DashboardRange | null>(() => {
    const asked = new URLSearchParams(globalThis.location?.search ?? "").get(
      "period",
    );
    return RANGE_OPTIONS.find((r) => r === asked) ?? null;
  });
  const inRouter = useInRouterContext();
  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;
  // A dashboard as this screen shows it: under the chosen period, when there is one.
  const withPeriod = useCallback((d: Dashboard): Dashboard => {
    const r = chosenRef.current;
    return r && d.defaultRange !== r ? { ...d, defaultRange: r } : d;
  }, []);
  // Two layers: the one on screen and the next one, which reads its figures out of sight and fades in
  // once it has them, so a change never shows a screen of loading placeholders.
  const [slots, setSlots] = useState<[Dashboard | null, Dashboard | null]>(
    () => [withPeriod(first), null],
  );
  // Each panel's last figures, across the layers: a stop the rotation comes back to shows them.
  const [kept] = useState<KeptFiguresStore>(() => new Map());
  // The layers as last rendered, for a panel's answer that arrives between renders.
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const [active, setActive] = useState<0 | 1>(0);
  // What each layer's numbers compare with, said once in the header for the layer on screen.
  const [comparisons, setComparisons] = useState<
    [string | null, string | null]
  >([null, null]);
  const onComparison0 = useCallback(
    (c: string | null) => setComparisons((p) => (p[0] === c ? p : [c, p[1]])),
    [],
  );
  const onComparison1 = useCallback(
    (c: string | null) => setComparisons((p) => (p[1] === c ? p : [p[0], c])),
    [],
  );
  // The layer on screen right now, for a change that resumes after an await.
  const activeRef = useRef<0 | 1>(0);
  activeRef.current = active;
  const current = slots[active] ?? first;
  const [tick, setTick] = useState(0);
  // A first dashboard with no panels was just read whole: there is nothing else to wait for.
  const [lastOk, setLastOk] = useState<number | null>(() =>
    first.panels.length === 0 ? Date.now() : null,
  );
  const [offlineSince, setOfflineSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // The dashboard this screen was opened on, as last read: its settings are the rotation, so a change
  // saved in the console reaches a screen already running.
  const [origin, setOrigin] = useState<Dashboard>(first);
  const keepOrigin = useCallback(
    (d: Dashboard) => {
      if (d.id === first.id) setOrigin(d);
    },
    [first.id],
  );
  // The rotation as the origin saved it, the origin first when it is not in it. Kept by its content:
  // each read of the origin is a new object, and a new sequence for the same stops would re-place the
  // screen and cancel the change in progress.
  const sequenceKey = JSON.stringify([
    origin.slug,
    origin.name,
    (origin.tvSequence ?? []).map((s) => [s.id, s.slug, s.name]),
  ]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is the sequence's content.
  const sequence = useMemo(() => {
    const stops = origin.tvSequence ?? [];
    // A stop keeps the id it was saved by: a slug can be taken by another dashboard before the next
    // refresh, and only the id says the one read is the one chosen.
    const own = { id: origin.id, slug: origin.slug, name: origin.name };
    if (stops.length === 0) return [own];
    const named = stops.map((s) => ({ id: s.id, slug: s.slug, name: s.name }));
    return named.some((s) => s.id === origin.id) ? named : [own, ...named];
  }, [sequenceKey]);
  const rotating = sequence.length > 1;
  const seconds = Math.max(10, origin.tvSeconds ?? 30);
  const [position, setPosition] = useState(() =>
    Math.max(
      0,
      sequence.findIndex((s) => s.slug === first.slug),
    ),
  );
  // The stop as last rendered, for a refresh answered after the render that scheduled it.
  const positionRef = useRef(position);
  positionRef.current = position;
  const [paused, setPaused] = useState(false);
  // Bumped whenever a stop starts, so its timer and its bar start over.
  const [stop, setStop] = useState(0);
  const request = useRef(0);
  // The stop a change is on its way to, marked in the rotation's names the moment it is asked for: the
  // screen says it heard the click while the next dashboard still reads out of sight. Once it comes in
  // it is the stop on screen, which is never marked, so only a change that ends elsewhere clears it.
  const [asking, setAsking] = useState<string | null>(null);
  const progress = useRef<HTMLDivElement>(null);
  // The change waiting for the next layer's figures: which layer, which stop, how many panels read.
  const pending = useRef<{
    // The request that set it up: a newer one cancels it before it waits on anything.
    request: number;
    slot: 0 | 1;
    // The dashboard the layer is reading for this change: a late read of the one it held before
    // does not count toward it.
    dashboardId: string;
    index: number;
    panels: number;
    // The panels that have answered, by id: a refresh can make one answer twice while another still
    // loads, and counting answers would bring the layer in before that one.
    read: Set<string>;
    fallback: ReturnType<typeof setTimeout>;
  } | null>(null);
  const clearOld = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Which dashboard each layer has finished reading: a layer still loading is not "held".
  // The first dashboard is not read yet either: it is held once its panels answer.
  const readyIn = useRef<[string | null, string | null]>([null, null]);
  // What each layer's panels have answered for the dashboard it holds, so a layer shown without a
  // pending change (the first, or one brought in by the fallback) is held once all of them did.
  const answered = useRef<
    [
      { id: string; panels: Set<string> } | null,
      { id: string; panels: Set<string> } | null,
    ]
  >([null, null]);

  // Refresh: the dashboard's interval, or every minute; a TV never stops refreshing.
  const refreshSeconds = current.refreshSeconds || TV_DEFAULT_REFRESH_SECONDS;
  // The tick reads the screen as it is when it fires, so a change of stop does not start its
  // minute over: with stops shorter than the refresh, it would otherwise never fire.
  // Each definition read of a dashboard takes a number: an answer older than one already applied
  // (a read that outlasted the next refresh) would put back panels, a period or a rotation since
  // changed, so only the latest of each dashboard may write.
  const definitionReads = useRef(new Map<string, number>());
  // Asked once, as the screen opens: by the first change of stop it is usually here already.
  const [chartReady] = useState(() =>
    tvChart.ready().then(
      () => {},
      () => {},
    ),
  );
  // The newest definition each dashboard answered with, for a change whose own read was overtaken:
  // it stages what the screen already knows, not the older answer.
  const newestDefinition = useRef(new Map<string, Dashboard>());
  const readDefinition = useCallback(
    (slug: string, id: string) => {
      const mine = (definitionReads.current.get(id) ?? 0) + 1;
      definitionReads.current.set(id, mine);
      const latest = () => definitionReads.current.get(id) === mine;
      return loadDashboard(slug, id).then((read) => {
        const d = read && read !== "gone" ? withPeriod(read) : read;
        if (d && d !== "gone" && latest()) newestDefinition.current.set(id, d);
        return { d, latest };
      });
    },
    [loadDashboard, withPeriod],
  );
  // By layer: when its current round of reads began (a refresh, or the change that filled it), and
  // when a read of it last worked and since when its reads fail. A failed read says the layer is
  // offline only when nothing in its round worked, so a single panel failing among live ones is that
  // panel's note; and the header shows the status of the layer on screen, the incoming one's taking
  // over when it comes in, never a status another dashboard earned.
  const roundStart = useRef<[number, number]>([Date.now(), Date.now()]);
  const layerStatus = useRef<[LayerStatus, LayerStatus]>([
    { ok: first.panels.length === 0 ? Date.now() : null, off: null },
    { ok: null, off: null },
  ]);
  // When a read of each dashboard last worked, past the layer that held it: a stop the rotation comes
  // back to shows the figures it kept, and the header says how old they are, not "Loading".
  const lastOkOf = useRef(new Map<string, number>());
  const showStatus = useCallback((slot: 0 | 1) => {
    const st = layerStatus.current[slot];
    setLastOk(st.ok);
    setOfflineSince(st.off);
  }, []);
  // The panels whose read failed in this round, by layer: the screen is offline only once every panel
  // of the layer that speaks failed, not when a fast failure answers before slower reads that work.
  const roundFailed = useRef(new Set<string>());
  const refreshNow = useRef<() => void>(() => {});
  refreshNow.current = () => {
    roundStart.current = [Date.now(), Date.now()];
    roundFailed.current = new Set();
    setTick((n) => n + 1);
    // A stop the rotation no longer has, still on screen because the way back failed: each refresh
    // tries the way back again, since nothing else would.
    if (!pending.current && !sequence.some((st) => st.id === current.id)) {
      void goToRef.current(0, 1);
    }
    // The definition too, so a panel added on the console reaches the screen; offline, it stays.
    const slot = active;
    // The origin too, when another stop is on screen: its settings are the rotation, and a screen
    // paused elsewhere must still see them change.
    if (current.id !== origin.id) {
      void readDefinition(origin.slug, origin.id).then(({ d, latest }) => {
        if (d && d !== "gone" && latest()) keepOrigin(d);
      });
    }
    void readDefinition(current.slug, current.id).then(({ d, latest }) => {
      // An answer for a stop the screen has since left speaks for nothing on it, nor does one a
      // newer read of the same dashboard already answered for.
      if (slotsRef.current[activeRef.current]?.id !== current.id) return;
      if (!latest()) return;
      if (d === "gone") {
        if (!pending.current) void goToRef.current(positionRef.current + 1, 1);
        return;
      }
      // A dashboard with no panels has no read to say the screen is live: its definition's is it,
      // failed or not.
      const shown = current.panels.length === 0;
      const st = layerStatus.current[activeRef.current];
      if (!d) {
        if (shown) {
          st.off = st.off ?? Date.now();
          showStatus(activeRef.current);
        }
        return;
      }
      if (d.id !== current.id) return;
      if (d.panels.length === 0) {
        st.ok = Date.now();
        st.off = null;
        showStatus(activeRef.current);
      }
      keepOrigin(d);
      // A refresh that changed a panel, or the period, reads those panels anew: the layer is not
      // held with them until they answer, so a change back within the fade waits for them.
      const was = slotsRef.current[slot];
      if (was?.id === d.id) {
        if (was.defaultRange !== d.defaultRange) {
          readyIn.current[slot] = null;
          answered.current[slot] = null;
        } else {
          const before = new Set(was.panels.map(panelVersion));
          const changed = d.panels.filter((p) => !before.has(panelVersion(p)));
          if (changed.length > 0) {
            readyIn.current[slot] = null;
            for (const p of changed)
              answered.current[slot]?.panels.delete(p.id);
          }
        }
      }
      // Late answers replace only the layer still showing this dashboard: one the rotation has
      // since given to another keeps it.
      setSlots((s) => {
        if (s[slot]?.id !== d.id) return s;
        return slot === 0 ? [d, s[1]] : [s[0], d];
      });
    });
  };
  // Each refresh schedules the next with the interval of what is on screen then, so neither a new
  // stop nor a stop with another interval restarts the count.
  const refreshEvery = useRef(refreshSeconds);
  refreshEvery.current = refreshSeconds;
  const refreshTimer = useRef<{
    handle?: ReturnType<typeof setTimeout>;
    due: number;
    schedule: (ms: number) => void;
  } | null>(null);
  useEffect(() => {
    const timer = {
      handle: undefined as ReturnType<typeof setTimeout> | undefined,
      due: 0,
      schedule: (ms: number) => {
        clearTimeout(timer.handle);
        timer.due = Date.now() + ms;
        timer.handle = setTimeout(() => {
          refreshNow.current();
          timer.schedule(refreshEvery.current * 1000);
        }, ms);
      },
    };
    refreshTimer.current = timer;
    timer.schedule(refreshEvery.current * 1000);
    return () => clearTimeout(timer.handle);
  }, []);
  // A shorter interval read from the console comes due at once: the screen does not sit out the old,
  // longer one. A longer one waits for the refresh already scheduled.
  useEffect(() => {
    const timer = refreshTimer.current;
    if (timer && Date.now() + refreshSeconds * 1000 < timer.due) {
      timer.schedule(refreshSeconds * 1000);
    }
  }, [refreshSeconds]);

  // The next layer is ready, or took too long: it fades in and the one it covered empties after.
  const promote = useCallback(() => {
    const p = pending.current;
    if (!p || p.request !== request.current) return;
    pending.current = null;
    clearTimeout(p.fallback);
    activeRef.current = p.slot;
    setActive(p.slot);
    showStatus(p.slot);
    setPosition(p.index);
    setStop((k) => k + 1);
    if (clearOld.current) clearTimeout(clearOld.current);
    clearOld.current = setTimeout(() => {
      // The layer it empties is no longer read: a change back to it must read it again.
      const old: 0 | 1 = p.slot === 0 ? 1 : 0;
      readyIn.current[old] = null;
      answered.current[old] = null;
      setSlots((s) => (p.slot === 0 ? [s[0], null] : [null, s[1]]));
    }, FADE_MS + 100);
  }, [showStatus]);

  // Shows the stop at `target`, or the first readable one from there in `step`'s direction; one that
  // cannot be read is skipped, never shown as an error. A newer request wins over one still loading.
  // A screen that left drops the change still on its way: its next stop is never asked for.
  useEffect(
    () => () => {
      request.current++;
      clearTimeout(pending.current?.fallback);
      pending.current = null;
    },
    [],
  );
  // How many changes are on their way: the stop's own timer waits for them instead of asking for the
  // next stop over one someone chose by hand, and starts again when the change lands or fails.
  const changing = useRef(0);
  const goToStop = useCallback(
    async (target: number, step: 1 | -1) => {
      const id = ++request.current;
      // A change still loading is dropped now, before this one waits: its layer must not come in
      // under this request.
      const cancelled = pending.current;
      if (cancelled) clearTimeout(cancelled.fallback);
      pending.current = null;
      // Its layer leaves too, unless this change asks for the same dashboard: kept, a layer nobody is
      // coming to would read its panels on every refresh and speak for the screen's status.
      const asked =
        sequence[
          ((target % (sequence.length || 1)) + sequence.length) %
            (sequence.length || 1)
        ]?.id;
      if (cancelled && asked !== cancelled.dashboardId) {
        readyIn.current[cancelled.slot] = null;
        answered.current[cancelled.slot] = null;
        setSlots((s) => (cancelled.slot === 0 ? [null, s[1]] : [s[0], null]));
      }
      // The layer kept for this change, which a newer request or a pause can drop while the definition
      // is still on its way: then nobody is coming to it, and it empties.
      const keptSlot =
        cancelled && asked === cancelled.dashboardId ? cancelled.slot : null;
      const dropKept = () => {
        if (keptSlot === null) return;
        if (pending.current?.slot === keptSlot) return;
        if (activeRef.current === keptSlot) return;
        readyIn.current[keptSlot] = null;
        answered.current[keptSlot] = null;
        setSlots((s) => (keptSlot === 0 ? [null, s[1]] : [s[0], null]));
      };
      const n = sequence.length;
      for (let tries = 0; tries < n; tries++) {
        const index = (((target + tries * step) % n) + n) % n;
        const slug = sequence[index]?.slug;
        if (!slug) continue;
        if (sequence[index]?.id === current.id) {
          // Already on screen: only the stop starts over, and a layer still loading for the change
          // this drops leaves, so its reads neither count as the screen's nor go on.
          if (cancelled) {
            readyIn.current[cancelled.slot] = null;
            answered.current[cancelled.slot] = null;
            setSlots((s) =>
              cancelled.slot === 0 ? [null, s[1]] : [s[0], null],
            );
          }
          setAsking(null);
          setPosition(index);
          setStop((k) => k + 1);
          return;
        }
        setAsking(sequence[index]?.id ?? null);
        // A definition that never answers is a stop that cannot be read: past its deadline the
        // rotation goes on to the next one instead of waiting on it.
        let deadline: ReturnType<typeof setTimeout> | undefined;
        const { d: read, latest } = await Promise.race([
          readDefinition(slug, sequence[index]?.id ?? ""),
          new Promise<{ d: null; latest: () => boolean }>((resolve) => {
            deadline = setTimeout(
              () => resolve({ d: null, latest: () => false }),
              DEFINITION_WAIT_MS,
            );
          }),
        ])
          .catch(() => ({ d: null, latest: () => false }))
          .finally(() => clearTimeout(deadline));
        if (id !== request.current) {
          dropKept();
          return;
        }
        // Another dashboard under the stop's old slug is not the stop: it is skipped as unreadable.
        if (!read || read === "gone" || read.id !== sequence[index]?.id)
          continue;
        // Only a stop with a chart waits for the chart code, and no longer than a stop waits for its
        // figures: a download that stalls must not hold the rotation.
        if (read.panels.some((p) => p.visualization === "timeseries")) {
          let chartWait: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            chartReady,
            new Promise<void>((resolve) => {
              chartWait = setTimeout(resolve, READY_WAIT_MS);
            }),
          ]).finally(() => clearTimeout(chartWait));
        }
        if (id !== request.current) {
          dropKept();
          return;
        }
        // Overtaken by a newer read of the same dashboard (a refresh): that one is what comes in.
        const d = latest()
          ? read
          : (newestDefinition.current.get(read.id) ?? read);
        keepOrigin(d);
        if (clearOld.current) clearTimeout(clearOld.current);
        const slot: 0 | 1 = activeRef.current === 0 ? 1 : 0;
        roundStart.current[slot] = Date.now();
        for (const k of [...roundFailed.current]) {
          if (k.startsWith(`${slot}:`)) roundFailed.current.delete(k);
        }
        pending.current = {
          request: id,
          slot,
          dashboardId: d.id,
          index,
          panels: d.panels.length,
          read: new Set(),
          fallback: setTimeout(() => promote(), READY_WAIT_MS),
        };
        // The layer may still hold this dashboard, its figures read, when the change comes back to it
        // within the fade: its panels do not read again, so it comes in now instead of waiting.
        // The layer as it is now, after the wait for the definition, not as it was when asked; and
        // with the same panels at the same versions and the same period, since a panel added or edited
        // since, or a period changed, reads anew.
        const was = slotsRef.current[slot];
        const held =
          was?.id === d.id &&
          readyIn.current[slot] === d.id &&
          was.defaultRange === d.defaultRange &&
          panelVersions(was) === panelVersions(d);
        // A dashboard this screen showed before, with every panel's figures kept for the same panel
        // version and period: it comes in now with them, and its panels read again in place. Only its
        // panels' reads are not waited on; its definition was just read, so an edit since is not shown
        // as it was. Only into a layer that does not hold it already: its cards take the kept figures
        // when they mount, and cards still there from before (within the fade) keep whatever state
        // they are in, a read still loading included.
        const visited =
          was?.id !== d.id &&
          d.panels.length > 0 &&
          d.panels.every((p) => {
            const k = kept.get(`${d.id}:${p.id}`);
            return (
              k?.updatedAt === String(p.updatedAt) &&
              k.period === d.defaultRange
            );
          });
        if (!held) {
          readyIn.current[slot] = null;
          answered.current[slot] = null;
          layerStatus.current[slot] = {
            ok: lastOkOf.current.get(d.id) ?? null,
            off: null,
          };
        }
        setSlots((s) => (slot === 0 ? [d, s[1]] : [s[0], d]));
        // A dashboard with no panels has no read to say the screen is live: its definition's is it.
        if (d.panels.length === 0) {
          layerStatus.current[slot] = { ok: Date.now(), off: null };
        }
        if (held || visited || d.panels.length === 0) promote();
        return;
      }
      // No other stop could be read: this one's time starts over, so the rotation tries again then.
      if (id === request.current) {
        setAsking(null);
        setStop((k) => k + 1);
      }
    },
    [
      sequence,
      current.id,
      readDefinition,
      promote,
      keepOrigin,
      chartReady,
      kept,
    ],
  );
  const goTo = useCallback(
    async (target: number, step: 1 | -1) => {
      changing.current++;
      try {
        await goToStop(target, step);
      } finally {
        changing.current--;
      }
    },
    [goToStop],
  );

  // The latest goTo, so a refresh that changes what it closes over does not restart the stop's timer.
  const goToRef = useRef(goTo);
  goToRef.current = goTo;

  // Drops the change on its way, whether still reading its definition or its panels, and empties the
  // layer it was filling.
  const dropChange = () => {
    request.current++;
    setAsking(null);
    const p = pending.current;
    if (!p) return;
    clearTimeout(p.fallback);
    pending.current = null;
    readyIn.current[p.slot] = null;
    answered.current[p.slot] = null;
    setSlots((s) => (p.slot === 0 ? [null, s[1]] : [s[0], null]));
  };

  // A period chosen on the screen: what it shows reads again under it, now, in a round of reads of its
  // own (the screen is offline only if every read under the new period fails). A change on its way was
  // reading the period before, so it is dropped, and the stop's time starts over: the timer that asked
  // for that change has already fired.
  const choose = (r: DashboardRange) => {
    if (r === chosen) return;
    // Under a router, the router writes it (TvPeriodInAddress), so its own idea of the address (the
    // one a sign-in returns to) has it too; without one, the browser's history does.
    if (!inRouter) {
      const url = new URL(globalThis.location.href);
      url.searchParams.set("period", r);
      globalThis.history.replaceState(globalThis.history.state, "", url);
    }
    setChosen(r);
  };
  const firstChoice = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new choice re-reads the screen.
  useEffect(() => {
    if (firstChoice.current) {
      firstChoice.current = false;
      return;
    }
    const wasChanging = pending.current !== null || changing.current > 0;
    dropChange();
    if (wasChanging) setStop((k) => k + 1);
    roundStart.current = [Date.now(), Date.now()];
    roundFailed.current = new Set();
    for (const [id, d] of newestDefinition.current)
      newestDefinition.current.set(id, withPeriod(d));
    readyIn.current = [null, null];
    answered.current = [null, null];
    setSlots((s) => [s[0] && withPeriod(s[0]), s[1] && withPeriod(s[1])]);
  }, [chosen]);

  // Paused, the screen stays on what it shows: a change the timer had already started is dropped.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the pause itself drops it.
  useEffect(() => {
    if (paused) dropChange();
  }, [paused]);

  // A rotation changed in the console: the screen keeps its place in it, or goes back to the origin
  // when what it shows left the rotation. A change still loading may be for a stop that left, and
  // with the rotation off nothing would bring the screen back from it: it is dropped, its layer
  // emptied, and this stop's time starts over.
  // By the stops' ids, in order: a stop renamed (the origin's own read on the way back to it brings
  // its new name) is the same rotation, and must not drop the change that read it.
  const stopIds = sequence.map((s) => s.id).join("|");
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new list of stops re-places the screen.
  useEffect(() => {
    dropChange();
    const index = sequence.findIndex((s) => s.id === current.id);
    if (index >= 0) {
      setPosition(index);
      setStop((k) => k + 1);
    } else void goToRef.current(0, 1);
  }, [stopIds]);

  // Rotation: the next stop when this one's time is up, unless someone paused on it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `stop` restarts the timer of a new stop.
  useEffect(() => {
    if (!rotating || paused) return;
    const handle = setTimeout(() => {
      if (changing.current > 0 || pending.current) return;
      void goToRef.current(position + 1, 1);
    }, seconds * 1000);
    return () => clearTimeout(handle);
  }, [rotating, paused, seconds, position, stop]);

  // The lists' pages share the stop's time from when it started, so every row shows before the screen
  // moves on (tv-layout.ts, `pageAt`).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `stop` is a new stop, whose time starts now.
  const paging = useMemo(
    () => ({ seconds, startedAt: Date.now() }),
    [seconds, stop],
  );

  // The bar fills over the stop's time, so the change never comes as a surprise.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `stop` restarts the bar of a new stop.
  useEffect(() => {
    const bar = progress.current;
    if (!bar || !rotating || paused || typeof bar.animate !== "function")
      return;
    const run = bar.animate(
      [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
      { duration: seconds * 1000, easing: "linear", fill: "forwards" },
    );
    // A cancelled animation rejects `finished`; nothing waits on it.
    run.finished?.catch(() => undefined);
    return () => run.cancel();
  }, [rotating, paused, seconds, stop]);

  // A keyboard or a TV remote: arrows change the dashboard, space pauses or resumes.
  useEffect(() => {
    if (!rotating) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") void goToRef.current(position + 1, 1);
      else if (e.key === "ArrowLeft") void goToRef.current(position - 1, -1);
      else if (e.key === " ") {
        e.preventDefault();
        setPaused((p) => !p);
      }
    };
    globalThis.addEventListener("keydown", onKey);
    return () => globalThis.removeEventListener("keydown", onKey);
  }, [rotating, position]);

  // Every few seconds is enough: the header shows minutes, never seconds.
  useEffect(() => {
    const handle = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(handle);
  }, []);

  useEffect(
    () => () => {
      if (pending.current) clearTimeout(pending.current.fallback);
      if (clearOld.current) clearTimeout(clearOld.current);
    },
    [],
  );

  // Keeps the screen on where the browser allows it; refused or absent, the page works the same. The
  // browser releases the lock when the page is hidden, so it is asked for again when it shows.
  useEffect(() => {
    let lock: { release: () => Promise<void> } | null = null;
    // A lock the browser grants after the screen left TV mode is released at once: the console
    // keeps the same document, and it would keep the screen awake there.
    let gone = false;
    const wake = (
      navigator as Navigator & {
        wakeLock?: { request: (t: "screen") => Promise<typeof lock> };
      }
    ).wakeLock;
    const acquire = () => {
      wake
        ?.request("screen")
        .then((l) => {
          if (gone) void l?.release().catch(() => undefined);
          else lock = l;
        })
        .catch(() => undefined);
    };
    acquire();
    const onVisible = () => {
      if (document.visibilityState === "visible") acquire();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", onVisible);
      void lock?.release().catch(() => undefined);
    };
  }, []);

  // Every read says whether the TV is online, the layer coming in included, since it is the one that
  // will be on screen; a read of that layer also counts toward its fade, worked or not, since a failed
  // panel says so itself.
  const onReadOf = useCallback(
    (slot: 0 | 1) => (ok: boolean, dashboardId: string, panelId: string) => {
      // The header speaks for the layer on screen and the one coming in: a read of the layer fading
      // out still keeps its figures, but says nothing about the screen.
      const speaks =
        slot === activeRef.current || pending.current?.slot === slot;
      const st = layerStatus.current[slot];
      if (speaks && slotsRef.current[slot]?.id === dashboardId) {
        if (ok) {
          st.ok = Date.now();
          st.off = null;
          lastOkOf.current.set(dashboardId, st.ok);
        } else if ((st.ok ?? 0) < roundStart.current[slot]) {
          roundFailed.current.add(`${slot}:${panelId}`);
          const panels = slotsRef.current[slot]?.panels ?? [];
          const allFailed = panels.every((p) =>
            roundFailed.current.has(`${slot}:${p.id}`),
          );
          if (allFailed) st.off = st.off ?? Date.now();
        }
        if (slot === activeRef.current) showStatus(slot);
      }
      const held = slotsRef.current[slot];
      if (held?.id === dashboardId) {
        const a =
          answered.current[slot]?.id === dashboardId
            ? (answered.current[slot] as { id: string; panels: Set<string> })
            : { id: dashboardId, panels: new Set<string>() };
        a.panels.add(panelId);
        answered.current[slot] = a;
        if (a.panels.size >= held.panels.length)
          readyIn.current[slot] = dashboardId;
      }
      const p = pending.current;
      if (p && p.slot === slot && p.dashboardId === dashboardId) {
        p.read.add(panelId);
        if (p.read.size >= p.panels) {
          readyIn.current[slot] = dashboardId;
          promote();
        }
      }
    },
    [promote, showStatus],
  );
  const onRead0 = useMemo(() => onReadOf(0), [onReadOf]);
  const onRead1 = useMemo(() => onReadOf(1), [onReadOf]);

  // Offline when the latest read failed: a read that works clears it, so no clock is compared, and two
  // reads in the same millisecond cannot hide a failure.
  const offline = offlineSince !== null;

  return (
    <TvModeContext.Provider value={true}>
      <TvOfflineContext.Provider value={offline}>
        <div
          className="bg-bg-primary flex min-h-dvh flex-col gap-[clamp(0.75rem,1vw,2rem)] overflow-x-hidden px-[clamp(1rem,2vw,4rem)] py-[clamp(0.75rem,1.1vw,2.25rem)] md:h-dvh"
          data-tv-mode
        >
          <header className="relative flex flex-col gap-[clamp(0.5rem,0.8vw,1.25rem)]">
            <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-2">
              <div className="flex min-w-0 items-center gap-[clamp(0.75rem,1.2vw,2rem)]">
                <Logo className="h-[clamp(1.75rem,2.2vw,3.75rem)] w-auto shrink-0" />
                <h1
                  className="text-text-primary min-w-0 truncate text-[clamp(1.5rem,2vw,3.5rem)] font-bold"
                  data-tv-name
                >
                  {current.name}
                </h1>
              </div>
              {/* In the title's line when it fits, not a line of its own: every line the header takes
                is a row a list loses at the bottom of the screen. */}
              {rotating && (
                <nav
                  className="flex min-w-0 flex-initial flex-wrap items-center gap-2 text-[clamp(0.9rem,1vw,1.6rem)]"
                  aria-label={t(
                    "dashboards.tv.rotationNav",
                    "Dashboards in rotation",
                  )}
                >
                  {sequence.map((s, i) => {
                    const loading = i !== position && s.id === asking;
                    return (
                      <button
                        key={s.slug}
                        type="button"
                        className={cn(
                          "rounded-full px-[0.8em] py-[0.25em] transition-colors",
                          i === position
                            ? "bg-accent-solid text-accent-foreground"
                            : loading
                              ? "bg-accent-soft text-accent ring-accent-solid ring-2 ring-inset motion-safe:animate-pulse"
                              : "bg-bg-tertiary text-text-secondary hover:bg-bg-hover",
                        )}
                        aria-current={i === position ? "page" : undefined}
                        aria-busy={loading || undefined}
                        data-tv-loading={loading || undefined}
                        onClick={() => void goTo(i, 1)}
                        data-tv-stop={s.slug}
                      >
                        {s.name}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    className={cn(
                      "inline-flex items-center gap-[0.4em] rounded-full px-[0.8em] py-[0.25em]",
                      paused
                        ? "bg-warning-soft text-warning"
                        : "text-text-secondary hover:bg-bg-hover",
                    )}
                    onClick={() => setPaused((p) => !p)}
                    aria-pressed={paused}
                    aria-label={
                      paused
                        ? t("dashboards.tv.resume", "Resume rotation")
                        : t("dashboards.tv.pause", "Pause rotation")
                    }
                    data-tv-paused={paused || undefined}
                  >
                    {paused ? (
                      <Play className="h-[1em] w-[1em]" aria-hidden="true" />
                    ) : (
                      <Pause className="h-[1em] w-[1em]" aria-hidden="true" />
                    )}
                    {paused && t("dashboards.tv.paused", "Paused")}
                  </button>
                </nav>
              )}
              <div className="text-text-secondary flex flex-wrap items-center gap-x-6 gap-y-1 text-[clamp(0.9rem,1vw,1.75rem)]">
                <span className="bg-bg-tertiary rounded-full px-[0.75em] py-[0.2em]">
                  <span data-tv-period>
                    {rangeLabels[current.defaultRange]}
                  </span>
                  {comparisons[active] && (
                    <span data-tv-comparison>
                      {` ${TIME_SEPARATOR} ${comparisons[active]}`}
                    </span>
                  )}
                </span>
                {/* In the header's line, not a band of its own: a band would push the panels' last row
                  off a screen nobody scrolls, right when the figures on it are the last ones read. */}
                {offline && (
                  <span
                    className="border-warning bg-warning-soft text-warning inline-flex items-center gap-[0.5em] rounded-full border px-[0.75em] py-[0.2em]"
                    role="status"
                    data-tv-offline={offlineSince}
                  >
                    <WifiOff
                      className="h-[1em] w-[1em] shrink-0"
                      aria-hidden="true"
                    />
                    {t("dashboards.tv.offline", "Offline since {{since}}", {
                      since: wallClock(offlineSince ?? now, i18n.language),
                    })}
                  </span>
                )}
                <span
                  className="inline-flex items-center gap-[0.5em]"
                  data-tv-updated={lastOk ?? ""}
                >
                  <TvStatusDot offline={offline} lastOk={lastOk} />
                  {lastOk === null
                    ? t("dashboards.tv.loading", "Loading…")
                    : ago(lastOk, now)}
                  {/* The time too: how long ago reads at a glance, and the time says since when the
                    figures stand when the screen stops getting new ones. */}
                  {lastOk !== null && (
                    <span className="text-text-muted" data-tv-updated-at>
                      {[TIME_SEPARATOR, wallClock(lastOk, i18n.language)].join(
                        " ",
                      )}
                    </span>
                  )}
                </span>
                <TvClock at={now} lang={i18n.language} />
              </div>
            </div>
            {/* The screen's controls, the period and the way out, float under the header's corner
              instead of taking a place in its line: hidden most of the time, they would push the
              header to a second line, and that line is rows the lists lose at the bottom of the
              screen. */}
            <div className="absolute top-full right-0 z-10 mt-[0.5em] flex flex-wrap items-center justify-end gap-2 text-[clamp(0.9rem,1vw,1.75rem)]">
              {inRouter && <TvPeriodInAddress period={chosen} />}
              <TvPeriodChoice
                value={current.defaultRange}
                onChange={choose}
                shown={controlsShown}
              />
              {exitTo && <TvExit to={exitTo(current)} shown={controlsShown} />}
            </div>
            {/* The header's rule; while rotating, it fills until the next dashboard. */}
            <div className="bg-border relative h-[3px] w-full overflow-hidden rounded-full">
              {rotating && !paused && (
                <div
                  ref={progress}
                  className="bg-accent-solid absolute inset-0 origin-left"
                  // NOTE: `transform`, not Tailwind's `scale-x-0`: that one sets `scale`, which the
                  // animation's `transform` would multiply and keep at zero.
                  style={{ transform: "scaleX(0)" }}
                  data-tv-progress
                />
              )}
            </div>
          </header>
          <div className="relative min-h-[70dvh] flex-1 md:min-h-0">
            <TvPagingContext.Provider value={paging}>
              {slots.map((d, slot) =>
                d ? (
                  <TvGrid
                    // biome-ignore lint/suspicious/noArrayIndexKey: the layer is the identity, not its dashboard.
                    key={slot}
                    dashboard={d}
                    fetchDataFor={fetchDataFor}
                    tick={tick}
                    visible={slot === active}
                    onRead={slot === 0 ? onRead0 : onRead1}
                    onComparison={slot === 0 ? onComparison0 : onComparison1}
                    kept={kept}
                  />
                ) : null,
              )}
            </TvPagingContext.Provider>
          </div>
        </div>
      </TvOfflineContext.Provider>
    </TvModeContext.Provider>
  );
}

// A screen on a wall that failed its first read for a reason other than the dashboard being gone
// (the network, a restart) asks again on its own: nobody is in front of it to reload.
export const TV_FIRST_READ_RETRY_MS = 15_000;

const FADE_MS = 500;
// Between how long ago and the time it was: punctuation, the same in every language.
const TIME_SEPARATOR = "·";

// A dashboard's panels by identity and version: equal only when every card would keep its figures.
const panelVersion = (p: Dashboard["panels"][number]) =>
  `${p.id}:${String(p.updatedAt)}`;
const panelVersions = (d: Dashboard) => d.panels.map(panelVersion).join("|");

// A layer's status: when a read of it last worked, and since when its reads fail.
interface LayerStatus {
  ok: number | null;
  off: number | null;
}

// How long the way out stays on screen after the pointer last moved.
const EXIT_SHOWN_MS = 3000;
// How long the next dashboard may take to read its figures before it comes in anyway.
const READY_WAIT_MS = 4000;
// How long a stop's definition may take before the rotation skips it.
const DEFINITION_WAIT_MS = 10_000;

// How tall each row of a TV's numbers band needs to be, whatever page is on screen: the band is laid
// out for a moment at its own height, every card in and `columns` to a row, and put back before the
// browser paints.
function numberRowHeights(band: HTMLElement, columns: number): number[] {
  const off = [...band.querySelectorAll<HTMLElement>("[data-tv-off]")];
  const saved = band.getAttribute("style") ?? "";
  band.style.display = "grid";
  band.style.flex = "none";
  band.style.height = "auto";
  band.style.gridTemplateColumns = `repeat(${columns}, minmax(0, 1fr))`;
  band.style.gridTemplateRows = "none";
  band.style.gridAutoRows = "auto";
  for (const el of off) el.style.display = "contents";
  const rows: number[] = [];
  for (const [i, card] of [
    ...band.querySelectorAll<HTMLElement>("[data-panel-id]"),
  ].entries()) {
    const r = Math.floor(i / columns);
    rows[r] = Math.max(rows[r] ?? 0, card.getBoundingClientRect().height);
  }
  for (const el of off) el.style.removeProperty("display");
  band.setAttribute("style", saved);
  return rows;
}

// One layer of the screen: a dashboard's panels, on screen or reading out of sight.
// Memoized: the screen renders every second for its clock, and a layer whose props did not change
// would otherwise render all its panels with it.
const TvGrid = memo(function TvGrid({
  dashboard,
  fetchDataFor,
  tick,
  visible,
  onRead,
  onComparison,
  kept,
}: {
  dashboard: Dashboard;
  fetchDataFor: (dashboard: Dashboard) => PanelDataFetcher | undefined;
  tick: number;
  visible: boolean;
  kept: KeptFiguresStore;
  onRead: (ok: boolean, dashboardId: string, panelId: string) => void;
  onComparison: (comparison: string | null) => void;
}) {
  // Each number's comparison, by panel: the header names the one most of them share.
  const [labels, setLabels] = useState<ReadonlyMap<string, string | null>>(
    () => new Map(),
  );
  const header = useMemo(
    () =>
      headerComparison(dashboard.panels.map((p) => labels.get(p.id) ?? null)),
    [dashboard.panels, labels],
  );
  useEffect(() => {
    onComparison(header);
  }, [onComparison, header]);
  // One context value per panel, kept across renders so a card does not report again for nothing.
  const contexts = useRef(new Map<string, TvComparison>());
  const comparisonOf = (panelId: string): TvComparison => {
    const known = contexts.current.get(panelId);
    if (known && known.header === header) return known;
    const report =
      known?.report ??
      ((label: string | null) =>
        setLabels((m) => {
          if ((m.get(panelId) ?? null) === label) return m;
          const next = new Map(m);
          next.set(panelId, label);
          return next;
        }));
    const value = { header, report };
    contexts.current.set(panelId, value);
    return value;
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` re-cuts the window on refresh, and another dashboard in this layer cuts its own.
  const window = useMemo(
    () => periodWindow(dashboard.defaultRange),
    [dashboard.defaultRange, dashboard.id, tick],
  );
  // Keyed by the dashboard's address, not its object: a refresh reads the definition again into a new
  // object, and a new fetcher would make every panel read twice for that one refresh.
  const latest = useRef(dashboard);
  latest.current = dashboard;
  // biome-ignore lint/correctness/useExhaustiveDependencies: the address is the identity of the fetcher.
  const fetchData = useMemo(
    () => fetchDataFor(latest.current),
    [fetchDataFor, dashboard.id, dashboard.slug],
  );
  const bands = useMemo(
    () => tvComposition(dashboard.panels),
    [dashboard.panels],
  );
  const numbers = bands.find((b) => b.kind === "numbers");
  // The rows of cards below the numbers, the lists' and then the series', in the order they page.
  const below = bands.filter((b) => b.kind !== "numbers");
  const firstRow = new Map<string, number>();
  const belowKinds: ("lists" | "series")[] = [];
  for (const band of below) {
    firstRow.set(band.kind, belowKinds.length);
    for (let r = 0; r < band.rows; r++)
      belowKinds.push(band.kind as "lists" | "series");
  }
  // The screen's height under its header, and what the numbers leave of it. Measured only where the
  // bands sit side by side; a phone's screen stacks every card and scrolls.
  const layer = useRef<HTMLDivElement>(null);
  const rest = useRef<HTMLDivElement>(null);
  const numbersBox = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<{
    height: number;
    left: number;
    numbers: number[];
    across: number;
    width: number;
    viewport: number;
  }>({ height: 0, left: 0, numbers: [], across: 0, width: 0, viewport: 0 });
  const rem =
    Number.parseFloat(
      globalThis.getComputedStyle?.(document.documentElement).fontSize ?? "",
    ) || 16;
  const columnsFor = (across: number, width: number) =>
    numbers
      ? Math.min(
          numbers.panels.length,
          tvNumberColumns(across || width, tvSizePx(TV_GAP, width, rem), rem),
        )
      : 1;
  const read = useRef(() => {});
  read.current = () => {
    const el = layer.current;
    if (!el) return;
    const wide = globalThis.matchMedia?.("(min-width: 48rem)").matches;
    const box = numbersBox.current;
    const next = {
      height: wide ? el.clientHeight : 0,
      left: wide ? (rest.current?.clientHeight ?? 0) : 0,
      numbers:
        wide && box
          ? numberRowHeights(box, columnsFor(el.clientWidth, innerWidth))
          : [],
      across: el.clientWidth,
      width: globalThis.innerWidth,
      viewport: globalThis.innerHeight,
    };
    setRoom((r) =>
      r.height === next.height &&
      r.left === next.left &&
      r.numbers.join() === next.numbers.join() &&
      r.across === next.across &&
      r.width === next.width &&
      r.viewport === next.viewport
        ? r
        : next,
    );
  };
  // Again on a resize of the screen, of what the numbers leave or of a number's card, and on any
  // change inside a number's card (its figures, a notice, a badge's words): a card stretched to its
  // row keeps its box when its content needs more, so no resize says so. The measure itself only
  // touches `style`, which is not watched.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the panels are a reason to measure again.
  useLayoutEffect(() => {
    read.current();
  }, [numbers?.panels]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the panels change which cards are watched.
  useEffect(() => {
    const el = layer.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => read.current());
    for (const target of [
      el,
      rest.current,
      ...(numbersBox.current?.querySelectorAll("[data-panel-id]") ?? []),
    ])
      if (target) observer.observe(target);
    const box = numbersBox.current;
    const changes =
      box && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => read.current())
        : null;
    if (box)
      changes?.observe(box, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: ["class"],
      });
    return () => {
      observer.disconnect();
      changes?.disconnect();
    };
  }, [numbers?.panels]);
  const gap = tvSizePx(TV_GAP, room.width, rem);
  // As the numbers band's grid lays them: as many to a row as keep their least width.
  const numberColumns = columnsFor(room.across, room.width);
  const numberRows = numbers
    ? Math.ceil(numbers.panels.length / numberColumns)
    : 0;
  const belowHeights = belowKinds.map((k) =>
    tvSizePx(TV_ROW[k], room.viewport, rem),
  );
  // A number's row is as tall as its cards need, never less than a number's height.
  const numberHeights = Array.from({ length: numberRows }, (_, r) =>
    Math.max(
      tvSizePx(TV_ROW.numbers, room.viewport, rem),
      room.numbers[r] ?? 0,
    ),
  );
  const screen = tvScreenPages(numberHeights, belowHeights, gap, room.height);
  // Pinned numbers leave the rows under them what they measure, a notice under a figure included.
  const starts =
    screen.pinned && room.left > 0 && belowKinds.length > 0
      ? tvRowPages(belowHeights, gap, room.left).map((s) => s + numberRows)
      : screen.starts;
  const totalRows = numberRows + belowKinds.length;
  // The pages of rows share the stop's time as a list's pages do (`pageAt`), and a list on one of
  // them pages its own rows within that page's share.
  const stop = useTvPaging();
  const [drawnAt] = useState(() => Date.now());
  const origin = stop.startedAt ?? drawnAt;
  const pages = starts.length;
  const [now, setNow] = useState(() => Date.now());
  // A new stop or a new count of pages reads the clock again before the browser paints.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each of these is a reason to read the clock again.
  useLayoutEffect(() => {
    setNow(Date.now());
  }, [origin, stop.seconds, pages]);
  useEffect(() => {
    const wait = nextPageIn(now - origin, stop.seconds, pages);
    if (wait === null) return;
    const at = now + wait;
    const handle = setTimeout(
      () => setNow(Math.max(Date.now(), at)),
      Math.max(0, at - Date.now()),
    );
    return () => clearTimeout(handle);
  }, [now, origin, stop.seconds, pages]);
  const page = pageAt(now - origin, stop.seconds, pages);
  const from = starts[page] ?? 0;
  const to = starts[page + 1] ?? totalRows;
  // Whether the screen's row `r` (the numbers' first) is on the page shown.
  const rowOn = (r: number) =>
    (r < numberRows && screen.pinned) || (r >= from && r < to);
  const share = stop.seconds / pages;
  const pageStartedAt =
    pages > 1
      ? origin +
        Math.floor(Math.max(0, now - origin) / (share * 1000)) * share * 1000
      : null;
  const pagePaging = useMemo<TvPaging | null>(
    () =>
      pageStartedAt === null
        ? null
        : { seconds: share, startedAt: pageStartedAt },
    [share, pageStartedAt],
  );
  const kindsOnPage = new Set(
    belowKinds.filter((_, i) => rowOn(i + numberRows)),
  );
  const numbersOnPage = Array.from({ length: numberRows }, (_, r) => r).filter(
    rowOn,
  ).length;
  // The band that takes what the others leave on this page: the lists, else the series, else the
  // numbers.
  const grower = kindsOnPage.has("lists")
    ? "lists"
    : kindsOnPage.has("series")
      ? "series"
      : "numbers";
  const vars = {
    "--tv-number-row": tvSizeCss(TV_ROW.numbers, "dvh"),
    "--tv-row-min": tvSizeCss(TV_ROW.lists, "dvh"),
    "--tv-series-row": tvSizeCss(TV_ROW.series, "dvh"),
    "--tv-gap": tvSizeCss(TV_GAP, "vw"),
  };
  const cards = (
    band: (typeof bands)[number],
    onPage: (i: number) => boolean,
  ) =>
    band.panels.map((panel, i) => (
      <TvComparisonContext.Provider
        key={`${dashboard.id}:${panel.id}:${panel.updatedAt}`}
        value={comparisonOf(panel.id)}
      >
        {/* A card off the page stays mounted with its figures, out of the layout. */}
        <div
          className={onPage(i) ? "contents" : "hidden"}
          data-tv-off={onPage(i) ? undefined : ""}
        >
          <PanelCard
            key={`${dashboard.id}:${panel.id}:${panel.updatedAt}`}
            dashboardId={dashboard.id}
            fetchData={fetchData}
            panel={panel}
            window={window}
            tick={tick}
            editing={false}
            first={false}
            last={false}
            onEdit={() => {}}
            onDelete={() => {}}
            onMove={() => {}}
            onResize={() => {}}
            tv
            kept={kept}
            period={dashboard.defaultRange}
            onRead={(ok) => onRead(ok, dashboard.id, panel.id)}
            tvSpan={band.spans[i]}
          />
        </div>
      </TvComparisonContext.Provider>
    ));
  return (
    // Three bands (tv-layout.ts): numbers short on top, the lists tall in the band that takes the
    // rest of the height, the series at the bottom. Nothing on a TV scrolls: the rows of cards below
    // the numbers that do not fit at a readable height are paged through within the stop's time.
    <div
      className={cn(
        "absolute inset-0 flex flex-col gap-[clamp(0.75rem,1vw,2rem)] overflow-y-auto transition-opacity ease-in-out motion-reduce:transition-none md:overflow-hidden",
        visible ? "opacity-100" : "pointer-events-none opacity-0",
      )}
      style={{ transitionDuration: `${FADE_MS}ms` }}
      aria-hidden={visible ? undefined : true}
      inert={visible ? undefined : true}
      data-tv-layer={visible ? "on-screen" : "next"}
      data-tv-pages={pages > 1 ? pages : undefined}
      data-tv-page={pages > 1 ? page + 1 : undefined}
      ref={layer}
    >
      {numbers && (
        <div
          className={cn(
            "grid grid-cols-1 gap-[var(--tv-gap)]",
            numbersOnPage === 0 && "hidden",
            screen.pinned
              ? // Never narrower than a currency figure at its smallest, so a narrower screen puts
                // fewer numbers in a row and wraps the rest, and never more than six a row
                // (tvNumberColumns, which the pages are worked out with).
                "md:[grid-template-columns:repeat(auto-fit,minmax(max(clamp(12rem,14vw,24rem),calc((100%_-_5*var(--tv-gap))/6)),1fr))]"
              : // Paged with the rows under them: as many to a row as the pages were worked out with.
                "md:[grid-template-columns:repeat(var(--tv-columns),minmax(0,1fr))]",
            grower === "numbers"
              ? // Numbers alone on the page fill it: each row at least what it was paged with, the rest
                // shared.
                "flex-1 auto-rows-[minmax(var(--tv-number-row),auto)] md:min-h-0 md:[grid-template-rows:var(--tv-number-tracks)]"
              : // At least this tall, and taller when a card's notice needs it.
                "shrink-0 auto-rows-[minmax(var(--tv-number-row),auto)]",
          )}
          style={
            {
              ...vars,
              "--tv-columns": numberColumns,
              "--tv-rows": Math.max(1, numbersOnPage),
              "--tv-number-tracks":
                numberHeights
                  .filter((_, r) => rowOn(r))
                  // A row taller than the screen has a page of its own and shrinks to it.
                  .map(
                    (h) =>
                      `minmax(${room.height > 0 ? Math.min(h, room.height) : h}px,1fr)`,
                  )
                  .join(" ") || "minmax(0,1fr)",
            } as CSSProperties
          }
          data-tv-band="numbers"
          ref={numbersBox}
        >
          {cards(numbers, (i) => rowOn(Math.floor(i / numberColumns)))}
        </div>
      )}
      {below.length > 0 && (
        <div
          ref={rest}
          className={cn(
            "flex flex-col gap-[clamp(0.75rem,1vw,2rem)] md:min-h-0 md:flex-1",
            kindsOnPage.size === 0 && "hidden",
          )}
          data-tv-rest
        >
          <TvPagingContext.Provider value={pagePaging ?? stop}>
            {below.map((band) => {
              const offset = numberRows + (firstRow.get(band.kind) ?? 0);
              const rows = tvRowsOf(band).map((r) => r + offset);
              const onPage = (i: number) => rowOn(rows[i] ?? 0);
              const shown = new Set(rows.filter(rowOn)).size;
              const grows = band.kind === grower;
              return (
                <div
                  key={band.kind}
                  className={cn(
                    "grid grid-cols-1 gap-[var(--tv-gap)] md:[grid-template-columns:repeat(var(--tv-columns),minmax(0,1fr))]",
                    shown === 0 && "hidden",
                    grows
                      ? // Its rows share the band whole, so no card is taller than its share.
                        cn(
                          "flex-1 md:min-h-0 md:[grid-template-rows:repeat(var(--tv-rows),minmax(0,1fr))]",
                          band.kind === "lists"
                            ? "auto-rows-[minmax(var(--tv-row-min),auto)]"
                            : "auto-rows-[minmax(var(--tv-series-row),auto)]",
                        )
                      : // A chart keeps a readable height: its plot stays above 200px on a 1080p screen.
                        "shrink-0 auto-rows-[var(--tv-series-row)] md:[grid-template-rows:repeat(var(--tv-rows),var(--tv-series-row))]",
                  )}
                  style={
                    {
                      ...vars,
                      "--tv-columns": band.columns,
                      "--tv-rows": Math.max(1, shown),
                    } as CSSProperties
                  }
                  data-tv-band={band.kind}
                >
                  {cards(band, onPage)}
                </div>
              );
            })}
          </TvPagingContext.Provider>
        </div>
      )}
    </div>
  );
});
