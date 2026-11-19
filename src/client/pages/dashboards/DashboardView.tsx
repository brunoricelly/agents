import {
  Check,
  LayoutDashboard,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  Share2,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate, useParams } from "react-router";
import {
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  EmptyState,
  Modal,
  PageContainer,
  SegmentedControl,
  useModalController,
  useToast,
} from "@/client/components";
import { useBreadcrumbLabel } from "@/client/contexts/BreadcrumbContext";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import type { InboxOption } from "@/client/lib/inboxOption";
import type {
  DashboardRange,
  PanelWidth,
} from "@/modules/dashboards/query-schema";
import { DashboardSettingsModal } from "./DashboardSettingsModal";
import { PanelCard } from "./PanelCard";
import { PanelEditorModal } from "./PanelEditorModal";
import { periodWindow, RANGE_OPTIONS, useRangeLabels } from "./period";
import type { Dashboard, Panel } from "./types";
import { ViewerAccess } from "./ViewerAccess";

// One dashboard: its panels on a six-column grid (one column on a phone), read over the period the
// viewer picks. Editing is a mode of the same screen, so what the admin arranges is what the viewer
// sees, and nothing is hidden behind a separate builder.

export function DashboardView() {
  const { t } = useTranslation();
  const { slug = "" } = useParams();
  const navigate = useNavigate();
  const { showToast } = useToast();
  const rangeLabels = useRangeLabels();

  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [range, setRange] = useState<DashboardRange | null>(null);
  const [editing, setEditing] = useState(false);
  // The window is cut once per period choice and per refresh, not per render: every panel must read
  // the same instants, or two panels of one screen would disagree about "now".
  const [tick, setTick] = useState(0);
  const [inboxes, setInboxes] = useState<InboxOption[]>([]);

  useBreadcrumbLabel(
    slug ? `/dashboards/${slug}` : null,
    dashboard?.name ?? null,
  );

  const panelModal = useModalController<{ panel: Panel | null }>();
  const settingsModal = useModalController<{ dashboard: Dashboard | null }>();
  const confirm = useModalController<ConfirmPayload>();
  const shareModal = useModalController<{ dashboardId: string }>();
  const [shareBusy, setShareBusy] = useState(false);

  // Only the latest request may write: switching dashboards while one loads must not show the previous.
  const generation = useRef(0);
  // Layout writes sent and not yet answered, and the dashboard they write to (see `enqueue`).
  const pendingWrites = useRef(0);
  const writingTo = useRef<string | null>(null);
  // The address on screen now. A reload that a write schedules can run after the address changed (a
  // rename moves it), and it must load the dashboard on screen, not the one at the old address.
  const currentSlug = useRef(slug);
  currentSlug.current = slug;

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setError(false);
    try {
      const { data, error: err } = await api.api.v1.dashboards
        .slug({ slug: currentSlug.current })
        .get();
      if (mine !== generation.current) return;
      // NOTE: a read of the dashboard whose layout writes are still queued would draw it without them;
      // the read the queue makes when it empties is the one that counts. Another dashboard draws.
      if (pendingWrites.current > 0 && data?.dashboard.id === writingTo.current)
        return;
      if (err?.status === 404) {
        setNotFound(true);
        return;
      }
      if (err || !data) {
        setError(true);
        return;
      }
      setNotFound(false);
      setDashboard(data.dashboard);
    } catch {
      if (mine === generation.current) setError(true);
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `slug` is the trigger; load reads it by ref.
  useEffect(() => {
    setLoading(true);
    setRange(null);
    void load();
  }, [slug, load]);

  useEffect(() => {
    void api.api.v1.metrics["filter-options"]
      .get()
      .then((r) => {
        if (r.data) setInboxes(r.data.inboxes);
      })
      .catch(() => {});
  }, []);

  // A refresh reads the panels' figures and the dashboard itself, so a panel another admin changed or
  // added since this screen loaded is drawn as it is now.
  const refresh = useCallback(() => {
    setTick((n) => n + 1);
    void load();
  }, [load]);

  const activeRange: DashboardRange = range ?? dashboard?.defaultRange ?? "24h";
  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` re-cuts the window on refresh.
  const window = useMemo(() => periodWindow(activeRange), [activeRange, tick]);

  // NOTE: auto-refresh pauses while editing, so a panel does not reload under the admin's cursor, and while
  // the tab is hidden, so a forgotten tab does not keep the metrics database busy.
  useEffect(() => {
    const seconds = dashboard?.refreshSeconds ?? 0;
    if (!seconds || editing) return;
    const handle = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, seconds * 1000);
    return () => clearInterval(handle);
  }, [dashboard?.refreshSeconds, editing, refresh]);

  const panels = dashboard?.panels ?? [];

  // Order and width writes go out one at a time, in the order the admin made them: two quick moves
  // sent at once could land in reverse, and the older order would win.
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  // The screen draws a server read only if it started after the last layout edit. An edit makes every
  // read in flight stale (a read that began before it would draw the layout from before it), and once
  // the queue is empty one read brings the screen to what was saved, failed writes included. Every
  // panel write goes through it, the editor's and a removal too: a resize still queued behind a slow
  // move would otherwise land after the editor's save and undo it. `quiet` leaves the error to the
  // caller, which shows it where the admin is looking.
  const enqueue = (
    write: () => Promise<{ error: unknown }>,
    { quiet = false }: { quiet?: boolean } = {},
  ) => {
    generation.current++;
    writingTo.current = dashboard?.id ?? null;
    pendingWrites.current++;
    const done = writes.current
      .then(write, write)
      .catch((error: unknown) => ({ error }))
      .then((res) => {
        if (res.error && !quiet) {
          showToast(
            apiErrorMessage(res.error) ??
              t("dashboards.saveError", "Could not save."),
            "error",
          );
        }
        if (--pendingWrites.current === 0) void load();
        return res;
      });
    writes.current = done;
    return done;
  };

  async function move(index: number, direction: -1 | 1) {
    if (!dashboard) return;
    const next = [...panels];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(index + direction, 0, moved);
    setDashboard({ ...dashboard, panels: next });
    const order = next.map((p) => p.id);
    await enqueue(() =>
      api.api.v1.dashboards({ id: dashboard.id }).panels.order.put({ order }),
    );
  }

  async function resize(panel: Panel, width: PanelWidth) {
    if (!dashboard) return;
    setDashboard({
      ...dashboard,
      panels: panels.map((p) => (p.id === panel.id ? { ...p, width } : p)),
    });
    await enqueue(() =>
      api.api.v1
        .dashboards({ id: dashboard.id })
        .panels({ panelId: panel.id })
        .patch({ width }),
    );
  }

  function removePanel(panel: Panel) {
    if (!dashboard) return;
    confirm.open({
      title: t("dashboards.removePanelTitle", "Remove panel"),
      message: t(
        "dashboards.removePanelMessage",
        "“{{title}}” will be removed from this dashboard.",
        { title: panel.title },
      ),
      confirmLabel: t("dashboards.removePanel", "Remove panel"),
      danger: true,
      onConfirm: async () => {
        const { error: err } = await enqueue(
          () =>
            api.api.v1
              .dashboards({ id: dashboard.id })
              .panels({ panelId: panel.id })
              .delete(),
          { quiet: true },
        );
        if (err) {
          showToast(
            apiErrorMessage(err) ??
              t("dashboards.deleteError", "Could not remove."),
            "error",
          );
          throw err;
        }
        await load();
      },
    });
  }

  function removeDashboard() {
    if (!dashboard) return;
    confirm.open({
      title: t("dashboards.deleteTitle", "Delete dashboard"),
      message: t(
        "dashboards.deleteMessage",
        "“{{name}}” and its {{count}} panels will be deleted. Links to it stop working. This cannot be undone.",
        { name: dashboard.name, count: panels.length },
      ),
      confirmLabel: t("common.delete", "Delete"),
      danger: true,
      onConfirm: async () => {
        const { error: err } = await api.api.v1
          .dashboards({ id: dashboard.id })
          .delete();
        if (err) {
          showToast(
            apiErrorMessage(err) ??
              t("dashboards.deleteError", "Could not remove."),
            "error",
          );
          throw err;
        }
        navigate("/dashboards", { replace: true });
      },
    });
  }

  if (notFound) {
    return (
      <PageContainer>
        <EmptyState
          icon={LayoutDashboard}
          title={t("dashboards.notFoundTitle", "Dashboard not found")}
          description={t(
            "dashboards.notFoundDescription",
            "It may have been deleted, or its address changed.",
          )}
          action={
            <Link
              to="/dashboards"
              className="text-accent text-sm hover:underline"
            >
              {t("dashboards.backToList", "All dashboards")}
            </Link>
          }
        />
      </PageContainer>
    );
  }

  return (
    <PageContainer size="full" className="space-y-6">
      <ConfirmDialog modal={confirm} />
      <Modal
        modal={shareModal}
        size="lg"
        busy={shareBusy}
        title={t("dashboards.viewers.share", "Share")}
      >
        {shareModal.payload && (
          <ViewerAccess
            dashboardId={shareModal.payload.dashboardId}
            onBusy={setShareBusy}
          />
        )}
      </Modal>
      <PanelEditorModal
        modal={panelModal}
        dashboardId={dashboard?.id ?? ""}
        window={window}
        inboxes={inboxes}
        submit={(write) => enqueue(write, { quiet: true })}
        onSaved={() => void load()}
      />
      <DashboardSettingsModal
        modal={settingsModal}
        onSaved={(saved) => {
          showToast(t("dashboards.saved", "Dashboard saved."), "success");
          if (saved.slug !== slug)
            navigate(`/dashboards/${saved.slug}`, { replace: true });
          else void load();
        }}
      />

      <DataBoundary
        loading={loading}
        error={error}
        onRetry={() => void load()}
        isEmpty={false}
      >
        {dashboard && (
          <>
            <header className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0">
                <Link
                  to="/dashboards"
                  className="text-text-muted hover:text-text-secondary text-xs"
                >
                  {t("dashboards.title", "Dashboards")}
                </Link>
                <h1 className="text-text-primary truncate text-2xl font-bold">
                  {dashboard.name}
                </h1>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <SegmentedControl
                  value={activeRange}
                  onChange={(v) => setRange(v)}
                  aria-label={t("dashboards.period", "Period")}
                  options={RANGE_OPTIONS.map((r) => ({
                    value: r,
                    label: rangeLabels[r],
                  }))}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={refresh}
                  aria-label={t("dashboards.refreshNow", "Refresh now")}
                >
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                </Button>
                {editing ? (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => settingsModal.open({ dashboard })}
                    >
                      <Settings2 className="h-4 w-4" aria-hidden="true" />
                      {t("dashboards.settings", "Dashboard settings")}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={removeDashboard}>
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                      {t("common.delete", "Delete")}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => panelModal.open({ panel: null })}
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      {t("dashboards.addPanel", "Add panel")}
                    </Button>
                    <Button size="sm" onClick={() => setEditing(false)}>
                      <Check className="h-4 w-4" aria-hidden="true" />
                      {t("dashboards.doneEditing", "Done")}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        navigate(
                          `/dashboards/${encodeURIComponent(dashboard.slug)}/tv`,
                        )
                      }
                    >
                      <Monitor className="h-4 w-4" aria-hidden="true" />
                      {t("dashboards.tv.open", "TV mode")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        shareModal.open({ dashboardId: dashboard.id })
                      }
                    >
                      <Share2 className="h-4 w-4" aria-hidden="true" />
                      {t("dashboards.viewers.share", "Share")}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setEditing(true)}
                    >
                      <Pencil className="h-4 w-4" aria-hidden="true" />
                      {t("dashboards.edit", "Edit")}
                    </Button>
                  </>
                )}
              </div>
            </header>

            {panels.length === 0 ? (
              <EmptyState
                icon={LayoutDashboard}
                title={t("dashboards.noPanelsTitle", "No panels yet")}
                description={t(
                  "dashboards.noPanelsDescription",
                  "A panel is one question about your conversations or AI usage, drawn as a number, a series, bars or a table.",
                )}
                action={
                  <Button
                    onClick={() => {
                      setEditing(true);
                      panelModal.open({ panel: null });
                    }}
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                    {t("dashboards.addPanel", "Add panel")}
                  </Button>
                }
              />
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-6">
                {panels.map((panel, i) => (
                  <PanelCard
                    // A new period or a saved edit is a new view: it starts from a skeleton rather
                    // than drawing the old figures under the new query or period.
                    key={`${panel.id}:${activeRange}:${panel.updatedAt}`}
                    dashboardId={dashboard.id}
                    panel={panel}
                    window={window}
                    tick={tick}
                    editing={editing}
                    first={i === 0}
                    last={i === panels.length - 1}
                    onEdit={() => panelModal.open({ panel })}
                    onDelete={() => removePanel(panel)}
                    onMove={(d) => void move(i, d)}
                    onResize={(w) => void resize(panel, w)}
                  />
                ))}
              </div>
            )}
          </>
        )}
      </DataBoundary>
    </PageContainer>
  );
}
