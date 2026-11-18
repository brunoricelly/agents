import { z } from "zod";
import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { parseDbId } from "@/lib/db-id";
import { AppError, NotFoundError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import { isUniqueViolation } from "@/lib/pg-error";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { metricsDeadline } from "@/modules/analytics/budget";
import { redactEndpoint } from "@/modules/audit/projection";
import { auditMutation, projectionMoved } from "@/modules/audit/service";
import { readableVaultRef, requireVaultRefFor } from "@/modules/vault/service";
import {
  type DataSource,
  fillWindow,
  type HttpSourceDeps,
  type SourceHeader,
  testSource,
} from "./http-source";
import { assertPanelWindow, type PanelWindow } from "./query";
import { CACHE_SECONDS_RANGE } from "./source-ranges";

// HTTP SOURCES (docs/dashboards.md, "HTTP sources"): an account's JSON endpoints that panels read
// from. Pro, with the rest of Dashboards. Admin-only, tenant-scoped (RLS) and audited; the credential
// is a vault reference, and its secret is read only for the request.

export const MAX_DATA_SOURCES = 50;
export const MAX_SOURCE_HEADERS = 20;
export const MAX_CACHE_SECONDS = CACHE_SECONDS_RANGE.max;

export interface DataSourceDto {
  id: string;
  name: string;
  url: string;
  method: "GET" | "POST";
  headers: SourceHeader[];
  body: string | null;
  credentialRef: string | null;
  cacheSeconds: number;
  createdAt: Date;
  updatedAt: Date;
}

// The URL as it will be sent, with a sample window: only https, and a URL once the placeholders are in.
const sampleWindow: PanelWindow = {
  since: new Date(0),
  until: new Date(0),
  tz: "UTC",
};
const sourceUrl = z
  .string()
  .trim()
  .max(2000)
  .refine(
    (v) => {
      const filled = fillWindow(v, sampleWindow, encodeURIComponent);
      return URL.canParse(filled) && new URL(filled).protocol === "https:";
    },
    { message: "must be an https URL" },
  );

const headerName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/);

export const dataSourceCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    url: sourceUrl,
    method: z.enum(["GET", "POST"]).optional(),
    headers: z
      .array(
        z
          .object({
            name: headerName,
            value: z.string().max(2000),
          })
          .strict(),
      )
      .max(MAX_SOURCE_HEADERS)
      .optional(),
    body: z.string().max(10_000).nullable().optional(),
    credentialRef: z.string().max(200).nullable().optional(),
    cacheSeconds: z
      .number()
      .int()
      .min(CACHE_SECONDS_RANGE.min)
      .max(CACHE_SECONDS_RANGE.max)
      .optional(),
  })
  .strict();
export type DataSourceCreate = z.infer<typeof dataSourceCreateSchema>;

export const dataSourceUpdateSchema = dataSourceCreateSchema.partial().strict();
export type DataSourceUpdate = z.infer<typeof dataSourceUpdateSchema>;

const SOURCE_SELECT = {
  id: true,
  tenantId: true,
  name: true,
  url: true,
  method: true,
  headers: true,
  body: true,
  credentialRef: true,
  cacheSeconds: true,
  createdAt: true,
  updatedAt: true,
} as const;

type SourceRow = {
  id: bigint;
  tenantId: bigint;
  name: string;
  url: string;
  method: string;
  headers: unknown;
  body: string | null;
  credentialRef: string | null;
  cacheSeconds: number;
  createdAt: Date;
  updatedAt: Date;
};

function headersOf(v: unknown): SourceHeader[] {
  if (!Array.isArray(v)) return [];
  return v.filter(
    (h): h is SourceHeader =>
      !!h &&
      typeof h === "object" &&
      typeof (h as SourceHeader).name === "string" &&
      typeof (h as SourceHeader).value === "string",
  );
}

function toDto(r: SourceRow): DataSourceDto {
  return {
    id: String(r.id),
    name: r.name,
    url: r.url,
    method: r.method === "POST" ? "POST" : "GET",
    headers: headersOf(r.headers),
    body: r.body,
    // A reader gets only a well-formed reference, never what an unguarded writer may have stored.
    credentialRef: readableVaultRef(r.credentialRef),
    cacheSeconds: r.cacheSeconds,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function toDataSource(r: SourceRow): DataSource {
  return {
    id: r.id,
    tenantId: r.tenantId,
    url: r.url,
    method: r.method === "POST" ? "POST" : "GET",
    headers: headersOf(r.headers),
    body: r.body,
    credentialRef: r.credentialRef,
    cacheSeconds: r.cacheSeconds,
    updatedAt: r.updatedAt,
  };
}

// What the audit log keeps: the shape, never a header's value nor the URL past its host (an admin
// may have pasted a token in either, and the log is kept for good).
function sourceAudit(d: DataSourceDto) {
  return {
    name: d.name,
    url: redactEndpoint(d.url),
    method: d.method,
    headers: d.headers.map((h) => h.name),
    hasBody: d.body !== null,
    credentialRef: d.credentialRef,
    cacheSeconds: d.cacheSeconds,
  };
}

function notFound(): NotFoundError {
  return new NotFoundError(
    "data source not found",
    "errors.dashboardSourceNotFound",
  );
}

function nameTaken(name: string): AppError {
  return new AppError(
    `a data source named ${name} already exists`,
    409,
    "errors.dashboardSourceNameTaken",
    { name },
    "name",
  );
}

function tenantOf(ctx: TenantContext): bigint {
  if (ctx.tenantId === null) throw new AppError("tenant required", 400);
  return ctx.tenantId;
}

async function credentialOf(
  db: ScopedDb,
  ref: string | null | undefined,
): Promise<string | null> {
  if (!ref) return null;
  return requireVaultRefFor(db, ref, "credentialRef", "injectable");
}

export async function findDataSource(
  db: ScopedDb,
  id: bigint,
): Promise<SourceRow | null> {
  return db.dashboardDataSource.findFirst({
    where: { id },
    select: SOURCE_SELECT,
  });
}

export async function listDataSources(
  ctx: TenantContext,
  base: PrismaClient = basePrisma,
): Promise<DataSourceDto[]> {
  return runScopedOn(base, ctx, async (db) =>
    (
      await db.dashboardDataSource.findMany({
        select: SOURCE_SELECT,
        orderBy: { name: "asc" },
      })
    ).map(toDto),
  );
}

export async function getDataSource(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<DataSourceDto> {
  return runScopedOn(base, ctx, async (db) => {
    const row = await findDataSource(db, id);
    if (!row) throw notFound();
    return toDto(row);
  });
}

export async function createDataSource(
  ctx: TenantContext,
  input: DataSourceCreate,
  base: PrismaClient = basePrisma,
): Promise<DataSourceDto> {
  const tenantId = tenantOf(ctx);
  const data = parseInput(dataSourceCreateSchema, input);
  try {
    return await runScopedOn(base, ctx, async (db) => {
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':dashboard_sources', 0))`;
      if ((await db.dashboardDataSource.count()) >= MAX_DATA_SOURCES) {
        throw new AppError(
          `an account holds at most ${MAX_DATA_SOURCES} data sources`,
          422,
          "errors.dashboardSourceLimit",
          { max: MAX_DATA_SOURCES },
        );
      }
      const row = await db.dashboardDataSource.create({
        data: {
          tenantId,
          name: data.name,
          url: data.url,
          method: data.method ?? "GET",
          headers: data.headers ?? [],
          body: data.body ?? null,
          credentialRef: await credentialOf(db, data.credentialRef),
          ...(data.cacheSeconds !== undefined
            ? { cacheSeconds: data.cacheSeconds }
            : {}),
        },
        select: SOURCE_SELECT,
      });
      const dto = toDto(row);
      await auditMutation(db, ctx, {
        action: "dashboard_source.create",
        target: `dashboard_source:${dto.id}`,
        after: sourceAudit(dto),
      });
      return dto;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw nameTaken(data.name);
    throw error;
  }
}

export async function updateDataSource(
  ctx: TenantContext,
  id: bigint,
  input: DataSourceUpdate,
  base: PrismaClient = basePrisma,
): Promise<DataSourceDto> {
  const data = parseInput(dataSourceUpdateSchema, input);
  try {
    return await runScopedOn(base, ctx, async (db) => {
      // Locked before it is read: two edits that overlap would otherwise compare against the same
      // "before", and the second, undoing the first, would audit nothing.
      await db.$queryRaw`SELECT 1 FROM "dashboard_data_sources" WHERE "id" = ${id} FOR UPDATE`;
      const current = await findDataSource(db, id);
      if (!current) throw notFound();
      const before = toDto(current);
      const row = await db.dashboardDataSource.update({
        where: { id },
        data: {
          ...(data.name !== undefined ? { name: data.name } : {}),
          ...(data.url !== undefined ? { url: data.url } : {}),
          ...(data.method !== undefined ? { method: data.method } : {}),
          ...(data.headers !== undefined ? { headers: data.headers } : {}),
          ...(data.body !== undefined ? { body: data.body } : {}),
          ...(data.credentialRef !== undefined
            ? { credentialRef: await credentialOf(db, data.credentialRef) }
            : {}),
          ...(data.cacheSeconds !== undefined
            ? { cacheSeconds: data.cacheSeconds }
            : {}),
        },
        select: SOURCE_SELECT,
      });
      const dto = toDto(row);
      const b = sourceAudit(before);
      const a = sourceAudit(dto);
      // The projection hides header values, the body and the URL past its host, so a change to them
      // alone would leave it still: they are compared in full and named, never shown.
      const hidden = [
        ...(JSON.stringify(before.headers) !== JSON.stringify(dto.headers)
          ? ["headerValues"]
          : []),
        ...(before.body !== dto.body ? ["body"] : []),
        ...(before.url !== dto.url && b.url === a.url ? ["url"] : []),
      ];
      if (projectionMoved(b, a) || hidden.length > 0) {
        await auditMutation(db, ctx, {
          action: "dashboard_source.update",
          target: `dashboard_source:${dto.id}`,
          before: b,
          after: hidden.length > 0 ? { ...a, redactedChanged: hidden } : a,
        });
      }
      return dto;
    });
  } catch (error) {
    if (isUniqueViolation(error) && data.name) throw nameTaken(data.name);
    throw error;
  }
}

// The titles of the panels that read a source, for the refusal that names them.
async function panelsUsing(db: ScopedDb, id: bigint): Promise<string[]> {
  const rows = await db.$queryRaw<{ title: string }[]>`
    SELECT p.title FROM dashboard_panels p
     WHERE p.query->>'source' = 'http' AND p.query->>'sourceId' = ${String(id)}
     ORDER BY p.title`;
  return rows.map((r) => r.title);
}

export async function deleteDataSource(
  ctx: TenantContext,
  id: bigint,
  base: PrismaClient = basePrisma,
): Promise<{ id: string }> {
  return runScopedOn(base, ctx, async (db) => {
    // NOTE: under the lock a panel write takes on the account's sources, so a panel saved meanwhile
    // either lands first and is named here, or finds the source gone.
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':dashboard_sources', 0))`;
    const current = await findDataSource(db, id);
    if (!current) throw notFound();
    const panels = await panelsUsing(db, id);
    if (panels.length > 0) {
      throw new AppError(
        `the data source is used by ${panels.length} panel(s): ${panels.join(", ")}`,
        409,
        "errors.dashboardSourceInUse",
        { panels: panels.join(", "), count: panels.length },
      );
    }
    await db.dashboardDataSource.delete({ where: { id } });
    await auditMutation(db, ctx, {
      action: "dashboard_source.delete",
      target: `dashboard_source:${id}`,
      before: sourceAudit(toDto(current)),
    });
    return { id: String(id) };
  });
}

// A panel write that reads a source: the source must be this account's, read under the same lock
// a removal takes.
export async function assertSourceUsable(
  db: ScopedDb,
  sourceId: string,
): Promise<void> {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_setting('app.tenant_id') || ':dashboard_sources', 0))`;
  const id = parseDbId(sourceId);
  const row =
    id === null
      ? null
      : await db.dashboardDataSource.findFirst({
          where: { id },
          select: { id: true },
        });
  if (!row) {
    throw new AppError(
      "the panel's data source does not exist",
      422,
      "errors.dashboardSourceMissing",
      undefined,
      "query",
    );
  }
}

// "Send a request now": the window defaults to the last seven days, as a panel opening on 7d asks.
export async function testDataSource(
  ctx: TenantContext,
  id: bigint,
  window: PanelWindow | null,
  base: PrismaClient = basePrisma,
  deps: HttpSourceDeps = {},
) {
  const row = await runScopedOn(base, ctx, (db) => findDataSource(db, id));
  if (!row) throw notFound();
  const now = Date.now();
  const w = window ?? {
    since: new Date(now - 7 * 86_400_000),
    until: new Date(now),
    tz: "UTC",
  };
  assertPanelWindow(w);
  return testSource(toDataSource(row), w, metricsDeadline(), {
    base,
    ...deps,
  });
}
