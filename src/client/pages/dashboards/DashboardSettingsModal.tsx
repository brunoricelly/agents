import { ArrowDown, ArrowUp } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  FormField,
  Input,
  Modal,
  ModalCancelButton,
  type ModalController,
  NumberInput,
  numberProblem,
  Select,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { readRefusal } from "@/client/lib/fieldRefusal";
import {
  DASHBOARD_REFRESH_SECONDS,
  type DashboardRange,
  MAX_TV_ROTATION,
  TV_SECONDS_RANGE,
} from "@/modules/dashboards/query-schema";
import { RANGE_OPTIONS, useRangeLabels } from "./period";
import type { Dashboard } from "./types";
import { ViewerAccess } from "./ViewerAccess";

// Creating a dashboard, or changing its name, address, default period and auto-refresh. The slug is
// the address (`/dashboards/<slug>`), so it is shown as one and left empty on create to be derived
// from the name.

const DASHBOARD_PATH = "/dashboards/";

type RefreshSeconds = (typeof DASHBOARD_REFRESH_SECONDS)[number];

interface Saved {
  id: string;
  slug: string;
}

export function DashboardSettingsModal({
  modal,
  onSaved,
}: {
  modal: ModalController<{ dashboard: Dashboard | null }>;
  onSaved: (saved: Saved) => void;
}) {
  const { t } = useTranslation();
  const dashboard = modal.payload?.dashboard ?? null;
  const [busy, setBusy] = useState(false);
  const [listBusy, setListBusyState] = useState(false);
  // Read when the settings save answers, like `listDirty`: a write of the Share screen still on its
  // way (an embed link's, whose answer is a token shown once) keeps the modal open under it.
  const shareBusy = useRef(false);
  const setListBusy = useCallback((busy: boolean) => {
    shareBusy.current = busy;
    setListBusyState(busy);
  }, []);
  // And a link it answered, on screen until dismissed: the only place its token is ever shown.
  const issuedShown = useRef(false);
  const setIssuedShown = useCallback((shown: boolean) => {
    issuedShown.current = shown;
  }, []);
  // A ref, not state: the settings save answers after its own render, and the list may have been
  // edited in between, so the close reads the list as it is when the answer arrives.
  const listDirty = useRef(false);
  const setListDirty = useCallback((dirty: boolean) => {
    listDirty.current = dirty;
  }, []);
  // An embed link filled in and not created, read the same way.
  const embedDraft = useRef(false);
  const setEmbedDraft = useCallback((draft: boolean) => {
    embedDraft.current = draft;
  }, []);
  const { showToast } = useToast();
  // The slug the last save left, so the sharing link follows it while the modal stays open.
  const [lastSaved, setLastSaved] = useState<Saved | null>(null);
  return (
    <Modal
      modal={modal}
      size={dashboard ? "lg" : "md"}
      busy={busy || listBusy}
      title={
        dashboard
          ? t("dashboards.settings", "Dashboard settings")
          : t("dashboards.create", "New dashboard")
      }
    >
      {modal.isOpen && (
        <div className="flex flex-col gap-6">
          <SettingsForm
            key={dashboard?.id ?? "new"}
            dashboard={dashboard}
            onBusy={setBusy}
            onSaved={(saved) => {
              // An unsaved edit of who can view stays on screen: closing here would discard it, and an
              // address taken off the list would keep its access.
              if (shareBusy.current || issuedShown.current) {
                // Stays open, saying nothing: the write on its way finishes on screen, the token it answers
                // with it.
              } else if (listDirty.current) {
                showToast(
                  t(
                    "dashboards.viewers.stillUnsaved",
                    "Settings saved. The list of who can view is not saved yet.",
                  ),
                  "warning",
                );
              } else if (embedDraft.current) {
                showToast(
                  t(
                    "dashboards.embed.stillUnsaved",
                    "Settings saved. The embed link is not created yet.",
                  ),
                  "warning",
                );
              } else modal.close();
              setLastSaved(saved);
              onSaved(saved);
            }}
          />
          {dashboard && (
            <div className="border-border border-t pt-6">
              <ViewerAccess
                dashboardId={dashboard.id}
                addressKey={
                  lastSaved?.id === dashboard.id
                    ? lastSaved.slug
                    : dashboard.slug
                }
                onBusy={setListBusy}
                onIssuedShown={setIssuedShown}
                onDirty={setListDirty}
                onEmbedDraft={setEmbedDraft}
              />
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function SettingsForm({
  dashboard,
  onBusy,
  onSaved,
}: {
  dashboard: Dashboard | null;
  onBusy: (busy: boolean) => void;
  onSaved: (saved: Saved) => void;
}) {
  const { t } = useTranslation();
  const rangeLabels = useRangeLabels();
  const [name, setName] = useState(dashboard?.name ?? "");
  const [slug, setSlug] = useState(dashboard?.slug ?? "");
  const [range, setRange] = useState<DashboardRange>(
    dashboard?.defaultRange ?? "24h",
  );
  const [refresh, setRefresh] = useState<RefreshSeconds>(
    (dashboard?.refreshSeconds as RefreshSeconds | undefined) ?? 60,
  );
  // TV mode: the dashboards a screen alternates, by id, and the seconds each stays.
  const [rotation, setRotation] = useState<string[]>(
    dashboard?.tvRotation ?? [],
  );
  const [tvSeconds, setTvSeconds] = useState(
    String(dashboard?.tvSeconds ?? 30),
  );
  // Whether the list of the account's dashboards was read: a failed read must not prune the rotation.
  const [othersRead, setOthersRead] = useState(true);
  const [others, setOthers] = useState<{ id: string; name: string }[] | null>(
    null,
  );
  useEffect(() => {
    if (!dashboard) return;
    void api.api.v1.dashboards
      .get()
      .then(({ data, error }) => {
        // An HTTP error resolves with `error`, not into the catch: a list not read prunes nothing.
        if (error || !data) setOthersRead(false);
        setOthers(
          (data?.dashboards ?? []).map((d) => ({ id: d.id, name: d.name })),
        );
      })
      .catch(() => {
        setOthersRead(false);
        setOthers([]);
      });
  }, [dashboard]);
  // A dashboard deleted since the rotation was saved is not listed and cannot be kept: it is not
  // saved, and it takes no place under the limit.
  const keptOf = (r: string[]) =>
    others === null || !othersRead || !dashboard
      ? r
      : r.filter(
          (id) => id === dashboard.id || others.some((d) => d.id === id),
        );
  const tvSecondsValid =
    numberProblem(tvSeconds, TV_SECONDS_RANGE, false) === null;
  const [saving, setSaving] = useState(false);
  // What was last saved: the form stays open after a save when the list of who can view is still
  // being edited, and it then has nothing left to discard.
  const [baseline, setBaseline] = useState({
    name: dashboard?.name ?? "",
    slug: dashboard?.slug ?? "",
    range: dashboard?.defaultRange ?? "24h",
    refresh: dashboard?.refreshSeconds ?? 60,
    rotation: dashboard?.tvRotation ?? [],
    tvSeconds: String(dashboard?.tvSeconds ?? 30),
  });
  useUnsavedChanges(
    name !== baseline.name ||
      slug !== baseline.slug ||
      range !== baseline.range ||
      refresh !== baseline.refresh ||
      JSON.stringify(rotation) !== JSON.stringify(baseline.rotation) ||
      tvSeconds !== baseline.tvSeconds,
  );
  const [slugError, setSlugError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const refreshLabels: Record<RefreshSeconds, string> = {
    60: t("dashboards.refresh.minute", "Every minute"),
    300: t("dashboards.refresh.fiveMinutes", "Every 5 minutes"),
  };

  async function save() {
    if (!name.trim()) return;
    setSaving(true);
    onBusy(true);
    setSlugError(null);
    setFormError(null);
    const body = {
      name: name.trim(),
      ...(slug.trim() ? { slug: slug.trim() } : {}),
      defaultRange: range,
      refreshSeconds: refresh,
      ...(dashboard
        ? {
            tvRotation: keptOf(rotation),
            tvSeconds: Number(tvSeconds),
          }
        : {}),
    };
    try {
      const res = dashboard
        ? await api.api.v1.dashboards({ id: dashboard.id }).patch(body)
        : await api.api.v1.dashboards.post(body);
      if (res.error || !res.data) {
        const refusal = readRefusal(res.error);
        if (refusal?.field === "slug") setSlugError(refusal.message);
        else
          setFormError(
            apiErrorMessage(res.error) ??
              t("dashboards.saveError", "Could not save."),
          );
        return;
      }
      const saved = res.data.dashboard;
      // An answer without the rotation leaves the list as the form holds it.
      const savedRotation = saved.tvRotation ?? rotation;
      setName(saved.name);
      setSlug(saved.slug);
      setBaseline({
        name: saved.name,
        slug: saved.slug,
        range: body.defaultRange,
        refresh: body.refreshSeconds,
        rotation: savedRotation,
        tvSeconds: String(saved.tvSeconds),
      });
      setRotation(savedRotation);
      onSaved({ id: saved.id, slug: saved.slug });
    } catch (e) {
      setFormError(
        apiErrorMessage(e) ?? t("dashboards.saveError", "Could not save."),
      );
    } finally {
      setSaving(false);
      onBusy(false);
    }
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {/* Held while the save is on its way, as in the panel editor: an edit made meanwhile would be
          left out of the request. */}
      <fieldset disabled={saving} className="contents">
        <FormField label={t("dashboards.field.name", "Name")} required>
          <Input
            id="dashboard-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            autoFocus
          />
        </FormField>
        <FormField
          label={t("dashboards.field.slug", "Address")}
          description={t(
            "dashboards.field.slugHint",
            "Lowercase letters, digits and hyphens. Left empty, it comes from the name.",
          )}
          error={slugError}
        >
          <div className="flex items-center gap-1 text-sm">
            <span className="text-text-muted shrink-0">{DASHBOARD_PATH}</span>
            <Input
              id="dashboard-slug"
              value={slug}
              onChange={(e) => setSlug(e.target.value.toLowerCase())}
              maxLength={60}
              pattern="[a-z0-9](?:[a-z0-9\-]*[a-z0-9])?"
            />
          </div>
        </FormField>
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField label={t("dashboards.field.defaultRange", "Opens on")}>
            <Select
              id="dashboard-range"
              value={range}
              onChange={(e) => setRange(e.target.value as DashboardRange)}
            >
              {RANGE_OPTIONS.map((r) => (
                <option key={r} value={r}>
                  {rangeLabels[r]}
                </option>
              ))}
            </Select>
          </FormField>
          <FormField label={t("dashboards.field.refresh", "Auto-refresh")}>
            <Select
              id="dashboard-refresh"
              value={String(refresh)}
              onChange={(e) =>
                setRefresh(Number(e.target.value) as RefreshSeconds)
              }
            >
              {DASHBOARD_REFRESH_SECONDS.map((s) => (
                <option key={s} value={s}>
                  {refreshLabels[s]}
                </option>
              ))}
            </Select>
          </FormField>
        </div>
        {dashboard && (
          <fieldset className="border-border flex flex-col gap-3 rounded-md border p-3">
            <legend className="text-text-muted px-1 text-xs">
              {t("dashboards.tv.rotation", "TV mode rotation")}
            </legend>
            <p className="text-text-muted text-xs">
              {t(
                "dashboards.tv.rotationHint",
                "The dashboards a TV screen alternates, in this order. None: the TV shows this dashboard alone.",
              )}{" "}
              <span data-tv-rotation-limit>
                {t("dashboards.tv.rotationLimit", "Up to {{max}} dashboards.", {
                  max: MAX_TV_ROTATION,
                })}
              </span>
            </p>
            {others === null ? (
              <p className="text-text-muted text-sm">
                {t("common.loading", "Loading…")}
              </p>
            ) : (
              <ul className="flex flex-col gap-1" data-tv-rotation>
                {/* The stops first, in the order the TV plays them; then the rest, to add. */}
                {[
                  ...rotation.flatMap((id) => {
                    const d = others.find((o) => o.id === id);
                    return d ? [d] : [];
                  }),
                  ...others.filter((d) => !rotation.includes(d.id)),
                ].map((d, _i, shown) => {
                  const stops = shown.filter((o) => rotation.includes(o.id));
                  const at = stops.findIndex((o) => o.id === d.id);
                  // Swaps with the stop next to it on screen: a stop not listed (this dashboard,
                  // saved over REST or MCP) keeps its place.
                  const move = (step: -1 | 1) => {
                    const other = stops[at + step]?.id;
                    if (!other) return;
                    setRotation((r) =>
                      r.map((id) =>
                        id === d.id ? other : id === other ? d.id : id,
                      ),
                    );
                  };
                  return (
                    <li key={d.id} className="flex items-center gap-2">
                      {/* Kept for every row, so the boxes line up whether or not a row is a stop. */}
                      <span
                        className="text-text-muted w-4 flex-none text-right text-xs tabular-nums"
                        data-tv-rotation-position
                      >
                        {at >= 0 ? at + 1 : null}
                      </span>
                      <label className="text-text-primary flex flex-1 items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={at >= 0}
                          // A full rotation takes no new stop: the server would refuse the save.
                          disabled={
                            at < 0 && keptOf(rotation).length >= MAX_TV_ROTATION
                          }
                          onChange={(e) =>
                            setRotation((r) =>
                              // A new stop goes at the end: the order saved (over REST or MCP too) stays.
                              e.target.checked
                                ? r.includes(d.id) ||
                                  keptOf(r).length >= MAX_TV_ROTATION
                                  ? r
                                  : [...r, d.id]
                                : r.filter((id) => id !== d.id),
                            )
                          }
                        />
                        {d.name}
                      </label>
                      {at >= 0 && (
                        <>
                          <button
                            type="button"
                            className="text-text-muted hover:bg-bg-hover rounded p-1 disabled:opacity-40"
                            onClick={() => move(-1)}
                            disabled={at === 0}
                            aria-label={t("dashboards.moveUp", "Move earlier")}
                          >
                            <ArrowUp className="h-4 w-4" aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="text-text-muted hover:bg-bg-hover rounded p-1 disabled:opacity-40"
                            onClick={() => move(1)}
                            disabled={at === stops.length - 1}
                            aria-label={t("dashboards.moveDown", "Move later")}
                          >
                            <ArrowDown className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            <FormField
              label={t("dashboards.tv.seconds", "Seconds on each dashboard")}
            >
              <NumberInput
                id="dashboard-tv-seconds"
                range={TV_SECONDS_RANGE}
                value={tvSeconds}
                onChange={(e) => setTvSeconds(e.target.value)}
              />
            </FormField>
          </fieldset>
        )}
        {formError && (
          <p className="text-error text-sm" role="alert">
            {formError}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <ModalCancelButton disabled={saving} />
          <Button
            type="submit"
            loading={saving}
            disabled={!name.trim() || (!!dashboard && !tvSecondsValid)}
          >
            {dashboard
              ? t("common.save", "Save")
              : t("dashboards.createAction", "Create")}
          </Button>
        </div>
      </fieldset>
    </form>
  );
}
