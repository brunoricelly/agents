import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import {
  Button,
  FormField,
  Input,
  Modal,
  ModalCancelButton,
  type ModalController,
  NumberInput,
  SegmentedControl,
  Select,
  SwitchField,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { type InboxOption, inboxOptionLabel } from "@/client/lib/inboxOption";
import type { PanelResult } from "@/modules/dashboards/query";
import {
  COMPARE_THRESHOLD_RANGE,
  type ConversationScope,
  DEFAULT_GROUP_ROWS,
  GROUP_ROWS_RANGE,
  JSON_PATH_RE,
  MAX_GROUP_ROWS,
  type OccurrenceView,
  PANEL_VISUALIZATIONS,
  PANEL_WIDTHS,
  type PanelQuery,
  type PanelVisualization,
  type PanelWidth,
  queryFitsVisualization,
  ROW_LINK_PLACEHOLDER,
  rowHref,
  type UsageQuery,
} from "@/modules/dashboards/query-schema";
import { PanelBody, type PanelState, useWidthLabels } from "./PanelCard";
import type { PeriodWindow } from "./period";
import type { DataSource, Panel } from "./types";

// An occurrence monitor as the editor's picker lists it.
type MonitorOption = { id: string; name: string };

// Which occurrence monitor the panel reads. Empty is the account's first, shown as chosen; a saved id
// the account no longer has stays visible as removed, so the operator sees why the panel errs.
function MonitorField({
  value,
  monitors,
  onChange,
}: {
  value: string;
  monitors: MonitorOption[] | null;
  onChange: (id: string) => void;
}) {
  const { t } = useTranslation();
  if (monitors && monitors.length === 0 && !value) {
    return (
      <p className="text-muted-foreground text-sm">
        {t(
          "dashboards.monitor.none",
          "This account has no occurrence monitor yet; the panel stays empty until one is created.",
        )}
      </p>
    );
  }
  const chosen = value || monitors?.[0]?.id || "";
  const removed =
    !!monitors && !!value && !monitors.some((m) => m.id === value);
  return (
    <FormField label={t("dashboards.field.monitor", "Occurrence monitor")}>
      <Select
        id="panel-occurrence-monitor"
        value={chosen}
        disabled={!monitors}
        onChange={(e) => onChange(e.target.value)}
      >
        {removed && (
          <option value={value} disabled>
            {t("dashboards.monitor.removed", "Removed monitor")}
          </option>
        )}
        {(monitors ?? []).map((m) => (
          <option key={m.id} value={m.id}>
            {m.name}
          </option>
        ))}
      </Select>
    </FormField>
  );
}

// Adding or editing a panel. Every setting a panel has is here, and the preview runs the query as
// it is being written (`POST /v1/dashboards/query`), over the dashboard's current period.

type Source = PanelQuery["source"];

// The draft fields that do not shape the query: changing one leaves the stored query as it was.
const PRESENTATION_KEYS = new Set<keyof Draft>([
  "title",
  "description",
  "width",
  "visualization",
]);

// The select's value for a saved filter of several inboxes, which the editor shows but does not build.
const MANY_INBOXES = "__many__";

// One select holds every grouping of a source, so "by hour" and "by day" read as two choices.
type GroupChoice =
  | "none"
  | "hour"
  | "day"
  | "attribute"
  | "label"
  | "inbox"
  | "status"
  | "outcome"
  | "model"
  | "agent";

const CONVERSATION_GROUPS: GroupChoice[] = [
  "none",
  "hour",
  "day",
  "attribute",
  "label",
  "inbox",
  "status",
  "outcome",
];
const USAGE_GROUPS: GroupChoice[] = [
  "none",
  "hour",
  "day",
  "model",
  "agent",
  "inbox",
];

interface Draft {
  // A table over an HTTP source reads its JSON as rows or as a series; the other visualizations fix it.
  httpTable: "rows" | "series";
  title: string;
  description: string;
  width: PanelWidth;
  visualization: PanelVisualization;
  source: Source;
  scope: ConversationScope;
  group: GroupChoice;
  attributeKey: string;
  attributeMultiple: boolean;
  labelKey: string;
  link: string;
  measure: UsageQuery["measure"];
  // Every inbox the panel filters on. The editor picks one, but a panel saved through the API may hold
  // several, and editing its title must not narrow them.
  inboxIds: string[];
  label: string;
  filterKey: string;
  filterValue: string;
  compare: boolean;
  threshold: string;
  limit: string;
  // An HTTP source: which one, and where in its JSON each figure is (the shape follows the
  // visualization: a number reads one value, a series an array of instants, bars and a table rows).
  sourceId: string;
  valuePath: string;
  previousPath: string;
  itemsPath: string;
  timeField: string;
  valueField: string;
  nameField: string;
  keyField: string;
  linkField: string;
  // The occurrence monitor: which one ("" is the account's first, which the save pins; a stored
  // panel's is kept through an edit so it never moves to another), and its themes now or the period
  // by canonical reference.
  occurrenceMonitorId: string;
  occurrenceView: OccurrenceView;
  flaggedOnly: boolean;
}

export function draftOf(panel: Panel | null): Draft {
  const q = panel?.query ?? null;
  const g =
    q && q.source !== "http" && q.source !== "occurrences"
      ? q.groupBy
      : undefined;
  const map = q?.source === "http" ? q.map : null;
  const group: GroupChoice = !g
    ? "attribute"
    : g.kind === "time"
      ? g.bucket
      : (g.kind as GroupChoice);
  return {
    title: panel?.title ?? "",
    description: panel?.description ?? "",
    width: panel?.width ?? "half",
    visualization: panel?.visualization ?? "table",
    source: q?.source ?? "conversations",
    scope: q?.source === "conversations" ? (q.scope ?? "created") : "created",
    group,
    attributeKey: g?.kind === "attribute" ? g.key : "",
    attributeMultiple: g?.kind === "attribute" && !!g.multiple,
    labelKey: g?.kind === "attribute" ? (g.labelKey ?? "") : "",
    link: q?.source === "conversations" ? (q.link ?? "") : "",
    measure: q?.source === "usage" ? q.measure : "cost",
    inboxIds: q?.source === "conversations" ? (q.filters?.inboxIds ?? []) : [],
    label: q?.source === "conversations" ? (q.filters?.label ?? "") : "",
    filterKey:
      q?.source === "conversations" ? (q.filters?.attribute?.key ?? "") : "",
    filterValue:
      q?.source === "conversations" ? (q.filters?.attribute?.value ?? "") : "",
    compare: q?.source === "conversations" && !!q.compare,
    threshold:
      q?.source === "conversations" && q.compare
        ? String(q.compare.threshold)
        : "2",
    limit: String(q?.limit ?? DEFAULT_GROUP_ROWS),
    sourceId: q?.source === "http" ? q.sourceId : "",
    httpTable: map?.kind === "series" ? "series" : "rows",
    valuePath: map?.kind === "value" ? map.value : "",
    previousPath: map?.kind === "value" ? (map.previous ?? "") : "",
    itemsPath: map && map.kind !== "value" ? map.items : "",
    timeField: map?.kind === "series" ? map.time : "",
    valueField: map && map.kind !== "value" ? map.value : "",
    nameField: map?.kind === "rows" ? map.name : "",
    keyField: map?.kind === "rows" ? (map.key ?? "") : "",
    linkField: map?.kind === "rows" ? (map.link ?? "") : "",
    occurrenceMonitorId: q?.source === "occurrences" ? (q.monitorId ?? "") : "",
    occurrenceView: q?.source === "occurrences" ? q.view : "themes",
    flaggedOnly: q?.source === "occurrences" && !!q.flaggedOnly,
  };
}

// The shape an HTTP panel's JSON is read as: what draws it fixes it, but a table takes either.
function httpKind(
  d: Pick<Draft, "visualization" | "httpTable">,
): "value" | "series" | "rows" {
  const v = d.visualization;
  if (v === "number") return "value";
  if (v === "timeseries") return "series";
  if (v === "table") return d.httpTable;
  return "rows";
}

function pathOk(v: string, required: boolean): boolean {
  const p = v.trim();
  return p === "" ? !required : JSON_PATH_RE.test(p);
}

function httpProblem(d: Draft): "httpSource" | "httpPath" | null {
  if (!d.sourceId) return "httpSource";
  switch (httpKind(d)) {
    case "value":
      return pathOk(d.valuePath, true) && pathOk(d.previousPath, false)
        ? null
        : "httpPath";
    case "series":
      return pathOk(d.itemsPath, true) &&
        pathOk(d.timeField, true) &&
        pathOk(d.valueField, true)
        ? null
        : "httpPath";
    case "rows":
      return pathOk(d.itemsPath, true) &&
        pathOk(d.nameField, true) &&
        pathOk(d.valueField, true) &&
        pathOk(d.keyField, false) &&
        pathOk(d.linkField, false)
        ? null
        : "httpPath";
  }
}

export function httpQueryOf(d: Draft): PanelQuery {
  const opt = (v: string) => (v.trim() ? v.trim() : undefined);
  const kind = httpKind(d);
  const map =
    kind === "value"
      ? {
          kind,
          value: d.valuePath.trim(),
          ...(opt(d.previousPath) ? { previous: opt(d.previousPath) } : {}),
        }
      : kind === "series"
        ? {
            kind,
            items: d.itemsPath.trim(),
            time: d.timeField.trim(),
            value: d.valueField.trim(),
          }
        : {
            kind,
            items: d.itemsPath.trim(),
            name: d.nameField.trim(),
            value: d.valueField.trim(),
            ...(opt(d.keyField) ? { key: opt(d.keyField) } : {}),
            ...(opt(d.linkField) ? { link: opt(d.linkField) } : {}),
          };
  return {
    source: "http",
    sourceId: d.sourceId,
    map,
    ...(kind === "rows" ? { limit: Number(d.limit) } : {}),
  } as PanelQuery;
}

// The query a draft stands for, or null while it is incomplete (an attribute grouping without a key).
// What keeps the draft from being a query, or null when it is one. An enabled control whose value
// cannot be read blocks the save: dropping it in silence would save a different panel than the form
// shows (a comparison switched on and gone, a limit of 500 read as 10).
type DraftProblem =
  | "httpSource"
  | "httpPath"
  | "attributeKey"
  | "threshold"
  | "limit"
  | "attributeFilter"
  | "link";

// A link the server takes: http(s), with the placeholder, a URL once the value is in it.
function linkProblem(link: string): boolean {
  const v = link.trim();
  if (!v) return false;
  return (
    !/^https?:\/\/\S+$/.test(v) ||
    !v.includes(ROW_LINK_PLACEHOLDER) ||
    !URL.canParse(rowHref(v, "x"))
  );
}

function linkable(group: GroupChoice): boolean {
  return group === "attribute" || group === "label";
}

function rowsLimitOk(d: Draft): boolean {
  const limit = Number(d.limit);
  return Number.isInteger(limit) && limit >= 1 && limit <= MAX_GROUP_ROWS;
}

function draftProblem(d: Draft): DraftProblem | null {
  if (d.source === "occurrences") return rowsLimitOk(d) ? null : "limit";
  if (d.source === "http") {
    const problem = httpProblem(d);
    if (problem) return problem;
    if (httpKind(d) === "rows") {
      const limit = Number(d.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_GROUP_ROWS)
        return "limit";
    }
    return null;
  }
  if (d.group === "attribute" && !d.attributeKey.trim()) return "attributeKey";
  const categorical =
    d.group !== "none" && d.group !== "hour" && d.group !== "day";
  if (categorical) {
    const limit = Number(d.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_GROUP_ROWS)
      return "limit";
  }
  if (d.source === "conversations") {
    if (Boolean(d.filterKey.trim()) !== Boolean(d.filterValue.trim()))
      return "attributeFilter";
    if (linkable(d.group) && linkProblem(d.link)) return "link";
    if (categorical && d.compare && d.scope !== "unresolved") {
      const threshold = Number(d.threshold.replace(",", "."));
      if (!Number.isFinite(threshold) || threshold < 1 || threshold > 100)
        return "threshold";
    }
  }
  return null;
}

// The panel as stored and the draft it opened as. A part of the query whose fields the admin left as
// they opened goes back exactly as stored: the draft reads it lossily (trimmed text, one inbox, a
// default limit), and changing the rows shown must not change which conversations a filter matches.
interface StoredQuery {
  draft: Draft;
  query: PanelQuery;
}

function unchanged<K extends keyof Draft>(
  d: Draft,
  from: Draft,
  keys: K[],
): boolean {
  return keys.every((k) => JSON.stringify(d[k]) === JSON.stringify(from[k]));
}

function queryOf(
  d: Draft,
  stored: StoredQuery | null = null,
): PanelQuery | null {
  if (draftProblem(d)) return null;
  if (d.source === "http") return httpQueryOf(d);
  if (d.source === "occurrences")
    return {
      source: "occurrences",
      ...(d.occurrenceMonitorId ? { monitorId: d.occurrenceMonitorId } : {}),
      view: d.occurrenceView,
      ...(d.occurrenceView === "themes" && d.flaggedOnly
        ? { flaggedOnly: true }
        : {}),
      limit: Number(d.limit),
    };
  const base = stored && stored.query.source === d.source ? stored : null;
  const keep = (keys: (keyof Draft)[]) =>
    !!base && unchanged(d, base.draft, keys);
  const built = (() => {
    switch (d.group) {
      case "none":
        return { kind: "none" as const };
      case "hour":
      case "day":
        return { kind: "time" as const, bucket: d.group };
      case "attribute":
        return d.attributeKey.trim()
          ? {
              kind: "attribute" as const,
              key: d.attributeKey.trim(),
              ...(d.attributeMultiple ? { multiple: true } : {}),
              ...(d.labelKey.trim() ? { labelKey: d.labelKey.trim() } : {}),
            }
          : null;
      default:
        return { kind: d.group };
    }
  })();
  const groupBy =
    base &&
    base.query.source !== "http" &&
    base.query.source !== "occurrences" &&
    keep(["group", "attributeKey", "attributeMultiple", "labelKey"])
      ? base.query.groupBy
      : built;
  if (!groupBy) return null;
  const categorical = groupBy.kind !== "none" && groupBy.kind !== "time";
  const limit =
    base && base.query.source !== "occurrences" && keep(["limit"])
      ? base.query.limit
      : Number(d.limit);
  const limitPart = categorical && limit !== undefined ? { limit } : {};
  if (d.source === "usage") {
    return {
      source: "usage",
      measure: d.measure,
      groupBy: groupBy as Extract<PanelQuery, { source: "usage" }>["groupBy"],
      ...limitPart,
    };
  }
  const was = base?.query.source === "conversations" ? base.query : null;
  const inboxIds =
    was && keep(["inboxIds"])
      ? was.filters?.inboxIds
      : d.inboxIds.length > 0
        ? d.inboxIds
        : undefined;
  const label =
    was && keep(["label"]) ? was.filters?.label : d.label.trim() || undefined;
  const attribute =
    was && keep(["filterKey", "filterValue"])
      ? was.filters?.attribute
      : d.filterKey.trim() && d.filterValue.trim()
        ? { key: d.filterKey.trim(), value: d.filterValue.trim() }
        : undefined;
  const filters = {
    ...(inboxIds ? { inboxIds } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(attribute ? { attribute } : {}),
  };
  const unresolved = d.scope === "unresolved";
  const compare =
    !categorical || !d.compare || unresolved
      ? undefined
      : was?.compare && keep(["compare", "threshold"])
        ? was.compare
        : { threshold: Number(d.threshold.replace(",", ".")) };
  const scope = unresolved
    ? "unresolved"
    : was?.scope === "created" && keep(["scope"])
      ? "created"
      : undefined;
  const link = !linkable(d.group)
    ? undefined
    : was && keep(["link"])
      ? was.link
      : d.link.trim() || undefined;
  return {
    source: "conversations",
    ...(scope ? { scope } : {}),
    groupBy: groupBy as Extract<
      PanelQuery,
      { source: "conversations" }
    >["groupBy"],
    ...(Object.keys(filters).length > 0 ? { filters } : {}),
    ...(compare ? { compare } : {}),
    ...limitPart,
    ...(link ? { link } : {}),
  };
}

// What is not resolved now has no time to spread over.
function groupsOf(d: Pick<Draft, "source" | "scope">): GroupChoice[] {
  if (d.source === "usage") return USAGE_GROUPS;
  return d.scope === "unresolved"
    ? CONVERSATION_GROUPS.filter((g) => g !== "hour" && g !== "day")
    : CONVERSATION_GROUPS;
}

// The first visualization that can draw the query, keeping the current one when it can.
function fittingVisualization(
  query: PanelQuery | null,
  current: PanelVisualization,
): PanelVisualization {
  if (!query || queryFitsVisualization(query, current)) return current;
  return (
    PANEL_VISUALIZATIONS.find((v) => queryFitsVisualization(query, v)) ??
    current
  );
}

interface PanelEditorModalProps {
  modal: ModalController<{ panel: Panel | null }>;
  dashboardId: string;
  window: PeriodWindow;
  inboxes: InboxOption[];
  // Sends the save behind the dashboard's other panel writes, in order (see `DashboardView`).
  submit?: (
    write: () => Promise<{ error: unknown }>,
  ) => Promise<{ error: unknown }>;
  onSaved: () => void;
}

export function PanelEditorModal(props: PanelEditorModalProps) {
  const { t } = useTranslation();
  const panel = props.modal.payload?.panel ?? null;
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      modal={props.modal}
      size="xl"
      busy={busy}
      title={
        panel
          ? t("dashboards.editPanel", "Edit panel")
          : t("dashboards.addPanel", "Add panel")
      }
    >
      {props.modal.isOpen && (
        <PanelEditorForm
          key={panel?.id ?? "new"}
          {...props}
          panel={panel}
          onBusy={setBusy}
        />
      )}
    </Modal>
  );
}

function PanelEditorForm({
  modal,
  dashboardId,
  window,
  inboxes,
  submit = (write) => write(),
  onSaved,
  panel,
  onBusy,
}: PanelEditorModalProps & {
  panel: Panel | null;
  onBusy: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const widthLabels = useWidthLabels();
  const [draft, setDraft] = useState<Draft>(() => draftOf(panel));
  const [initial] = useState(() => JSON.stringify(draftOf(panel)));
  useUnsavedChanges(JSON.stringify(draft) !== initial);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PanelState>({ status: "loading" });

  // Until a field of the query itself changes, the stored query is what goes back, exactly: the draft
  // reads it lossily (one inbox select, trimmed text, a clamped limit), and a title edit must not
  // change which conversations the panel counts.
  const [queryTouched, setQueryTouched] = useState(false);
  const [stored] = useState<StoredQuery | null>(() =>
    panel?.query ? { draft: draftOf(panel), query: panel.query } : null,
  );
  const query = useMemo(
    () => (!queryTouched && stored ? stored.query : queryOf(draft, stored)),
    [draft, queryTouched, stored],
  );
  const fits = query
    ? queryFitsVisualization(query, draft.visualization)
    : false;
  const categorical =
    draft.source === "occurrences"
      ? true
      : draft.source === "http"
        ? httpKind(draft) === "rows"
        : draft.group !== "none" &&
          draft.group !== "hour" &&
          draft.group !== "day";
  // The sources whose figures are grouped by the editor's grouping select.
  const grouped = draft.source === "conversations" || draft.source === "usage";
  const [sources, setSources] = useState<DataSource[] | null>(null);
  useEffect(() => {
    if (draft.source !== "http" || sources) return;
    void api.api.v1.dashboards.sources
      .get()
      .then(({ data }) => setSources((data?.sources ?? []) as DataSource[]))
      .catch(() => setSources([]));
  }, [draft.source, sources]);
  const [monitors, setMonitors] = useState<MonitorOption[] | null>(null);
  useEffect(() => {
    if (draft.source !== "occurrences" || monitors) return;
    void api.api.v1.occurrences.monitors
      .get()
      .then(({ data }) =>
        setMonitors(
          (data?.monitors ?? []).map((m) => ({ id: m.id, name: m.name })),
        ),
      )
      .catch(() => setMonitors([]));
  }, [draft.source, monitors]);

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    // An HTTP panel reads its JSON in the shape its visualization draws.
    const shapesQuery =
      !PRESENTATION_KEYS.has(key) ||
      (key === "visualization" && draft.source === "http");
    if (shapesQuery) setQueryTouched(true);
    setDraft((d) => {
      const next = { ...d, [key]: value };
      if (!shapesQuery) return next;
      if (key === "source" || key === "scope") {
        if (!groupsOf(next).includes(next.group)) next.group = "none";
      }
      return {
        ...next,
        visualization: fittingVisualization(
          queryOf(next, stored),
          next.visualization,
        ),
      };
    });
  };

  const problem = query ? null : draftProblem(draft);
  const problemMessages: Record<DraftProblem, string> = {
    httpSource: t("dashboards.http.sourceRequired", "Pick a data source."),
    httpPath: t(
      "dashboards.http.pathInvalid",
      "Fill the paths: keys by dot and array items by index, such as data.items[0].total.",
    ),
    attributeKey: t(
      "dashboards.attributeRequired",
      "Name the attribute to group by.",
    ),
    threshold: t(
      "dashboards.thresholdInvalid",
      "The highlight threshold is a number from 1 to 100.",
    ),
    limit: t(
      "dashboards.limitInvalid",
      "Rows shown is a whole number from 1 to {{max}}.",
      { max: MAX_GROUP_ROWS },
    ),
    attributeFilter: t(
      "dashboards.attributeFilterIncomplete",
      "Fill both the attribute and the value it must equal, or neither.",
    ),
    link: t(
      "dashboards.linkInvalid",
      "The row link is an http(s) address with {{placeholder}} where the row's value goes.",
      { placeholder: ROW_LINK_PLACEHOLDER },
    ),
  };
  const previewKey = JSON.stringify([query, window, problem]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: previewKey stands for query and window.
  useEffect(() => {
    if (!query) {
      setPreview({
        status: "error",
        message: problem ? problemMessages[problem] : null,
      });
      return;
    }
    setPreview({ status: "loading" });
    let stale = false;
    const handle = setTimeout(async () => {
      try {
        const { data, error } = await api.api.v1.dashboards.query.post(
          { query },
          { query: window },
        );
        if (stale) return;
        if (error || !data) {
          setPreview({ status: "error", message: apiErrorMessage(error) });
          return;
        }
        setPreview({ status: "ready", result: data.result as PanelResult });
      } catch (e) {
        if (!stale)
          setPreview({ status: "error", message: apiErrorMessage(e) });
      }
    }, 400);
    return () => {
      stale = true;
      clearTimeout(handle);
    };
  }, [previewKey]);

  async function save() {
    if (!query || !fits || !draft.title.trim()) return;
    setSaving(true);
    onBusy(true);
    setSaveError(null);
    const body = {
      title: draft.title.trim(),
      description: draft.description.trim() || null,
      width: draft.width,
      visualization: draft.visualization,
      query,
    };
    try {
      const target = api.api.v1.dashboards({ id: dashboardId }).panels;
      const { error } = await submit(() =>
        panel ? target({ panelId: panel.id }).patch(body) : target.post(body),
      );
      if (error) {
        setSaveError(
          apiErrorMessage(error) ??
            t("dashboards.saveError", "Could not save."),
        );
        return;
      }
      showToast(t("dashboards.panelSaved", "Panel saved."), "success");
      modal.close();
      onSaved();
    } catch (e) {
      setSaveError(
        apiErrorMessage(e) ?? t("dashboards.saveError", "Could not save."),
      );
    } finally {
      setSaving(false);
      onBusy(false);
    }
  }

  const groupLabels: Record<GroupChoice, string> = {
    none: t("dashboards.group.none", "Total (one number)"),
    hour: t("dashboards.group.hour", "By hour"),
    day: t("dashboards.group.day", "By day"),
    attribute: t("dashboards.group.attribute", "By conversation attribute"),
    label: t("dashboards.group.label", "By label"),
    inbox: t("dashboards.group.inbox", "By inbox"),
    status: t("dashboards.group.status", "By status"),
    outcome: t("dashboards.group.outcome", "By outcome"),
    model: t("dashboards.group.model", "By model"),
    agent: t("dashboards.group.agent", "By agent"),
  };
  const visualizationLabels: Record<PanelVisualization, string> = {
    number: t("dashboards.viz.number", "Number"),
    timeseries: t("dashboards.viz.timeseries", "Time series"),
    bars: t("dashboards.viz.bars", "Bars"),
    table: t("dashboards.viz.table", "Table"),
  };

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {/* Held while the save is on its way: the request carries the draft as it was, and the modal
          closes when it answers, so an edit made meanwhile would be lost without a word. */}
      <fieldset
        disabled={saving}
        className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0"
      >
        <FormField label={t("dashboards.field.title", "Title")} required>
          <Input
            id="panel-title"
            value={draft.title}
            onChange={(e) => set("title", e.target.value)}
            maxLength={120}
          />
        </FormField>
        <FormField label={t("dashboards.field.description", "Description")}>
          <Input
            id="panel-description"
            value={draft.description}
            onChange={(e) => set("description", e.target.value)}
            maxLength={500}
          />
        </FormField>
        <FormField label={t("dashboards.field.source", "Data")} group>
          <SegmentedControl
            value={draft.source}
            onChange={(v) => set("source", v)}
            aria-label={t("dashboards.field.source", "Data")}
            options={[
              {
                value: "conversations",
                label: t("dashboards.source.conversations", "Conversations"),
              },
              {
                value: "usage",
                label: t("dashboards.source.usage", "AI usage"),
              },
              {
                value: "http",
                label: t("dashboards.source.http", "HTTP source"),
              },
              {
                value: "occurrences",
                label: t("dashboards.source.occurrences", "Occurrences"),
              },
            ]}
          />
        </FormField>
        {draft.source === "occurrences" && (
          <>
            <MonitorField
              value={draft.occurrenceMonitorId}
              monitors={monitors}
              onChange={(v) => set("occurrenceMonitorId", v)}
            />
            <FormField label={t("dashboards.field.occurrenceView", "Show")}>
              <Select
                id="panel-occurrence-view"
                value={draft.occurrenceView}
                onChange={(e) =>
                  set("occurrenceView", e.target.value as OccurrenceView)
                }
              >
                <option value="themes">
                  {t("dashboards.occurrenceView.themes", "Open themes now")}
                </option>
                <option value="references">
                  {t(
                    "dashboards.occurrenceView.references",
                    "Conversations by reference in the period",
                  )}
                </option>
                <option value="flagged">
                  {t(
                    "dashboards.occurrenceView.flagged",
                    "Themes flagged in the period",
                  )}
                </option>
              </Select>
            </FormField>
            {draft.occurrenceView === "themes" && (
              <SwitchField
                id="panel-flagged-only"
                checked={draft.flaggedOnly}
                onCheckedChange={(v) => set("flaggedOnly", v)}
                label={t("dashboards.field.flaggedOnly", "Flagged themes only")}
              />
            )}
          </>
        )}
        {draft.source === "http" && (
          <HttpFields draft={draft} set={set} sources={sources} />
        )}
        {draft.source === "conversations" && (
          <FormField
            label={t("dashboards.field.scope", "Count")}
            group
            description={
              draft.scope === "unresolved"
                ? t(
                    "dashboards.field.scopeUnresolvedHint",
                    "Open, pending or snoozed right now, whenever they began. The period does not change this panel.",
                  )
                : undefined
            }
          >
            <SegmentedControl
              value={draft.scope}
              onChange={(v) => set("scope", v)}
              aria-label={t("dashboards.field.scope", "Count")}
              options={[
                {
                  value: "created",
                  label: t("dashboards.scope.created", "Created in the period"),
                },
                {
                  value: "unresolved",
                  label: t("dashboards.scope.unresolved", "Not resolved now"),
                },
              ]}
            />
          </FormField>
        )}
        {draft.source === "usage" && (
          <FormField label={t("dashboards.field.measure", "Measure")}>
            <Select
              id="panel-measure"
              value={draft.measure}
              onChange={(e) =>
                set("measure", e.target.value as Draft["measure"])
              }
            >
              <option value="cost">
                {t("dashboards.measure.cost", "Cost (USD)")}
              </option>
              <option value="cost_per_conversation">
                {t(
                  "dashboards.measure.costPerConversation",
                  "Cost per conversation (USD)",
                )}
              </option>
              <option value="calls">
                {t("dashboards.measure.calls", "Model calls")}
              </option>
              <option value="tokens">
                {t("dashboards.measure.tokens", "Tokens used")}
              </option>
            </Select>
          </FormField>
        )}
        {grouped && (
          <FormField label={t("dashboards.field.group", "Grouping")}>
            <Select
              id="panel-group"
              value={draft.group}
              onChange={(e) => set("group", e.target.value as GroupChoice)}
            >
              {groupsOf(draft).map((g) => (
                <option key={g} value={g}>
                  {groupLabels[g]}
                </option>
              ))}
            </Select>
          </FormField>
        )}
        {grouped && draft.group === "attribute" && (
          <FormField
            label={t("dashboards.field.attributeKey", "Attribute key")}
            description={t(
              "dashboards.field.attributeKeyHint",
              "The conversation's custom attribute, as Chatwoot names it.",
            )}
            required
          >
            <Input
              id="panel-attribute-key"
              value={draft.attributeKey}
              onChange={(e) => set("attributeKey", e.target.value)}
              maxLength={100}
            />
          </FormField>
        )}
        {grouped && draft.group === "attribute" && (
          <>
            <SwitchField
              id="panel-attribute-multiple"
              checked={draft.attributeMultiple}
              onCheckedChange={(v) => set("attributeMultiple", v)}
              label={t(
                "dashboards.field.attributeMultiple",
                "Several values, separated by commas",
              )}
              help={t(
                "dashboards.field.attributeMultipleHelp",
                "Each value is a row, and a conversation counts in each of its values.",
              )}
            />
            <FormField
              label={t("dashboards.field.labelKey", "Name rows by attribute")}
              description={t(
                "dashboards.field.labelKeyHint",
                "Optional. Another attribute whose most common value names each row, such as a name over an attribute that holds an id.",
              )}
            >
              <Input
                id="panel-label-key"
                value={draft.labelKey}
                onChange={(e) => set("labelKey", e.target.value)}
                maxLength={100}
              />
            </FormField>
          </>
        )}
        {draft.source === "conversations" && linkable(draft.group) && (
          <FormField
            label={t("dashboards.field.link", "Row link")}
            description={t(
              "dashboards.field.linkHint",
              "Optional. Each row opens this address, with {{placeholder}} replaced by the row's value. For example: https://example.com/items/{{placeholder}}",
              { placeholder: ROW_LINK_PLACEHOLDER },
            )}
            error={linkProblem(draft.link) ? problemMessages.link : null}
          >
            <Input
              id="panel-link"
              value={draft.link}
              onChange={(e) => set("link", e.target.value)}
              maxLength={500}
              placeholder="https://"
            />
          </FormField>
        )}
        {draft.source === "conversations" && (
          <fieldset className="border-border flex flex-col gap-3 rounded-md border p-3">
            <legend className="text-text-muted px-1 text-xs">
              {t("dashboards.filters", "Only conversations that match")}
            </legend>
            <FormField label={t("dashboards.field.inbox", "Inbox")}>
              <Select
                id="panel-inbox"
                value={
                  draft.inboxIds.length > 1
                    ? MANY_INBOXES
                    : (draft.inboxIds[0] ?? "")
                }
                onChange={(e) => {
                  if (e.target.value === MANY_INBOXES) return;
                  set("inboxIds", e.target.value ? [e.target.value] : []);
                }}
              >
                <option value="">
                  {t("dashboards.anyInbox", "Any inbox")}
                </option>
                {draft.inboxIds.length > 1 && (
                  <option value={MANY_INBOXES}>
                    {t("dashboards.manyInboxes", "{{count}} inboxes", {
                      count: draft.inboxIds.length,
                    })}
                  </option>
                )}
                {/* The saved inbox when the list does not have it (removed, or the list did not load):
                    without it the select would read "Any inbox" while the panel still filters on it. */}
                {draft.inboxIds.length === 1 &&
                  !inboxes.some((i) => i.id === draft.inboxIds[0]) && (
                    <option value={draft.inboxIds[0]}>
                      {t(
                        "dashboards.missingInbox",
                        "Inbox #{{id}} (not found)",
                        {
                          id: draft.inboxIds[0],
                        },
                      )}
                    </option>
                  )}
                {inboxes.map((i) => (
                  <option key={i.id} value={i.id}>
                    {inboxOptionLabel(i, t)}
                  </option>
                ))}
              </Select>
            </FormField>
            <FormField label={t("dashboards.field.label", "Label")}>
              <Input
                id="panel-label"
                value={draft.label}
                onChange={(e) => set("label", e.target.value)}
                maxLength={255}
              />
            </FormField>
            <div className="grid grid-cols-2 gap-3">
              <FormField label={t("dashboards.field.filterKey", "Attribute")}>
                <Input
                  id="panel-filter-key"
                  value={draft.filterKey}
                  onChange={(e) => set("filterKey", e.target.value)}
                  maxLength={100}
                />
              </FormField>
              <FormField label={t("dashboards.field.filterValue", "Equals")}>
                <Input
                  id="panel-filter-value"
                  value={draft.filterValue}
                  onChange={(e) => set("filterValue", e.target.value)}
                  maxLength={500}
                />
              </FormField>
            </div>
          </fieldset>
        )}
        {draft.source === "conversations" &&
          categorical &&
          draft.scope !== "unresolved" && (
            <div className="flex flex-col gap-3">
              <SwitchField
                id="panel-compare"
                checked={draft.compare}
                onCheckedChange={(v) => set("compare", v)}
                label={t(
                  "dashboards.field.compare",
                  "Compare with usual volume",
                )}
                help={t(
                  "dashboards.field.compareHelp",
                  "Each group also shows its daily average over the 7 days before the period, and how many times that the period reached. Groups at or above the threshold are highlighted.",
                )}
              />
              {draft.compare && (
                <FormField
                  label={t(
                    "dashboards.field.threshold",
                    "Highlight at (times the usual)",
                  )}
                >
                  <NumberInput
                    id="panel-threshold"
                    range={COMPARE_THRESHOLD_RANGE}
                    step={0.5}
                    value={draft.threshold}
                    onChange={(e) => set("threshold", e.target.value)}
                  />
                </FormField>
              )}
            </div>
          )}
        {categorical && (
          <FormField label={t("dashboards.field.limit", "Rows shown")}>
            <NumberInput
              id="panel-limit"
              range={GROUP_ROWS_RANGE}
              value={draft.limit}
              onChange={(e) => set("limit", e.target.value)}
            />
          </FormField>
        )}
        <FormField
          label={t("dashboards.field.visualization", "Visualization")}
          group
          error={
            query && !fits
              ? t(
                  "dashboards.visualizationMismatch",
                  "This visualization cannot draw this grouping.",
                )
              : null
          }
        >
          <SegmentedControl
            value={draft.visualization}
            onChange={(v) => {
              // A series drawn as a table stays a series: its paths are already set.
              if (v === "table" && draft.visualization === "timeseries") {
                set("httpTable", "series");
              } else if (v === "table" && draft.visualization === "bars") {
                set("httpTable", "rows");
              }
              set("visualization", v);
            }}
            aria-label={t("dashboards.field.visualization", "Visualization")}
            options={PANEL_VISUALIZATIONS.map((v) => ({
              value: v,
              label: visualizationLabels[v],
            }))}
          />
        </FormField>
        <FormField label={t("dashboards.field.width", "Width")}>
          <Select
            id="panel-width"
            value={draft.width}
            onChange={(e) => set("width", e.target.value as PanelWidth)}
          >
            {PANEL_WIDTHS.map((w) => (
              <option key={w} value={w}>
                {widthLabels[w]}
              </option>
            ))}
          </Select>
        </FormField>
        {saveError && (
          <p className="text-error text-sm" role="alert">
            {saveError}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <ModalCancelButton disabled={saving} />
          <Button
            onClick={save}
            loading={saving}
            disabled={!query || !fits || !draft.title.trim()}
          >
            {t("common.save", "Save")}
          </Button>
        </div>
      </fieldset>

      <section
        className="flex min-w-0 flex-col gap-2 self-start lg:sticky lg:top-0"
        aria-label={t("dashboards.preview", "Preview")}
        data-testid="panel-preview"
      >
        <h3 className="text-text-muted text-xs font-medium tracking-wide uppercase">
          {t("dashboards.preview", "Preview")}
        </h3>
        <div className="border-border bg-bg-secondary rounded-md border p-4">
          <p className="text-text-primary mb-3 truncate text-sm font-medium">
            {draft.title || t("dashboards.untitled", "Untitled panel")}
          </p>
          {fits || !query ? (
            <PanelBody
              state={preview}
              panel={{ visualization: draft.visualization, query }}
            />
          ) : (
            <p className="text-text-muted text-sm">
              {t(
                "dashboards.visualizationMismatch",
                "This visualization cannot draw this grouping.",
              )}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}

// Which source, and where each figure sits in its JSON, for the shape the visualization draws.
function HttpFields({
  draft,
  set,
  sources,
}: {
  draft: Draft;
  set: <K extends keyof Draft>(key: K, value: Draft[K]) => void;
  sources: DataSource[] | null;
}) {
  const { t } = useTranslation();
  const kind = httpKind(draft);
  const path = (
    key: keyof Draft,
    label: string,
    placeholder: string,
    required: boolean,
    description?: string,
  ) => (
    <FormField label={label} required={required} description={description}>
      <Input
        id={`panel-http-${key}`}
        value={draft[key] as string}
        onChange={(e) => set(key, e.target.value as never)}
        maxLength={200}
        placeholder={placeholder}
        className="font-mono"
      />
    </FormField>
  );
  return (
    <div className="flex flex-col gap-4">
      <FormField
        label={t("dashboards.http.source", "Data source")}
        required
        description={
          <Link
            to="/dashboards/_sources"
            className="text-accent hover:underline"
          >
            {t("dashboards.http.manage", "Manage data sources")}
          </Link>
        }
      >
        <Select
          id="panel-http-source"
          value={draft.sourceId}
          onChange={(e) => set("sourceId", e.target.value)}
        >
          <option value="">
            {sources === null
              ? t("common.loading", "Loading…")
              : t("dashboards.http.pickSource", "Pick a source")}
          </option>
          {draft.sourceId &&
            sources !== null &&
            !sources.some((s) => s.id === draft.sourceId) && (
              <option value={draft.sourceId}>
                {t(
                  "dashboards.http.missingSource",
                  "Source #{{id}} (not found)",
                  {
                    id: draft.sourceId,
                  },
                )}
              </option>
            )}
          {(sources ?? []).map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
      </FormField>
      {draft.visualization === "table" && (
        <FormField
          label={t("dashboards.http.tableAs", "Read the JSON as")}
          group
        >
          <SegmentedControl
            value={draft.httpTable}
            onChange={(v) => set("httpTable", v)}
            aria-label={t("dashboards.http.tableAs", "Read the JSON as")}
            options={[
              {
                value: "rows",
                label: t("dashboards.http.asRows", "Rows by name"),
              },
              {
                value: "series",
                label: t("dashboards.http.asSeries", "A series over time"),
              },
            ]}
          />
        </FormField>
      )}
      <p className="text-text-muted text-xs">
        {t(
          "dashboards.http.shapeHint",
          "The visualization sets what is read: a number reads one value, a time series an array of instants and values, bars and a table an array of rows.",
        )}
      </p>
      {kind === "value" && (
        <>
          {path(
            "valuePath",
            t("dashboards.http.value", "Value"),
            "data.total",
            true,
          )}
          {path(
            "previousPath",
            t("dashboards.http.previous", "Previous period's value"),
            "data.previous",
            false,
            t("dashboards.http.previousHint", "Optional: drawn as the change."),
          )}
        </>
      )}
      {kind !== "value" &&
        path(
          "itemsPath",
          t("dashboards.http.items", "Array"),
          "data.items",
          true,
          t(
            "dashboards.http.itemsHint",
            "The fields below are read in each item of this array.",
          ),
        )}
      {kind === "series" && (
        <div className="grid grid-cols-2 gap-3">
          {path(
            "timeField",
            t("dashboards.http.time", "Instant (ISO)"),
            "at",
            true,
          )}
          {path(
            "valueField",
            t("dashboards.http.value", "Value"),
            "total",
            true,
          )}
        </div>
      )}
      {kind === "rows" && (
        <>
          <div className="grid grid-cols-2 gap-3">
            {path("nameField", t("dashboards.http.name", "Name"), "name", true)}
            {path(
              "valueField",
              t("dashboards.http.value", "Value"),
              "total",
              true,
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            {path("keyField", t("dashboards.http.key", "Key"), "id", false)}
            {path(
              "linkField",
              t("dashboards.http.link", "Link (https)"),
              "url",
              false,
            )}
          </div>
        </>
      )}
    </div>
  );
}
