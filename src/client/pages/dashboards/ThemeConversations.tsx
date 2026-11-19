import { ExternalLink, TriangleAlert } from "lucide-react";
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
  Select,
  Skeleton,
  Tooltip,
  useModalController,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { cn } from "@/client/lib/utils";
import { windowTitle } from "@/client/pages/resources/occurrenceWords";
import type {
  ThemeConversationList,
  ThemeListEpisode,
  ThemePeriod,
} from "@/modules/dashboards/theme-conversations";

// A theme's conversations, opened from a row of an occurrences panel (docs/dashboards.md, "Theme
// conversations"): who wrote, what they reported, and which reference each one is about, newest first.
// It opens on the monitor's window, the span the row's figure counts, with tabs for the last 24 hours
// and every conversation, and a filter by the monitor's reference field within the span. Opened from a
// past period's row it lists that flag episode's span instead, with no tabs. The contact's name, phone
// and e-mail come only when the server sends them: a member of the account always, an embed link only
// with its contact data on.

// The list's filter as the routes take it: one canonical reference, or the conversations with none.
export interface ThemeFilterQuery {
  reference?: string;
  noReference?: "true";
  period?: ThemePeriod;
  episode?: string;
  monitor?: string;
}

// What a row opens: a theme, and the flag episode whose span to list when the row is one (a past
// period's); without it the dialog opens on the monitor's window.
export interface ThemeTarget {
  id: string;
  title: string;
  // The model judged the theme critical for the business: the dialog says so above the list.
  critical?: boolean;
  episode?: ThemeListEpisode;
  // A theme opened from a row of a panel grouped by an attribute names its monitor (RowThemes.tsx).
  monitorId?: string;
}

// How the dialog asks for a theme's conversations. The console reads by the dashboard's id; the page
// at the public address reads by the address, with its own client (PublicDashboardPage.tsx).
export type ThemeConversationsFetcher = (
  panelId: string,
  themeId: string,
  filter: ThemeFilterQuery,
) => Promise<{ data: ThemeConversationList | null; error: unknown }>;

const OpenThemeContext = createContext<((row: ThemeTarget) => void) | null>(
  null,
);

// The opener a themes table calls with its row; null outside a panel card (a TV, a preview).
export function useOpenThemeConversations():
  | ((row: ThemeTarget) => void)
  | null {
  return useContext(OpenThemeContext);
}

export function ThemeConversationsProvider({
  dashboardId,
  panelId,
  fetchThemeConversations,
  children,
}: {
  dashboardId: string;
  panelId: string;
  fetchThemeConversations?: ThemeConversationsFetcher;
  children: ReactNode;
}) {
  const modal = useModalController<ThemeTarget>();
  const fetcher: ThemeConversationsFetcher =
    fetchThemeConversations ??
    (async (panel, themeId, filter) => {
      const res = await api.api.v1
        .dashboards({ id: dashboardId })
        .panels({ panelId: panel })
        .themes({ themeId })
        .conversations.get({ query: filter });
      return { data: res.data ?? null, error: res.error };
    });
  return (
    <OpenThemeContext.Provider value={modal.open}>
      {children}
      <ThemeConversationsDialog
        modal={modal}
        panelId={panelId}
        fetcher={fetcher}
      />
    </OpenThemeContext.Provider>
  );
}

// The filter select's value: "" all of them, "none" the ones with no reference, "v:<name>" one name.
const NONE = "none";
const choiceOf = (name: string) => `v:${name}`;
function queryOf(choice: string): ThemeFilterQuery {
  if (choice === NONE) return { noReference: "true" };
  if (choice.startsWith("v:")) return { reference: choice.slice(2) };
  return {};
}

// t('conversations.status.open', 'Open')
// t('conversations.status.pending', 'Pending')
// t('conversations.status.resolved', 'Resolved')
// t('conversations.status.snoozed', 'Snoozed')
const STATUS_VARIANT: Record<
  string,
  "primary" | "secondary" | "success" | "warning" | "info"
> = {
  open: "info",
  pending: "warning",
  resolved: "success",
  snoozed: "secondary",
};

type Load =
  | { status: "loading" }
  | { status: "ready"; list: ThemeConversationList }
  | { status: "error"; message: string | null };

function ThemeConversationsDialog({
  modal,
  panelId,
  fetcher,
}: {
  modal: ReturnType<typeof useModalController<ThemeTarget>>;
  panelId: string;
  fetcher: ThemeConversationsFetcher;
}) {
  const { t } = useTranslation();
  const row = modal.payload;
  const [choice, setChoice] = useState("");
  const [period, setPeriod] = useState<ThemePeriod>("window");
  // A retry of the period asked for, which failed: clicking its tab again reads it again.
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>({ status: "loading" });
  // The list on screen while another filter loads, so the table does not blink away.
  const [shown, setShown] = useState<ThemeConversationList | null>(null);
  const generation = useRef(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  // Every opening starts on the window with no reference picked: the count the row shows. Set while
  // rendering, so the first read already asks for it.
  const opened = modal.isOpen ? row : undefined;
  const [openedFor, setOpenedFor] = useState<ThemeTarget | undefined>(
    undefined,
  );
  if (opened !== openedFor) {
    setOpenedFor(opened);
    if (opened) {
      setChoice("");
      setPeriod("window");
      setShown(null);
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` only re-runs the read.
  useEffect(() => {
    if (!opened) return;
    const mine = ++generation.current;
    setLoad({ status: "loading" });
    // An episode's row lists its span; any other row the period on its tab.
    const span: ThemeFilterQuery = opened.episode
      ? { ...queryOf(choice), episode: opened.episode.id }
      : { ...queryOf(choice), period };
    const query: ThemeFilterQuery = opened.monitorId
      ? { ...span, monitor: opened.monitorId }
      : span;
    fetcherRef
      .current(panelId, opened.id, query)
      .then(({ data, error }) => {
        if (mine !== generation.current) return;
        if (error || !data) {
          setLoad({ status: "error", message: apiErrorMessage(error) });
          return;
        }
        setLoad({ status: "ready", list: data });
        setShown(data);
        // The server reads an absorbed name as its survivor's: the select follows what it applied.
        const applied =
          data.filter.kind === "value"
            ? choiceOf(data.filter.name)
            : data.filter.kind === "none"
              ? NONE
              : "";
        if (data.referenceField && applied !== choice) setChoice(applied);
      })
      .catch((error: unknown) => {
        if (mine !== generation.current) return;
        setLoad({ status: "error", message: apiErrorMessage(error) });
      });
  }, [opened, choice, period, panelId, attempt]);

  const list = load.status === "ready" ? load.list : shown;

  // The choices are the theme's canonical references with their counts; the one picked stays listed
  // even when the theme has none of it left, so the select never shows a value it does not offer.
  const options = list?.references ?? [];
  const picked = queryOf(choice).reference;
  const missing =
    picked !== undefined && !options.some((o) => o.value === picked);

  return (
    <Modal
      modal={modal}
      size="xl"
      title={row?.title ?? t("dashboards.themeList.title", "Conversations")}
      description={t(
        "dashboards.themeList.description",
        "The theme's conversations, newest first.",
      )}
    >
      <div className="flex flex-col gap-3" data-theme-conversations>
        {opened?.critical && (
          <p
            data-theme-critical
            className="bg-error-soft text-error flex items-center gap-2 rounded-md px-3 py-2 text-sm font-medium"
          >
            <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
            {t(
              "dashboards.themeList.critical",
              "Critical: judged serious for the business, from the monitor's critical list and business context.",
            )}
          </p>
        )}
        {list && opened?.episode && (
          <EpisodeSpan episode={list.episode ?? opened.episode} />
        )}
        {list && !opened?.episode && list.period !== "episode" && (
          <PeriodTabs
            list={list}
            // A failed switch leaves the previous span's list on screen, so its tab stays the one
            // marked; the error says the other did not load.
            period={load.status === "error" ? list.period : period}
            onChange={(p) =>
              p === period ? setAttempt((n) => n + 1) : setPeriod(p)
            }
          />
        )}
        {list?.referenceField && (
          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor="theme-list-reference"
              className="text-text-secondary text-sm"
            >
              {list.referenceField.name}
            </label>
            <Select
              id="theme-list-reference"
              wrapperClassName="w-auto min-w-48"
              value={choice}
              onChange={(e) => setChoice(e.target.value)}
            >
              <option value="">
                {t("dashboards.themeList.all", "All ({{n}})", {
                  n: spanCount(list),
                })}
              </option>
              {choice === NONE && !options.some((o) => o.value === null) && (
                <option value={NONE}>
                  {t("dashboards.themeList.none", "No reference ({{n}})", {
                    n: 0,
                  })}
                </option>
              )}
              {missing && picked !== undefined && (
                <option value={choiceOf(picked)}>{`${picked} (0)`}</option>
              )}
              {options.map((o) =>
                o.value === null ? (
                  <option key="none" value={NONE}>
                    {t("dashboards.themeList.none", "No reference ({{n}})", {
                      n: o.conversations,
                    })}
                  </option>
                ) : (
                  <option key={o.value} value={choiceOf(o.value)}>
                    {`${o.value} (${o.conversations})`}
                  </option>
                ),
              )}
            </Select>
          </div>
        )}

        {load.status === "error" && (
          <p
            className="text-error flex items-center gap-2 text-sm"
            role="alert"
          >
            <TriangleAlert className="h-4 w-4 shrink-0" aria-hidden="true" />
            {load.message ??
              t(
                "dashboards.themeList.loadError",
                "Could not load the conversations.",
              )}
          </p>
        )}

        {!list && load.status === "loading" && (
          <div role="status" className="flex flex-col gap-2">
            <span className="sr-only">{t("common.loading", "Loading…")}</span>
            <Skeleton className="h-6 w-1/3" />
            <Skeleton className="h-32 w-full" />
          </div>
        )}

        {list && (
          <>
            <p
              className="text-text-muted text-xs"
              aria-live="polite"
              data-theme-list-count={list.matching}
            >
              {list.filter.kind === "all"
                ? t(
                    "dashboards.themeList.countPeriod",
                    "{{count}} conversations.",
                    {
                      count: list.matching,
                    },
                  )
                : t(
                    "dashboards.themeList.count",
                    "{{matching}} of {{total}} conversations.",
                    {
                      matching: list.matching,
                      total: spanCount(list),
                    },
                  )}
              {list.matching > list.conversations.length &&
                ` ${t(
                  "dashboards.themeList.capped",
                  "The newest {{shown}} are listed.",
                  {
                    shown: list.conversations.length,
                  },
                )}`}
              {!list.contactData &&
                ` ${t(
                  "dashboards.themeList.noContactData",
                  "Contact data is not shown here.",
                )}`}
            </p>
            {list.conversations.length === 0 ? (
              <p className="text-text-muted py-4 text-sm">
                {t(
                  "dashboards.themeList.empty",
                  "No conversation of this theme matches the filter.",
                )}
              </p>
            ) : (
              <ConversationsTable
                list={list}
                loading={load.status === "loading"}
              />
            )}
          </>
        )}
      </div>
    </Modal>
  );
}

type ConversationItem = ThemeConversationList["conversations"][number];

// How many conversations the span on screen holds, a period's or the episode's.
function spanCount(list: ThemeConversationList): number {
  return list.period === "episode"
    ? (list.periods.episode ?? 0)
    : list.periods[list.period];
}

// The flag episode a past period's row stands for: the list is its span, from when to when (or still
// flagged), in place of the period tabs.
function EpisodeSpan({ episode }: { episode: ThemeListEpisode }) {
  const { t, i18n } = useTranslation();
  const when = (iso: string) =>
    new Date(iso).toLocaleString(i18n.language, {
      dateStyle: "short",
      timeStyle: "short",
    });
  return (
    <p className="text-text-secondary text-sm" data-theme-list-episode>
      {episode.endedAt
        ? t(
            "dashboards.themeList.episodeSpan",
            "Flagged from {{from}} to {{to}}. The list is that stretch, from one window before the flag.",
            { from: when(episode.startedAt), to: when(episode.endedAt) },
          )
        : t(
            "dashboards.themeList.episodeOpen",
            "Flagged since {{from}}, still flagged. The list is that stretch, from one window before the flag.",
            { from: when(episode.startedAt) },
          )}
    </p>
  );
}

// The server's THEME_PERIODS, in the order the tabs show them (a type import: the module is the server's).
const PERIODS: ThemePeriod[] = ["window", "day", "all"];

// The spans the dialog lists, each with its count from the server: the monitor's window (what the row's
// figure counts, so the dialog opens on it), the last 24 hours and every conversation of the theme.
function PeriodTabs({
  list,
  period,
  onChange,
}: {
  list: ThemeConversationList;
  period: ThemePeriod;
  onChange: (p: ThemePeriod) => void;
}) {
  const { t } = useTranslation();
  const label: Record<ThemePeriod, string> = {
    window: windowTitle(t, list.windowMinutes),
    day: t("dashboards.themeList.periodDay", "Last 24 hours"),
    all: t("dashboards.themeList.periodAll", "All"),
  };
  return (
    <div
      role="tablist"
      aria-label={t("dashboards.themeList.period", "Period")}
      className="border-border flex flex-wrap gap-1 border-b"
    >
      {PERIODS.map((p) => (
        <button
          key={p}
          type="button"
          role="tab"
          aria-selected={p === period}
          data-period={p}
          onClick={() => onChange(p)}
          className={cn(
            "-mb-px border-b-2 px-3 py-1.5 text-sm whitespace-nowrap",
            p === period
              ? "border-accent text-text-primary font-medium"
              : "text-text-secondary hover:text-text-primary border-transparent",
          )}
        >
          {label[p]}{" "}
          <span className="text-text-muted tabular-nums">
            {list.periods[p]}
          </span>
        </button>
      ))}
    </div>
  );
}

// The local calendar day of an instant, as the key the separators group by.
function dayOf(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

// One value cut to a line with an ellipsis; the whole value is in the tooltip, which focus opens too.
// A Radix tooltip cannot be opened by touch (docs/ui.md), so on a coarse pointer the value wraps instead,
// whole, inside its fixed-width column.
function CutLine({ value, className }: { value: string; className?: string }) {
  return (
    <Tooltip content={value}>
      <span
        // biome-ignore lint/a11y/noNoninteractiveTabindex: focus is what opens the full value for a keyboard user.
        tabIndex={0}
        data-cut-line
        className={cn(
          "block min-w-0 truncate whitespace-nowrap pointer-coarse:overflow-visible pointer-coarse:break-words pointer-coarse:whitespace-normal",
          className,
        )}
      >
        {value}
      </span>
    </Tooltip>
  );
}

// The conversations as a table with a fixed layout, so a long cell is cut or wraps inside its column
// and never pushes the last one out of the dialog: the report takes the width the others leave, the
// inbox, status and assignee share one cell, and the time links to the conversation. A list across
// days is grouped under one separator per day. Below 720px the rows become stacked cards.
function ConversationsTable({
  list,
  loading,
}: {
  list: ThemeConversationList;
  loading: boolean;
}) {
  const { t, i18n } = useTranslation();
  const time = (iso: string) =>
    new Date(iso).toLocaleTimeString(i18n.language, { timeStyle: "short" });
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString(i18n.language, { dateStyle: "full" });
  const columns =
    3 + (list.referenceField ? 1 : 0) + (list.contactData ? 1 : 0);
  const cell = "py-2 pr-3 align-top max-[720px]:block max-[720px]:p-0";
  const head = "py-1.5 pr-3 text-left font-medium truncate";
  // Shown in front of a field only on a card, where no column header names it.
  const cardLabel = (label: string) => (
    <span className="text-text-muted hidden text-xs max-[720px]:block">
      {label}
    </span>
  );
  // The first cell opens the conversation: the time and the id are the target, and the cells with text
  // (reference, report, contact) stay free to select and copy, by drag or by a double click of any
  // speed, which a click on the whole row could not tell apart from a click meant to open it.
  const openConversation = (c: ConversationItem) =>
    window.open(c.url, "_blank", "noopener,noreferrer");

  const body: ReactNode[] = [];
  let lastDay: string | null = null;
  for (const c of list.conversations) {
    const key = dayOf(c.readAt);
    if (key !== lastDay) {
      lastDay = key;
      body.push(
        <tr key={`day:${key}`} data-day={key} className="max-[720px]:block">
          <td
            colSpan={columns}
            className="text-text-secondary border-border border-b pt-3 pb-1 text-xs font-medium max-[720px]:block max-[720px]:border-b-0"
          >
            {day(c.readAt)}
          </td>
        </tr>,
      );
    }
    body.push(
      <tr
        key={c.conversationId}
        data-conversation={c.chatwootConversationId}
        className="border-border hover:bg-bg-tertiary border-b max-[720px]:mb-2 max-[720px]:flex max-[720px]:flex-col max-[720px]:gap-2 max-[720px]:rounded-lg max-[720px]:border max-[720px]:p-3"
      >
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: the link inside is the keyboard's way in; the cell only widens the pointer's target to the time. */}
        <td
          data-open-cell
          onClick={() => openConversation(c)}
          className={cn(cell, "cursor-pointer text-xs")}
        >
          <div className="flex flex-col gap-0.5 max-[720px]:flex-row max-[720px]:gap-2">
            <span className="text-text-secondary whitespace-nowrap">
              {time(c.readAt)}
            </span>
            <a
              href={c.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              // The id wraps inside the fixed column instead of painting over the next one.
              className="text-accent inline-flex max-w-full flex-wrap items-center gap-0.5 hover:underline"
              aria-label={t(
                "dashboards.themeList.openConversation",
                "Open conversation {{id}} in the helpdesk",
                { id: c.chatwootConversationId },
              )}
            >
              <span data-conversation-id className="min-w-0 break-all">
                {`#${c.chatwootConversationId}`}
              </span>
              <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
            </a>
          </div>
        </td>
        {list.referenceField && (
          <td className={cell}>
            {cardLabel(list.referenceField.name)}
            {c.reference ? (
              <CutLine value={c.reference} className="text-text-primary" />
            ) : (
              <CutLine
                value={
                  c.referenceRaw ??
                  t("dashboards.themeList.noReference", "None")
                }
                className="text-text-muted"
              />
            )}
          </td>
        )}
        <td className={cn(cell, "text-text-primary break-words")}>
          {c.sentence}
        </td>
        {list.contactData && (
          <td className={cn(cell, "text-xs")}>
            {c.contact &&
            (c.contact.name || c.contact.phone || c.contact.email) ? (
              <div className="flex min-w-0 flex-col gap-0.5">
                {[
                  [c.contact.name, "text-text-primary"],
                  [c.contact.phone, "text-text-secondary"],
                  [c.contact.email, "text-text-secondary"],
                ].map(([value, color]) =>
                  value ? (
                    <CutLine
                      key={`${color}:${value}`}
                      value={value}
                      className={color ?? undefined}
                    />
                  ) : null,
                )}
              </div>
            ) : (
              <span className="text-text-muted">
                {t("dashboards.themeList.noContact", "Not on record")}
              </span>
            )}
          </td>
        )}
        <td className={cn(cell, "text-xs")}>
          <div className="flex min-w-0 flex-col items-start gap-1">
            <Badge variant={STATUS_VARIANT[c.status] ?? "secondary"}>
              {/* biome-ignore lint/plugin/no-dynamic-i18n-key: status keys extracted via magic comments above STATUS_VARIANT */}
              {t(`conversations.status.${c.status}`, c.status)}
            </Badge>
            {/* Inbox and assignee on one small line, cut together. */}
            <CutLine
              value={[
                c.inbox?.name,
                c.assignee ??
                  t("dashboards.themeList.unassigned", "Unassigned"),
              ]
                .filter((v): v is string => !!v)
                .join(" · ")}
              className="text-text-secondary w-full"
            />
          </div>
        </td>
      </tr>,
    );
  }

  return (
    <div className={cn("min-w-0", loading && "opacity-60")}>
      <table className="w-full table-fixed text-sm max-[720px]:block">
        <colgroup className="max-[720px]:hidden">
          <col className="w-24" />
          {list.referenceField && <col className="w-[18%]" />}
          <col />
          {list.contactData && <col className="w-[22%]" />}
          <col className="w-40" />
        </colgroup>
        <thead className="max-[720px]:hidden">
          <tr className="border-border text-text-muted border-b text-xs">
            <th className={head}>{t("dashboards.themeList.readAt", "Read")}</th>
            {list.referenceField && (
              <th className={head}>{list.referenceField.name}</th>
            )}
            <th className={head}>
              {t("dashboards.themeList.sentence", "Report")}
            </th>
            {list.contactData && (
              <th className={head}>
                {t("dashboards.themeList.contact", "Contact")}
              </th>
            )}
            <th className={head}>
              {t("dashboards.themeList.service", "Service")}
            </th>
          </tr>
        </thead>
        <tbody className="max-[720px]:block">{body}</tbody>
      </table>
    </div>
  );
}
