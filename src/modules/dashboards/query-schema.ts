import { z } from "zod";
import { parseDbId } from "@/lib/db-id";
import { intRange, numberRange } from "@/lib/number-range";

// The declarative query a panel stores (docs/dashboards.md). No SQL travels: each source names what
// it counts and how it groups, and src/modules/dashboards/query.ts turns that into the one read it
// stands for. Parsed on every write AND every read, so a row written by an older build that no longer
// parses is answered as a broken panel rather than run.

export const DASHBOARD_RANGES = [
  "24h",
  "today",
  "yesterday",
  "7d",
  "30d",
] as const;
export type DashboardRange = (typeof DASHBOARD_RANGES)[number];

// Every minute (the default) or every 5 minutes. No off: every period is relative, so a figure that
// stops moving is stale.
export const DASHBOARD_REFRESH_SECONDS = [60, 300] as const;
// Seconds a TV rotation stays on each dashboard.
export const TV_SECONDS_RANGE = intRange(10, 600);
// How many dashboards a TV rotation may hold.
export const MAX_TV_ROTATION = 20;

export const PANEL_WIDTHS = ["third", "half", "two_thirds", "full"] as const;
export type PanelWidth = (typeof PANEL_WIDTHS)[number];

export const PANEL_VISUALIZATIONS = [
  "number",
  "timeseries",
  "bars",
  "table",
] as const;
export type PanelVisualization = (typeof PANEL_VISUALIZATIONS)[number];

export const TIME_BUCKETS = ["hour", "day"] as const;
export type TimeBucket = (typeof TIME_BUCKETS)[number];

// The most rows a grouped panel lists; the rest is summed into one "other" figure.
export const MAX_GROUP_ROWS = 50;
export const GROUP_ROWS_RANGE = intRange(1, MAX_GROUP_ROWS);
// How many times its usual daily volume a group has to reach to be highlighted.
export const COMPARE_THRESHOLD_RANGE = numberRange(1, 100);
export const DEFAULT_GROUP_ROWS = 10;

// The bounded parse, not a digits regex: 9999999999999999999 has 19 digits and no bigint holds it, so
// a panel saved with it would fail every read with a database error.
const dbId = z
  .string()
  .refine((v) => parseDbId(v) !== null, { message: "not a database id" });
const attributeKey = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9_.-]+$/);

const noGroup = z.object({ kind: z.literal("none") }).strict();
const timeGroup = z
  .object({ kind: z.literal("time"), bucket: z.enum(TIME_BUCKETS) })
  .strict();

export const conversationGroupSchema = z.discriminatedUnion("kind", [
  noGroup,
  timeGroup,
  z
    .object({
      kind: z.literal("attribute"),
      key: attributeKey,
      // The attribute holds several values separated by commas ("55340,55945"): each value is a
      // group, and a conversation counts once in each of its values.
      multiple: z.boolean().optional(),
      // Another attribute that names each row: its most common value among the row's conversations
      // (the event's name over an attribute that holds its id).
      labelKey: attributeKey.optional(),
    })
    .strict(),
  z.object({ kind: z.literal("label") }).strict(),
  z.object({ kind: z.literal("inbox") }).strict(),
  z.object({ kind: z.literal("status") }).strict(),
  z.object({ kind: z.literal("outcome") }).strict(),
]);
export type ConversationGroup = z.infer<typeof conversationGroupSchema>;

export const usageGroupSchema = z.discriminatedUnion("kind", [
  noGroup,
  timeGroup,
  z.object({ kind: z.literal("model") }).strict(),
  z.object({ kind: z.literal("agent") }).strict(),
  z.object({ kind: z.literal("inbox") }).strict(),
]);
export type UsageGroup = z.infer<typeof usageGroupSchema>;

export const conversationFiltersSchema = z
  .object({
    inboxIds: z.array(dbId).max(50).optional(),
    label: z.string().min(1).max(255).optional(),
    attribute: z
      .object({ key: attributeKey, value: z.string().min(1).max(500) })
      .strict()
      .optional(),
  })
  .strict();

// Which conversations a panel counts: the ones created in the period, or the ones not resolved right
// now (open, pending or snoozed), whatever the period.
export const CONVERSATION_SCOPES = ["created", "unresolved"] as const;
export type ConversationScope = (typeof CONVERSATION_SCOPES)[number];

// A row's address, with `{value}` standing for the group's value, encoded: the event's page from the
// attribute that holds its id. Only http(s), so a panel cannot carry a `javascript:` link.
export const ROW_LINK_PLACEHOLDER = "{value}";
const rowLink = z
  .string()
  .max(500)
  .regex(/^https?:\/\/[^\s]+$/)
  .refine((v) => v.includes(ROW_LINK_PLACEHOLDER), {
    message: `must contain ${ROW_LINK_PLACEHOLDER}`,
  })
  .refine((v) => URL.canParse(rowHref(v, "x")), { message: "not a URL" });

export function rowHref(template: string, value: string): string {
  return template.replaceAll(ROW_LINK_PLACEHOLDER, encodeURIComponent(value));
}

export const conversationsQuerySchema = z
  .object({
    source: z.literal("conversations"),
    scope: z.enum(CONVERSATION_SCOPES).optional(),
    groupBy: conversationGroupSchema,
    filters: conversationFiltersSchema.optional(),
    // "Compare with usual volume": each group also carries its daily average over the 7 days before
    // the period, and a group whose ratio is at or above `threshold` is flagged.
    compare: z
      .object({
        threshold: z
          .number()
          .min(COMPARE_THRESHOLD_RANGE.min)
          .max(COMPARE_THRESHOLD_RANGE.max),
      })
      .strict()
      .optional(),
    limit: z.number().int().min(1).max(MAX_GROUP_ROWS).optional(),
    link: rowLink.optional(),
  })
  .strict();

// `cost_per_conversation` is the operator dashboard's figure: the priced cost over the conversations
// with a model call, so a window, bucket or group with no such conversation has no figure.
export const USAGE_MEASURES = [
  "cost",
  "cost_per_conversation",
  "calls",
  "tokens",
] as const;

// The measures whose figures are money and carry how many calls have a price.
export function pricedMeasure(measure: UsageQuery["measure"]): boolean {
  return measure === "cost" || measure === "cost_per_conversation";
}

export const usageQuerySchema = z
  .object({
    source: z.literal("usage"),
    measure: z.enum(USAGE_MEASURES),
    groupBy: usageGroupSchema,
    limit: z.number().int().min(1).max(MAX_GROUP_ROWS).optional(),
  })
  .strict();

// A path into a source's JSON: keys by dot, array items by index (`data.items[1].total` or
// `data.items.1.total`). Inside an array's items it is relative to each item.
export const JSON_PATH_RE =
  /^[A-Za-z0-9_$-]+(\[\d+\])*(\.[A-Za-z0-9_$-]+(\[\d+\])*)*$/;
const jsonPath = z.string().trim().max(200).regex(JSON_PATH_RE);

// How a source's JSON becomes a panel's figures: one value (and the previous period's), an array of
// instants and values, or an array of named rows. Each fits the visualizations its shape draws.
export const httpMapSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("value"),
      value: jsonPath,
      previous: jsonPath.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("series"),
      items: jsonPath,
      time: jsonPath,
      value: jsonPath,
    })
    .strict(),
  z
    .object({
      kind: z.literal("rows"),
      items: jsonPath,
      name: jsonPath,
      value: jsonPath,
      key: jsonPath.optional(),
      link: jsonPath.optional(),
    })
    .strict(),
]);
export type HttpMap = z.infer<typeof httpMapSchema>;

export const httpQuerySchema = z
  .object({
    source: z.literal("http"),
    // A plain id here, so the schema stays representable as JSON Schema: the panel writes store it in
    // its canonical form (service.ts, `canonicalQuery`).
    sourceId: dbId,
    map: httpMapSchema,
    limit: z.number().int().min(1).max(MAX_GROUP_ROWS).optional(),
  })
  .strict();

// An occurrence monitor (docs/occurrences.md): its open themes as they are now, the period's
// conversations by canonical reference, with the no-reference bucket as a row of its own, or the
// themes flagged during the period (its flag episodes).
export const OCCURRENCE_VIEWS = ["themes", "references", "flagged"] as const;
export type OccurrenceView = (typeof OCCURRENCE_VIEWS)[number];

export const occurrencesQuerySchema = z
  .object({
    source: z.literal("occurrences"),
    // Which of the account's monitors; absent is its first (a panel saved before there were several).
    monitorId: z
      .string()
      .regex(/^[1-9][0-9]{0,18}$/)
      .optional(),
    view: z.enum(OCCURRENCE_VIEWS),
    // Themes only: just the flagged ones, the "occurrences now" panel.
    flaggedOnly: z.boolean().optional(),
    limit: z.number().int().min(1).max(MAX_GROUP_ROWS).optional(),
  })
  .strict();

export const panelQuerySchema = z.discriminatedUnion("source", [
  conversationsQuerySchema,
  usageQuerySchema,
  httpQuerySchema,
  occurrencesQuerySchema,
]);
export type PanelQuery = z.infer<typeof panelQuerySchema>;
export type ConversationsQuery = z.infer<typeof conversationsQuerySchema>;
export type UsageQuery = z.infer<typeof usageQuerySchema>;
export type HttpQuery = z.infer<typeof httpQuerySchema>;
export type OccurrencesQuery = z.infer<typeof occurrencesQuerySchema>;

// Options of a conversations query that cannot go together, whatever draws it: a comparison needs
// categories; what is not resolved now has no time to spread over nor a usual volume to compare with;
// a row's link stands on its value, an attribute's or a label's, not an inbox id or a status; only
// themes can be flagged. Checked on every run as well as on every save, so a preview refuses what a
// panel could not store.
export function queryOptionsConflict(query: PanelQuery): boolean {
  if (query.source === "occurrences")
    return query.view !== "themes" && query.flaggedOnly !== undefined;
  if (query.source !== "conversations") return false;
  const kind = query.groupBy.kind;
  const categorical = kind !== "none" && kind !== "time";
  if (query.compare && !categorical) return true;
  if (query.scope === "unresolved" && (kind === "time" || query.compare)) {
    return true;
  }
  return !!query.link && kind !== "attribute" && kind !== "label";
}

// Which groupings a visualization can draw. A number is one value; a time series needs time; bars
// and the "compare" option need categories; a table draws either. A query whose options conflict fits
// none, so the API and the editor refuse the same queries.
export function queryFitsVisualization(
  query: PanelQuery,
  visualization: PanelVisualization,
): boolean {
  if (query.source === "occurrences") {
    // A theme row has more to say than a bar can carry; references are categories.
    if (queryOptionsConflict(query)) return false;
    return query.view === "references"
      ? visualization === "bars" || visualization === "table"
      : visualization === "table";
  }
  if (query.source === "http") {
    switch (query.map.kind) {
      case "value":
        return visualization === "number";
      case "series":
        return visualization === "timeseries" || visualization === "table";
      case "rows":
        return visualization === "bars" || visualization === "table";
    }
  }
  const kind = query.groupBy.kind;
  const categorical = kind !== "none" && kind !== "time";
  if (queryOptionsConflict(query)) return false;
  switch (visualization) {
    case "number":
      return kind === "none";
    case "timeseries":
      return kind === "time";
    case "bars":
      return categorical;
    case "table":
      return kind !== "none";
  }
}
