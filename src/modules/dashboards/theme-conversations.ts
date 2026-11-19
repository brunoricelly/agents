// A theme's conversations, as an occurrences panel lists them (docs/dashboards.md, "Theme
// conversations"). Pro with the rest of the dashboards: the occurrences module stays in Free, this
// read does not.

import { Prisma } from "@/../generated/prisma/client";
import { AppError } from "@/lib/errors";
import type { ScopedDb } from "@/lib/tenancy";
import {
  conversationUrl,
  monitorConfigOn,
  THEME_CONVERSATIONS_MAX,
  type ThemeConversation,
} from "@/modules/occurrences/views";

// Conversations one read of a theme's list returns at most, newest first; the counts are the whole
// theme's.
export const THEME_LIST_MAX = THEME_CONVERSATIONS_MAX;

// Which conversations of the theme the list keeps: all, those whose reference reads as one canonical
// name (its survivor's, after a merge), or those with no canonical reference at all.
export type ThemeReferenceFilter =
  | { kind: "all" }
  | { kind: "value"; name: string }
  | { kind: "none" };

// Which span of the theme the list reads: the monitor's window (as the flags and the themes row count
// it), the last 24 hours, or every conversation. A conversation counts at the customer message its
// reading covered, else at its read, in every span.
export const THEME_PERIODS = ["window", "day", "all"] as const;
export type ThemePeriod = (typeof THEME_PERIODS)[number];
// What the list reads: one of the periods, or one flag episode of the theme (a past period's row on the
// panel), whose span is the one the episode's row counts: from one window before the flag started to
// when it ended, or to now while it is still flagged.
export type ThemeSpan = ThemePeriod | "episode";

export interface ThemeListEpisode {
  id: string;
  startedAt: string;
  endedAt: string | null;
}

export interface ThemeListContact {
  name: string | null;
  phone: string | null;
  email: string | null;
}

export interface ThemeListConversation extends ThemeConversation {
  status: string;
  assignee: string | null;
  inbox: { id: string; name: string; channelType: string | null } | null;
  // Present only when the reader may see who the contact is; absent, not null, otherwise.
  contact?: ThemeListContact | null;
}

export interface ThemeConversationList {
  themeId: string;
  title: string;
  // The monitor's reference field, with the name the monitor gives it; null when it has none.
  referenceField: { key: string; name: string } | null;
  // The canonical reference the theme is flagged for, as the themes list shows it.
  reference: string | null;
  // Every conversation of the theme in the monitored inboxes, and those the period and the filter keep.
  total: number;
  matching: number;
  // The span read, the monitor's window length, the instant the spans end at, and how many
  // conversations each span holds; `episode` only when the list reads one episode, which is then
  // described in `episode`.
  period: ThemeSpan;
  windowMinutes: number;
  at: string;
  periods: Record<ThemePeriod, number> & { episode?: number };
  episode?: ThemeListEpisode;
  // The canonical references the period's conversations read as, with how many each; `value` null is
  // the conversations with no canonical reference. They add up to the period's count. Most first.
  references: { value: string | null; conversations: number }[];
  // The filter as applied: a name absorbed by a merge reads as its survivor's.
  filter: ThemeReferenceFilter;
  contactData: boolean;
  conversations: ThemeListConversation[];
}

// A theme of the monitor and its conversations, newest first, for a dashboard panel's list
// (docs/dashboards.md, "Theme conversations"). `contacts` is the reader's right to the contact's
// identity: without it the rows carry no contact at all, so what is withheld never leaves the server.
// An absorbed theme answers as its survivor, as getTheme does.
export async function themeConversationsOn(
  db: ScopedDb,
  tenantId: bigint,
  monitorId: bigint,
  themeId: bigint,
  opts: {
    contacts: boolean;
    reference?: ThemeReferenceFilter;
    // `all` when not given, the list as it was before periods.
    period?: ThemePeriod;
    // One flag episode of the theme: the list reads its span instead of a period.
    episode?: bigint;
    now?: Date;
  },
): Promise<ThemeConversationList> {
  const cfg = await monitorConfigOn(db, tenantId, monitorId);
  const now = opts.now ?? new Date();
  const found = await db.occurrenceTheme.findFirst({
    where: { id: themeId, monitorId },
  });
  if (!found)
    throw new AppError(
      "theme not found",
      404,
      "errors.occurrenceThemeNotFound",
    );
  const t =
    found.mergedIntoId === null
      ? found
      : ((await db.occurrenceTheme.findFirst({
          where: { id: found.mergedIntoId, monitorId },
        })) ?? found);
  // The episode asked for, of this theme or of one it absorbed (a merge keeps the absorbed theme's
  // history under its own id); any other answers as no episode.
  const ep =
    opts.episode === undefined
      ? null
      : await db.occurrenceFlagEpisode.findFirst({
          where: {
            id: opts.episode,
            monitorId,
            themeId: { in: [found.id, t.id] },
          },
        });
  if (opts.episode !== undefined && !ep)
    throw new AppError(
      "episode not found",
      404,
      "errors.occurrenceEpisodeNotFound",
    );
  const period: ThemeSpan = ep ? "episode" : (opts.period ?? "all");
  const inboxIds = cfg.inboxIds.map(String);
  const field = cfg.referenceField;
  const referenceField = field
    ? {
        key: field,
        name: cfg.fields.find((f) => f.key === field)?.name ?? field,
      }
    : null;
  // Each member's canonical reference by its survivor's name, null without one. A monitor with no
  // reference field reads every conversation as null, and has no filter to apply.
  const named = field
    ? Prisma.sql`COALESCE(cs.name, c.name)`
    : Prisma.sql`NULL::text`;
  const joins = field
    ? Prisma.sql`
        LEFT JOIN conversation_readings r ON r.monitor_id = ${monitorId}
          AND r.conversation_id = m.conversation_id AND r.field = ${field}
        LEFT JOIN occurrence_canonicals c ON c.id = r.canonical_id
        LEFT JOIN occurrence_canonicals cs ON cs.id = c.merged_into_id`
    : Prisma.empty;
  const from = Prisma.sql`
    FROM occurrence_theme_members m
    JOIN conversations cv ON cv.id = m.conversation_id
                         AND cv.inbox_id = ANY(${inboxIds}::bigint[])
    ${joins}`;
  // The time a member counts at, and where each span starts; a span ends at `now`, and a member read
  // after it (a round that committed meanwhile) waits for the next read, as the flags step does.
  const at = Prisma.sql`COALESCE(m.inbound_at, m.read_at)`;
  const startOf: Record<ThemePeriod, Date | null> = {
    window: new Date(now.getTime() - cfg.windowMinutes * 60_000),
    day: new Date(now.getTime() - 86_400_000),
    all: null,
  };

  const themeWhere = Prisma.sql`WHERE m.monitor_id = ${monitorId} AND m.theme_id = ${t.id}`;
  const asked: ThemeReferenceFilter = field
    ? (opts.reference ?? { kind: "all" })
    : { kind: "all" };
  // A merge moves the readings to the survivor and leaves the absorbed name where it was quoted (a
  // theme's flag reference, a filter kept on screen), so a name is read as its survivor's.
  const filter: ThemeReferenceFilter =
    asked.kind === "value"
      ? {
          kind: "value",
          name: await survivorName(db, monitorId, field ?? "", asked.name),
        }
      : asked;
  const keep =
    filter.kind === "value"
      ? Prisma.sql`AND mem.name = ${filter.name}`
      : filter.kind === "none"
        ? Prisma.sql`AND mem.name IS NULL`
        : Prisma.empty;
  const inSpan = (p: Exclude<ThemePeriod, "all">) =>
    Prisma.sql`${at} >= ${startOf[p]} AND m.read_at <= ${now}`;
  // The episode's span, as flagEpisodesOn counts its row: from one window before the flag started to its
  // end, or to now while it is open; false for every member when no episode is read.
  const inEpisode = ep
    ? Prisma.sql`${at} >= ${new Date(ep.startedAt.getTime() - cfg.windowMinutes * 60_000)} AND ${at} <= ${ep.endedAt ?? now} AND m.read_at <= ${now}`
    : Prisma.sql`false`;
  const inPeriodKey = {
    window: "in_window",
    day: "in_day",
    all: "in_all",
    episode: "in_episode",
  } as const satisfies Record<ThemeSpan, string>;
  const ofPeriod =
    period === "all"
      ? Prisma.empty
      : Prisma.sql`AND mem.${Prisma.raw(inPeriodKey[period])}`;
  const contactCols = opts.contacts
    ? Prisma.sql`, ct.id AS contact_id, ct.name AS contact_name, ct.phone AS contact_phone, ct.email AS contact_email`
    : Prisma.empty;
  const contactJoin = opts.contacts
    ? Prisma.sql`LEFT JOIN contacts ct ON ct.id = mem.contact_ref`
    : Prisma.empty;
  // One statement for every count the dialog shows (the tabs, the facet, the matching count) and the
  // rows under them, so they are one snapshot of the theme: a round committing between two reads
  // (assignment deletes and recreates a member, with a read time already in the window) would make
  // a tab say 5 while its facet sums to 6 or its list shows 4. The counts ride as JSON in the first
  // row only (the facet can hold thousands of references); with no row in the period, the one row
  // left carries only them. One statement also keeps the read
  // inside the request's metrics deadline (each statement is bounded).
  const read = await db.$queryRaw<
    {
      groups:
        | {
            name: string | null;
            in_window: number;
            in_day: number;
            in_all: number;
            in_episode: number;
          }[]
        | null;
      conversation_id: bigint | null;
      sentence: string;
      read_at: Date;
      name: string | null;
      raw: string | null;
      chatwoot_conversation_id: number;
      status: string;
      assignee_name: string | null;
      account_id: number;
      base_url: string;
      public_url: string | null;
      inbox_id: bigint | null;
      inbox_name: string | null;
      channel_type: string | null;
      contact_id?: bigint | null;
      contact_name?: string | null;
      contact_phone?: string | null;
      contact_email?: string | null;
    }[]
  >`
    WITH mem AS (
      SELECT m.id, m.conversation_id, m.sentence, m.read_at, ${named} AS name,
        ${field ? Prisma.sql`NULLIF(r.value, '')` : Prisma.sql`NULL::text`} AS raw,
        cv.chatwoot_conversation_id, cv.status, cv.assignee_name,
        cv.chatwoot_instance_id, cv.inbox_id AS inbox_ref, cv.contact_id AS contact_ref,
        (${inSpan("window")}) AS in_window, (${inSpan("day")}) AS in_day,
        (${inEpisode}) AS in_episode
      ${from} ${themeWhere}
    ),
    grouped AS (
      SELECT name,
        count(*) FILTER (WHERE in_window)::int AS in_window,
        count(*) FILTER (WHERE in_day)::int AS in_day,
        count(*)::int AS in_all,
        count(*) FILTER (WHERE in_episode)::int AS in_episode
      FROM mem GROUP BY 1
    )
    SELECT CASE WHEN p.rn IS NULL OR p.rn = 1 THEN g.groups END AS groups, p.*
    FROM (
      SELECT COALESCE(json_agg(json_build_object(
          'name', name, 'in_window', in_window, 'in_day', in_day, 'in_all', in_all,
          'in_episode', in_episode)
        ORDER BY ${Prisma.raw(inPeriodKey[period])} DESC, name ASC NULLS LAST), '[]'::json) AS groups
      FROM grouped
    ) g
    LEFT JOIN LATERAL (
      SELECT row_number() OVER (ORDER BY mem.read_at DESC, mem.id DESC) AS rn,
        mem.id AS member_id, mem.conversation_id, mem.sentence, mem.read_at, mem.name, mem.raw,
        mem.chatwoot_conversation_id, mem.status, mem.assignee_name,
        ci.account_id, cd.base_url, cd.public_url, ib.id AS inbox_id, ib.name AS inbox_name,
        ib.channel_type ${contactCols}
      FROM mem
      JOIN chatwoot_instances ci ON ci.id = mem.chatwoot_instance_id
      JOIN chatwoot_deployments cd ON cd.id = ci.deployment_id
      LEFT JOIN inboxes ib ON ib.id = mem.inbox_ref
      ${contactJoin}
      WHERE true ${ofPeriod} ${keep}
      ORDER BY mem.read_at DESC, mem.id DESC
      LIMIT ${THEME_LIST_MAX}
    ) p ON true
    ORDER BY p.rn ASC NULLS FIRST`;
  const grouped = read[0]?.groups ?? [];
  const sum = (k: (typeof inPeriodKey)[ThemeSpan]) =>
    grouped.reduce((n, g) => n + g[k], 0);
  const periods: Record<ThemePeriod, number> & { episode?: number } = {
    window: sum("in_window"),
    day: sum("in_day"),
    all: sum("in_all"),
    ...(ep ? { episode: sum("in_episode") } : {}),
  };
  const references = field
    ? grouped
        .map((g) => ({ value: g.name, conversations: g[inPeriodKey[period]] }))
        .filter((c) => c.conversations > 0)
    : [];
  const total = periods.all;
  const matching =
    filter.kind === "all"
      ? (periods[period] ?? 0)
      : filter.kind === "none"
        ? (references.find((r) => r.value === null)?.conversations ?? 0)
        : (references.find((r) => r.value === filter.name)?.conversations ?? 0);
  const picked = read.filter(
    (p): p is (typeof read)[number] & { conversation_id: bigint } =>
      p.conversation_id !== null,
  );
  const flagReference =
    t.flagReferenceId === null
      ? null
      : await survivorOf(db, { id: t.flagReferenceId });
  return {
    themeId: String(t.id),
    title: t.title,
    referenceField,
    reference: flagReference,
    total,
    matching,
    period,
    windowMinutes: cfg.windowMinutes,
    at: now.toISOString(),
    periods,
    ...(ep
      ? {
          episode: {
            id: String(ep.id),
            startedAt: ep.startedAt.toISOString(),
            endedAt: ep.endedAt?.toISOString() ?? null,
          },
        }
      : {}),
    references,
    filter,
    contactData: opts.contacts,
    conversations: picked.map((p) => ({
      conversationId: String(p.conversation_id),
      chatwootConversationId: p.chatwoot_conversation_id,
      url: conversationUrl({
        chatwootConversationId: p.chatwoot_conversation_id,
        instance: {
          accountId: p.account_id,
          deployment: { baseUrl: p.base_url, publicUrl: p.public_url },
        },
      }),
      sentence: p.sentence,
      readAt: p.read_at.toISOString(),
      reference: p.name,
      referenceRaw: p.raw,
      status: p.status,
      assignee: p.assignee_name,
      inbox:
        p.inbox_id === null
          ? null
          : {
              id: String(p.inbox_id),
              name: p.inbox_name ?? "",
              channelType: p.channel_type,
            },
      ...(opts.contacts
        ? {
            contact:
              p.contact_id === null || p.contact_id === undefined
                ? null
                : {
                    name: p.contact_name ?? null,
                    phone: p.contact_phone ?? null,
                    email: p.contact_email ?? null,
                  },
          }
        : {}),
    })),
  };
}

// The canonical name a filter means: its survivor's when a merge absorbed it, as the readings count.
async function survivorName(
  db: ScopedDb,
  monitorId: bigint,
  field: string,
  name: string,
): Promise<string> {
  // The dictionary is the reference field's: another field's canonical of the same name is not it.
  return (await survivorOf(db, { monitorId, field, name })) ?? name;
}

// A canonical's name, or its survivor's when it was absorbed (one level, as the merge leaves it).
async function survivorOf(
  db: ScopedDb,
  where: { id: bigint } | { monitorId: bigint; field: string; name: string },
): Promise<string | null> {
  const row = await db.occurrenceCanonical.findFirst({
    where,
    select: { name: true, mergedIntoId: true },
  });
  if (!row) return null;
  if (row.mergedIntoId === null) return row.name;
  const survivor = await db.occurrenceCanonical.findFirst({
    where: { id: row.mergedIntoId },
    select: { name: true },
  });
  return survivor?.name ?? row.name;
}
