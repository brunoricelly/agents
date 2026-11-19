import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import metricsPrisma from "@/api/lib/prisma-metrics";
import { AppError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import type { TenantContext } from "@/lib/tenancy";
import { normalizeTimeZone } from "@/modules/analytics/service";
import {
  createDataSource,
  type DataSourceCreate,
  type DataSourceUpdate,
  deleteDataSource,
  getDataSource,
  listDataSources,
  testDataSource,
  updateDataSource,
} from "@/modules/dashboards/data-sources";
import {
  createEmbedLink,
  type EmbedLinkIssued,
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
  TV_SECONDS_MAX,
  TV_SECONDS_MIN,
  themeListAskOf,
  updateDashboard,
  updatePanel,
} from "@/modules/dashboards/service";
import { CACHE_SECONDS_RANGE } from "@/modules/dashboards/source-ranges";
import {
  getDashboardViewers,
  parseViewerList,
  revokeDashboardViewer,
  setDashboardViewerList,
} from "@/modules/dashboards/viewers";
import { parseIsoInstant } from "@/modules/flowlog/settings";
import type { VerifiedToken } from "./oauth/tokens";
import { previewBase } from "./preview-base";
import {
  authoringGate,
  err,
  gate,
  ok,
  parseMcpId,
  readGate,
  type WriteResult,
} from "./write";

// MCP tools for account-built dashboards (docs/dashboards.md). Pro: this module leaves the Free tree
// with the rest of the feature. Every capability of the REST controller has a tool here, and the gate
// is the same one: the console's dashboards are TENANT_ADMIN, so a token of an AGENT is refused.
//
// A write previews by running the SAME service call inside a transaction that is rolled back at the
// end (`previewBase`), so the preview refuses exactly what the apply would (a taken slug, a panel that
// cannot draw its grouping, the panel cap) and shows the row the apply would leave.

export interface DashboardDeps {
  base?: PrismaClient;
  metrics?: PrismaClient;
}

// A malformed tool argument: answered as the tool's error text, like the gate's refusals.
class ArgumentError extends Error {}

function failOf(e: unknown): WriteResult {
  if (e instanceof AppError || e instanceof ArgumentError)
    return err(e.message);
  throw e;
}

function adminOnly(ctx: TenantContext): WriteResult | null {
  return ctx.role === "AGENT"
    ? err(
        "forbidden: dashboards are for account admins (TENANT_ADMIN), as in the console",
      )
    : null;
}

function readCtx(principal: VerifiedToken): TenantContext | WriteResult {
  const ctx = readGate(principal);
  if ("ok" in ctx) return ctx;
  return adminOnly(ctx) ?? ctx;
}

function writeCtx(principal: VerifiedToken): TenantContext | WriteResult {
  const ctx = gate(principal);
  if ("ok" in ctx) return ctx;
  return adminOnly(ctx) ?? ctx;
}

async function write(
  principal: VerifiedToken,
  dryRun: boolean | undefined,
  deps: DashboardDeps,
  action: string,
  run: (ctx: TenantContext, base: PrismaClient) => Promise<unknown>,
): Promise<WriteResult> {
  const ctx = writeCtx(principal);
  if ("ok" in ctx) return ctx;
  const base = deps.base ?? basePrisma;
  const preview = dryRun !== false;
  try {
    const result = await run(ctx, preview ? previewBase(base) : base);
    return ok(
      preview
        ? { dryRun: true, action, preview: result }
        : { dryRun: false, applied: true, action, result },
    );
  } catch (e) {
    return failOf(e);
  }
}

async function read(
  principal: VerifiedToken,
  run: (ctx: TenantContext) => Promise<Record<string, unknown>>,
): Promise<WriteResult> {
  const ctx = readCtx(principal);
  if ("ok" in ctx) return ctx;
  try {
    return ok(await run(ctx));
  } catch (e) {
    return failOf(e);
  }
}

function idOf(raw: string, label: string): bigint {
  const id = parseMcpId(raw, label);
  if (typeof id !== "bigint") throw new ArgumentError(`invalid ${label}`);
  return id;
}

// `parseIsoInstant`, as REST parses the same window: `new Date` would read February 30 as March 2,
// and an instant without an offset in the server's own zone.
function windowOf(args: { since: string; until: string; tz?: string }) {
  const since = parseIsoInstant(args.since);
  const until = parseIsoInstant(args.until);
  if (!since || !until) {
    throw new ArgumentError(
      "since and until must be ISO instants with an offset",
    );
  }
  return { since, until, tz: normalizeTimeZone(args.tz) };
}

// ---- reads ----

// The authoring contract for a panel's `query`, generated from the schema the write parses with, so it
// cannot drift from what is accepted. Served on demand (like `document_template_schema`) instead of
// being published as the input schema of every panel tool: only a caller writing a query needs it.
// `authoringGate`, not `readGate`: a token with `mcp:write` alone adds panels, and is sent here.
export function dashboardQuerySchema(principal: VerifiedToken): WriteResult {
  const ctx = authoringGate(principal);
  if ("ok" in ctx) return ctx;
  const refused = adminOnly(ctx);
  if (refused) return refused;
  return ok({
    query: z.toJSONSchema(panelQuerySchema),
    visualizations: {
      number: "groupBy none",
      timeseries: "groupBy time",
      bars: "a category grouping (neither none nor time)",
      table: "any grouping but none",
    },
    compare:
      "conversations only, with a category grouping: each group also carries its daily average over the 7 days before the period, flagged at or above threshold",
    http: "source http: map.kind value draws a number, series a timeseries or table, rows bars or a table; paths are dot keys with [n] for array items, read relative to each item inside an array",
    occurrences:
      "source occurrences: monitorId names the occurrence monitor (occurrence_monitors_list); a panel saved without one is pinned to the account's first monitor, and one the account does not have is refused. view themes is the open themes now, flagged first (flaggedOnly for just the flagged), drawn as a table; view references is the period's conversations by canonical reference with a no-reference row (key null), bars or a table",
    widths: PANEL_WIDTHS,
  });
}

export function dashboardList(
  principal: VerifiedToken,
  deps: DashboardDeps = {},
) {
  return read(principal, async (ctx) => ({
    dashboards: await listDashboards(ctx, deps.base),
  }));
}

export function dashboardGet(
  principal: VerifiedToken,
  args: { dashboard_id?: string; slug?: string },
  deps: DashboardDeps = {},
) {
  return read(principal, async (ctx) => {
    if (!args.dashboard_id === !args.slug) {
      throw new ArgumentError("pass exactly one of dashboard_id or slug");
    }
    const key = args.dashboard_id
      ? idOf(args.dashboard_id, "dashboard_id")
      : (args.slug as string);
    return { dashboard: await getDashboard(ctx, key, deps.base) };
  });
}

export function dashboardPanelData(
  principal: VerifiedToken,
  args: {
    dashboard_id: string;
    panel_id: string;
    since: string;
    until: string;
    tz?: string;
  },
  deps: DashboardDeps = {},
) {
  // The metrics pool, as the REST read: named `base` like every client a tool hands on.
  const base = deps.metrics ?? metricsPrisma;
  return read(principal, async (ctx) => ({
    ...(await readPanelData(
      ctx,
      idOf(args.dashboard_id, "dashboard_id"),
      idOf(args.panel_id, "panel_id"),
      windowOf(args),
      base,
    )),
  }));
}

// A theme's conversations on an occurrences panel, contacts included: the same read as the console's.
export function dashboardThemeConversations(
  principal: VerifiedToken,
  args: {
    dashboard_id: string;
    panel_id: string;
    theme_id: string;
    reference?: string;
    no_reference?: boolean;
    period?: "window" | "day" | "all";
    episode_id?: string;
    monitor_id?: string;
  },
  deps: DashboardDeps = {},
) {
  const base = deps.metrics ?? metricsPrisma;
  return read(principal, async (ctx) => ({
    ...(await readPanelThemeConversations(
      ctx,
      idOf(args.dashboard_id, "dashboard_id"),
      idOf(args.panel_id, "panel_id"),
      idOf(args.theme_id, "theme_id"),
      themeListAskOf({
        reference: args.reference,
        noReference: args.no_reference,
        period: args.period,
        episode: args.episode_id,
        monitor: args.monitor_id,
      }),
      base,
    )),
  }));
}

// The occurrence themes of one row of a panel grouped by an attribute, by monitor: the console's read.
export function dashboardRowThemes(
  principal: VerifiedToken,
  args: {
    dashboard_id: string;
    panel_id: string;
    value: string;
    since: string;
    until: string;
    tz?: string;
  },
  deps: DashboardDeps = {},
) {
  const base = deps.metrics ?? metricsPrisma;
  return read(principal, async (ctx) => ({
    ...(await readPanelRowThemes(
      ctx,
      idOf(args.dashboard_id, "dashboard_id"),
      idOf(args.panel_id, "panel_id"),
      windowOf(args),
      args.value,
      base,
    )),
  }));
}

export function dashboardQueryPreview(
  principal: VerifiedToken,
  args: { query: unknown; since: string; until: string; tz?: string },
  deps: DashboardDeps = {},
) {
  const base = deps.metrics ?? metricsPrisma;
  return read(principal, async (ctx) => ({
    result: await runPanelQuery(
      ctx,
      parseInput(panelQuerySchema, args.query, "query"),
      windowOf(args),
      base,
    ),
  }));
}

export function dashboardViewersGet(
  principal: VerifiedToken,
  args: { dashboard_id: string },
  deps: DashboardDeps = {},
) {
  return read(principal, async (ctx) => ({
    ...(await getDashboardViewers(
      ctx,
      idOf(args.dashboard_id, "dashboard_id"),
      deps.base,
    )),
  }));
}

export function dashboardSourceList(
  principal: VerifiedToken,
  deps: DashboardDeps = {},
) {
  return read(principal, async (ctx) => ({
    sources: await listDataSources(ctx, deps.base),
  }));
}

export function dashboardSourceGet(
  principal: VerifiedToken,
  args: { source_id: string },
  deps: DashboardDeps = {},
) {
  return read(principal, async (ctx) => ({
    source: await getDataSource(
      ctx,
      idOf(args.source_id, "source_id"),
      deps.base,
    ),
  }));
}

// Sends the source's request now: changes nothing here, so it is a read, admin-only as every other.
export function dashboardSourceTest(
  principal: VerifiedToken,
  args: { source_id: string; since?: string; until?: string; tz?: string },
  deps: DashboardDeps = {},
) {
  return read(principal, async (ctx) => ({
    test: await testDataSource(
      ctx,
      idOf(args.source_id, "source_id"),
      args.since && args.until
        ? windowOf({ since: args.since, until: args.until, tz: args.tz })
        : null,
      deps.base,
    ),
  }));
}

// ---- writes ----

type SourceArgs = {
  name?: string;
  url?: string;
  method?: "GET" | "POST";
  headers?: { name: string; value: string }[];
  body?: string | null;
  credential_ref?: string | null;
  cache_seconds?: number;
};

function sourceInput(args: SourceArgs): DataSourceUpdate {
  return {
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.url !== undefined ? { url: args.url } : {}),
    ...(args.method !== undefined ? { method: args.method } : {}),
    ...(args.headers !== undefined ? { headers: args.headers } : {}),
    ...(args.body !== undefined ? { body: args.body } : {}),
    ...(args.credential_ref !== undefined
      ? { credentialRef: args.credential_ref }
      : {}),
    ...(args.cache_seconds !== undefined
      ? { cacheSeconds: args.cache_seconds }
      : {}),
  };
}

export function dashboardSourceCreate(
  principal: VerifiedToken,
  args: SourceArgs & { dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "dashboard_source_create",
    (ctx, base) =>
      createDataSource(ctx, sourceInput(args) as DataSourceCreate, base),
  );
}

export function dashboardSourceUpdate(
  principal: VerifiedToken,
  args: SourceArgs & { source_id: string; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "dashboard_source_update",
    (ctx, base) =>
      updateDataSource(
        ctx,
        idOf(args.source_id, "source_id"),
        sourceInput(args),
        base,
      ),
  );
}

export function dashboardSourceDelete(
  principal: VerifiedToken,
  args: { source_id: string; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "dashboard_source_delete",
    (ctx, base) =>
      deleteDataSource(ctx, idOf(args.source_id, "source_id"), base),
  );
}

// What a fleet token adds to every call (`tenant`, which tenant it targets) belongs to the transport;
// the service's schemas are strict and would refuse it as an unknown field.
type Fleet = { tenant?: string };

export function dashboardCreate(
  principal: VerifiedToken,
  args: DashboardCreate & Fleet & { dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  const { dry_run, tenant: _tenant, ...input } = args;
  return write(principal, dry_run, deps, "create", (ctx, base) =>
    createDashboard(ctx, input, base),
  );
}

export function dashboardUpdate(
  principal: VerifiedToken,
  args: DashboardUpdate & Fleet & { dashboard_id: string; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  const { dry_run, dashboard_id, tenant: _tenant, ...input } = args;
  return write(principal, dry_run, deps, "update", async (ctx, base) => {
    const id = idOf(dashboard_id, "dashboard_id");
    const before = await getDashboard(ctx, id, deps.base ?? basePrisma);
    const after = await updateDashboard(ctx, id, input, base);
    return { before, after };
  });
}

export function dashboardDelete(
  principal: VerifiedToken,
  args: { dashboard_id: string; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  return write(principal, args.dry_run, deps, "delete", async (ctx, base) => {
    const id = idOf(args.dashboard_id, "dashboard_id");
    const dashboard = await getDashboard(ctx, id, deps.base ?? basePrisma);
    await deleteDashboard(ctx, id, base);
    return {
      deleted: {
        id: dashboard.id,
        name: dashboard.name,
        panels: dashboard.panels.length,
      },
    };
  });
}

export function dashboardPanelAdd(
  principal: VerifiedToken,
  args: PanelCreate & Fleet & { dashboard_id: string; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  const { dry_run, dashboard_id, tenant: _tenant, ...input } = args;
  return write(principal, dry_run, deps, "panel_add", (ctx, base) =>
    createPanel(ctx, idOf(dashboard_id, "dashboard_id"), input, base),
  );
}

export function dashboardPanelUpdate(
  principal: VerifiedToken,
  args: PanelUpdate &
    Fleet & {
      dashboard_id: string;
      panel_id: string;
      dry_run?: boolean;
    },
  deps: DashboardDeps = {},
) {
  const { dry_run, dashboard_id, panel_id, tenant: _tenant, ...input } = args;
  return write(principal, dry_run, deps, "panel_update", async (ctx, base) => {
    const id = idOf(dashboard_id, "dashboard_id");
    const pid = idOf(panel_id, "panel_id");
    const before = (
      await getDashboard(ctx, id, deps.base ?? basePrisma)
    ).panels.find((p) => p.id === String(pid));
    const after = await updatePanel(ctx, id, pid, input, base);
    return { before: before ?? null, after };
  });
}

export function dashboardPanelRemove(
  principal: VerifiedToken,
  args: { dashboard_id: string; panel_id: string; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "panel_remove",
    async (ctx, base) => {
      const id = idOf(args.dashboard_id, "dashboard_id");
      const pid = idOf(args.panel_id, "panel_id");
      await deletePanel(ctx, id, pid, base);
      return { removed: String(pid) };
    },
  );
}

export function dashboardPanelsReorder(
  principal: VerifiedToken,
  args: { dashboard_id: string; order: string[]; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "panels_reorder",
    async (ctx, base) => ({
      panels: (
        await reorderPanels(
          ctx,
          idOf(args.dashboard_id, "dashboard_id"),
          args.order,
          base,
        )
      ).map((p) => ({ id: p.id, position: p.position, title: p.title })),
    }),
  );
}

export function dashboardViewersSet(
  principal: VerifiedToken,
  args: {
    dashboard_id: string;
    emails: string[];
    domains: string[];
    dry_run?: boolean;
  },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "viewers_set",
    async (ctx, base) => {
      const id = idOf(args.dashboard_id, "dashboard_id");
      const list = parseViewerList({
        emails: args.emails,
        domains: args.domains,
      });
      const current = await getDashboardViewers(
        ctx,
        id,
        deps.base ?? basePrisma,
      );
      // The service re-reads the list after its write in a transaction of its own, which a preview
      // cannot see into; the preview shows the list it would store instead.
      await setDashboardViewerList(ctx, id, list, base);
      return {
        before: { emails: current.emails, domains: current.domains },
        after: list,
        address: current.address,
      };
    },
  );
}

export function dashboardViewerRevoke(
  principal: VerifiedToken,
  args: { dashboard_id: string; viewer_id: string; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "viewer_revoke",
    async (ctx, base) =>
      revokeDashboardViewer(
        ctx,
        idOf(args.dashboard_id, "dashboard_id"),
        idOf(args.viewer_id, "viewer_id"),
        base,
      ),
  );
}

// An embed link's token is minted here and handed to the caller to paste into the Chatwoot Dashboard
// App, the one secret this file returns (docs/mcp.md, "Full admin surface"). A preview's token was
// minted in a rolled-back transaction and opens nothing, so it is not shown.
function previewIssued(
  issued: EmbedLinkIssued,
  dryRun: boolean | undefined,
): EmbedLinkIssued {
  if (dryRun === false) return issued;
  const hide = (url: string) => url.replace(/#embed=.*$/, "#embed=<token>");
  return { ...issued, url: hide(issued.url), tvUrl: hide(issued.tvUrl) };
}

export function dashboardEmbedLinkCreate(
  principal: VerifiedToken,
  args: {
    dashboard_id: string;
    label: string;
    origins: string[];
    show_contact_data?: boolean;
    dry_run?: boolean;
  },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "embed_link_create",
    async (ctx, base) =>
      previewIssued(
        await createEmbedLink(
          ctx,
          idOf(args.dashboard_id, "dashboard_id"),
          {
            label: args.label,
            origins: args.origins,
            ...(args.show_contact_data === undefined
              ? {}
              : { showContactData: args.show_contact_data }),
          },
          base,
        ),
        args.dry_run,
      ),
  );
}

export function dashboardEmbedLinkRotate(
  principal: VerifiedToken,
  args: { dashboard_id: string; link_id: string; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "embed_link_rotate",
    async (ctx, base) =>
      previewIssued(
        await rotateEmbedLink(
          ctx,
          idOf(args.dashboard_id, "dashboard_id"),
          idOf(args.link_id, "link_id"),
          base,
        ),
        args.dry_run,
      ),
  );
}

export function dashboardEmbedLinkUpdate(
  principal: VerifiedToken,
  args: {
    dashboard_id: string;
    link_id: string;
    show_contact_data: boolean;
    dry_run?: boolean;
  },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "embed_link_update",
    async (ctx, base) => ({
      link: await updateEmbedLink(
        ctx,
        idOf(args.dashboard_id, "dashboard_id"),
        idOf(args.link_id, "link_id"),
        { showContactData: args.show_contact_data },
        base,
      ),
    }),
  );
}

export function dashboardEmbedLinkRevoke(
  principal: VerifiedToken,
  args: { dashboard_id: string; link_id: string; dry_run?: boolean },
  deps: DashboardDeps = {},
) {
  return write(
    principal,
    args.dry_run,
    deps,
    "embed_link_revoke",
    async (ctx, base) =>
      revokeEmbedLink(
        ctx,
        idOf(args.dashboard_id, "dashboard_id"),
        idOf(args.link_id, "link_id"),
        base,
      ),
  );
}

// ---- registration ----

type Register = (
  server: McpServer,
  principal: VerifiedToken,
  name: string,
  def: { description: string; inputSchema: z.ZodRawShape },
  handler: (
    // biome-ignore lint/suspicious/noExplicitAny: the same loose handler signature `registerTenantTool` takes.
    args: any,
    eff: VerifiedToken,
  ) => CallToolResult | Promise<CallToolResult>,
) => void;

// ISO instants; `until` is exclusive. `tz` is the IANA zone buckets are cut in (UTC when absent).
const WINDOW = {
  since: z.string(),
  until: z.string(),
  tz: z.string().optional(),
};
const DRY = z.boolean().optional();

// In the block both a read and a write token see: a write-only token adds panels, and needs it most.
export function registerDashboardSchemaTool(
  server: McpServer,
  principal: VerifiedToken,
  register: Register,
  content: (r: WriteResult) => CallToolResult,
): void {
  register(
    server,
    principal,
    "dashboard_query_schema",
    {
      description:
        "A panel query's JSON Schema, and the grouping each visualization draws.",
      inputSchema: {},
    },
    async (_args, eff) => content(dashboardQuerySchema(eff)),
  );
}

export function registerDashboardReadTools(
  server: McpServer,
  principal: VerifiedToken,
  register: Register,
  content: (r: WriteResult) => CallToolResult,
): void {
  register(
    server,
    principal,
    "dashboard_list",
    {
      description: "List the account's dashboards.",
      inputSchema: {},
    },
    async (_args, eff) => content(await dashboardList(eff)),
  );
  register(
    server,
    principal,
    "dashboard_get",
    {
      description:
        "One dashboard with its panels, by dashboard_id or slug (exactly one).",
      inputSchema: {
        dashboard_id: z.string().optional(),
        slug: z.string().optional(),
      },
    },
    async (args, eff) => content(await dashboardGet(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_panel_data",
    {
      description: "A saved panel's figures over a period.",
      inputSchema: {
        dashboard_id: z.string(),
        panel_id: z.string(),
        ...WINDOW,
      },
    },
    async (args, eff) => content(await dashboardPanelData(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_theme_conversations",
    {
      description:
        "A theme's conversations on an occurrences panel, newest first, with contacts. period: window, day or all (default); or episode_id, a flag episode's span; reference keeps one canonical name, no_reference those with none; not both.",
      inputSchema: {
        dashboard_id: z.string(),
        panel_id: z.string(),
        theme_id: z.string(),
        period: z.enum(["window", "day", "all"]).optional(),
        episode_id: z.string().optional(),
        reference: z.string().optional(),
        no_reference: z.boolean().optional(),
        monitor_id: z.string().optional(),
      },
    },
    async (args, eff) => content(await dashboardThemeConversations(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_row_themes",
    {
      description:
        "Occurrence themes of one row (value: its key) of a panel grouped by attribute, by monitor.",
      inputSchema: {
        dashboard_id: z.string(),
        panel_id: z.string(),
        value: z.string().min(1),
        ...WINDOW,
      },
    },
    async (args, eff) => content(await dashboardRowThemes(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_query_preview",
    {
      description: "Run a panel query over a period without saving it.",
      inputSchema: { query: z.record(z.string(), z.unknown()), ...WINDOW },
    },
    async (args, eff) => content(await dashboardQueryPreview(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_viewers_get",
    {
      description:
        "Who may open a dashboard at /d/<account>/<slug>, who has, and its embed links.",
      inputSchema: { dashboard_id: z.string() },
    },
    async (args, eff) => content(await dashboardViewersGet(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_source_list",
    {
      description:
        "List the account's HTTP data sources; a credential is named by reference, never by value.",
      inputSchema: {},
    },
    async (_args, eff) => content(await dashboardSourceList(eff)),
  );
  register(
    server,
    principal,
    "dashboard_source_get",
    {
      description: "One HTTP data source.",
      inputSchema: { source_id: z.string() },
    },
    async (args, eff) => content(await dashboardSourceGet(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_source_test",
    {
      description:
        "Send a data source's request now (over the period given, the last 7 days when absent) and show the status and the start of the body, trimmed.",
      inputSchema: {
        source_id: z.string(),
        since: z.string().optional(),
        until: z.string().optional(),
        tz: z.string().optional(),
      },
    },
    async (args, eff) => content(await dashboardSourceTest(eff, args)),
  );
}

const SOURCE_FIELDS = {
  name: z.string().optional(),
  url: z
    .string()
    .optional()
    .describe("https; {since}, {until} and {tz} are the panel's window"),
  method: z.enum(["GET", "POST"]).optional(),
  headers: z
    .array(z.object({ name: z.string(), value: z.string() }))
    .optional()
    .describe("not secret; {{secret}} in a value stands for the credential"),
  body: z.string().nullable().optional(),
  credential_ref: z.string().nullable().optional().describe("vault:<id>"),
  cache_seconds: z
    .number()
    .int()
    .min(CACHE_SECONDS_RANGE.min)
    .max(CACHE_SECONDS_RANGE.max)
    .optional()
    .describe("0 to 300"),
};

// The writes, under mcp:write: a token without it is not shown them.
export function registerDashboardWriteTools(
  server: McpServer,
  principal: VerifiedToken,
  register: Register,
  content: (r: WriteResult) => CallToolResult,
): void {
  register(
    server,
    principal,
    "dashboard_create",
    {
      description:
        "Create an empty dashboard; slug defaults from the name and must be free. dry_run defaults to true.",
      inputSchema: {
        name: z.string(),
        slug: z.string().optional(),
        default_range: z.enum(DASHBOARD_RANGES).optional(),
        refresh_seconds: z.literal(DASHBOARD_REFRESH_SECONDS).optional(),
        dry_run: DRY,
      },
    },
    async (args, eff) =>
      content(
        await dashboardCreate(eff, {
          name: args.name,
          ...(args.slug !== undefined ? { slug: args.slug } : {}),
          ...(args.default_range !== undefined
            ? { defaultRange: args.default_range }
            : {}),
          ...(args.refresh_seconds !== undefined
            ? { refreshSeconds: args.refresh_seconds }
            : {}),
          dry_run: args.dry_run,
        } as DashboardCreate & { dry_run?: boolean }),
      ),
  );
  register(
    server,
    principal,
    "dashboard_update",
    {
      description:
        "Change a dashboard's name, slug, default period, refresh, or its TV rotation (dashboard ids in order, seconds each). dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        name: z.string().optional(),
        slug: z.string().optional(),
        default_range: z.enum(DASHBOARD_RANGES).optional(),
        refresh_seconds: z.literal(DASHBOARD_REFRESH_SECONDS).optional(),
        tv_rotation: z.array(z.string()).optional(),
        tv_seconds: z
          .number()
          .int()
          .min(TV_SECONDS_MIN)
          .max(TV_SECONDS_MAX)
          .optional(),
        dry_run: DRY,
      },
    },
    async (args, eff) =>
      content(
        await dashboardUpdate(eff, {
          dashboard_id: args.dashboard_id,
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.slug !== undefined ? { slug: args.slug } : {}),
          ...(args.default_range !== undefined
            ? { defaultRange: args.default_range }
            : {}),
          ...(args.refresh_seconds !== undefined
            ? { refreshSeconds: args.refresh_seconds }
            : {}),
          ...(args.tv_rotation !== undefined
            ? { tvRotation: args.tv_rotation }
            : {}),
          ...(args.tv_seconds !== undefined
            ? { tvSeconds: args.tv_seconds }
            : {}),
          dry_run: args.dry_run,
        } as DashboardUpdate & { dashboard_id: string; dry_run?: boolean }),
      ),
  );
  register(
    server,
    principal,
    "dashboard_delete",
    {
      description:
        "Delete a dashboard and its panels. dry_run defaults to true.",
      inputSchema: { dashboard_id: z.string(), dry_run: DRY },
    },
    async (args, eff) => content(await dashboardDelete(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_panel_add",
    {
      description:
        "Add a panel; the visualization must fit the query's grouping. Query shape: docs/dashboards.md. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        title: z.string(),
        description: z.string().nullable().optional(),
        visualization: z.enum(PANEL_VISUALIZATIONS),
        width: z.enum(PANEL_WIDTHS).optional(),
        query: z.record(z.string(), z.unknown()),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardPanelAdd(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_panel_update",
    {
      description:
        "Change a panel; the visualization must fit the grouping. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        panel_id: z.string(),
        title: z.string().optional(),
        description: z.string().nullable().optional(),
        visualization: z.enum(PANEL_VISUALIZATIONS).optional(),
        width: z.enum(PANEL_WIDTHS).optional(),
        query: z.record(z.string(), z.unknown()).optional(),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardPanelUpdate(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_panel_remove",
    {
      description: "Remove a panel. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        panel_id: z.string(),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardPanelRemove(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_panels_reorder",
    {
      description:
        "Order a dashboard's panels; order names every panel id once. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        order: z.array(z.string()),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardPanelsReorder(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_viewers_set",
    {
      description:
        "Replace a dashboard's viewer list: addresses, and domains matched whole. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        emails: z.array(z.string()),
        domains: z.array(z.string()),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardViewersSet(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_viewer_revoke",
    {
      description:
        "End a viewer's open sessions in the account; the list is untouched. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        viewer_id: z.string(),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardViewerRevoke(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_embed_link_create",
    {
      description:
        "Create an embed link: the dashboard, read-only, framed by the https origins given; the applied url carries its token. show_contact_data (default off) adds contacts to its reads. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        label: z.string(),
        origins: z.array(z.string()),
        show_contact_data: z.boolean().optional(),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardEmbedLinkCreate(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_embed_link_update",
    {
      description:
        "Turn an embed link's contact data on or off. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        link_id: z.string(),
        show_contact_data: z.boolean(),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardEmbedLinkUpdate(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_embed_link_rotate",
    {
      description:
        "New token for an embed link, in url; the old one stops. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        link_id: z.string(),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardEmbedLinkRotate(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_embed_link_revoke",
    {
      description: "Revoke an embed link. dry_run defaults to true.",
      inputSchema: {
        dashboard_id: z.string(),
        link_id: z.string(),
        dry_run: DRY,
      },
    },
    async (args, eff) => content(await dashboardEmbedLinkRevoke(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_source_create",
    {
      description:
        "Register an HTTP data source that panels read (name and url required). dry_run defaults to true.",
      inputSchema: { ...SOURCE_FIELDS, dry_run: DRY },
    },
    async (args, eff) => content(await dashboardSourceCreate(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_source_update",
    {
      description: "Change a data source. dry_run defaults to true.",
      inputSchema: { source_id: z.string(), ...SOURCE_FIELDS, dry_run: DRY },
    },
    async (args, eff) => content(await dashboardSourceUpdate(eff, args)),
  );
  register(
    server,
    principal,
    "dashboard_source_delete",
    {
      description:
        "Remove a data source; refused, naming them, while panels read it. dry_run defaults to true.",
      inputSchema: { source_id: z.string(), dry_run: DRY },
    },
    async (args, eff) => content(await dashboardSourceDelete(eff, args)),
  );
}
