import { TriangleAlert } from "lucide-react";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Modal,
  Skeleton,
  useModalController,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { cn } from "@/client/lib/utils";
import type {
  RowThemes,
  RowThemesMonitor,
} from "@/modules/dashboards/row-themes";
import { useFlagLabel } from "./flagLabel";
import type { PeriodWindow } from "./period";
import { useOpenThemeConversations } from "./ThemeConversations";

// The occurrence themes of one row of a panel of conversations grouped by an attribute
// (docs/dashboards.md, "Themes of a row"): for each monitor over the panel's inboxes, the themes the
// row's conversations of the period are in, with how many of them each holds, whether it is flagged
// and whether it is critical. A theme opens its conversations (ThemeConversations.tsx).

// What a row opens: its value, and the name the panel shows it by.
export interface RowTarget {
  value: string;
  name: string;
}

// How the dialog asks for a row's themes. The console reads by the dashboard's id; the page at the
// public address reads by the address (PublicDashboardPage.tsx).
export type RowThemesFetcher = (
  panelId: string,
  value: string,
  window: PeriodWindow,
) => Promise<{ data: RowThemes | null; error: unknown }>;

const OpenRowContext = createContext<((row: RowTarget) => void) | null>(null);

// The opener a table calls with its row; null outside a panel card (a TV, a preview).
export function useOpenRowThemes(): ((row: RowTarget) => void) | null {
  return useContext(OpenRowContext);
}

export function RowThemesProvider({
  dashboardId,
  panelId,
  window,
  fetchRowThemes,
  children,
}: {
  dashboardId: string;
  panelId: string;
  window: PeriodWindow;
  fetchRowThemes?: RowThemesFetcher;
  children: ReactNode;
}) {
  const modal = useModalController<RowTarget>();
  const fetcher: RowThemesFetcher =
    fetchRowThemes ??
    (async (panel, value, w) => {
      const res = await api.api.v1
        .dashboards({ id: dashboardId })
        .panels({ panelId: panel })
        ["row-themes"].get({ query: { ...w, value } });
      return { data: res.data ?? null, error: res.error };
    });
  return (
    <OpenRowContext.Provider value={modal.open}>
      {children}
      <RowThemesDialog
        modal={modal}
        panelId={panelId}
        window={window}
        fetcher={fetcher}
      />
    </OpenRowContext.Provider>
  );
}

type Load =
  | { status: "loading" }
  | { status: "ready"; rows: RowThemes }
  | { status: "error"; message: string | null };

function RowThemesDialog({
  modal,
  panelId,
  window,
  fetcher,
}: {
  modal: ReturnType<typeof useModalController<RowTarget>>;
  panelId: string;
  window: PeriodWindow;
  fetcher: RowThemesFetcher;
}) {
  const { t } = useTranslation();
  const row = modal.isOpen ? modal.payload : undefined;
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const generation = useRef(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  // The period the panel shows when the row was clicked: a refresh of the card does not move it.
  const windowRef = useRef(window);
  windowRef.current = window;

  useEffect(() => {
    if (!row) return;
    const mine = ++generation.current;
    setLoad({ status: "loading" });
    fetcherRef
      .current(panelId, row.value, windowRef.current)
      .then(({ data, error }) => {
        if (mine !== generation.current) return;
        if (error || !data)
          setLoad({ status: "error", message: apiErrorMessage(error) });
        else setLoad({ status: "ready", rows: data });
      })
      .catch((error: unknown) => {
        if (mine !== generation.current) return;
        setLoad({ status: "error", message: apiErrorMessage(error) });
      });
  }, [row, panelId]);

  return (
    <Modal
      modal={modal}
      size="lg"
      title={
        row
          ? row.name === row.value
            ? row.name
            : `${row.name} (${row.value})`
          : t("dashboards.rowThemes.title", "Occurrence themes")
      }
      description={t(
        "dashboards.rowThemes.description",
        "The occurrence themes of this row's conversations in the panel's period.",
      )}
    >
      <div className="flex flex-col gap-5" data-row-themes>
        {load.status === "loading" && (
          <div role="status" className="flex flex-col gap-2">
            <span className="sr-only">{t("common.loading", "Loading…")}</span>
            <Skeleton className="h-6 w-1/3" />
            <Skeleton className="h-24 w-full" />
          </div>
        )}
        {load.status === "error" && (
          <p
            className="text-error flex items-center gap-2 text-sm"
            role="alert"
          >
            <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
            {load.message ??
              t("dashboards.rowThemes.loadError", "Could not load the themes.")}
          </p>
        )}
        {load.status === "ready" && load.rows.monitors.length === 0 && (
          <p className="text-text-muted text-sm" data-row-themes-empty>
            {t(
              "dashboards.rowThemes.noMonitor",
              "No occurrence monitor reads this panel's inboxes.",
            )}
          </p>
        )}
        {load.status === "ready" &&
          load.rows.monitors.map((m) => (
            <MonitorSection key={m.id} monitor={m} />
          ))}
      </div>
    </Modal>
  );
}

function MonitorSection({ monitor }: { monitor: RowThemesMonitor }) {
  const { t } = useTranslation();
  const flagLabel = useFlagLabel();
  const openTheme = useOpenThemeConversations();
  // A critical theme stands out only once flagged, as on the themes panel (docs/dashboards.md,
  // "Critical themes").
  const alarm = (th: RowThemesMonitor["themes"][number]) =>
    th.critical && th.flags.length > 0;
  const headingId = `row-themes-monitor-${monitor.id}`;
  return (
    <section
      aria-labelledby={headingId}
      data-row-themes-monitor={monitor.id}
      className="flex flex-col gap-2"
    >
      <div>
        <h3 id={headingId} className="text-text-primary text-sm font-semibold">
          {monitor.name}
        </h3>
        <p className="text-text-muted text-xs" data-row-themes-count>
          {t(
            "dashboards.rowThemes.themed",
            "{{themed}} of the row's {{count}} conversations in the monitor's inboxes are in a theme.",
            { themed: monitor.themed, count: monitor.conversations },
          )}
        </p>
      </div>
      {monitor.themes.length === 0 ? (
        <p className="text-text-muted text-sm" data-row-themes-empty>
          {t(
            "dashboards.rowThemes.none",
            "None of this row's conversations is in a theme of this monitor.",
          )}
        </p>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-border text-text-muted border-b text-left text-xs">
              <th className="py-1.5 pr-3 font-medium">
                {t("dashboards.column.theme", "Theme")}
              </th>
              <th className="py-1.5 pr-3 text-right font-medium whitespace-nowrap">
                {t("dashboards.rowThemes.conversations", "Of this row")}
              </th>
              <th className="py-1.5 font-medium">
                {t("dashboards.column.flags", "Why")}
              </th>
            </tr>
          </thead>
          <tbody>
            {monitor.themes.map((th) => (
              <tr
                key={th.id}
                data-row-theme={th.id}
                data-flagged={th.flags.length > 0 ? "true" : undefined}
                data-critical={alarm(th) ? "true" : undefined}
                className={cn("border-border border-b last:border-b-0", {
                  "bg-warning-soft": th.flags.length > 0 && !alarm(th),
                  "bg-error-soft": alarm(th),
                })}
              >
                <td className="text-text-primary py-1.5 pr-3 align-top">
                  {openTheme ? (
                    <button
                      type="button"
                      onClick={() =>
                        openTheme({
                          id: th.id,
                          title: th.title,
                          critical: alarm(th),
                          monitorId: monitor.id,
                        })
                      }
                      className={cn(
                        "text-left hover:underline focus-visible:underline",
                        alarm(th) && "font-semibold",
                      )}
                      aria-label={t(
                        "dashboards.themeList.openTheme",
                        "{{title}}: see its conversations",
                        { title: th.title },
                      )}
                    >
                      {th.title}
                    </button>
                  ) : (
                    <span className={cn(alarm(th) && "font-semibold")}>
                      {th.title}
                    </span>
                  )}
                </td>
                <td
                  className="text-text-primary py-1.5 pr-3 text-right align-top font-semibold tabular-nums"
                  data-row-theme-count
                >
                  {th.conversations}
                </td>
                <td className="py-1.5 align-top">
                  <span className="flex flex-wrap gap-1">
                    {alarm(th) && (
                      <span
                        data-critical-badge
                        className="bg-error text-bg-primary inline-flex items-center rounded-sm px-1.5 py-0.5 text-xs leading-none font-semibold"
                      >
                        {t("dashboards.themes.critical", "Critical")}
                      </span>
                    )}
                    {th.flags.map((f) => (
                      <Badge key={f} variant="warning">
                        {flagLabel(f)}
                      </Badge>
                    ))}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
