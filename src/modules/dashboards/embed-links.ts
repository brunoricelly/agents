import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import config from "@/config";
import { AppError, NotFoundError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import { runScopedOn, type ScopedDb, type TenantContext } from "@/lib/tenancy";
import { auditMutation } from "@/modules/audit/service";
import { resolveTenant } from "./viewers";

// EMBED LINKS (docs/dashboards.md, "Embed links"). A link that opens one dashboard inside another
// app's iframe with no sign-in of its own: a Chatwoot Dashboard App is a URL in a frame, so the only
// credential it can carry is the URL. The token rides in the fragment (`#embed=<token>`), which the
// browser never sends, so it reaches no access log, proxy or Referer; the page moves it into a request
// header. Only its sha256 is stored, and it is shown once, at creation and at each rotation. A link
// reads its own dashboard and nothing else, and the dashboard's page is frameable only by the link's
// origins (`frameAncestorsFor`, read by the document route in src/app.ts).

// The request header the embedded page sends the token in. No cookie: inside an iframe a cookie is
// third-party, and browsers refuse it.
export const EMBED_HEADER = "x-dashboard-embed";

export const MAX_EMBED_LINKS = 20;
export const MAX_EMBED_ORIGINS = 10;
export const MAX_EMBED_LABEL = 100;

// How often a link's "last used" is rewritten: the page refreshes its panels every minute.
const USED_GRANULARITY_MS = 60_000;

function linkNotFound(): NotFoundError {
  return new NotFoundError(
    "embed link not found",
    "errors.dashboardEmbedLinkNotFound",
  );
}

function dashboardNotFound(): NotFoundError {
  return new NotFoundError("dashboard not found", "errors.dashboardNotFound");
}

function originInvalid(entry: string): AppError {
  return new AppError(
    `invalid embed origin: ${entry}`,
    422,
    "errors.dashboardEmbedOriginInvalid",
    { entry },
    "origins",
  );
}

export function embedTokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// An origin a link may be framed by: https, a host and nothing else. No path, query, fragment,
// credentials or wildcard, because `frame-ancestors` would read a wildcard as one, and a path does not
// narrow what frames a page. A trailing slash is the same origin and is dropped.
export function normalizeEmbedOrigin(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== "/") return null;
  // An empty query or fragment (`https://a.example.com?`) parses to none, and is still not an origin.
  if (/[?#]/.test(value)) return null;
  // The host as parsed, not as typed: `%2a` decodes to a `*` the raw check never saw. A host is
  // letters, digits, dots and hyphens (an international name arrives in punycode), and a port.
  if (!/^[a-z0-9.-]+(?::\d+)?$/.test(url.host)) return null;
  return url.origin;
}

export const embedLinkCreateSchema = z
  .object({
    label: z.string().trim().min(1).max(MAX_EMBED_LABEL),
    origins: z.array(z.string()).min(1).max(MAX_EMBED_ORIGINS),
    showContactData: z.boolean().optional(),
  })
  .strict();

export type EmbedLinkCreate = z.input<typeof embedLinkCreateSchema>;

export function parseEmbedLinkCreate(input: unknown): {
  label: string;
  origins: string[];
  showContactData: boolean;
} {
  const raw = parseInput(embedLinkCreateSchema, input);
  const origins = new Set<string>();
  for (const entry of raw.origins) {
    const origin = normalizeEmbedOrigin(entry);
    if (!origin) throw originInvalid(entry);
    origins.add(origin);
  }
  return {
    label: raw.label,
    origins: [...origins].sort(),
    showContactData: raw.showContactData ?? false,
  };
}

export interface EmbedLinkDto {
  id: string;
  label: string;
  origins: string[];
  // Whether a read through it carries the contacts' identity (docs/dashboards.md, "Theme conversations").
  showContactData: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
}

// What creating or rotating a link answers, the only answer that ever carries the token: inside the
// full link, and its TV mode's, so what is copied is what the Dashboard App takes.
export interface EmbedLinkIssued {
  link: EmbedLinkDto;
  url: string;
  tvUrl: string;
}

const LINK_SELECT = {
  id: true,
  label: true,
  origins: true,
  showContactData: true,
  createdAt: true,
  lastUsedAt: true,
} as const;

function toDto(row: {
  id: bigint;
  label: string;
  origins: string[];
  showContactData: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
}): EmbedLinkDto {
  return {
    id: String(row.id),
    label: row.label,
    origins: row.origins,
    showContactData: row.showContactData,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

async function addressOf(db: ScopedDb, dashboardId: bigint) {
  const dashboard = await db.dashboard.findFirst({
    where: { id: dashboardId },
    select: { slug: true },
  });
  if (!dashboard) throw dashboardNotFound();
  // The account's own row: `tenants` is under RLS, and this transaction is scoped to it.
  const tenant = await db.tenant.findFirstOrThrow({ select: { slug: true } });
  return `/d/${tenant.slug}/${dashboard.slug}`;
}

function issued(address: string, token: string, row: EmbedLinkDto) {
  const base = config.publicUrl.replace(/\/+$/, "");
  return {
    link: row,
    url: `${base}${address}#embed=${token}`,
    tvUrl: `${base}${address}/tv#embed=${token}`,
  };
}

// The links of a dashboard that still open it, oldest first. Never the token: only its hash is kept.
export async function listEmbedLinksOn(
  db: ScopedDb,
  dashboardId: bigint,
): Promise<EmbedLinkDto[]> {
  const rows = await db.dashboardEmbedLink.findMany({
    where: { dashboardId, revokedAt: null },
    select: LINK_SELECT,
    orderBy: { createdAt: "asc" },
  });
  return rows.map(toDto);
}

export async function createEmbedLink(
  ctx: TenantContext,
  dashboardId: bigint,
  input: unknown,
  base: PrismaClient = basePrisma,
): Promise<EmbedLinkIssued> {
  const parsed = parseEmbedLinkCreate(input);
  return runScopedOn(base, ctx, async (db) => {
    const address = await addressOf(db, dashboardId);
    // The dashboard's row lock, held to the insert: two creates at 19 live links cannot both count 19.
    await db.$queryRaw`SELECT id FROM dashboards WHERE id = ${dashboardId} FOR UPDATE`;
    const live = await db.dashboardEmbedLink.count({
      where: { dashboardId, revokedAt: null },
    });
    if (live >= MAX_EMBED_LINKS) {
      throw new AppError(
        `a dashboard holds at most ${MAX_EMBED_LINKS} embed links`,
        422,
        "errors.dashboardEmbedLinkLimit",
        { max: MAX_EMBED_LINKS },
      );
    }
    const token = newToken();
    const row = await db.dashboardEmbedLink.create({
      data: {
        tenantId: ctx.tenantId,
        dashboardId,
        label: parsed.label,
        origins: parsed.origins,
        showContactData: parsed.showContactData,
        tokenHash: embedTokenHash(token),
      } as Prisma.DashboardEmbedLinkUncheckedCreateInput,
      select: LINK_SELECT,
    });
    await auditMutation(db, ctx, {
      action: "dashboard_embed.create",
      target: `dashboard:${dashboardId}`,
      after: {
        id: String(row.id),
        label: row.label,
        origins: row.origins,
        showContactData: row.showContactData,
      },
    });
    return issued(address, token, toDto(row));
  });
}

async function liveLink(db: ScopedDb, dashboardId: bigint, linkId: bigint) {
  const link = await db.dashboardEmbedLink.findFirst({
    where: { id: linkId, dashboardId, revokedAt: null },
    select: { id: true, label: true },
  });
  if (!link) throw linkNotFound();
  return link;
}

// A new token on the same link: the old one stops on its next request, and the label, the origins and
// the history stay.
export async function rotateEmbedLink(
  ctx: TenantContext,
  dashboardId: bigint,
  linkId: bigint,
  base: PrismaClient = basePrisma,
): Promise<EmbedLinkIssued> {
  return runScopedOn(base, ctx, async (db) => {
    const address = await addressOf(db, dashboardId);
    const link = await liveLink(db, dashboardId, linkId);
    const token = newToken();
    const row = await db.dashboardEmbedLink.update({
      where: { id: link.id },
      data: { tokenHash: embedTokenHash(token) },
      select: LINK_SELECT,
    });
    await auditMutation(db, ctx, {
      action: "dashboard_embed.rotate",
      target: `dashboard:${dashboardId}`,
      after: { id: String(row.id), label: row.label },
    });
    return issued(address, token, toDto(row));
  });
}

export const embedLinkUpdateSchema = z
  .object({ showContactData: z.boolean() })
  .strict();

// The link's own settings: today, whether it carries contact data. The token, the label and the
// origins stay.
export async function updateEmbedLink(
  ctx: TenantContext,
  dashboardId: bigint,
  linkId: bigint,
  input: unknown,
  base: PrismaClient = basePrisma,
): Promise<EmbedLinkDto> {
  const parsed = parseInput(embedLinkUpdateSchema, input);
  return runScopedOn(base, ctx, async (db) => {
    const link = await liveLink(db, dashboardId, linkId);
    const before = await db.dashboardEmbedLink.findUniqueOrThrow({
      where: { id: link.id },
      select: { showContactData: true },
    });
    // A save that moves nothing writes no row, as everywhere in the trail.
    if (before.showContactData === parsed.showContactData)
      return toDto(
        await db.dashboardEmbedLink.findUniqueOrThrow({
          where: { id: link.id },
          select: LINK_SELECT,
        }),
      );
    const row = await db.dashboardEmbedLink.update({
      where: { id: link.id },
      data: { showContactData: parsed.showContactData },
      select: LINK_SELECT,
    });
    await auditMutation(db, ctx, {
      action: "dashboard_embed.update",
      target: `dashboard:${dashboardId}`,
      before: { id: String(link.id), showContactData: before.showContactData },
      after: { id: String(row.id), showContactData: row.showContactData },
    });
    return toDto(row);
  });
}

export async function revokeEmbedLink(
  ctx: TenantContext,
  dashboardId: bigint,
  linkId: bigint,
  base: PrismaClient = basePrisma,
): Promise<{ revoked: true; id: string }> {
  return runScopedOn(base, ctx, async (db) => {
    const link = await liveLink(db, dashboardId, linkId);
    await db.dashboardEmbedLink.update({
      where: { id: link.id },
      data: { revokedAt: new Date() },
    });
    await auditMutation(db, ctx, {
      action: "dashboard_embed.revoke",
      target: `dashboard:${dashboardId}`,
      after: { id: String(link.id), label: link.label },
    });
    return { revoked: true, id: String(link.id) };
  });
}

// The live link a token names in the transaction's tenant, or null: unknown, revoked, rotated away, or
// of another tenant (RLS hides it). The caller checks it names the dashboard being read.
export async function embedLinkOn(
  db: ScopedDb,
  token: string,
): Promise<{
  id: bigint;
  dashboardId: bigint;
  label: string;
  showContactData: boolean;
} | null> {
  if (!token) return null;
  const link = await db.dashboardEmbedLink.findUnique({
    where: { tokenHash: embedTokenHash(token) },
    select: {
      id: true,
      dashboardId: true,
      label: true,
      showContactData: true,
      revokedAt: true,
    },
  });
  if (!link || link.revokedAt) return null;
  return {
    id: link.id,
    dashboardId: link.dashboardId,
    label: link.label,
    showContactData: link.showContactData,
  };
}

// Counts a read through the link: its "last used", rewritten at most once a minute.
export async function touchEmbedLink(db: ScopedDb, linkId: bigint) {
  const now = new Date();
  await db.dashboardEmbedLink.updateMany({
    where: {
      id: linkId,
      OR: [
        { lastUsedAt: null },
        { lastUsedAt: { lt: new Date(now.getTime() - USED_GRANULARITY_MS) } },
      ],
    },
    data: { lastUsedAt: now },
  });
}

// The origins that may frame a dashboard's public page: the union of its live links' origins. Empty
// when the address names no account, no dashboard, or a dashboard with no link, and then the page
// keeps refusing to be framed like every other response of the app. The document request carries no
// token (it is in the fragment), so the page is frameable by every link of the dashboard at once.
export async function frameAncestorsFor(
  tenantSlug: string,
  dashboardSlug: string,
  base: PrismaClient = basePrisma,
): Promise<string[]> {
  const tenant = await resolveTenant(tenantSlug, base);
  if (!tenant) return [];
  return runScopedOn(
    base,
    {
      tenantId: tenant.id,
      userId: null,
      role: "AGENT",
      actorType: "dashboard_viewer",
    },
    async (db) => {
      const dashboard = await db.dashboard.findFirst({
        where: { slug: dashboardSlug },
        select: { id: true },
      });
      if (!dashboard) return [];
      const links = await db.dashboardEmbedLink.findMany({
        where: { dashboardId: dashboard.id, revokedAt: null },
        select: { origins: true },
      });
      return [...new Set(links.flatMap((l) => l.origins))].sort();
    },
  );
}

// The document's Content-Security-Policy with `frame-ancestors` naming `origins` in place of the
// app's own `'self'`. Every other directive is kept as helmet wrote it.
export function withFrameAncestors(csp: string, origins: string[]): string {
  const directive = `frame-ancestors 'self' ${origins.join(" ")}`;
  const parts = csp
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p && !/^frame-ancestors(\s|$)/i.test(p));
  return [...parts, directive].join(";");
}
