import {
  ArrowDown,
  ArrowUp,
  CircleSlash,
  Pencil,
  RefreshCw,
  Trash2,
  TriangleAlert,
  WifiOff,
} from "lucide-react";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button, Card, Select, Skeleton, Tooltip } from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { cn } from "@/client/lib/utils";
import type { PanelResult } from "@/modules/dashboards/query";
import {
  PANEL_WIDTHS,
  type PanelWidth,
} from "@/modules/dashboards/query-schema";
import { isEmptyResult, PanelView } from "./PanelView";
import type { PeriodWindow } from "./period";
import { type RowThemesFetcher, RowThemesProvider } from "./RowThemes";
import {
  type ThemeConversationsFetcher,
  ThemeConversationsProvider,
} from "./ThemeConversations";
import { useTvOffline } from "./tv";
import { tvBandOf } from "./tv-layout";
import type { Panel } from "./types";

// One panel on the grid: it asks for its own figures, so a panel past the metrics budget shows its
// own refusal and every other panel still renders (docs/dashboards.md).

export const WIDTH_CLASS: Record<PanelWidth, string> = {
  third: "md:col-span-2",
  half: "md:col-span-3",
  two_thirds: "md:col-span-4",
  full: "md:col-span-6",
};

export function useWidthLabels(): Record<PanelWidth, string> {
  const { t } = useTranslation();
  return {
    third: t("dashboards.width.third", "A third"),
    half: t("dashboards.width.half", "Half"),
    two_thirds: t("dashboards.width.twoThirds", "Two thirds"),
    full: t("dashboards.width.full", "Full width"),
  };
}

type State =
  | { status: "loading" }
  | {
      status: "ready";
      result: PanelResult;
      // The definition the server computed the figures from, when it sent one: it wins over the
      // card's own copy, which another admin may have changed since this screen loaded.
      definition?: Pick<Panel, "title" | "visualization" | "query">;
      // The period the figures were read over: a row opens its themes over it, not over a period
      // whose figures are still on their way (RowThemes.tsx).
      window?: PeriodWindow;
    }
  | { status: "broken" }
  | { status: "error"; message: string | null }
  // TV only: the first read failed, so there are no figures to keep; the screen waits for the next.
  | { status: "waiting"; since: number };

// How a card asks for its figures. The console reads by the dashboard's id; the page at the public
// address reads by the address (PublicDashboardPage.tsx), through the same card.
export type PanelDataFetcher = (
  panelId: string,
  window: PeriodWindow,
) => Promise<{
  data: {
    result: unknown;
    broken: boolean;
    panel?: Pick<Panel, "title" | "visualization" | "query">;
  } | null;
  error: unknown;
}>;

// TV mode: a panel's last figures, kept by the screen rather than by the card, so a stop the rotation
// comes back to shows them even when its first read on the way back fails. By dashboard and panel, and
// only for the panel's same version and the same period: an edited panel's old figures, or the last
// 24 hours under a "Today" label, are not its figures.
export interface KeptFigures {
  updatedAt: string;
  period: string | undefined;
  result: PanelResult;
  definition?: Pick<Panel, "title" | "visualization" | "query">;
  readAt: number;
}
export type KeptFiguresStore = Map<string, KeptFigures>;

interface PanelCardProps {
  dashboardId: string;
  fetchData?: PanelDataFetcher;
  // How a themes row asks for its conversations; absent, the console's route.
  fetchThemeConversations?: ThemeConversationsFetcher;
  // How a row of a panel grouped by an attribute asks for its themes; absent, the console's route.
  fetchRowThemes?: RowThemesFetcher;
  panel: Panel;
  window: PeriodWindow;
  // Bumped by the dashboard's auto-refresh: a new value asks again.
  tick: number;
  editing: boolean;
  first: boolean;
  last: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onMove: (direction: -1 | 1) => void;
  onResize: (width: PanelWidth) => void;
  // TV mode: a failed read keeps the last figures on screen, marked with since when they are old,
  // and every read reports how it went, so the screen's header can say when it last refreshed.
  tv?: boolean;
  onRead?: (ok: boolean) => void;
  kept?: KeptFiguresStore;
  // The period the figures answer for, by name: a failed read keeps figures only of the same one.
  period?: string;
  // TV: how many of its band's tracks the card takes (tv-layout.ts).
  tvSpan?: number;
}

export function PanelCard({
  dashboardId,
  fetchData,
  fetchThemeConversations,
  fetchRowThemes,
  panel,
  window,
  tick,
  editing,
  first,
  last,
  onEdit,
  onDelete,
  onMove,
  onResize,
  tv = false,
  onRead,
  kept,
  period,
  tvSpan = 1,
}: PanelCardProps) {
  const { t, i18n } = useTranslation();
  const widthLabels = useWidthLabels();
  const keptKey = `${dashboardId}:${panel.id}`;
  const remembered = (() => {
    const k = tv ? kept?.get(keptKey) : undefined;
    return k && k.updatedAt === String(panel.updatedAt) && k.period === period
      ? k
      : undefined;
  })();
  const [state, setState] = useState<State>(() =>
    remembered
      ? {
          status: "ready",
          result: remembered.result,
          definition: remembered.definition,
        }
      : { status: "loading" },
  );
  // TV mode: when the figures on screen were read, and since when reads have been failing.
  const [readAt, setReadAt] = useState<number | null>(
    remembered?.readAt ?? null,
  );
  const [offlineSince, setOfflineSince] = useState<number | null>(null);
  const screenOffline = useTvOffline();
  const onReadRef = useRef(onRead);
  onReadRef.current = onRead;
  // A card that left the screen does not report the answer of a request it no longer waits for. Set in
  // the effect, not at render, so a mount the dev strict mode replays comes back alive.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // A refresh keeps the figures on screen until the new ones arrive; only the first load skeletons.
  const hasData = useRef(remembered !== undefined);
  // The period of the figures on screen, which a failed read of another period does not keep.
  const shownPeriod = useRef(remembered ? period : undefined);

  // Each request takes a number; only the latest may write, so a slow answer for the previous period
  // cannot land over the figures of the one now selected.
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    const settle = (next: State) => {
      if (mine !== generation.current) return;
      if (next.status === "error" && mounted.current)
        onReadRef.current?.(false);
      // A screen on a wall keeps what it last read: the figures stay, with since when they are old.
      if (
        tv &&
        hasData.current &&
        shownPeriod.current === period &&
        next.status === "error"
      ) {
        setOfflineSince((s) => s ?? Date.now());
        return;
      }
      // A screen across a room never shows a console error: with nothing read yet, it says it waits.
      if (tv && next.status === "error") {
        hasData.current = false;
        setReadAt(null);
        setOfflineSince(null);
        setState({ status: "waiting", since: Date.now() });
        return;
      }
      setState(next);
    };
    // Another period's figures are not this one's, even while its read is on the way: they leave now.
    if (tv && hasData.current && shownPeriod.current !== period) {
      hasData.current = false;
      setReadAt(null);
      setOfflineSince(null);
    }
    if (!hasData.current) settle({ status: "loading" });
    try {
      const { data, error } = fetchData
        ? await fetchData(panel.id, window)
        : await api.api.v1
            .dashboards({ id: dashboardId })
            .panels({ panelId: panel.id })
            .data.get({ query: window });
      if (error || !data) {
        settle({ status: "error", message: apiErrorMessage(error) });
        return;
      }
      if (data.broken || !data.result) {
        if (mine === generation.current && mounted.current)
          kept?.delete(keptKey);
        // The server answered: the TV is online, and a layer coming in need not wait on this panel.
        if (mine === generation.current && mounted.current)
          onReadRef.current?.(true);
        settle({ status: "broken" });
        return;
      }
      if (mine !== generation.current) return;
      hasData.current = true;
      shownPeriod.current = period;
      if (mounted.current) onReadRef.current?.(true);
      const at = Date.now();
      // Only a card still on screen writes: a request its card left behind may answer after a newer
      // one of the same panel, and would put older figures back as the latest.
      if (tv && mounted.current) {
        kept?.set(keptKey, {
          updatedAt: String(panel.updatedAt),
          result: data.result as PanelResult,
          definition: data.panel,
          period,
          readAt: at,
        });
      }
      setReadAt(at);
      setOfflineSince(null);
      setState({
        status: "ready",
        result: data.result as PanelResult,
        definition: data.panel,
        window,
      });
    } catch (e) {
      settle({ status: "error", message: apiErrorMessage(e) });
    }
  }, [
    dashboardId,
    fetchData,
    panel.id,
    panel.updatedAt,
    window,
    tv,
    kept,
    keptKey,
    period,
  ]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` and `panel.updatedAt` are re-read triggers.
  useEffect(() => {
    void load();
  }, [load, tick, panel.updatedAt]);

  return (
    <Card
      className={cn(
        "flex min-w-0 flex-col gap-3",
        // TV: the screen's bands place the card (tv-layout.ts), not the admin's width.
        !tv && WIDTH_CLASS[panel.width],
        tv &&
          "@container gap-[clamp(0.5rem,0.6vw,1.25rem)] overflow-hidden shadow-sm",
        tv &&
          (tvBandOf(panel.visualization) === "lists"
            ? // A list takes its row's height, so the cards of a row line up and a short list leaves
              // room inside its own card rather than a gap in the grid; the rows that do not fit come
              // a page at a time (PanelView, useTvRowPages). On the tracks the band worked out for it
              // (tv-layout.ts), so a shorter last row's cards share its whole width.
              "min-h-0 self-stretch p-[clamp(1rem,1.1vw,2rem)] md:[grid-column:span_var(--tv-span)/span_var(--tv-span)]"
            : // Anything else fills its row, stretched rather than at 100%, which a row that grows with
              // its content would leave unresolved. Not a size container: a notice that wraps under the
              // title (offline) must be able to make the card, and its row, taller instead of clipping
              // the figure. The figure's own box is the container it sizes itself by (PanelView).
              "self-stretch p-[clamp(1rem,1.1vw,2rem)]"),
      )}
      data-panel-id={panel.id}
      data-width={panel.width}
      style={tv ? ({ "--tv-span": tvSpan } as CSSProperties) : undefined}
    >
      <header className="flex flex-col gap-2">
        {editing && (
          <div className="border-border flex items-center gap-1 border-b pb-2">
            <Tooltip content={t("dashboards.moveUp", "Move earlier")}>
              <button
                type="button"
                className="text-text-muted hover:bg-bg-hover rounded p-1 disabled:opacity-40"
                onClick={() => onMove(-1)}
                disabled={first}
                aria-label={t("dashboards.moveUp", "Move earlier")}
              >
                <ArrowUp className="h-4 w-4" aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content={t("dashboards.moveDown", "Move later")}>
              <button
                type="button"
                className="text-text-muted hover:bg-bg-hover rounded p-1 disabled:opacity-40"
                onClick={() => onMove(1)}
                disabled={last}
                aria-label={t("dashboards.moveDown", "Move later")}
              >
                <ArrowDown className="h-4 w-4" aria-hidden="true" />
              </button>
            </Tooltip>
            <span className="flex-1" />
            <div className="w-36 flex-none">
              <Select
                aria-label={t("dashboards.panelWidth", "Panel width")}
                value={panel.width}
                onChange={(e) => onResize(e.target.value as PanelWidth)}
              >
                {PANEL_WIDTHS.map((w) => (
                  <option key={w} value={w}>
                    {widthLabels[w]}
                  </option>
                ))}
              </Select>
            </div>
            <Tooltip content={t("dashboards.editPanel", "Edit panel")}>
              <button
                type="button"
                className="text-text-muted hover:bg-bg-hover rounded p-1"
                onClick={onEdit}
                aria-label={t("dashboards.editPanel", "Edit panel")}
              >
                <Pencil className="h-4 w-4" aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content={t("dashboards.removePanel", "Remove panel")}>
              <button
                type="button"
                className="text-error hover:bg-error-soft rounded p-1"
                onClick={onDelete}
                aria-label={t("dashboards.removePanel", "Remove panel")}
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        )}
        <div
          className={cn(
            "min-w-0",
            // TV: the note beside the title, wrapping under it only when the card is too narrow; under
            // the figures it would take the height they size themselves to, and end up under them.
            tv &&
              "flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1",
          )}
        >
          <h3
            className={cn(
              "truncate",
              tv
                ? "text-text-secondary text-[clamp(0.9rem,1vw,1.6rem)] leading-tight font-semibold tracking-wider uppercase"
                : "text-text-primary text-sm font-medium",
            )}
          >
            {state.status === "ready" && state.definition
              ? state.definition.title
              : panel.title}
          </h3>
          {tv && offlineSince !== null && readAt !== null && (
            <p
              className="text-warning text-[clamp(0.75rem,0.8vw,1.2rem)]"
              data-offline-since={offlineSince}
            >
              {screenOffline
                ? // The header already says since when the screen is offline; the card keeps the time
                  // its own figures are from, which a stop the rotation came back to does not share.
                  t("dashboards.tv.panelFiguresAt", "Figures from {{at}}", {
                    at: clock(readAt, i18n.language),
                  })
                : t(
                    "dashboards.tv.panelOffline",
                    "Offline since {{since}}. These figures are from {{at}}.",
                    {
                      since: clock(offlineSince, i18n.language),
                      at: clock(readAt, i18n.language),
                    },
                  )}
            </p>
          )}
          {panel.description && !tv && (
            <p className="text-text-muted mt-0.5 text-xs">
              {panel.description}
            </p>
          )}
        </div>
      </header>

      {tv ? (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <PanelBody state={state} panel={panel} tv />
        </div>
      ) : (
        <ThemeConversationsProvider
          dashboardId={dashboardId}
          panelId={panel.id}
          fetchThemeConversations={fetchThemeConversations}
        >
          <RowThemesProvider
            dashboardId={dashboardId}
            panelId={panel.id}
            window={
              state.status === "ready" && state.window ? state.window : window
            }
            fetchRowThemes={fetchRowThemes}
          >
            <PanelBody state={state} panel={panel} onRetry={load} />
          </RowThemesProvider>
        </ThemeConversationsProvider>
      )}
    </Card>
  );
}

export function clock(at: number, lang: string): string {
  return new Date(at).toLocaleTimeString(lang, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function PanelBody({
  state,
  panel,
  onRetry,
  tv = false,
}: {
  state: State;
  panel: Pick<Panel, "visualization" | "query">;
  onRetry?: () => void;
  tv?: boolean;
}) {
  const { t, i18n } = useTranslation();
  // TV: a panel still waiting for its first figures (past a rotation change's 4 s cap) keeps its
  // title over a quiet card and fills in when they answer; the screen never shows the console's
  // loading state.
  if (state.status === "loading" && tv) {
    return (
      <div className="min-h-0 flex-1" data-tv-pending aria-hidden="true" />
    );
  }
  if (state.status === "loading") {
    return (
      <div role="status" className="flex flex-col gap-2">
        <span className="sr-only">{t("common.loading", "Loading…")}</span>
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
  }
  if (state.status === "waiting") {
    return (
      <p
        className="text-text-muted flex items-center gap-2"
        data-tv-waiting={state.since}
      >
        <WifiOff className="h-[1em] w-[1em] shrink-0" aria-hidden="true" />
        {t(
          "dashboards.tv.waiting",
          "No figures yet: the last read failed at {{at}}. Trying again on the next refresh.",
          { at: clock(state.since, i18n.language) },
        )}
      </p>
    );
  }
  if (state.status === "broken") {
    return (
      <p className="text-warning flex items-center gap-2 text-sm">
        <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
        {t(
          "dashboards.broken",
          "This panel was saved by another version and can no longer be read. Edit it to choose its data again.",
        )}
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <div className="flex flex-col items-start gap-2 text-sm" role="alert">
        <p className="text-error flex items-center gap-2">
          <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
          {state.message ??
            t("dashboards.loadError", "Could not load this panel.")}
        </p>
        {onRetry && (
          <Button variant="secondary" size="sm" onClick={onRetry}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {t("common.retry", "Retry")}
          </Button>
        )}
      </div>
    );
  }
  if (isEmptyResult(state.result, state.definition?.query ?? panel.query)) {
    return (
      <p className="text-text-muted flex items-center gap-2 py-6 text-sm">
        <CircleSlash className="h-4 w-4 shrink-0" aria-hidden="true" />
        {t(
          "dashboards.empty",
          "Nothing matches this panel in the period. Check its filters, or pick a longer period.",
        )}
      </p>
    );
  }
  return (
    <PanelView
      result={state.result}
      visualization={(state.definition ?? panel).visualization}
      query={(state.definition ?? panel).query}
    />
  );
}

export type { State as PanelState };
