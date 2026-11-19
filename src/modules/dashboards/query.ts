import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import metricsPrisma from "@/api/lib/prisma-metrics";
import { parseDbId } from "@/lib/db-id";
import { AppError } from "@/lib/errors";
import type { ScopedDb, TenantContext } from "@/lib/tenancy";
import { metricsDeadline, runMetricsScoped } from "@/modules/analytics/budget";
import {
  addDays,
  dayCount,
  dayStart,
  localDay,
  shiftLocalDays,
} from "@/modules/analytics/days";
import { agentRanSql, outcomeSql } from "@/modules/analytics/filter";
import { firstMonitorOn, monitorOn } from "@/modules/occurrences/monitors";
import {
  flagEpisodesOn,
  type ThemeLink,
  type ThemeWindow,
  themeRowsOn,
} from "@/modules/occurrences/views";
import { findDataSource, toDataSource } from "./data-sources";
import {
  type DataSource,
  type HttpSourceDeps,
  mapSourceJson,
  readSourceJson,
} from "./http-source";
import {
  type ConversationGroup,
  type ConversationsQuery,
  DEFAULT_GROUP_ROWS,
  type HttpQuery,
  type OccurrencesQuery,
  type PanelQuery,
  pricedMeasure,
  queryOptionsConflict,
  rowHref,
  type TimeBucket,
  type UsageGroup,
  type UsageQuery,
} from "./query-schema";

// RUNNING A PANEL'S QUERY. One read per panel, on the metrics pool and under its time budget
// (src/modules/analytics/budget.ts), so a panel past the budget fails alone and the others render.
// Every figure comes from this app's own tables: conversations as mirrored from Chatwoot (their
// custom attributes and labels included) and the usage ledger. docs/dashboards.md maps each kind.

export const MAX_WINDOW_DAYS = 92;
// The baseline "compare with usual volume" reads: the days right before the period.
export const BASELINE_DAYS = 7;

const DAY_MS = 86_400_000;

export interface PanelWindow {
  since: Date;
  until: Date;
  // IANA zone, already validated (normalizeTimeZone).
  tz: string;
  // A window that ends now and keeps its length (the last 24 hours): compared with the same length
  // right before, even when it happens to start on a day boundary. Absent, a window that starts on one
  // is a calendar period.
  rolling?: boolean;
}

export interface GroupRow {
  key: string | null;
  label: string | null;
  // Null only for cost per conversation: a group with no priced call or no conversation has no figure.
  value: number | null;
  // The row's address, from the panel's link and the row's value.
  href?: string;
  usualDaily?: number;
  ratio?: number | null;
  hot?: boolean;
  // Cost panels only: the group's calls with no price, whose cost `value` does not include, and those
  // with one. No priced call means the group has no cost figure, which is not a cost of zero.
  unpriced?: number;
  priced?: number;
  // Inbox groupings only, on a row whose inbox name another row of the grouping also has (two
  // connected Chatwoot accounts with an inbox of the same name): the account it belongs to, so the
  // two can be told apart. `name` is null while the account's name has not synced.
  account?: { id: number; name: string | null };
}

export interface SeriesPoint {
  t: string;
  // Null only for cost per conversation, as a group's.
  value: number | null;
  // Cost panels only, per bucket, with the same meaning as a group's: no priced call is no figure,
  // and a bucket of free calls is a zero that still has calls behind it.
  priced?: number;
  unpriced?: number;
}

// Cost panels only: the calls of the whole window with no price, so a figure that leaves them out
// says so instead of reading as complete.
export interface CostCoverage {
  unpriced?: number;
}

// HTTP panels only: what the mapping could not read, by path, as data the viewer's language words
// (`{path: "data.items[].total", issue: "notNumber", rows: 3}`). The figures leave those out, so the
// panel shows these instead of drawing them as zeros. `rows` counts the items an item path failed in.
export interface MappingProblem {
  path: string;
  issue:
    | "missing"
    | "notArray"
    | "notNumber"
    | "notInstant"
    | "notName"
    | "notLink";
  rows?: number;
}

export interface MappingProblems {
  problems?: MappingProblem[];
}

export type PanelResult = CostCoverage &
  MappingProblems &
  (
    | {
        kind: "value";
        // Null only for cost per conversation, as a group's.
        value: number | null;
        // Null for what is not resolved now: a count of this instant has no previous period.
        previous: number | null;
        // Cost panels only: the period's calls with a price. Zero with unpriced calls is no figure.
        priced?: number;
        // Cost panels only: the previous period's calls with a price. Free calls there are records,
        // so a period with nothing after one of them is a zero, not an empty panel.
        previousPriced?: number;
        // Cost panels only: the previous period's calls with no price. With any, in either period,
        // the two totals leave out different unknowns and are not compared.
        previousUnpriced?: number;
        // The previous period the figure was read over, in ISO, so the panel can say what it
        // compares with. Absent where there is no such window (a source's own previous figure).
        // `days`: a calendar comparison, the local days it moved back, with `partial` when it ends
        // inside a day; absent for a rolling window, which has the same length right before.
        previousWindow?: PreviousWindowOut;
      }
    | {
        kind: "series";
        // `instant`: an HTTP source's points, each at the instant the source gave, in ISO.
        bucket: TimeBucket | "instant";
        points: SeriesPoint[];
      }
    | {
        // The occurrence monitor's open themes as they are now, on a live window (isLiveWindow); a past
        // period answers as "episodes" with `past`.
        kind: "themes";
        rows: ThemeRow[];
        // The monitor's reference field with the name the monitor gives it, null when it has none,
        // and the window the rows count (`windowMinutes`); absent with no monitor.
        referenceField?: { key: string; name: string } | null;
        windowMinutes?: number;
      }
    | {
        // The occurrence monitor's flag episodes overlapping the period, newest first.
        kind: "episodes";
        rows: EpisodeRow[];
        // A themes panel read over a past period (isLiveWindow): the panel lists what was flagged then
        // instead of what is open now, and says so. Absent on a panel that always lists episodes.
        past?: true;
        // The monitor's reference field with the name the monitor gives it, null when it has none; only
        // on a past themes read, whose rows open the theme's conversations.
        referenceField?: { key: string; name: string } | null;
      }
    | {
        kind: "groups";
        // The rows count what is not resolved now, not the period's.
        now?: boolean;
        rows: GroupRow[];
        // What the rows past the limit add up to; zero for cost per conversation, whose figures do
        // not add up, and whose total is the window's own figure.
        other: number;
        total: number | null;
        // `projected`: the period is still running and is not a whole number of days, so each ratio
        // compares the period's pace per day with the usual one (the count is scaled to whole days).
        // The screen says so under the panel; a closed period, or a full 24 hours, is not projected.
        compare: {
          threshold: number;
          baselineDays: number;
          projected: boolean;
        } | null;
        // A saved panel grouped by an attribute, on an account with a monitor over its inboxes: each
        // row opens the occurrence themes of its conversations (row-themes.ts).
        rowThemes?: true;
      }
  );

// The period a figure is compared with. A window that starts at a local midnight of its zone ("today",
// "yesterday", the last 7 or 30 days) is moved back by the local days it touches, edge by edge at the
// same wall-clock time: today up to 10:00 against yesterday up to 10:00, never against the ten hours
// that end at today's midnight, where a running day would read as a drop every morning. A rolling
// window ("24h") keeps the same length right before it.
export interface PreviousWindowOut {
  since: string;
  until: string;
  days?: number;
  partial?: boolean;
}

export function previousWindow(w: PanelWindow): {
  since: Date;
  until: Date;
  days?: number;
  partial?: boolean;
} {
  const first = localDay(w.since, w.tz);
  if (w.rolling || dayStart(first, w.tz).getTime() !== w.since.getTime()) {
    const span = w.until.getTime() - w.since.getTime();
    return { since: new Date(w.since.getTime() - span), until: w.since };
  }
  const n = dayCount(first, localDay(w.until.getTime() - 1, w.tz));
  // A closed period ends on a day boundary, and so does its previous one: where a day starts at 01:00,
  // carrying that 01:00 back would overlap the two.
  const end = localDay(w.until, w.tz);
  const until =
    dayStart(end, w.tz).getTime() === w.until.getTime()
      ? dayStart(addDays(end, -n), w.tz)
      : shiftLocalDays(w.until, -n, w.tz);
  return {
    since: dayStart(addDays(first, -n), w.tz),
    until,
    days: n,
    partial:
      dayStart(localDay(until, w.tz), w.tz).getTime() !== until.getTime(),
  };
}

function windowOut(p: ReturnType<typeof previousWindow>): PreviousWindowOut {
  return {
    since: p.since.toISOString(),
    until: p.until.toISOString(),
    ...(p.days === undefined ? {} : { days: p.days, partial: p.partial }),
  };
}

export interface ThemeRow {
  id: string;
  title: string;
  reference: string | null;
  conversations: number;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  flags: string[];
  // The model judged the theme critical for the business (docs/occurrences.md, "Critical themes"): a
  // flagged one leads the rows and is drawn in its own color.
  critical: boolean;
  // Flagged but meeting no rule since then (held): drawn as cooling down. Null otherwise.
  heldSince: string | null;
  // The monitor's window now, as the flags count it: the row's main figure (docs/dashboards.md).
  window: ThemeWindow;
  // The latest conversations of the window (the latest of all when the window has none).
  links: ThemeLink[];
}

// Each theme row's first conversations, linked in Chatwoot.
export const THEME_ROW_LINKS = 3;

// A stretch a theme stayed flagged (docs/occurrences.md, "Flag history"): the title it had then, the
// kinds it was flagged for, from when to when (`endedAt` null while it is still flagged), its peak
// window count and the theme's conversations in it.
export interface EpisodeRow {
  id: string;
  themeId: string;
  title: string;
  reference: string | null;
  kinds: string[];
  startedAt: string;
  endedAt: string | null;
  peak: number;
  conversations: number;
  links: ThemeLink[];
}

// How far from the moment of the read a window may end and still count as ending now: the request takes a
// moment to arrive, and two clocks never quite agree.
export const LIVE_END_SLACK_MS = 2 * 60_000;
// The longest window that still reads live as the last 24 hours, with or without `rolling`.
export const LIVE_SPAN_MS = DAY_MS + 60_000;

// Whether a themes panel reads its window live, as the open themes are now, or as a past period, from the
// flag episodes that overlap it (docs/dashboards.md, "Themes over a past period"). Live is the last 24
// hours and today, told by their shape rather than by how fresh the window is, since a screen cuts its
// window once and keeps it while it is not refreshing (an editor open, a dashboard without auto-refresh):
// a `rolling` window at most a day long, or one starting at today's local midnight (however long a clock
// change makes the day). A window without either shape is live only when it ends now and spans at most a
// day (an API caller's last hours); one ending exactly at a local midnight is a closed day, yesterday,
// even in the first minutes after that midnight. Nothing ending ahead of the read is live.
export function isLiveWindow(w: PanelWindow, now: Date = new Date()): boolean {
  const until = w.until.getTime();
  const since = w.since.getTime();
  const t = now.getTime();
  if (until > t + LIVE_END_SLACK_MS) return false;
  if (w.rolling) return until - since <= LIVE_SPAN_MS;
  const today = dayStart(localDay(now, w.tz), w.tz).getTime();
  if (since === today && until > today) return true;
  if (until < t - LIVE_END_SLACK_MS) return false;
  if (dayStart(localDay(w.until, w.tz), w.tz).getTime() === until) return false;
  return until - since <= LIVE_SPAN_MS;
}

export function assertPanelWindow(w: PanelWindow): void {
  const span = w.until.getTime() - w.since.getTime();
  if (Number.isNaN(span) || span <= 0 || span > MAX_WINDOW_DAYS * DAY_MS) {
    throw new AppError(
      `invalid dashboard window: must end after it starts and span at most ${MAX_WINDOW_DAYS} days`,
      400,
      "errors.dashboardWindowInvalid",
      { days: MAX_WINDOW_DAYS },
    );
  }
}

function num(v: Prisma.Decimal | bigint | number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  return Number(v);
}

function numOrNull(
  v: Prisma.Decimal | bigint | number | null | undefined,
): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function bucketInterval(bucket: TimeBucket): Prisma.Sql {
  return bucket === "hour"
    ? Prisma.sql`interval '1 hour'`
    : Prisma.sql`interval '1 day'`;
}

// The bucket of an instant, as text. A day is the local date. An hour is the local hour WITH its UTC
// offset (`2026-11-01T01:00-04:00`): the hour a fallback repeats is two hours, and without the offset
// both would land in one bucket and read as a spike.
function bucketKeySql(
  instant: Prisma.Sql,
  bucket: TimeBucket,
  tz: string,
): Prisma.Sql {
  const local = Prisma.sql`(${instant} AT TIME ZONE ${tz}::text)`;
  const day = Prisma.sql`to_char(date_trunc(${bucket}, ${local}), 'YYYY-MM-DD"T"HH24:MI')`;
  if (bucket === "day") return day;
  const offset = Prisma.sql`round(EXTRACT(EPOCH FROM (${local} - (${instant} AT TIME ZONE 'UTC'))) / 60)::int`;
  return Prisma.sql`${day} || CASE WHEN ${offset} < 0 THEN '-' ELSE '+' END
    || lpad((abs(${offset}) / 60)::text, 2, '0') || ':' || lpad((abs(${offset}) % 60)::text, 2, '0')`;
}

// The local bucket of a `timestamp without time zone` column holding UTC wall-clock.
function localBucketSql(
  column: Prisma.Sql,
  bucket: TimeBucket,
  tz: string,
): Prisma.Sql {
  return bucketKeySql(Prisma.sql`(${column} AT TIME ZONE 'UTC')`, bucket, tz);
}

// Every bucket of the window, so a series has a point for an hour with nothing in it.
async function windowBuckets(
  db: ScopedDb,
  w: PanelWindow,
  bucket: TimeBucket,
): Promise<string[]> {
  if (bucket === "hour") {
    // Real time is walked in 15-minute steps from the quarter hour `since` falls in, and each
    // step is keyed like the data. Every UTC offset is a multiple of 15 minutes, so a local hour starts
    // on a quarter hour: every local hour the window touches gets a step and no hour before `since`
    // does, including the ones a half-hour transition shifts, and an hour a fallback repeats gets two
    // keys. Ordered by its first instant.
    const since = Prisma.sql`${w.since}::timestamptz`;
    const rows = await db.$queryRaw<{ t: string }[]>(Prisma.sql`
      SELECT ${bucketKeySql(Prisma.sql`g`, "hour", w.tz)} AS t
        FROM generate_series(
          to_timestamp(floor(EXTRACT(EPOCH FROM ${since}) / 900) * 900),
          ${w.until}::timestamptz - interval '1 millisecond',
          interval '15 minutes') AS g
       GROUP BY 1
       ORDER BY min(g)`);
    return rows.map((r) => r.t);
  }
  const rows = await db.$queryRaw<{ t: string }[]>(Prisma.sql`
    SELECT to_char(g, 'YYYY-MM-DD"T"HH24:MI') AS t
      FROM generate_series(
        date_trunc(${bucket}, ${w.since}::timestamptz AT TIME ZONE ${w.tz}::text),
        date_trunc(${bucket}, (${w.until}::timestamptz - interval '1 millisecond') AT TIME ZONE ${w.tz}::text),
        ${bucketInterval(bucket)}) AS g
     ORDER BY g`);
  return rows.map((r) => r.t);
}

// ─── conversations ───────────────────────────────────────────────────────────────────────────────

export function conversationWhere(
  q: ConversationsQuery,
  since: Date,
  until: Date,
): Prisma.Sql {
  const f = q.filters ?? {};
  const inboxes = f.inboxIds && f.inboxIds.length > 0 ? f.inboxIds : null;
  const label = f.label ?? null;
  const attrKey = f.attribute?.key ?? null;
  const attrValue = f.attribute?.value ?? null;
  const scope =
    q.scope === "unresolved"
      ? Prisma.sql`c.status IN ('open', 'pending', 'snoozed')`
      : Prisma.sql`c.created_at >= ${since} AND c.created_at < ${until}`;
  // A conversation only the occurrences sweep knows of is not counted: these panels count what the
  // agents received.
  return Prisma.sql`${scope}
    AND NOT c.sweep_only
    AND (${inboxes}::text[] IS NULL OR c.inbox_id = ANY(${inboxes}::bigint[]))
    AND (${label}::text IS NULL OR lower(${label}::text) = ANY(SELECT lower(x) FROM unnest(c.labels) AS x))
    AND (${attrKey}::text IS NULL OR c.custom_attributes ->> ${attrKey}::text = ${attrValue}::text)`;
}

// The group key of a conversation, and the join it needs. A conversation without the attribute, or
// without any label, is in no group.
export function conversationGroupSql(group: ConversationGroup): {
  from: Prisma.Sql;
  key: Prisma.Sql;
} {
  switch (group.kind) {
    case "attribute":
      // Each value of a list once, so "1,1" is one conversation of 1.
      return group.multiple
        ? {
            from: Prisma.sql`conversations c CROSS JOIN LATERAL (
              SELECT DISTINCT NULLIF(btrim(v), '') AS v
                FROM unnest(string_to_array(c.custom_attributes ->> ${group.key}::text, ',')) AS v) AS ga`,
            key: Prisma.sql`ga.v`,
          }
        : {
            from: Prisma.sql`conversations c`,
            key: Prisma.sql`NULLIF(c.custom_attributes ->> ${group.key}::text, '')`,
          };
    case "label":
      return {
        from: Prisma.sql`conversations c CROSS JOIN LATERAL unnest(c.labels) AS gl(label)`,
        key: Prisma.sql`gl.label`,
      };
    case "inbox":
      return {
        from: Prisma.sql`conversations c`,
        key: Prisma.sql`c.inbox_id::text`,
      };
    case "status":
      return { from: Prisma.sql`conversations c`, key: Prisma.sql`c.status` };
    case "outcome":
      // The operator dashboard's outcomes count only the conversations the agent ran on; the others
      // are one category of their own, so the categories still add up to every conversation.
      return {
        from: Prisma.sql`conversations c`,
        key: Prisma.sql`(CASE WHEN ${agentRanSql("c", null)} THEN ${outcomeSql("c")}
          ELSE 'agent_not_involved' END)`,
      };
    case "none":
    case "time":
      throw new Error(`not a categorical group: ${group.kind}`);
  }
}

async function countConversations(
  db: ScopedDb,
  q: ConversationsQuery,
  since: Date,
  until: Date,
): Promise<number> {
  const [row] = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT COUNT(*)::int AS n FROM conversations c
     WHERE ${conversationWhere(q, since, until)}`);
  return row?.n ?? 0;
}

async function conversationsResult(
  db: ScopedDb,
  q: ConversationsQuery,
  w: PanelWindow,
): Promise<PanelResult> {
  const group = q.groupBy;
  if (group.kind === "none") {
    const value = await countConversations(db, q, w.since, w.until);
    if (q.scope === "unresolved")
      return { kind: "value", value, previous: null };
    const before = previousWindow(w);
    const previous = await countConversations(
      db,
      q,
      before.since,
      before.until,
    );
    return {
      kind: "value",
      value,
      previous,
      previousWindow: windowOut(before),
    };
  }
  if (group.kind === "time") {
    const bucketKey = localBucketSql(
      Prisma.sql`c.created_at`,
      group.bucket,
      w.tz,
    );
    const rows = await db.$queryRaw<{ t: string; n: number }[]>(Prisma.sql`
      SELECT ${bucketKey} AS t, COUNT(*)::int AS n FROM conversations c
       WHERE ${conversationWhere(q, w.since, w.until)}
       GROUP BY 1`);
    return series(await windowBuckets(db, w, group.bucket), rows, group.bucket);
  }
  const { from, key } = conversationGroupSql(group);
  const baselineSince = new Date(w.since.getTime() - BASELINE_DAYS * DAY_MS);
  // A conversation whose inbox was removed keeps its row with no inbox (`onDelete: SetNull`), and is
  // a "No inbox" group of its own rather than missing from the total. A conversation without the
  // attribute is not one of the attribute's values, so that grouping still leaves it out.
  const present =
    group.kind === "inbox" ? Prisma.sql`true` : Prisma.sql`${key} IS NOT NULL`;
  const rows = await db.$queryRaw<
    { key: string | null; n: number; prev: number }[]
  >(Prisma.sql`
    WITH cur AS (
      SELECT ${key} AS key, COUNT(*)::int AS n FROM ${from}
       WHERE ${conversationWhere(q, w.since, w.until)} AND ${present}
       GROUP BY 1),
    prev AS (
      SELECT ${key} AS key, COUNT(*)::int AS n FROM ${from}
       WHERE ${q.compare ? conversationWhere(q, baselineSince, w.since) : Prisma.sql`false`}
         AND ${present}
       GROUP BY 1)
    SELECT cur.key, cur.n, COALESCE(prev.n, 0)::int AS prev
      FROM cur LEFT JOIN prev ON prev.key IS NOT DISTINCT FROM cur.key
     ORDER BY cur.n DESC, cur.key ASC NULLS LAST`);
  const limit = q.limit ?? DEFAULT_GROUP_ROWS;
  const inboxes =
    group.kind === "inbox"
      ? await inboxNames(
          db,
          rows.map((r) => r.key),
        )
      : null;
  const labels = inboxes
    ? inboxes.names
    : group.kind === "attribute" && group.labelKey
      ? await attributeNames(
          db,
          q,
          w,
          group.labelKey,
          rows.slice(0, limit).map((r) => r.key),
        )
      : null;
  const result = groups(
    rows.map((r) => ({
      key: r.key,
      label:
        r.key === null
          ? null
          : labels
            ? (labels.get(r.key) ?? (group.kind === "inbox" ? null : r.key))
            : r.key,
      value: r.n,
      prev: r.prev,
      ...(q.link && r.key !== null ? { href: rowHref(q.link, r.key) } : {}),
    })),
    limit,
    q.compare ? { threshold: q.compare.threshold, window: w } : null,
  );
  const named = inboxes ? withAccounts(result, inboxes) : result;
  return q.scope === "unresolved" && named.kind === "groups"
    ? { ...named, now: true }
    : named;
}

// The name of each row from another attribute: its most common value among the same conversations
// (the ties by the value, so a refresh does not swap two names). A row none of whose conversations
// has it keeps its own value.
async function attributeNames(
  db: ScopedDb,
  q: ConversationsQuery,
  w: PanelWindow,
  labelKey: string,
  keys: (string | null)[],
): Promise<Map<string, string>> {
  const wanted = keys.filter((k): k is string => k !== null);
  if (wanted.length === 0 || q.groupBy.kind !== "attribute") return new Map();
  const { from, key } = conversationGroupSql(q.groupBy);
  const rows = await db.$queryRaw<{ key: string; name: string }[]>(Prisma.sql`
    WITH named AS (
      SELECT ${key} AS key, NULLIF(c.custom_attributes ->> ${labelKey}::text, '') AS name
        FROM ${from}
       WHERE ${conversationWhere(q, w.since, w.until)}),
    counted AS (
      SELECT key, name, row_number() OVER (PARTITION BY key ORDER BY COUNT(*) DESC, name ASC) AS rn
        FROM named
       WHERE key = ANY(${wanted}::text[]) AND name IS NOT NULL
       GROUP BY key, name)
    SELECT key, name FROM counted WHERE rn = 1`);
  return new Map(rows.map((r) => [r.key, r.name]));
}

interface InboxNames {
  names: Map<string, string>;
  // The account of each inbox whose name another inbox among `ids` also has.
  accounts: Map<string, { id: number; name: string | null }>;
}

// Every row of the grouping is read, not only the shown ones: a row of the same name folded into
// `other` by the limit still leaves the shown one ambiguous by name.
async function inboxNames(
  db: ScopedDb,
  ids: (string | null)[],
): Promise<InboxNames> {
  const wanted = ids.filter((id): id is string => id !== null).map(BigInt);
  if (wanted.length === 0) return { names: new Map(), accounts: new Map() };
  const rows = await db.inbox.findMany({
    where: { id: { in: wanted } },
    select: {
      id: true,
      name: true,
      instance: { select: { accountId: true, accountName: true } },
    },
  });
  const seen = new Map<string, number>();
  for (const r of rows) seen.set(r.name, (seen.get(r.name) ?? 0) + 1);
  return {
    names: new Map(rows.map((r) => [String(r.id), r.name])),
    accounts: new Map(
      rows
        .filter((r) => (seen.get(r.name) ?? 0) > 1)
        .map((r) => [
          String(r.id),
          {
            id: r.instance.accountId,
            name: r.instance.accountName,
          },
        ]),
    ),
  };
}

function withAccounts(result: PanelResult, inboxes: InboxNames): PanelResult {
  if (result.kind !== "groups" || inboxes.accounts.size === 0) return result;
  return {
    ...result,
    rows: result.rows.map((r) => {
      const account = r.key === null ? undefined : inboxes.accounts.get(r.key);
      return account ? { ...r, account } : r;
    }),
  };
}

// ─── usage ledger ────────────────────────────────────────────────────────────────────────────────

function measureSql(measure: UsageQuery["measure"]): Prisma.Sql {
  switch (measure) {
    case "cost":
      // Priced calls only: an unpriced call's cost is unknown, and the panel says how many there are.
      return Prisma.sql`COALESCE(SUM(u.cost_usd), 0)`;
    case "calls":
      return Prisma.sql`COUNT(*)::numeric`;
    case "tokens":
      return Prisma.sql`COALESCE(SUM(u.prompt_tokens + u.completion_tokens), 0)::numeric`;
    case "cost_per_conversation":
      // breakdown.ts's figure: no priced call sums to null, no conversation divides by null.
      return Prisma.sql`SUM(u.cost_usd) / NULLIF(COUNT(DISTINCT u.conversation_id), 0)`;
  }
}

// What a measure's row reads as: a sum is zero when nothing matched, a ratio has no figure.
function figure(
  measure: UsageQuery["measure"],
  v: Prisma.Decimal | null | undefined,
): number | null {
  return measure === "cost_per_conversation" ? numOrNull(v) : num(v);
}

function usageWindow(since: Date, until: Date): Prisma.Sql {
  return Prisma.sql`u.created_at >= ${since} AND u.created_at < ${until}`;
}

function usageGroupSql(group: UsageGroup): Prisma.Sql {
  switch (group.kind) {
    case "model":
      return Prisma.sql`u.model`;
    case "agent":
      return Prisma.sql`u.agent_id::text`;
    case "inbox":
      return Prisma.sql`u.inbox_id::text`;
    case "none":
    case "time":
      throw new Error(`not a categorical group: ${group.kind}`);
  }
}

// How many of the rows have a price and how many do not; zero columns outside cost panels.
const PRICE_COUNTS = Prisma.sql`COUNT(u.cost_usd)::int AS priced,
       COUNT(*) FILTER (WHERE u.cost_usd IS NULL)::int AS unpriced`;

async function usageTotal(
  db: ScopedDb,
  q: UsageQuery,
  since: Date,
  until: Date,
): Promise<{ value: number | null; priced: number; unpriced: number }> {
  const [row] = await db.$queryRaw<
    { v: Prisma.Decimal | null; priced: number; unpriced: number }[]
  >(Prisma.sql`
    SELECT ${measureSql(q.measure)} AS v, ${PRICE_COUNTS} FROM llm_usage u
     WHERE ${usageWindow(since, until)}`);
  return {
    value: figure(q.measure, row?.v),
    priced: Number(row?.priced ?? 0),
    unpriced: Number(row?.unpriced ?? 0),
  };
}

async function usageResult(
  db: ScopedDb,
  q: UsageQuery,
  w: PanelWindow,
): Promise<PanelResult> {
  const group = q.groupBy;
  const cost = pricedMeasure(q.measure);
  const ratio = q.measure === "cost_per_conversation";
  if (group.kind === "none") {
    const current = await usageTotal(db, q, w.since, w.until);
    const before = previousWindow(w);
    const previous = await usageTotal(db, q, before.since, before.until);
    return {
      kind: "value",
      value: current.value,
      previous: previous.value,
      previousWindow: windowOut(before),
      ...(cost
        ? {
            priced: current.priced,
            unpriced: current.unpriced,
            previousPriced: previous.priced,
            previousUnpriced: previous.unpriced,
          }
        : {}),
    };
  }
  const whole = cost ? await usageTotal(db, q, w.since, w.until) : null;
  const unpriced = whole?.unpriced;
  if (group.kind === "time") {
    const bucketKey = localBucketSql(
      Prisma.sql`u.created_at`,
      group.bucket,
      w.tz,
    );
    const rows = await db.$queryRaw<
      {
        t: string;
        n: Prisma.Decimal | null;
        priced: number;
        unpriced: number;
      }[]
    >(Prisma.sql`
      SELECT ${bucketKey} AS t, ${measureSql(q.measure)} AS n, ${PRICE_COUNTS} FROM llm_usage u
       WHERE ${usageWindow(w.since, w.until)}
       GROUP BY 1`);
    return {
      ...series(
        await windowBuckets(db, w, group.bucket),
        rows.map((r) => ({
          t: r.t,
          n: figure(q.measure, r.n),
          ...(cost
            ? { priced: Number(r.priced), unpriced: Number(r.unpriced) }
            : {}),
        })),
        group.bucket,
        cost,
        ratio ? null : 0,
      ),
      ...(cost ? { unpriced } : {}),
    };
  }
  const key = usageGroupSql(group);
  const rows = await db.$queryRaw<
    {
      key: string | null;
      v: Prisma.Decimal | null;
      priced: number;
      unpriced: number;
    }[]
  >(Prisma.sql`
    SELECT ${key} AS key, ${measureSql(q.measure)} AS v, ${PRICE_COUNTS} FROM llm_usage u
     WHERE ${usageWindow(w.since, w.until)}
     GROUP BY 1
     ORDER BY 2 DESC NULLS LAST, 1 ASC NULLS LAST`);
  const ids = rows.map((r) => r.key);
  const inboxes = group.kind === "inbox" ? await inboxNames(db, ids) : null;
  const labels =
    group.kind === "agent"
      ? await agentNames(db, ids)
      : (inboxes?.names ?? null);
  const grouped = groups(
    rows.map((r) => ({
      key: r.key,
      label:
        r.key === null ? null : labels ? (labels.get(r.key) ?? null) : r.key,
      value: figure(q.measure, r.v),
      prev: 0,
      ...(cost
        ? { priced: Number(r.priced), unpriced: Number(r.unpriced) }
        : {}),
    })),
    q.limit ?? DEFAULT_GROUP_ROWS,
    null,
  );
  const result = {
    ...grouped,
    ...(ratio ? { total: whole?.value ?? null, other: 0 } : {}),
    ...(cost ? { unpriced } : {}),
  } as PanelResult;
  return inboxes ? withAccounts(result, inboxes) : result;
}

async function agentNames(
  db: ScopedDb,
  ids: (string | null)[],
): Promise<Map<string, string>> {
  const wanted = ids.filter((id): id is string => id !== null).map(BigInt);
  if (wanted.length === 0) return new Map();
  const rows = await db.agent.findMany({
    where: { id: { in: wanted } },
    select: { id: true, name: true },
  });
  return new Map(rows.map((r) => [String(r.id), r.name]));
}

// ─── shaping ─────────────────────────────────────────────────────────────────────────────────────

function series(
  buckets: string[],
  rows: { t: string; n: number | null; priced?: number; unpriced?: number }[],
  bucket: TimeBucket,
  cost = false,
  // A bucket with no row: nothing happened, a zero for a sum and no figure for a ratio.
  missing: 0 | null = 0,
): PanelResult {
  const byBucket = new Map(rows.map((r) => [r.t, r]));
  return {
    kind: "series",
    bucket,
    points: buckets.map((t) => {
      const row = byBucket.get(t);
      return {
        t,
        value: row ? row.n : missing,
        ...(cost
          ? { priced: row?.priced ?? 0, unpriced: row?.unpriced ?? 0 }
          : {}),
      };
    }),
  };
}

// The ratio a group's period count has to its usual volume: the period's count over the baseline's
// daily average times the period's length in days. Null when the group had nothing in the baseline,
// since any count over zero is not a ratio; such a group is never flagged.
// A period whose end is this close to now is still running: the console cuts its window at the instant
// it asks, which is a moment before the server reads it.
const RUNNING_SLACK_MS = 5 * 60_000;

export function usualRatio(
  value: number,
  baselineCount: number,
  periodDays: number,
): number | null {
  if (baselineCount <= 0 || periodDays <= 0) return null;
  return (value * BASELINE_DAYS) / (baselineCount * periodDays);
}

function groups(
  rows: {
    key: string | null;
    label: string | null;
    value: number | null;
    prev: number;
    href?: string;
    priced?: number;
    unpriced?: number;
  }[],
  limit: number,
  compare: { threshold: number; window: PanelWindow } | null,
): PanelResult {
  const total = rows.reduce((s, r) => s + (r.value ?? 0), 0);
  const shown = rows.slice(0, limit);
  const other = rows.slice(limit).reduce((s, r) => s + (r.value ?? 0), 0);
  const periodDays = compare
    ? (compare.window.until.getTime() - compare.window.since.getTime()) / DAY_MS
    : 0;
  const projected =
    compare !== null &&
    Math.abs(periodDays - Math.round(periodDays)) > 1e-6 &&
    compare.window.until.getTime() >= Date.now() - RUNNING_SLACK_MS;
  return {
    kind: "groups",
    total,
    other,
    compare: compare
      ? { threshold: compare.threshold, baselineDays: BASELINE_DAYS, projected }
      : null,
    rows: shown.map((r) => {
      if (!compare) {
        const { prev: _prev, ...row } = r;
        return row;
      }
      const ratio = usualRatio(r.value ?? 0, r.prev, periodDays);
      return {
        key: r.key,
        label: r.label,
        value: r.value,
        ...(r.href ? { href: r.href } : {}),
        usualDaily: r.prev / BASELINE_DAYS,
        ratio,
        // NOTE: compared on a rounded ratio, so a ratio the table shows as the threshold is flagged
        // even when the division lands a hair below it.
        hot:
          ratio !== null &&
          Math.round(ratio * 1e6) >= Math.round(compare.threshold * 1e6),
      };
    }),
  };
}

export async function runPanelQuery(
  ctx: TenantContext,
  query: PanelQuery,
  window: PanelWindow,
  base: PrismaClient = metricsPrisma,
  httpDeps?: HttpSourceDeps,
): Promise<PanelResult> {
  assertPanelWindow(window);
  return settlePanel(
    await runMetricsScoped(base, ctx, (db) => panelResultOn(db, query, window)),
    httpDeps,
  );
}

// An HTTP panel's source, read in the transaction; its request runs after the transaction, so a slow
// source holds no metrics connection, and the vault is read outside it, as an HTTP tool reads it.
export interface PendingHttp {
  kind: "pending_http";
  source: DataSource;
  query: HttpQuery;
  window: PanelWindow;
}

export type PanelOutcome = PanelResult | PendingHttp;

export async function settlePanel(
  outcome: PanelOutcome,
  deps?: HttpSourceDeps,
): Promise<PanelResult> {
  if (outcome.kind !== "pending_http") return outcome;
  const json = await readSourceJson(
    outcome.source,
    outcome.window,
    metricsDeadline(),
    deps,
  );
  return mapSourceJson(
    json,
    outcome.query.map,
    outcome.query.limit ?? DEFAULT_GROUP_ROWS,
  );
}

async function httpOutcome(
  db: ScopedDb,
  query: HttpQuery,
  window: PanelWindow,
): Promise<PendingHttp> {
  const id = parseDbId(query.sourceId);
  const row = id === null ? null : await findDataSource(db, id);
  if (!row) {
    throw new AppError(
      "the panel's data source does not exist",
      422,
      "errors.dashboardSourceMissing",
    );
  }
  return { kind: "pending_http", source: toDataSource(row), query, window };
}

// The occurrence monitor an occurrences panel reads: the one its query names, or the account's first.
// A named monitor that is gone is the panel's error; no monitor at all is an empty panel.
export async function occurrencesMonitorOn(
  db: ScopedDb,
  query: OccurrencesQuery,
): Promise<{
  tenant: { id: bigint } | null;
  monitor: Awaited<ReturnType<typeof monitorOn>>;
}> {
  // The tenants policy shows this scope's own row only.
  const tenant = await db.tenant.findFirst({ select: { id: true } });
  const monitor = !tenant
    ? null
    : query.monitorId === undefined
      ? await firstMonitorOn(db, tenant.id)
      : await monitorOn(db, tenant.id, parseDbId(query.monitorId) ?? 0n);
  if (tenant && !monitor && query.monitorId !== undefined)
    throw new AppError(
      "the panel's occurrence monitor does not exist",
      422,
      "errors.dashboardMonitorMissing",
    );
  return { tenant, monitor };
}

// An occurrence monitor's figures (docs/occurrences.md), the one the query names or the account's
// first. Themes are what is open now, flagged first, on a live window, and the episodes overlapping the
// period on a past one; flagged is the episodes overlapping the period.
// References count the conversations whose reference was first read in the period, by canonical
// survivor, with the empty reference as the no-reference row (key null); a spelling the canonical
// step has not fitted yet is left out until the next round fits it. A monitor with no reference field
// has no rows.
async function occurrencesResult(
  db: ScopedDb,
  query: OccurrencesQuery,
  window: PanelWindow,
  now: Date = new Date(),
): Promise<PanelResult> {
  const limit = query.limit ?? DEFAULT_GROUP_ROWS;
  const { tenant, monitor } = await occurrencesMonitorOn(db, query);
  if (!tenant || !monitor)
    return query.view === "themes"
      ? isLiveWindow(window, now)
        ? { kind: "themes", rows: [] }
        : { kind: "episodes", rows: [], past: true, referenceField: null }
      : query.view === "flagged"
        ? { kind: "episodes", rows: [] }
        : groups([], limit, null);
  const referenceField = monitor.config.referenceField
    ? {
        key: monitor.config.referenceField,
        name:
          monitor.config.fields.find(
            (f) => f.key === monitor.config.referenceField,
          )?.name ?? monitor.config.referenceField,
      }
    : null;
  // A themes panel over a past period lists what was flagged then, from the episodes.
  const past = query.view === "themes" && !isLiveWindow(window, now);
  if (query.view === "flagged" || past) {
    const rows = await flagEpisodesOn(db, tenant.id, monitor.id, window, {
      limit,
      links: THEME_ROW_LINKS,
      now,
    });
    return {
      kind: "episodes",
      ...(past ? { past: true as const, referenceField } : {}),
      rows: rows.map((r) => ({
        id: r.id,
        themeId: r.themeId,
        title: r.title,
        reference: r.reference,
        kinds: r.kinds,
        startedAt: r.startedAt,
        endedAt: r.endedAt,
        peak: r.peak,
        conversations: r.conversations,
        links: r.links,
      })),
    };
  }
  if (query.view === "themes") {
    const rows = await themeRowsOn(db, tenant.id, monitor.id, {
      ...(query.flaggedOnly ? { flaggedOnly: true } : {}),
      limit,
      links: THEME_ROW_LINKS,
    });
    return {
      kind: "themes",
      rows: rows.map((r) => ({
        id: r.id,
        title: r.title,
        reference: r.reference,
        conversations: r.conversations,
        firstSeenAt: r.firstSeenAt,
        lastSeenAt: r.lastSeenAt,
        flags: r.flags,
        critical: r.critical,
        heldSince: r.heldSince,
        window: r.window,
        links: r.links ?? [],
      })),
      referenceField,
      windowMinutes: monitor.config.windowMinutes,
    };
  }
  const occ = monitor.config;
  const reference = occ.referenceField;
  const read = {
    monitorId: monitor.id,
    field: reference ?? "",
    firstReadAt: { gte: window.since, lt: window.until },
    // The monitored inboxes' conversations only, as the monitor counts them.
    conversation: { inboxId: { in: occ.inboxIds.map(BigInt) } },
  };
  const [bound, empty] = reference
    ? await Promise.all([
        db.conversationReading.groupBy({
          by: ["canonicalId"],
          where: { ...read, canonicalId: { not: null } },
          _count: { _all: true },
        }),
        db.conversationReading.count({ where: { ...read, value: "" } }),
      ])
    : [[], 0];
  const ids = bound
    .map((b) => b.canonicalId)
    .filter((id): id is bigint => id !== null);
  const canonicals = ids.length
    ? await db.occurrenceCanonical.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true, mergedIntoId: true },
      })
    : [];
  const survivorIds = canonicals
    .map((c) => c.mergedIntoId)
    .filter((id): id is bigint => id !== null);
  const survivors = new Map(
    (survivorIds.length
      ? await db.occurrenceCanonical.findMany({
          where: { id: { in: survivorIds } },
          select: { id: true, name: true },
        })
      : []
    ).map((c) => [c.id, c]),
  );
  // An absorbed canonical's readings count under its survivor, whose redirect is one step.
  const bySurvivor = new Map<string, { label: string; value: number }>();
  const canonicalOf = new Map(canonicals.map((c) => [c.id, c]));
  for (const b of bound) {
    const c =
      b.canonicalId === null ? undefined : canonicalOf.get(b.canonicalId);
    if (!c) continue;
    const s =
      c.mergedIntoId === null ? c : (survivors.get(c.mergedIntoId) ?? c);
    const row = bySurvivor.get(String(s.id)) ?? { label: s.name, value: 0 };
    row.value += b._count._all;
    bySurvivor.set(String(s.id), row);
  }
  const rows = [...bySurvivor.entries()].map(([key, r]) => ({
    key: key as string | null,
    label: r.label as string | null,
    value: r.value,
    prev: 0,
  }));
  if (empty > 0) rows.push({ key: null, label: null, value: empty, prev: 0 });
  rows.sort((a, b) => b.value - a.value);
  return groups(rows, limit, null);
}

// The figures of one query inside a scope the caller already holds, so a saved panel's lookup and its
// read share one metrics transaction and one budget.
export function panelResultOn(
  db: ScopedDb,
  query: PanelQuery,
  window: PanelWindow,
): Promise<PanelOutcome> {
  if (queryOptionsConflict(query)) {
    throw new AppError(
      "these query options cannot go together",
      422,
      "errors.dashboardQueryOptions",
    );
  }
  if (query.source === "http") return httpOutcome(db, query, window);
  if (query.source === "occurrences")
    return occurrencesResult(db, query, window);
  return query.source === "conversations"
    ? conversationsResult(db, query, window)
    : usageResult(db, query, window);
}
