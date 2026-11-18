import { Elysia, t } from "elysia";
import { doc, errors } from "@/api/lib/openapi";
import { tenancyPlugin } from "@/api/middlewares/tenancy";
import { requireDbId } from "@/lib/db-id";
import { ForbiddenError, TenantTargetRequiredError } from "@/lib/errors";
import { instanceIdentity } from "@/lib/instance";
import { parseInput } from "@/lib/parse-input";
import type { TenantContext } from "@/lib/tenancy";
import {
  createDataSource,
  type DataSourceCreate,
  type DataSourceUpdate,
  deleteDataSource,
  getDataSource,
  listDataSources,
  MAX_CACHE_SECONDS,
  testDataSource,
  updateDataSource,
} from "@/modules/dashboards/data-sources";
import {
  createEmbedLink,
  MAX_EMBED_LABEL,
  MAX_EMBED_ORIGINS,
  revokeEmbedLink,
  rotateEmbedLink,
  updateEmbedLink,
} from "@/modules/dashboards/embed-links";
import { runPanelQuery } from "@/modules/dashboards/query";
import {
  DASHBOARD_RANGES,
  DASHBOARD_REFRESH_SECONDS,
  PANEL_VISUALIZATIONS,
  PANEL_WIDTHS,
  panelQuerySchema,
  TV_SECONDS_RANGE,
} from "@/modules/dashboards/query-schema";
import {
  createDashboard,
  createPanel,
  type DashboardCreate,
  type DashboardUpdate,
  deleteDashboard,
  deletePanel,
  getDashboard,
  listDashboards,
  type PanelCreate,
  type PanelUpdate,
  readPanelData,
  readPanelRowThemes,
  readPanelThemeConversations,
  reorderPanels,
  themeListAskOf,
  updateDashboard,
  updatePanel,
} from "@/modules/dashboards/service";
import { CACHE_SECONDS_RANGE } from "@/modules/dashboards/source-ranges";
import {
  getDashboardViewers,
  MAX_VIEWER_ENTRIES,
  revokeDashboardViewer,
  setDashboardViewerList,
} from "@/modules/dashboards/viewers";
import { panelWindowOf } from "@/modules/dashboards/window";

// The error catalog this controller's routes answer with (`bun i18n:extract` reads these lines).
// translate('errors.dashboardNotFound', 'Dashboard not found.')
// translate('errors.dashboardPanelNotFound', 'Panel not found.')
// translate('errors.dashboardSlugTaken', 'Another dashboard of this account already uses the address {{slug}}.')
// translate('errors.dashboardLimit', 'An account holds at most {{max}} dashboards.')
// translate('errors.dashboardPanelLimit', 'A dashboard holds at most {{max}} panels.')
// translate('errors.dashboardPanelMismatch', 'A {{visualization}} panel cannot draw this grouping. Pick another visualization or grouping.')
// translate('errors.dashboardQueryOptions', 'These options cannot go together: a comparison needs a grouping by category, what is not resolved now takes neither a time grouping nor a comparison, and a row link needs a grouping by attribute or label.')
// translate('errors.dashboardPanelOrder', 'The new order must list every panel of the dashboard exactly once.')
// translate('errors.dashboardWindowInvalid', 'The period must end after it starts and span at most {{days}} days.')
// translate('errors.dashboardViewerEmailInvalid', '"{{entry}}" is not an e-mail address.')
// translate('errors.dashboardViewerDomainInvalid', '"{{entry}}" is not a domain. Write it like example.com.')
// translate('errors.dashboardViewerNotFound', 'This person never opened this dashboard.')
// translate('errors.dashboardEmbedOriginInvalid', '"{{entry}}" is not an origin. Write it like https://atendimento.example.com: https, no path, no wildcard.')
// translate('errors.dashboardEmbedLinkNotFound', 'Embed link not found.')
// translate('errors.dashboardEmbedLinkLimit', 'A dashboard holds at most {{max}} embed links.')
// translate('errors.dashboardSourceNotFound', 'Data source not found.')
// translate('errors.dashboardSourceNameTaken', 'Another data source of this account is already named {{name}}.')
// translate('errors.dashboardSourceLimit', 'An account holds at most {{max}} data sources.')
// translate('errors.dashboardSourceInUse', 'This data source is used by {{count}} panel(s): {{panels}}. Remove or change them first.')
// translate('errors.dashboardSourceMissing', 'The data source this panel reads does not exist.')
// translate('errors.dashboardMonitorMissing', 'The occurrence monitor this panel reads does not exist.')
// translate('errors.dashboardSourceCredential', 'The data source did not answer: its credential is missing from the vault.')
// translate('errors.dashboardSourceTimeout', 'The data source did not answer in time.')
// translate('errors.dashboardSourceUnreachable', 'The data source could not be reached.')
// translate('errors.dashboardSourceRedirects', 'The data source redirected too many times.')
// translate('errors.dashboardSourceTooLarge', 'The data source answered more than {{max}} bytes.')
// translate('errors.dashboardSourceStatus', 'The data source answered with status {{status}}.')
// translate('errors.dashboardSourceNotJson', 'The data source did not answer JSON.')
// translate('errors.dashboardPanelNotOccurrences', 'This panel does not read an occurrence monitor.')
// translate('errors.dashboardRowThemesUnsupported', 'Only the rows of a panel of conversations grouped by an attribute open occurrence themes.')
// translate('errors.dashboardThemeFilterConflict', 'Filter by one reference or by no reference, not both.')
// translate('errors.dashboardThemeSpanConflict', 'List one period or one flag episode, not both.')
// translate('errors.occurrenceEpisodeNotFound', 'Flag episode not found.')
// translate('errors.dashboardTvRotation', 'The TV rotation names a dashboard this account does not have.')

// Account-built dashboards (docs/dashboards.md). Pro: this controller leaves the Free tree. Every
// route is TENANT_ADMIN, the same people who open the operator dashboard in the console.

function ctxOrThrow(ctx: TenantContext | null): TenantContext {
  if (!ctx) throw new ForbiddenError();
  if (ctx.tenantId === null) throw new TenantTargetRequiredError();
  return ctx;
}

const idParam = t.String({ description: "Dashboard id (BigInt as a string)." });
const panelIdParam = t.String({
  description: "Panel id (BigInt as a string).",
});

const INSTANT =
  "ISO instant (2026-01-01T00:00:00Z). A value that is not one is refused with a 400 naming the parameter.";

const ROLLING_QUERY = t.Union([t.Literal("true"), t.Literal("false")], {
  description:
    "true for a window that keeps its length (the last 24 hours): a number compares with the same length right before. Absent, a period that starts at a local midnight compares with the same hours N local days before.",
});

const windowQuery = t.Object({
  since: t.String({
    description: `Start of the period, inclusive. ${INSTANT}`,
  }),
  until: t.String({ description: `End of the period, exclusive. ${INSTANT}` }),
  tz: t.Optional(
    t.String({
      description:
        "IANA zone hour and day buckets are cut in (America/Sao_Paulo). Absent means UTC.",
    }),
  ),
  rolling: t.Optional(ROLLING_QUERY),
});

const RANGE_DOC = `One of ${DASHBOARD_RANGES.join(", ")}.`;

const dashboardWriteBody = t.Object({
  name: t.Optional(
    t.String({ description: "Name shown in the list and the header." }),
  ),
  slug: t.Optional(
    t.String({
      description:
        "The readable part of the dashboard's route: lowercase letters, digits and hyphens, unique in the account. Derived from the name when omitted on create.",
    }),
  ),
  defaultRange: t.Optional(
    t.String({ description: `Period the view opens on. ${RANGE_DOC}` }),
  ),
  refreshSeconds: t.Optional(
    t.Integer({
      minimum: Math.min(...DASHBOARD_REFRESH_SECONDS),
      maximum: Math.max(...DASHBOARD_REFRESH_SECONDS),
      description: `Auto-refresh interval: ${DASHBOARD_REFRESH_SECONDS.join(" or ")} seconds; a new dashboard refreshes every ${DASHBOARD_REFRESH_SECONDS[0]}.`,
    }),
  ),
  tvRotation: t.Optional(
    t.Array(t.String(), {
      description:
        "TV mode: the dashboards a screen alternates, in order, by id (this one included when it should play). Empty: this dashboard alone.",
    }),
  ),
  tvSeconds: t.Optional(
    t.Integer({
      minimum: TV_SECONDS_RANGE.min,
      maximum: TV_SECONDS_RANGE.max,
      description:
        "TV mode: seconds each dashboard of the rotation stays, 10 to 600.",
    }),
  ),
});

const CREATE_REQUIRED = ["name"] as const;
// The TV options exist only on update: the create body has no rotation and no seconds.
const TV_FIELDS = ["tvRotation", "tvSeconds"] as const;
const dashboardCreateBody = t.Composite([
  t.Omit(dashboardWriteBody, [...CREATE_REQUIRED, ...TV_FIELDS]),
  t.Required(t.Pick(dashboardWriteBody, CREATE_REQUIRED)),
]);

const panelWriteBody = t.Object({
  title: t.Optional(t.String({ description: "Panel title." })),
  description: t.Optional(
    t.Union([t.String(), t.Null()], {
      description: "Optional line under the title.",
    }),
  ),
  width: t.Optional(
    t.String({ description: `Grid width: ${PANEL_WIDTHS.join(", ")}.` }),
  ),
  visualization: t.Optional(
    t.String({ description: `${PANEL_VISUALIZATIONS.join(", ")}.` }),
  ),
  query: t.Optional(
    t.Unknown({
      description:
        'The declarative query: `{source: "conversations", groupBy, filters?, compare?, limit?}`, `{source: "usage", measure, groupBy, limit?}`, `{source: "http", sourceId, map, limit?}` or `{source: "occurrences", monitorId?, view, flaggedOnly?, limit?}`. Shape in docs/dashboards.md.',
    }),
  ),
});

const PANEL_REQUIRED = ["title", "visualization", "query"] as const;

const sourceIdParam = t.String({
  description: "Data source id (BigInt as a string).",
});

const sourceWriteBody = t.Object({
  name: t.Optional(t.String({ description: "Name, unique in the account." })),
  url: t.Optional(
    t.String({
      description:
        "https URL. `{since}`, `{until}` (ISO instants) and `{tz}` (IANA zone) are replaced with the panel's window, URL-encoded.",
    }),
  ),
  method: t.Optional(t.String({ description: "GET or POST." })),
  headers: t.Optional(
    t.Array(
      t.Object({
        name: t.String({ description: "Header name." }),
        value: t.String({
          description:
            "Header value, shown to the account's admins. `{{secret}}` stands for the credential's value.",
        }),
      }),
    ),
  ),
  body: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "POST body, with the same placeholders as the URL, written as is.",
    }),
  ),
  credentialRef: t.Optional(
    t.Union([t.String(), t.Null()], {
      description:
        "Vault reference (`vault:<id>`) sent the way its type says, as an HTTP tool sends it. The secret is never returned.",
    }),
  ),
  cacheSeconds: t.Optional(
    t.Integer({
      minimum: CACHE_SECONDS_RANGE.min,
      maximum: CACHE_SECONDS_RANGE.max,
      description: `Seconds one answer serves every reader of the same window: 0 (off) to ${MAX_CACHE_SECONDS}.`,
    }),
  ),
});

const SOURCE_REQUIRED = ["name", "url"] as const;
const sourceCreateBody = t.Composite([
  t.Omit(sourceWriteBody, SOURCE_REQUIRED),
  t.Required(t.Pick(sourceWriteBody, SOURCE_REQUIRED)),
]);

// A source's test reads no previous period, so it takes no `rolling`.
const optionalWindowQuery = t.Partial(t.Omit(windowQuery, ["rolling"]));
const panelCreateBody = t.Composite([
  t.Omit(panelWriteBody, PANEL_REQUIRED),
  t.Required(t.Pick(panelWriteBody, PANEL_REQUIRED)),
]);

export const dashboardsController = new Elysia({
  prefix: "/v1/dashboards",
  tags: ["Dashboards"],
})
  .use(tenancyPlugin)
  .get(
    "/",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      dashboards: await listDashboards(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List dashboards",
        "Every dashboard of the account, by name.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .post(
    "/",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      dashboard: await createDashboard(
        ctxOrThrow(tenantContext),
        body as DashboardCreate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Create a dashboard", "Create an empty dashboard."),
      response: errors(400, 401, 403, 404, 409, 422),
      body: dashboardCreateBody,
    },
  )
  // Preview of a query that is not saved yet: the panel editor's live preview.
  .post(
    "/query",
    async ({ tenantContext, query, body }) => ({
      instance: instanceIdentity,
      result: await runPanelQuery(
        ctxOrThrow(tenantContext),
        parseInput(
          panelQuerySchema,
          (body as { query: unknown }).query,
          "query",
        ),
        panelWindowOf(query),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Run a panel query",
        "Run a query without saving it, over the period given. What the panel editor's preview draws.",
      ),
      response: errors(400, 401, 403, 404, 422, 503),
      query: windowQuery,
      body: t.Object({
        query: t.Unknown({ description: "The query to run." }),
      }),
    },
  )
  .get(
    "/sources",
    async ({ tenantContext }) => ({
      instance: instanceIdentity,
      sources: await listDataSources(ctxOrThrow(tenantContext)),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "List data sources",
        "The account's HTTP sources that panels read, by name. A credential is named by reference, never by value.",
      ),
      response: errors(401, 403, 404),
    },
  )
  .post(
    "/sources",
    async ({ tenantContext, body }) => ({
      instance: instanceIdentity,
      source: await createDataSource(
        ctxOrThrow(tenantContext),
        body as DataSourceCreate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Create a data source", "Register an HTTP source."),
      response: errors(400, 401, 403, 404, 409, 422),
      body: sourceCreateBody,
    },
  )
  .get(
    "/sources/:sourceId",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      source: await getDataSource(
        ctxOrThrow(tenantContext),
        requireDbId(params.sourceId, "sourceId"),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Get a data source", "One HTTP source."),
      response: errors(400, 401, 403, 404),
      params: t.Object({ sourceId: sourceIdParam }),
    },
  )
  .patch(
    "/sources/:sourceId",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      source: await updateDataSource(
        ctxOrThrow(tenantContext),
        requireDbId(params.sourceId, "sourceId"),
        body as DataSourceUpdate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update a data source",
        "Change any field; the panels that read it use the new definition on their next read.",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({ sourceId: sourceIdParam }),
      body: sourceWriteBody,
    },
  )
  .delete(
    "/sources/:sourceId",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await deleteDataSource(
        ctxOrThrow(tenantContext),
        requireDbId(params.sourceId, "sourceId"),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Delete a data source",
        "Refused with a 409 naming the panels while any panel reads it.",
      ),
      response: errors(400, 401, 403, 404, 409),
      params: t.Object({ sourceId: sourceIdParam }),
    },
  )
  .post(
    "/sources/:sourceId/test",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      test: await testDataSource(
        ctxOrThrow(tenantContext),
        requireDbId(params.sourceId, "sourceId"),
        query.since && query.until
          ? panelWindowOf(
              query as { since: string; until: string; tz?: string },
            )
          : null,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Test a data source",
        "Send its request now, over the period given (the last 7 days when absent), and return the status and the start of the body, trimmed. Never cached.",
      ),
      response: errors(400, 401, 403, 404, 502, 503),
      params: t.Object({ sourceId: sourceIdParam }),
      query: optionalWindowQuery,
    },
  )
  .get(
    "/slug/:slug",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      dashboard: await getDashboard(ctxOrThrow(tenantContext), params.slug),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Get a dashboard by its address",
        "One dashboard with its panels in order, by the slug of its address (`/dashboards/<slug>`).",
      ),
      response: errors(401, 403, 404),
      params: t.Object({
        slug: t.String({ description: "Dashboard slug." }),
      }),
    },
  )
  .get(
    "/:id",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      dashboard: await getDashboard(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Get a dashboard", "One dashboard with its panels in order."),
      response: errors(400, 401, 403, 404),
      params: t.Object({ id: idParam }),
    },
  )
  .patch(
    "/:id",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      dashboard: await updateDashboard(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as DashboardUpdate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update a dashboard",
        "Rename it, change its slug, default period or refresh interval.",
      ),
      response: errors(400, 401, 403, 404, 409, 422),
      params: t.Object({ id: idParam }),
      body: dashboardWriteBody,
    },
  )
  .delete(
    "/:id",
    async ({ tenantContext, params }) => {
      await deleteDashboard(ctxOrThrow(tenantContext), requireDbId(params.id));
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Delete a dashboard", "Delete a dashboard and its panels."),
      response: errors(400, 401, 403, 404),
      params: t.Object({ id: idParam }),
    },
  )
  .post(
    "/:id/panels",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      panel: await createPanel(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body as PanelCreate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Add a panel", "Add a panel at the end of the dashboard."),
      response: errors(400, 401, 403, 404, 422),
      params: t.Object({ id: idParam }),
      body: panelCreateBody,
    },
  )
  .put(
    "/:id/panels/order",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      panels: await reorderPanels(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body.order,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Reorder panels",
        "Set the order of the dashboard's panels. The list must name every panel exactly once.",
      ),
      response: errors(400, 401, 403, 404, 422),
      params: t.Object({ id: idParam }),
      body: t.Object({
        order: t.Array(t.String(), {
          description: "Panel ids, first to last.",
        }),
      }),
    },
  )
  .patch(
    "/:id/panels/:panelId",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      panel: await updatePanel(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.panelId),
        body as PanelUpdate,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Update a panel",
        "Change a panel's title, description, width, visualization or query.",
      ),
      response: errors(400, 401, 403, 404, 422),
      params: t.Object({ id: idParam, panelId: panelIdParam }),
      body: panelWriteBody,
    },
  )
  .delete(
    "/:id/panels/:panelId",
    async ({ tenantContext, params }) => {
      await deletePanel(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.panelId),
      );
      return { instance: instanceIdentity, success: true };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc("Remove a panel", "Remove a panel from the dashboard."),
      response: errors(400, 401, 403, 404),
      params: t.Object({ id: idParam, panelId: panelIdParam }),
    },
  )
  .get(
    "/:id/panels/:panelId/data",
    async ({ tenantContext, params, query }) => {
      return {
        instance: instanceIdentity,
        ...(await readPanelData(
          ctxOrThrow(tenantContext),
          requireDbId(params.id),
          requireDbId(params.panelId),
          panelWindowOf(query),
        )),
      };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Panel data",
        "Run a saved panel's query over the period given. `broken` is true, and `result` null, when the stored query can no longer be read.",
      ),
      response: errors(400, 401, 403, 404, 422, 503),
      params: t.Object({ id: idParam, panelId: panelIdParam }),
      query: windowQuery,
    },
  )
  .get(
    "/:id/panels/:panelId/row-themes",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      ...(await readPanelRowThemes(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.panelId),
        panelWindowOf(query),
        query.value,
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "A row's occurrence themes",
        "On a panel of conversations grouped by an attribute, the occurrence themes of one row's conversations in the period: for each monitor that reads at least one of the panel's inboxes (first first), the row's conversations in the inboxes it lists now, how many are in a theme, and its themes (at most 50, most of the row's conversations first) with that count, the flags and whether it is critical. The link is the conversations, never the names. Each theme's conversations: the theme conversations route with `monitor`. 422 for any other panel.",
      ),
      response: errors(400, 401, 403, 404, 422, 503),
      params: t.Object({ id: idParam, panelId: panelIdParam }),
      query: t.Object({
        ...windowQuery.properties,
        value: t.String({
          minLength: 1,
          description:
            "The row's value of the attribute, as the panel's row `key` gives it.",
        }),
      }),
    },
  )
  .get(
    "/:id/panels/:panelId/themes/:themeId/conversations",
    async ({ tenantContext, params, query }) => ({
      instance: instanceIdentity,
      ...(await readPanelThemeConversations(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.panelId),
        requireDbId(params.themeId),
        themeListAskOf(query),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "A theme's conversations",
        "The conversations of one theme of an occurrences panel's monitor, newest first (at most 200), with the sentence the monitor read, the reference, the inbox, the status, the assignee and the contact's name, phone and e-mail. `period` picks the span (`window`, the monitor's window as the flags count it; `day`, the last 24 hours; `all`, the default), or `episode` one flag episode of the theme (described in `episode`, counted in `periods.episode`), `periods` counts each span, and `references` counts the period's conversations by canonical reference (`value` null: none), adding up to the period's count. `referenceField` names the monitor's reference field, null when it has none. 404 for a theme of another monitor.",
      ),
      response: errors(400, 401, 403, 404, 422, 503),
      params: t.Object({
        id: idParam,
        panelId: panelIdParam,
        themeId: t.String({ description: "Theme id (BigInt as a string)." }),
      }),
      query: t.Object({
        reference: t.Optional(
          t.String({
            description:
              "Keep the conversations whose reference reads as this canonical name.",
          }),
        ),
        noReference: t.Optional(
          t.Union([t.Literal("true"), t.Literal("false")], {
            description:
              "true keeps the conversations with no canonical reference. Not with `reference`.",
          }),
        ),
        period: t.Optional(
          t.Union([t.Literal("window"), t.Literal("day"), t.Literal("all")], {
            description:
              "The span listed: the monitor's window (`window`), the last 24 hours (`day`) or every conversation (`all`, the default).",
          }),
        ),
        episode: t.Optional(
          t.String({
            description:
              "One flag episode of the theme (its id, as a past period's panel row gives it): the list reads the episode's span, from one window before the flag started to its end (or now while it is open), instead of a period. Not with `period`.",
          }),
        ),
        monitor: t.Optional(
          t.String({
            description:
              "On a panel of conversations grouped by an attribute, the monitor of the row's theme (row-themes); 404 for a monitor that reads none of the panel's inboxes.",
          }),
        ),
      }),
    },
  )
  .get(
    "/:id/viewers",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await getDashboardViewers(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Who can view a dashboard",
        "The addresses and domains that may open the dashboard at its public address (`/d/<account>/<slug>`), and everyone who has opened it there, with their last access.",
      ),
      response: errors(400, 401, 403, 404),
      params: t.Object({ id: idParam }),
    },
  )
  .put(
    "/:id/viewers",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      ...(await setDashboardViewerList(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body,
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Set who can view a dashboard",
        "Replace the list of addresses and domains admitted at the public address. A domain admits every address at exactly that domain. Removing an entry cuts its open sessions on their next request.",
      ),
      response: errors(400, 401, 403, 404, 422),
      params: t.Object({ id: idParam }),
      body: t.Object({
        emails: t.Array(t.String(), {
          description: `E-mail addresses, at most ${MAX_VIEWER_ENTRIES}.`,
        }),
        domains: t.Array(t.String(), {
          description: `Domains (example.com), at most ${MAX_VIEWER_ENTRIES}.`,
        }),
      }),
    },
  )
  .post(
    "/:id/viewers/:viewerId/revoke",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await revokeDashboardViewer(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.viewerId),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Sign a viewer out",
        "End every open session of this person in the account. The list is untouched: take the address off it to keep them out.",
      ),
      response: errors(400, 401, 403, 404),
      params: t.Object({
        id: idParam,
        viewerId: t.String({ description: "Viewer id (BigInt as a string)." }),
      }),
    },
  )
  .post(
    "/:id/embed-links",
    async ({ tenantContext, params, body, set }) => {
      const issued = await createEmbedLink(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        body,
      );
      set.status = 201;
      return { instance: instanceIdentity, ...issued };
    },
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Create an embed link",
        "A link that opens this dashboard, read-only, inside an iframe of the origins given (a Chatwoot Dashboard App), with no sign-in. `url` and `tvUrl` carry the token in their fragment; this answer and a rotation's are the only ones that ever do. The live links are listed by `GET /v1/dashboards/:id/viewers`.",
      ),
      response: errors(400, 401, 403, 404, 422),
      params: t.Object({ id: idParam }),
      body: t.Object({
        label: t.String({
          description: `What the link is for, shown in the list and in "who opened it" (at most ${MAX_EMBED_LABEL} characters).`,
        }),
        origins: t.Array(t.String(), {
          description: `The origins allowed to frame it, https only, no path, no wildcard (https://atendimento.example.com), at most ${MAX_EMBED_ORIGINS}.`,
        }),
        showContactData: t.Optional(
          t.Boolean({
            description:
              "Whether a read through the link carries the contacts' name, phone and e-mail (an occurrences panel's theme conversations). Off when absent.",
          }),
        ),
      }),
    },
  )
  .patch(
    "/:id/embed-links/:linkId",
    async ({ tenantContext, params, body }) => ({
      instance: instanceIdentity,
      link: await updateEmbedLink(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.linkId),
        body,
      ),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Change an embed link",
        "Turn the link's contact data on or off. The token, the label and the origins stay.",
      ),
      response: errors(400, 401, 403, 404, 422),
      params: t.Object({
        id: idParam,
        linkId: t.String({
          description: "Embed link id (BigInt as a string).",
        }),
      }),
      body: t.Object({
        showContactData: t.Boolean({
          description:
            "Whether a read through the link carries the contacts' name, phone and e-mail.",
        }),
      }),
    },
  )
  .post(
    "/:id/embed-links/:linkId/rotate",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await rotateEmbedLink(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.linkId),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Rotate an embed link",
        "A new token for the link, answered once inside `url` and `tvUrl`. The old one stops working on its next request.",
      ),
      response: errors(400, 401, 403, 404),
      params: t.Object({
        id: idParam,
        linkId: t.String({
          description: "Embed link id (BigInt as a string).",
        }),
      }),
    },
  )
  .post(
    "/:id/embed-links/:linkId/revoke",
    async ({ tenantContext, params }) => ({
      instance: instanceIdentity,
      ...(await revokeEmbedLink(
        ctxOrThrow(tenantContext),
        requireDbId(params.id),
        requireDbId(params.linkId),
      )),
    }),
    {
      requireRole: "TENANT_ADMIN",
      detail: doc(
        "Revoke an embed link",
        "The link stops working on its next request, and the framed page shows that access was revoked.",
      ),
      response: errors(400, 401, 403, 404),
      params: t.Object({
        id: idParam,
        linkId: t.String({
          description: "Embed link id (BigInt as a string).",
        }),
      }),
    },
  );
