import { z } from "zod";
import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import metricsPrisma from "@/api/lib/prisma-metrics";
import { parseDbId, requireDbId } from "@/lib/db-id";
import { AppError, NotFoundError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import { isUniqueViolation } from "@/lib/pg-error";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { runMetricsScoped } from "@/modules/analytics/budget";
import { auditMutation, projectionMoved } from "@/modules/audit/service";
import {
  type ThemeConversationList,
  type ThemePeriod,
  type ThemeReferenceFilter,
  themeConversationsOn,
} from "@/modules/dashboards/theme-conversations";
import { firstMonitorOn, monitorOn } from "@/modules/occurrences/monitors";
import { assertSourceUsable } from "./data-sources";
import type { HttpSourceDeps } from "./http-source";
import {
  assertPanelWindow,
  occurrencesMonitorOn,
  type PanelOutcome,
  type PanelResult,
  type PanelWindow,
  panelResultOn,
  settlePanel,
} from "./query";
import {
  DASHBOARD_RANGES,
  DASHBOARD_REFRESH_SECONDS,
  type DashboardRange,
  MAX_TV_ROTATION,
  PANEL_VISUALIZATIONS,
  PANEL_WIDTHS,
  type PanelQuery,
  type PanelVisualization,
  type PanelWidth,
  panelQuerySchema,
  queryFitsVisualization,
  TV_SECONDS_RANGE,
} from "./query-schema";
import {
  type RowThemes,
  rowMonitorOn,
  rowMonitorsOn,
  rowThemesOn,
  rowThemesQuery,
} from "./row-themes";

// ACCOUNT-BUILT DASHBOARDS (docs/dashboards.md). Pro: this module leaves the Free tree. A dashboard
// is a name, a slug that is its route, a default period and a refresh interval; its panels are rows
// of their own, ordered by `position`. Every write is tenant-scoped (RLS) and audited.

export const MAX_DASHBOARDS = 100;
export const MAX_PANELS = 40;

export interface DashboardPanelDto {
  id: string;
  position: number;
  width: PanelWidth;
  title: string;
  description: string | null;
  visualization: PanelVisualization;
  // Null when the stored query no longer parses: the panel renders as broken instead of running.
  query: PanelQuery | null;
  updatedAt: Date;
}

export interface DashboardDto {
  id: string;
  name: string;
  slug: string;
  defaultRange: DashboardRange;
  refreshSeconds: number;
  // The TV mode's rotation, by id, as saved; `tvSequence` on a read with panels is what plays.
  tvRotation: string[];
  tvSeconds: number;
  createdAt: Date;
  updatedAt: Date;
}

// One dashboard of a TV rotation as the screen needs it: the address to read it by and its name.
export interface TvStop {
  id: string;
  slug: string;
  name: string;
}

export interface DashboardWithPanelsDto extends DashboardDto {
  panels: DashboardPanelDto[];
  // The rotation that plays: the saved ids that still exist, in order, and that the reader may open.
  tvSequence: TvStop[];
}

export { MAX_TV_ROTATION };
export const TV_SECONDS_MIN = TV_SECONDS_RANGE.min;
export const TV_SECONDS_MAX = TV_SECONDS_RANGE.max;

const slugSchema = z
  .string()
  .min(1)
  .max(60)
  .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/);

export const dashboardCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    slug: slugSchema.optional(),
    defaultRange: z.enum(DASHBOARD_RANGES).optional(),
    refreshSeconds: z
      .number()
      .int()
      .refine((n) =>
        (DASHBOARD_REFRESH_SECONDS as readonly number[]).includes(n),
      )
      .optional(),
  })
  .strict();
export type DashboardCreate = z.infer<typeof dashboardCreateSchema>;

// The TV options are set on an existing dashboard, from its settings: a rotation names dashboards by id.
export const dashboardUpdateSchema = dashboardCreateSchema
  .extend({
    tvRotation: z
      .array(
        z
          .string()
          .refine((v) => parseDbId(v) !== null, { message: "not an id" }),
      )
      .max(MAX_TV_ROTATION)
      .optional(),
    tvSeconds: z
      .number()
      .int()
      .min(TV_SECONDS_MIN)
      .max(TV_SECONDS_MAX)
      .optional(),
  })
  .partial()
  .strict();
export type DashboardUpdate = z.infer<typeof dashboardUpdateSchema>;

export const panelCreateSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).nullable().optional(),
    width: z.enum(PANEL_WIDTHS).optional(),
    visualization: z.enum(PANEL_VISUALIZATIONS),
    query: panelQuerySchema,
  })
  .strict();
export type PanelCreate = z.infer<typeof panelCreateSchema>;

export const panelUpdateSchema = panelCreateSchema.partial().strict();
export type PanelUpdate = z.infer<typeof panelUpdateSchema>;

export const DASHBOARD_SELECT = {
  id: true,
  name: true,
  slug: true,
  defaultRange: true,
  refreshSeconds: true,
  tvRotation: true,
  tvSeconds: true,
  createdAt: true,
  updatedAt: true,
} as const;

const PANEL_SELECT = {
  id: true,
  position: true,
  width: true,
  title: true,
  description: true,
  visualization: true,
  query: true,
  updatedAt: true,
} as const;

type DashboardRow = Prisma.DashboardGetPayload<{
  select: typeof DASHBOARD_SELECT;
}>;
type PanelRow = Prisma.DashboardPanelGetPayload<{
  select: typeof PANEL_SELECT;
}>;

export function toDashboardDto(r: DashboardRow): DashboardDto {
  return {
    id: String(r.id),
    name: r.name,
    slug: r.slug,
    defaultRange: (DASHBOARD_RANGES as readonly string[]).includes(
      r.defaultRange,
    )
      ? (r.defaultRange as DashboardRange)
      : "24h",
    refreshSeconds: r.refreshSeconds,
    tvRotation: r.tvRotation.map(String),
    tvSeconds: r.tvSeconds,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

// The rotation's dashboards that still exist, in the saved order; `admits` drops the ones the reader
// may not open (a viewer the list of that dashboard does not admit).
export async function tvSequenceOf(
  db: ScopedDb,
  ids: string[],
  admits: (d: {
    viewerEmails: string[];
    viewerDomains: string[];
  }) => boolean = () => true,
): Promise<TvStop[]> {
  const wanted = ids
    .map((id) => parseDbId(id))
    .filter((id): id is bigint => id !== null);
  if (wanted.length === 0) return [];
  const rows = await db.dashboard.findMany({
    where: { id: { in: wanted } },
    select: {
      id: true,
      slug: true,
      name: true,
      viewerEmails: true,
      viewerDomains: true,
    },
  });
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  return ids.flatMap((id) => {
    const r = byId.get(id);
    return r && admits(r) ? [{ id, slug: r.slug, name: r.name }] : [];
  });
}

// A rotation names this account's dashboards only, each once.
async function assertTvRotation(
  db: ScopedDb,
  ids: string[],
): Promise<string[]> {
  const unique = [...new Set(ids.map((id) => String(parseDbId(id))))];
  const found = await tvSequenceOf(db, unique);
  if (found.length !== unique.length) {
    throw new AppError(
      "a TV rotation names a dashboard this account does not have",
      422,
      "errors.dashboardTvRotation",
      undefined,
      "tvRotation",
    );
  }
  return unique;
}

export function toPanelDto(r: PanelRow): DashboardPanelDto {
  const parsed = panelQuerySchema.safeParse(r.query);
  return {
    id: String(r.id),
    position: r.position,
    width: (PANEL_WIDTHS as readonly string[]).includes(r.width)
      ? (r.width as PanelWidth)
      : "half",
    title: r.title,
    description: r.description,
    visualization: r.visualization as PanelVisualization,
    query: parsed.success ? parsed.data : null,
    updatedAt: r.updatedAt,
  };
}

// A slug from a name: lowercase ASCII words joined by hyphens. Accents are dropped, not refused, so
// "Operação SAC" becomes "operacao-sac".
export function slugify(name: string): string {
  const s = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return s || "dashboard";
}

function notFound(): NotFoundError {
  return new NotFoundError("dashboard not found", "errors.dashboardNotFound");
}

function panelNotFound(): NotFoundError {
  return new NotFoundError("panel not found", "errors.dashboardPanelNotFound");
}

function slugTaken(slug: string): AppError {
  return new AppError(
    `slug already in use: ${slug}`,
    409,
    "errors.dashboardSlugTaken",
    { slug },
    "slug",
  );
}

function assertFits(query: PanelQuery, visualization: PanelVisualization) {
  if (!queryFitsVisualization(query, visualization)) {
    throw new AppError(
      `a ${visualization} panel cannot draw this grouping`,
      422,
      "errors.dashboardPanelMismatch",
      { visualization },
      "visualization",
    );
  }
}

// A free slug derived from `name` when the caller did not choose one: the name's slug, then
// `-2`, `-3`… A chosen slug that is taken is refused instead (errors.dashboardSlugTaken).
async function freeSlug(db: ScopedDb, name: string): Promise<string> {
  const root = slugify(name);
  // NOTE: each candidate is asked for by itself: a suffix past the 60-character cap shortens the root, so a
  // taken `-2` would not share the root's prefix and a prefix read would miss it.
  for (let i = 1; ; i++) {
    const candidate =
      i === 1 ? root : `${root.slice(0, 60 - String(i).length - 1)}-${i}`;
    const taken = await db.dashboard.findFirst({
      where: { slug: candidate },
      select: { id: true },
    });
    if (!taken) return candidate;
  }
}

function dashboardAudit(d: DashboardDto) {
  return {
    name: d.name,
    slug: d.slug,
    defaultRange: d.defaultRange,
    refreshSeconds: d.refreshSeconds,
    tvRotation: d.tvRotation,
    tvSeconds: d.tvSeconds,
  };
}

function panelAudit(p: DashboardPanelDto) {
  return {
    title: p.title,
    description: p.description,
    width: p.width,
    visualization: p.visualization,
    position: p.position,
    query: p.query,
  };
}

export async function loadPanels(db: ScopedDb, dashboardId: bigint) {
  const rows = await db.dashboardPanel.findMany({
    where: { dashboardId },
    select: PANEL_SELECT,
    orderBy: [{ position: "asc" }, { id: "asc" }],
  });
  return rows.map(toPanelDto);
}

export async function listDashboards(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<(DashboardDto & { panelCount: number })[]> {
  const rows = await runScopedOn(base, ctx, (db) =>
    db.dashboard.findMany({
      select: { ...DASHBOARD_SELECT, _count: { select: { panels: true } } },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }),
  );
  return rows.map((r) => ({
    ...toDashboardDto(r),
    panelCount: r._count.panels,
  }));
}

// One dashboard with its panels, by id (a bigint) or by slug (a string).
export async function getDashboard(
  ctx: TenantContext,
  key: bigint | string,
  base: PrismaClient = basePrisma,
): Promise<DashboardWithPanelsDto> {
  return runScopedOn(base, ctx, async (db) => {
    const row = await findDashboard(db, key);
    if (!row) throw notFound();
    const dto = toDashboardDto(row);
    return {
      ...dto,
      panels: await loadPanels(db, row.id),
      tvSequence: await tvSequenceOf(db, dto.tvRotation),
    };
  });
}

// A bigint is an id; a string is a slug, never read as an id, so a slug made only of digits still
// opens its own dashboard.
function findDashboard(db: ScopedDb, key: bigint | string) {
  return db.dashboard.findFirst({
    where: typeof key === "bigint" ? { id: key } : { slug: key },
    select: DASHBOARD_SELECT,
  });
}

export async function createDashboard(
  ctx: TenantContext,
  input: DashboardCreate,
  base: PrismaClient = basePrisma,
): Promise<DashboardWithPanelsDto> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const data = parseInput(dashboardCreateSchema, input);
  try {
    return await runScopedOn(base, ctx, async (db) => {
      // NOTE: one creation at a time per account, so the count below and the slug picked after it
      // cannot be read by two requests at once.
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':dashboards', 0))`;
      if ((await db.dashboard.count()) >= MAX_DASHBOARDS) {
        throw new AppError(
          `an account holds at most ${MAX_DASHBOARDS} dashboards`,
          422,
          "errors.dashboardLimit",
          { max: MAX_DASHBOARDS },
        );
      }
      const slug = data.slug ?? (await freeSlug(db, data.name));
      const row = await db.dashboard.create({
        data: {
          tenantId,
          name: data.name,
          slug,
          ...(data.defaultRange ? { defaultRange: data.defaultRange } : {}),
          ...(data.refreshSeconds !== undefined
            ? { refreshSeconds: data.refreshSeconds }
            : {}),
        },
        select: DASHBOARD_SELECT,
      });
      const dto = toDashboardDto(row);
      await auditMutation(db, ctx, {
        action: "dashboard.create",
        target: `dashboard:${dto.id}`,
        after: dashboardAudit(dto),
      });
      return { ...dto, panels: [], tvSequence: [] };
    });
  } catch (error) {
    if (isUniqueViolation(error))
      throw slugTaken(data.slug ?? slugify(data.name));
    throw error;
  }
}

export async function updateDashboard(
  ctx: TenantContext,
  id: bigint,
  patch: DashboardUpdate,
  base: PrismaClient = basePrisma,
): Promise<DashboardWithPanelsDto> {
  const data = parseInput(dashboardUpdateSchema, patch);
  try {
    return await runScopedOn(base, ctx, async (db) => {
      const current = await db.dashboard.findUnique({
        where: { id },
        select: DASHBOARD_SELECT,
      });
      if (!current) throw notFound();
      const row = await db.dashboard.update({
        where: { id },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.slug !== undefined ? { slug: data.slug } : {}),
          ...(data.defaultRange !== undefined
            ? { defaultRange: data.defaultRange }
            : {}),
          ...(data.refreshSeconds !== undefined
            ? { refreshSeconds: data.refreshSeconds }
            : {}),
          ...(data.tvRotation !== undefined
            ? {
                tvRotation: (await assertTvRotation(db, data.tvRotation)).map(
                  (id) => parseDbId(id) as bigint,
                ),
              }
            : {}),
          ...(data.tvSeconds !== undefined
            ? { tvSeconds: data.tvSeconds }
            : {}),
        },
        select: DASHBOARD_SELECT,
      });
      const dto = toDashboardDto(row);
      // The editor sends its whole form on every save: a save that moved nothing is not a change.
      const before = dashboardAudit(toDashboardDto(current));
      const after = dashboardAudit(dto);
      if (projectionMoved(before, after)) {
        await auditMutation(db, ctx, {
          action: "dashboard.update",
          target: `dashboard:${dto.id}`,
          before,
          after,
        });
      }
      return {
        ...dto,
        panels: await loadPanels(db, id),
        tvSequence: await tvSequenceOf(db, dto.tvRotation),
      };
    });
  } catch (error) {
    if (isUniqueViolation(error) && data.slug) throw slugTaken(data.slug);
    throw error;
  }
}

export async function deleteDashboard(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, async (db) => {
    const current = await db.dashboard.findUnique({
      where: { id },
      select: DASHBOARD_SELECT,
    });
    const res = await db.dashboard.deleteMany({ where: { id } });
    if (res.count === 0 || !current) throw notFound();
    await auditMutation(db, ctx, {
      action: "dashboard.delete",
      target: `dashboard:${String(id)}`,
      before: dashboardAudit(toDashboardDto(current)),
    });
  });
}

// Takes the dashboard's row lock for the rest of the transaction, or answers 404. Every write that
// reads the panel list and then changes it (add, reorder, remove) holds it, so two of them cannot both
// see 39 panels and add the 40th and 41st, or reorder a list a concurrent remove just shortened.
async function lockDashboard(db: ScopedDb, dashboardId: bigint): Promise<void> {
  const rows = await db.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM dashboards WHERE id = ${dashboardId} FOR UPDATE`;
  if (rows.length === 0) throw notFound();
}

// A source id in its canonical form, so "0001" and "1" are one source to the in-use check that reads
// the stored text.
function canonicalQuery(query: PanelQuery): PanelQuery {
  if (query.source !== "http") return query;
  const id = parseDbId(query.sourceId);
  return id === null ? query : { ...query, sourceId: String(id) };
}

// The occurrence monitor a saved panel reads, written into its query: the one it names, which must be
// this account's, or the account's first when it names none, so a later monitor put ahead of it does
// not move the panel. An account with no monitor yet saves the query as it came, and reads empty.
async function pinnedMonitor(
  db: ScopedDb,
  tenantId: bigint,
  query: PanelQuery,
): Promise<PanelQuery> {
  if (query.source !== "occurrences") return query;
  if (query.monitorId !== undefined) {
    const id = parseDbId(query.monitorId);
    const monitor = id === null ? null : await monitorOn(db, tenantId, id);
    if (!monitor) {
      throw new AppError(
        "the panel's occurrence monitor does not exist",
        422,
        "errors.dashboardMonitorMissing",
      );
    }
    return { ...query, monitorId: String(monitor.id) };
  }
  const first = await firstMonitorOn(db, tenantId);
  return first ? { ...query, monitorId: String(first.id) } : query;
}

export async function createPanel(
  ctx: TenantContext,
  dashboardId: bigint,
  input: PanelCreate,
  base: PrismaClient = basePrisma,
): Promise<DashboardPanelDto> {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  const tenantId = ctx.tenantId;
  const data = parseInput(panelCreateSchema, input);
  assertFits(data.query, data.visualization);
  return runScopedOn(base, ctx, async (db) => {
    await lockDashboard(db, dashboardId);
    if (data.query.source === "http") {
      await assertSourceUsable(db, data.query.sourceId);
    }
    data.query = await pinnedMonitor(db, tenantId, canonicalQuery(data.query));
    const count = await db.dashboardPanel.count({ where: { dashboardId } });
    if (count >= MAX_PANELS) {
      throw new AppError(
        `a dashboard holds at most ${MAX_PANELS} panels`,
        422,
        "errors.dashboardPanelLimit",
        { max: MAX_PANELS },
      );
    }
    const last = await db.dashboardPanel.findFirst({
      where: { dashboardId },
      orderBy: { position: "desc" },
      select: { position: true },
    });
    const row = await db.dashboardPanel.create({
      data: {
        tenantId,
        dashboardId,
        position: (last?.position ?? -1) + 1,
        width: data.width ?? "half",
        title: data.title,
        description: data.description ?? null,
        visualization: data.visualization,
        query: data.query as Prisma.InputJsonValue,
      },
      select: PANEL_SELECT,
    });
    const dto = toPanelDto(row);
    await auditMutation(db, ctx, {
      action: "dashboard_panel.create",
      target: `dashboard_panel:${dto.id}`,
      after: { dashboardId: String(dashboardId), ...panelAudit(dto) },
    });
    return dto;
  });
}

export async function updatePanel(
  ctx: TenantContext,
  dashboardId: bigint,
  panelId: bigint,
  patch: PanelUpdate,
  base: PrismaClient = basePrisma,
): Promise<DashboardPanelDto> {
  const data = parseInput(panelUpdateSchema, patch);
  return runScopedOn(base, ctx, async (db) => {
    // NOTE: under the dashboard's lock, so two partial updates (one the query, one the visualization)
    // cannot each pass the fit check against the row as it was and together save a pair that does
    // not fit.
    await lockDashboard(db, dashboardId);
    const current = await db.dashboardPanel.findFirst({
      where: { id: panelId, dashboardId },
      select: PANEL_SELECT,
    });
    if (!current) throw panelNotFound();
    const before = toPanelDto(current);
    const query = data.query ?? before.query;
    const visualization = data.visualization ?? before.visualization;
    if (query) assertFits(query, visualization);
    if (data.query?.source === "http") {
      await assertSourceUsable(db, data.query.sourceId);
    }
    if (data.query) {
      if (ctx.tenantId === null) throw new AppError("tenant required", 400);
      data.query = await pinnedMonitor(
        db,
        ctx.tenantId,
        canonicalQuery(data.query),
      );
    }
    const row = await db.dashboardPanel.update({
      where: { id: panelId },
      data: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.description !== undefined
          ? { description: data.description }
          : {}),
        ...(data.width !== undefined ? { width: data.width } : {}),
        ...(data.visualization !== undefined
          ? { visualization: data.visualization }
          : {}),
        ...(data.query !== undefined
          ? { query: data.query as Prisma.InputJsonValue }
          : {}),
      },
      select: PANEL_SELECT,
    });
    const dto = toPanelDto(row);
    if (projectionMoved(panelAudit(before), panelAudit(dto))) {
      await auditMutation(db, ctx, {
        action: "dashboard_panel.update",
        target: `dashboard_panel:${dto.id}`,
        before: panelAudit(before),
        after: panelAudit(dto),
      });
    }
    return dto;
  });
}

export async function deletePanel(
  ctx: TenantContext,
  dashboardId: bigint,
  panelId: bigint,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, ctx, async (db) => {
    await lockDashboard(db, dashboardId);
    const current = await db.dashboardPanel.findFirst({
      where: { id: panelId, dashboardId },
      select: PANEL_SELECT,
    });
    if (!current) throw panelNotFound();
    await db.dashboardPanel.delete({ where: { id: panelId } });
    await auditMutation(db, ctx, {
      action: "dashboard_panel.delete",
      target: `dashboard_panel:${String(panelId)}`,
      before: panelAudit(toPanelDto(current)),
    });
  });
}

export const panelOrderSchema = z
  .array(z.string().regex(/^\d{1,19}$/))
  .max(MAX_PANELS);

// The whole order at once: the list must name every panel of the dashboard exactly once, so two
// editors racing cannot leave two panels on one position.
export async function reorderPanels(
  ctx: TenantContext,
  dashboardId: bigint,
  order: string[],
  base: PrismaClient = basePrisma,
): Promise<DashboardPanelDto[]> {
  const ids = parseInput(panelOrderSchema, order, "order");
  return runScopedOn(base, ctx, async (db) => {
    await lockDashboard(db, dashboardId);
    const panels = await db.dashboardPanel.findMany({
      where: { dashboardId },
      select: { id: true },
      orderBy: [{ position: "asc" }, { id: "asc" }],
    });
    const prior = panels.map((p) => String(p.id));
    const existing = new Map(panels.map((p) => [String(p.id), p.id]));
    if (
      ids.length !== existing.size ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !existing.has(id))
    ) {
      throw new AppError(
        "the order must list every panel exactly once",
        422,
        "errors.dashboardPanelOrder",
        undefined,
        "order",
      );
    }
    for (const [position, key] of ids.entries()) {
      const id = existing.get(key);
      if (id === undefined) continue;
      await db.dashboardPanel.update({
        where: { id },
        data: { position },
      });
    }
    if (projectionMoved(prior, ids)) {
      await auditMutation(db, ctx, {
        action: "dashboard.reorder",
        target: `dashboard:${String(dashboardId)}`,
        before: { order: prior },
        after: { order: ids },
      });
    }
    return loadPanels(db, dashboardId);
  });
}

// A saved panel's figures over a window: the panel's lookup and its read run in one transaction on the
// metrics pool, under the request's metrics budget, so a panel answers while turns hold the main pool.
// `result` is null, and `broken` true, when the stored query no longer parses.
export async function readPanelData(
  ctx: TenantContext,
  dashboardId: bigint,
  panelId: bigint,
  window: PanelWindow,
  base: PrismaClient = metricsPrisma,
  httpDeps?: HttpSourceDeps,
): Promise<{
  result: PanelResult | null;
  broken: boolean;
  // The definition the figures were computed from, read in the same transaction: a screen that loaded
  // the panel before someone changed it draws these figures with this, never with its own copy.
  panel: DashboardPanelDto;
}> {
  assertPanelWindow(window);
  return settlePanelData(
    await runMetricsScoped(base, ctx, (db) =>
      panelDataOn(db, dashboardId, panelId, window),
    ),
    httpDeps,
  );
}

// An HTTP panel's request, after the transaction that read its definition (./query.ts, settlePanel).
export async function settlePanelData<
  T extends { result: PanelOutcome | null },
>(
  data: T,
  httpDeps?: HttpSourceDeps,
): Promise<Omit<T, "result"> & { result: PanelResult | null }> {
  return {
    ...data,
    result: data.result && (await settlePanel(data.result, httpDeps)),
  };
}

// The read itself, inside a transaction the caller opened: the console's above, and a viewer's
// (./viewers.ts), whose access check runs in the same transaction as the figures it lets through.
export async function panelDataOn(
  db: ScopedDb,
  dashboardId: bigint,
  panelId: bigint,
  window: PanelWindow,
): Promise<{
  result: PanelOutcome | null;
  broken: boolean;
  panel: DashboardPanelDto;
}> {
  const row = await db.dashboardPanel.findFirst({
    where: { id: panelId, dashboardId },
    select: PANEL_SELECT,
  });
  if (!row) throw panelNotFound();
  const panel = toPanelDto(row);
  if (!panel.query) return { result: null, broken: true, panel };
  const result = await panelResultOn(db, panel.query, window);
  const rows = rowThemesQuery(panel.query);
  return {
    result:
      rows &&
      result.kind === "groups" &&
      (await rowMonitorsOn(db, rows)).length > 0
        ? { ...result, rowThemes: true }
        : result,
    broken: false,
    panel,
  };
}

// An occurrences panel's theme and its conversations (docs/dashboards.md, "Theme conversations"): the
// panel names the monitor, and a theme of any other monitor answers as no theme. `contacts` is the
// reader's right to who the contact is, decided by the caller (a console member always, an embed link
// by its own setting).
export async function panelThemeConversationsOn(
  db: ScopedDb,
  dashboardId: bigint,
  panelId: bigint,
  themeId: bigint,
  opts: {
    contacts: boolean;
    reference?: ThemeReferenceFilter;
    period?: ThemePeriod;
    episode?: bigint;
    // The monitor of a row's theme, on a panel grouped by an attribute.
    monitor?: string;
  },
): Promise<ThemeConversationList> {
  const row = await db.dashboardPanel.findFirst({
    where: { id: panelId, dashboardId },
    select: PANEL_SELECT,
  });
  if (!row) throw panelNotFound();
  const query = toPanelDto(row).query;
  // A row of a panel grouped by an attribute opens a theme of the monitor it names, one that reads the
  // panel's inboxes (docs/dashboards.md, "Themes of a row").
  const rows = rowThemesQuery(query);
  if (rows && opts.monitor !== undefined) {
    const monitor = await rowMonitorOn(db, rows, opts.monitor);
    return themeConversationsOn(
      db,
      monitor.tenantId,
      monitor.id,
      themeId,
      opts,
    );
  }
  if (query?.source !== "occurrences")
    throw new AppError(
      "the panel does not read an occurrence monitor",
      422,
      "errors.dashboardPanelNotOccurrences",
    );
  const { tenant, monitor } = await occurrencesMonitorOn(db, query);
  if (!tenant || !monitor)
    throw new AppError(
      "theme not found",
      404,
      "errors.occurrenceThemeNotFound",
    );
  return themeConversationsOn(db, tenant.id, monitor.id, themeId, opts);
}

// The console's read: a member of the account sees who the contacts are.
export async function readPanelThemeConversations(
  ctx: TenantContext,
  dashboardId: bigint,
  panelId: bigint,
  themeId: bigint,
  ask: ThemeListAsk = {},
  base: PrismaClient = metricsPrisma,
): Promise<ThemeConversationList> {
  return runMetricsScoped(base, ctx, (db) =>
    panelThemeConversationsOn(db, dashboardId, panelId, themeId, {
      contacts: true,
      ...ask,
    }),
  );
}

// What a route or a tool asks of the list: the span (a period, or one flag episode of the theme) and
// the reference filter.
export interface ThemeListAsk {
  reference?: ThemeReferenceFilter;
  period?: ThemePeriod;
  episode?: bigint;
  monitor?: string;
}

// The routes and the tool validate `period` by their schemas; it arrives as one of THEME_PERIODS. An
// episode replaces the period, so asking for both is a contradiction and is refused.
export function themeListAskOf(q: {
  reference?: string | undefined;
  noReference?: boolean | string | undefined;
  period?: ThemePeriod | undefined;
  episode?: string | undefined;
  monitor?: string | undefined;
}): ThemeListAsk {
  const reference = themeReferenceFilterOf(q);
  const monitor =
    q.monitor === undefined ? {} : { monitor: String(requireDbId(q.monitor)) };
  if (q.episode !== undefined) {
    if (q.period !== undefined)
      throw new AppError(
        "period and episode cannot be combined",
        422,
        "errors.dashboardThemeSpanConflict",
      );
    return { reference, episode: requireDbId(q.episode), ...monitor };
  }
  return q.period === undefined
    ? { reference, ...monitor }
    : { reference, period: q.period, ...monitor };
}

// The occurrence themes of one row of a panel grouped by an attribute (docs/dashboards.md, "Themes of
// a row"), inside a transaction the caller opened: the console's below, and a viewer's.
export async function panelRowThemesOn(
  db: ScopedDb,
  dashboardId: bigint,
  panelId: bigint,
  window: PanelWindow,
  value: string,
): Promise<RowThemes> {
  assertPanelWindow(window);
  const row = await db.dashboardPanel.findFirst({
    where: { id: panelId, dashboardId },
    select: PANEL_SELECT,
  });
  if (!row) throw panelNotFound();
  return rowThemesOn(db, toPanelDto(row).query, window, value);
}

export async function readPanelRowThemes(
  ctx: TenantContext,
  dashboardId: bigint,
  panelId: bigint,
  window: PanelWindow,
  value: string,
  base: PrismaClient = metricsPrisma,
): Promise<RowThemes> {
  return runMetricsScoped(base, ctx, (db) =>
    panelRowThemesOn(db, dashboardId, panelId, window, value),
  );
}

// The list's filter as a route or a tool states it: `reference` keeps one canonical name, `noReference`
// the conversations with none; both at once is a contradiction and is refused.
export function themeReferenceFilterOf(q: {
  reference?: string | undefined;
  noReference?: boolean | string | undefined;
}): ThemeReferenceFilter {
  const none = q.noReference === true || q.noReference === "true";
  const name = q.reference?.trim();
  if (none && name)
    throw new AppError(
      "reference and noReference cannot be combined",
      422,
      "errors.dashboardThemeFilterConflict",
    );
  if (none) return { kind: "none" };
  if (name) return { kind: "value", name };
  return { kind: "all" };
}
