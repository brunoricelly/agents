// The occurrence themes of one row of a conversations panel grouped by an attribute (docs/dashboards.md,
// "Themes of a row"): the row's conversations in the panel's period, and the themes each monitor placed
// them in. Linked through the conversations, never by name: the row's value and a monitor's reference
// come from different readings and need not agree. Pro with the rest of the dashboards.

import { Prisma } from "@/../generated/prisma/client";
import { parseDbId } from "@/lib/db-id";
import { AppError } from "@/lib/errors";
import type { ScopedDb } from "@/lib/tenancy";
import { criticalBasis, criticalNow } from "@/modules/occurrences/critical";
import { type Monitor, monitorsOn } from "@/modules/occurrences/monitors";
import {
  conversationGroupSql,
  conversationWhere,
  type PanelWindow,
} from "./query";
import type { ConversationsQuery, PanelQuery } from "./query-schema";

// Themes one monitor's section lists at most, the most conversations of the row first.
export const ROW_THEMES_MAX = 50;

export interface RowTheme {
  id: string;
  title: string;
  // How many of the row's conversations the theme holds.
  conversations: number;
  // Why the theme is flagged now (`new`, `above_usual`), empty when it is not.
  flags: string[];
  // Judged critical by the monitor's critical list and business context as they are now.
  critical: boolean;
}

export interface RowThemesMonitor {
  id: string;
  name: string;
  // The monitor's reference field with the name the monitor gives it; null when it has none.
  referenceField: { key: string; name: string } | null;
  // The row's conversations in the inboxes the monitor lists now, and how many of them are in a theme.
  conversations: number;
  themed: number;
  themes: RowTheme[];
}

export interface RowThemes {
  value: string;
  monitors: RowThemesMonitor[];
}

// A conversations panel grouped by an attribute: the only panel whose rows open their themes.
export function rowThemesQuery(
  query: PanelQuery | null,
): (ConversationsQuery & { groupBy: { kind: "attribute" } }) | null {
  return query?.source === "conversations" && query.groupBy.kind === "attribute"
    ? (query as ConversationsQuery & { groupBy: { kind: "attribute" } })
    : null;
}

// The inboxes of the panel a monitor reads now: all of the monitor's when the panel names none.
// Compared as ids, not spellings: a panel may store "0001" for the inbox a monitor lists as "1".
function sharedInboxes(q: ConversationsQuery, m: Monitor): string[] {
  const idOf = (raw: string) => String(parseDbId(raw) ?? raw);
  const panel = new Set((q.filters?.inboxIds ?? []).map(idOf));
  const mine = m.config.inboxIds.map((id) => idOf(String(id)));
  return panel.size === 0 ? mine : mine.filter((id) => panel.has(id));
}

// The account's monitors that read at least one of the panel's inboxes, first first. None means the
// rows do not open themes.
export async function rowMonitorsOn(
  db: ScopedDb,
  q: ConversationsQuery,
): Promise<{ monitor: Monitor; inboxIds: string[] }[]> {
  const tenant = await db.tenant.findFirst({ select: { id: true } });
  if (!tenant) return [];
  return (await monitorsOn(db, tenant.id))
    .map((monitor) => ({ monitor, inboxIds: sharedInboxes(q, monitor) }))
    .filter((m) => m.inboxIds.length > 0);
}

// One monitor's monitor of a row panel, for the theme conversations a row's dialog opens: a monitor
// that reads none of the panel's inboxes answers as no theme.
export async function rowMonitorOn(
  db: ScopedDb,
  q: ConversationsQuery,
  monitorId: string,
): Promise<Monitor> {
  const id = parseDbId(monitorId);
  const found = (await rowMonitorsOn(db, q)).find((m) => m.monitor.id === id);
  if (!found)
    throw new AppError(
      "theme not found",
      404,
      "errors.occurrenceThemeNotFound",
    );
  return found.monitor;
}

export async function rowThemesOn(
  db: ScopedDb,
  query: PanelQuery | null,
  w: PanelWindow,
  value: string,
): Promise<RowThemes> {
  const q = rowThemesQuery(query);
  if (!q)
    throw new AppError(
      "the panel's rows have no themes",
      422,
      "errors.dashboardRowThemesUnsupported",
    );
  const { from, key } = conversationGroupSql(q.groupBy);
  const monitors: RowThemesMonitor[] = [];
  for (const { monitor: m, inboxIds } of await rowMonitorsOn(db, q)) {
    // The row's conversations, once each, as the panel counts them, in the inboxes the monitor reads.
    const row = Prisma.sql`
      SELECT DISTINCT c.id FROM ${from}
       WHERE ${conversationWhere(q, w.since, w.until)}
         AND ${key} = ${value}
         AND c.inbox_id = ANY(${inboxIds}::bigint[])`;
    // One statement, so the themes and the counts read the same memberships while a round commits. A
    // merge moves the members to the survivor; one left behind still reads as its survivor's.
    const [read] = await db.$queryRaw<
      {
        total: number;
        themed: number;
        themes: {
          id: string;
          title: string;
          flags: string[];
          critical: boolean | null;
          critical_basis: string | null;
          n: number;
        }[];
      }[]
    >(Prisma.sql`
      WITH row_c AS (${row}),
      mem AS (
        SELECT m.conversation_id, COALESCE(t0.merged_into_id, t0.id) AS theme_id
          FROM row_c
          JOIN occurrence_theme_members m ON m.conversation_id = row_c.id AND m.monitor_id = ${m.id}
          JOIN occurrence_themes t0 ON t0.id = m.theme_id),
      top AS (
        SELECT th.id, th.title, th.flags, th.critical, th.critical_basis,
               COUNT(DISTINCT mem.conversation_id)::int AS n
          FROM mem JOIN occurrence_themes th ON th.id = mem.theme_id
         GROUP BY th.id
         ORDER BY n DESC, th.title ASC, th.id ASC
         LIMIT ${ROW_THEMES_MAX})
      SELECT (SELECT COUNT(*) FROM row_c)::int AS total,
             (SELECT COUNT(DISTINCT conversation_id) FROM mem)::int AS themed,
             COALESCE((SELECT json_agg(json_build_object(
                 'id', top.id::text, 'title', top.title, 'flags', top.flags,
                 'critical', top.critical, 'critical_basis', top.critical_basis, 'n', top.n)
                 ORDER BY top.n DESC, top.title ASC, top.id ASC) FROM top), '[]'::json) AS themes`);
    const basis = criticalBasis(m.config);
    const field = m.config.referenceField;
    monitors.push({
      id: String(m.id),
      name: m.name,
      referenceField: field
        ? {
            key: field,
            name: m.config.fields.find((f) => f.key === field)?.name ?? field,
          }
        : null,
      conversations: read?.total ?? 0,
      themed: read?.themed ?? 0,
      themes: (read?.themes ?? []).map((t) => ({
        id: t.id,
        title: t.title,
        conversations: t.n,
        flags: t.flags,
        critical: criticalNow(
          { critical: t.critical, criticalBasis: t.critical_basis },
          basis,
        ),
      })),
    });
  }
  return { value, monitors };
}
