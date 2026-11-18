import {
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import type { Prisma, PrismaClient } from "@/../generated/prisma/client";
import { verifyGoogleIdToken } from "@/api/features/auth/google.service";
import { currentLocale } from "@/api/lib/i18n";
import logger from "@/api/lib/logger";
import { isMailEnabled, sendMail } from "@/api/lib/mail";
import { renderEmail } from "@/api/lib/mail/layout";
import basePrisma from "@/api/lib/prisma";
import metricsPrisma from "@/api/lib/prisma-metrics";
import config from "@/config";
import { AppError, NotFoundError, UnauthorizedError } from "@/lib/errors";
import { parseInput } from "@/lib/parse-input";
import {
  asSuperAdminOn,
  runScopedOn,
  type ScopedDb,
  type TenantContext,
  type TxBudget,
} from "@/lib/tenancy";
import {
  isOverMetricsBudget,
  metricsBudget,
  metricsDeadline,
  metricsTooSlow,
  runMetricsScoped,
} from "@/modules/analytics/budget";
import { auditMutation, recordAudit } from "@/modules/audit/service";
import type { ThemeConversationList } from "@/modules/dashboards/theme-conversations";
import {
  type EmbedLinkDto,
  embedLinkOn,
  listEmbedLinksOn,
  touchEmbedLink,
} from "./embed-links";
import { assertPanelWindow, type PanelWindow } from "./query";
import type { RowThemes } from "./row-themes";
import {
  DASHBOARD_SELECT,
  type DashboardWithPanelsDto,
  loadPanels,
  panelDataOn,
  panelRowThemesOn,
  panelThemeConversationsOn,
  settlePanelData,
  type ThemeListAsk,
  toDashboardDto,
  tvSequenceOf,
} from "./service";

// VIEWER ACCESS (docs/dashboards.md, "Viewer access"). A dashboard opens at `/d/<tenant>/<slug>` to
// people OUTSIDE the account: an address or a domain on the dashboard's list signs in with a code sent
// by e-mail, or with Google, and gets a session that reads that dashboard and nothing else. A viewer is
// not a user: no `users` row, no membership, its own cookie with its own path, so no console route and
// no socket ever reads it (the console's session is `fazerai_auth_token`, src/api/lib/auth.ts). The
// list is checked on every read, so removing an address cuts a live session on its next request.

export const VIEWER_COOKIE = "fazerai_dashboard_viewer";
export const VIEWER_SESSION_DAYS = 30;
const VIEWER_SESSION_MS = VIEWER_SESSION_DAYS * 24 * 60 * 60 * 1000;

export const CODE_TTL_MINUTES = 15;
const CODE_TTL_MS = CODE_TTL_MINUTES * 60 * 1000;
// Wrong guesses a code survives. Every live code of the address pays for a wrong guess, so asking for
// a new code does not buy five more guesses at the old one.
export const CODE_MAX_ATTEMPTS = 5;
// Between two codes to the same address of the same account, and how many it gets in 24 hours: the
// list admits whole domains, and the code route is public, so without them it is a way to mail anyone
// at that domain as often as one likes.
export const CODE_COOLDOWN_SECONDS = 50;
export const CODE_DAILY_CAP = 10;

// How often a reader's "last access" is rewritten: the page refreshes its panels every minute.
const SEEN_GRANULARITY_MS = 60_000;

export const MAX_VIEWER_ENTRIES = 200;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// The same shape config.ts accepts for ALLOWED_SIGNUP_DOMAINS.
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

export function normalizeEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

function normalizeDomain(raw: string): string | null {
  const domain = raw.trim().toLowerCase().replace(/^@+/, "");
  return domain.length <= 253 && DOMAIN_RE.test(domain) ? domain : null;
}

export interface ViewerList {
  emails: string[];
  domains: string[];
}

// An address is admitted by its exact entry or by its domain, matched WHOLE: `parceiro.test` admits
// `ana@parceiro.test` and neither `ana@outroparceiro.test` nor `ana@parceiro.test.evil.test`.
export function emailAdmitted(
  email: string,
  list: { viewerEmails: string[]; viewerDomains: string[] },
): boolean {
  if (list.viewerEmails.includes(email)) return true;
  const domain = email.slice(email.lastIndexOf("@") + 1);
  return list.viewerDomains.includes(domain);
}

function signInRefused(): AppError {
  return new AppError(
    "viewer sign-in refused",
    401,
    "errors.dashboardViewerSignInRefused",
  );
}

function methodOff(): NotFoundError {
  return new NotFoundError(
    "sign-in method not configured",
    "errors.dashboardViewerMethodOff",
  );
}

function dashboardNotFound(): NotFoundError {
  return new NotFoundError("dashboard not found", "errors.dashboardNotFound");
}

// What a viewer runs under: the dashboard's tenant, no user, the lowest role. The role only matters to
// the tenancy boundary's SUPER_ADMIN check; RLS is what scopes every statement.
function viewerContext(tenantId: bigint, viewerId?: bigint): TenantContext {
  return {
    tenantId,
    userId: viewerId ?? null,
    role: "AGENT",
    actorType: "dashboard_viewer",
  };
}

export interface ResolvedTenant {
  id: bigint;
  name: string;
}

// The tenant an address names. `tenants` is under RLS (`id = app.tenant_id`), and the address is all a
// visitor has, so this is a fleet read of one row by its unique slug, of the id and the name, and
// nothing else crosses it.
// The shape is the one an account is created with (`tenantCreateSchema`, up to 100 characters), so any
// account's address resolves.
export async function resolveTenant(
  slug: string,
  base: PrismaClient = basePrisma,
  budget?: TxBudget,
): Promise<ResolvedTenant | null> {
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/.test(slug)) return null;
  return asSuperAdminOn(
    base,
    (db) =>
      db.tenant.findUnique({
        where: { slug },
        select: { id: true, name: true },
      }),
    budget,
  );
}

// The methods the sign-in screen offers. The same answer for every address, existing or not: it says
// how this server signs viewers in, not whether a dashboard is there.
export function signInMethods(): {
  code: boolean;
  googleClientId: string | null;
} {
  return {
    code: isMailEnabled(),
    googleClientId: config.googleOAuthEnabled ? config.googleClientId : null,
  };
}

async function admittingDashboard(db: ScopedDb, slug: string, email: string) {
  const dashboard = await db.dashboard.findFirst({
    where: { slug },
    select: { id: true, name: true, viewerEmails: true, viewerDomains: true },
  });
  return dashboard && emailAdmitted(email, dashboard) ? dashboard : null;
}

function codeHash(tenantId: bigint, email: string, code: string): string {
  return createHmac("sha256", config.jwtSecret)
    .update(`dashboard-viewer-code:${tenantId}:${email}:${code}`)
    .digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const CODE_COPY = {
  en: {
    subject: (code: string, dashboard: string) =>
      `${code} is your code for ${dashboard}`,
    heading: "Your sign-in code",
    body: (dashboard: string, brand: string) =>
      `Use this code to open the dashboard "${dashboard}" of ${brand}.`,
    expiry: `It expires in ${CODE_TTL_MINUTES} minutes and works once.`,
    footer:
      "You received this because someone asked for a code for this address on the dashboard's sign-in page. If it was not you, ignore this message.",
  },
  "pt-BR": {
    subject: (code: string, dashboard: string) =>
      `${code} é o seu código para ${dashboard}`,
    heading: "Seu código de acesso",
    body: (dashboard: string, brand: string) =>
      `Use este código para abrir o dashboard "${dashboard}" de ${brand}.`,
    expiry: `Ele vale por ${CODE_TTL_MINUTES} minutos e só pode ser usado uma vez.`,
    footer:
      "Você recebeu esta mensagem porque alguém pediu um código para este endereço na página de acesso do dashboard. Se não foi você, ignore.",
  },
} as const;

function codeEmail(code: string, dashboard: string, brand: string) {
  const copy = CODE_COPY[currentLocale()];
  return renderEmail({
    subject: copy.subject(code, dashboard),
    brandName: brand,
    preheader: copy.expiry,
    blocks: [
      { type: "heading", text: copy.heading },
      { type: "paragraph", text: copy.body(dashboard, brand) },
      { type: "code", text: code },
      { type: "note", text: copy.expiry },
    ],
    footer: copy.footer,
  });
}

// Asks for a code. Says nothing about the outcome: an address off the list, an unknown tenant or
// dashboard, the cooldown and the daily cap all answer exactly like a code that went out, and the
// answer waits for none of it: the admission, the lock, the history and the insert run after it, as
// the mail does, so its time cannot tell an admitted address from any other. Only "this server sends
// no mail" is said, the same for every address. `delivery` settles when all of it is done, a failure
// being a log line; the route drops it, a test awaits it.
export async function requestViewerCode(
  tenantSlug: string,
  dashboardSlug: string,
  rawEmail: string,
  base: PrismaClient = basePrisma,
): Promise<{ delivery: Promise<void> }> {
  if (!isMailEnabled()) throw methodOff();
  const delivery = issueViewerCode(tenantSlug, dashboardSlug, rawEmail, base)
    .then(async (issued) => {
      if (!issued) return;
      await sendMail({ to: issued.email, ...issued.message });
    })
    .catch((error) => {
      logger.error({ error, tenantSlug }, "Dashboard viewer code was not sent");
    });
  return { delivery };
}

async function issueViewerCode(
  tenantSlug: string,
  dashboardSlug: string,
  rawEmail: string,
  base: PrismaClient,
) {
  const email = normalizeEmail(rawEmail);
  if (!email) return null;
  const tenant = await resolveTenant(tenantSlug, base);
  if (!tenant) return null;
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const issued = await runScopedOn(
    base,
    viewerContext(tenant.id),
    async (db) => {
      const dashboard = await admittingDashboard(db, dashboardSlug, email);
      if (!dashboard) return null;
      // One request at a time per address of this account, so the cooldown and the cap below read a
      // count no concurrent request can be adding to.
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dashboard-viewer-code:${tenant.id}:${email}`}, 0))`;
      const now = Date.now();
      const recent = await db.dashboardViewerCode.findMany({
        where: { email, createdAt: { gt: new Date(now - 24 * 3600_000) } },
        select: { createdAt: true },
        orderBy: { createdAt: "desc" },
      });
      const last = recent[0]?.createdAt.getTime();
      if (last !== undefined && now - last < CODE_COOLDOWN_SECONDS * 1000) {
        return null;
      }
      if (recent.length >= CODE_DAILY_CAP) return null;
      await db.dashboardViewerCode.create({
        data: {
          email,
          codeHash: codeHash(tenant.id, email, code),
          expiresAt: new Date(now + CODE_TTL_MS),
        } as Prisma.DashboardViewerCodeUncheckedCreateInput,
      });
      return dashboard;
    },
  );
  if (!issued) return null;
  // Rendered here, inside the request, where its locale is.
  return {
    email,
    tenantId: tenant.id,
    message: codeEmail(code, issued.name, tenant.name),
  };
}

export interface ViewerSessionGrant {
  token: string;
  expiresAt: Date;
}

// Opens a session for an admitted address, in the transaction that admitted it: the viewer row is one
// per address and account, the visit is recorded, and the sign-in goes to the account's audit trail.
async function openSession(
  db: ScopedDb,
  tenantId: bigint,
  dashboardId: bigint,
  email: string,
  method: "code" | "google",
  googleId?: string,
): Promise<ViewerSessionGrant> {
  // One statement, so two first sign-ins of the same address at once both find the row instead of
  // one of them failing on the unique key (an empty-update upsert is a SELECT and then an INSERT).
  await db.$executeRaw`INSERT INTO dashboard_viewers (tenant_id, email, google_id)
    VALUES (${tenantId}::bigint, ${email}::text, ${googleId ?? null}::text)
    ON CONFLICT (tenant_id, email) DO NOTHING`;
  const viewer = await db.dashboardViewer.findUniqueOrThrow({
    where: { tenantId_email: { tenantId, email } },
    select: { id: true, googleId: true },
  });
  if (googleId) {
    // The first Google sign-in binds the account's subject to the address; a different subject later
    // is a different Google account claiming the same address, and is refused.
    // The bind is conditional, so of two first sign-ins with different subjects only one binds, and
    // the other reads the winner and is refused.
    if (!viewer.googleId) {
      await db.dashboardViewer.updateMany({
        where: { id: viewer.id, googleId: null },
        data: { googleId },
      });
      const bound = await db.dashboardViewer.findUniqueOrThrow({
        where: { id: viewer.id },
        select: { googleId: true },
      });
      if (bound.googleId !== googleId) throw signInRefused();
    } else if (viewer.googleId !== googleId) throw signInRefused();
  }
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + VIEWER_SESSION_MS);
  await db.dashboardViewerSession.create({
    data: {
      viewerId: viewer.id,
      tokenHash: tokenHash(token),
      expiresAt,
    } as Prisma.DashboardViewerSessionUncheckedCreateInput,
  });
  await recordAudit(db, tenantId, {
    actorId: viewer.id,
    actorType: "dashboard_viewer",
    action: "dashboard_viewer.sign_in",
    target: `dashboard:${dashboardId}`,
    after: { email, method },
  });
  return { token, expiresAt };
}

export async function verifyViewerCode(
  tenantSlug: string,
  dashboardSlug: string,
  rawEmail: string,
  rawCode: string,
  base: PrismaClient = basePrisma,
): Promise<ViewerSessionGrant> {
  if (!isMailEnabled()) throw methodOff();
  const email = normalizeEmail(rawEmail);
  const code = rawCode.replace(/\s+/g, "");
  if (!email || !/^\d{6}$/.test(code)) throw signInRefused();
  const tenant = await resolveTenant(tenantSlug, base);
  if (!tenant) throw signInRefused();
  const outcome = await runScopedOn(
    base,
    viewerContext(tenant.id),
    async (db) => {
      await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dashboard-viewer-code:${tenant.id}:${email}`}, 0))`;
      const live = await db.dashboardViewerCode.findMany({
        where: {
          email,
          consumedAt: null,
          expiresAt: { gt: new Date() },
          attempts: { lt: CODE_MAX_ATTEMPTS },
        },
        select: { id: true, codeHash: true },
      });
      if (live.length === 0) return null;
      const expected = codeHash(tenant.id, email, code);
      const match = live.find((c) => sameHash(c.codeHash, expected));
      if (!match) {
        await db.dashboardViewerCode.updateMany({
          where: { id: { in: live.map((c) => c.id) } },
          data: { attempts: { increment: 1 } },
        });
        return null;
      }
      // The list is read after the code: a code mailed before the address was removed opens nothing.
      const dashboard = await admittingDashboard(db, dashboardSlug, email);
      if (!dashboard) return null;
      const consumed = await db.dashboardViewerCode.updateMany({
        where: { id: match.id, consumedAt: null },
        data: { consumedAt: new Date() },
      });
      if (consumed.count !== 1) return null;
      return openSession(db, tenant.id, dashboard.id, email, "code");
    },
  );
  // The wrong guess is committed before the refusal: thrown inside, it would roll back its own count.
  if (!outcome) throw signInRefused();
  return outcome;
}

export async function signInViewerWithGoogle(
  tenantSlug: string,
  dashboardSlug: string,
  credential: string,
  base: PrismaClient = basePrisma,
  verify: typeof verifyGoogleIdToken = verifyGoogleIdToken,
): Promise<ViewerSessionGrant> {
  if (!config.googleOAuthEnabled) throw methodOff();
  let profile: Awaited<ReturnType<typeof verifyGoogleIdToken>>;
  try {
    profile = await verify(credential);
  } catch {
    throw signInRefused();
  }
  const email = normalizeEmail(profile.email);
  if (!email || !profile.emailVerified) throw signInRefused();
  const tenant = await resolveTenant(tenantSlug, base);
  if (!tenant) throw signInRefused();
  return runScopedOn(base, viewerContext(tenant.id), async (db) => {
    const dashboard = await admittingDashboard(db, dashboardSlug, email);
    if (!dashboard) throw signInRefused();
    return openSession(
      db,
      tenant.id,
      dashboard.id,
      email,
      "google",
      profile.sub,
    );
  });
}

export interface ViewerPrincipal {
  kind: "viewer";
  tenantId: bigint;
  viewerId: bigint;
  email: string;
}

async function isAccountReader(
  db: ScopedDb,
  tenantId: bigint,
  userId: bigint | undefined,
): Promise<boolean> {
  if (userId === undefined) return false;
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { isSuperAdmin: true },
  });
  if (!user) return false;
  if (user.isSuperAdmin) return true;
  // `tenant_users` is not under RLS: the tenant is named here, or any membership would do.
  const membership = await db.tenantUser.findFirst({
    where: { tenantId, userId, role: "TENANT_ADMIN" },
    select: { userId: true },
  });
  return membership !== null;
}

// The viewer a token names in this tenant, or null: unknown, ended, expired, or of another tenant.
// Two calls, not a nested select: a relation is a statement of its own under one Prisma call, and the
// metrics budget is set per call (src/lib/tenancy/deadline.ts), so a nested viewer would run unbounded.
async function sessionViewerOn(
  db: ScopedDb,
  token: string,
): Promise<{ id: bigint; email: string } | null> {
  const session = await db.dashboardViewerSession.findUnique({
    where: { tokenHash: tokenHash(token) },
    select: { endedAt: true, expiresAt: true, viewerId: true },
  });
  if (!session || session.endedAt || session.expiresAt <= new Date()) {
    return null;
  }
  return db.dashboardViewer.findUnique({
    where: { id: session.viewerId },
    select: { id: true, email: true },
  });
}

// Who reads a dashboard by its address: what the request carries, a viewer session's token and the
// console session's user. The viewer session is tried first; a member of the account who may open the
// dashboard in the console (TENANT_ADMIN, or a SUPER_ADMIN) reads it with no sign-in.
// `embedToken` is an embed link's token (./embed-links.ts), sent by a page framed in another app. A
// request that carries one is read as that link and nothing else, even beside a session: a link that
// does not open this dashboard answers like no reader at all.
export interface DashboardReader {
  viewerToken?: string;
  userId?: bigint;
  embedToken?: string;
}

// Resolves the reader in the transaction that reads, and refuses a dashboard that does not admit it.
// A viewer is refused by the LIST, read here, on every request. Not found and not admitted answer the
// same 404 to a viewer, so the route says nothing about dashboards the list does not open to them.
async function readableDashboard(
  db: ScopedDb,
  tenantId: bigint,
  slug: string,
  reader: DashboardReader,
): Promise<{
  dashboard: { id: bigint; name: string; slug: string };
  viewer: { id: bigint; email: string } | null;
  embed: { id: bigint; label: string; showContactData: boolean } | null;
}> {
  if (reader.embedToken !== undefined) {
    // Wrong, revoked, rotated away, of another account or of another dashboard: all the same 401 a
    // request with no reader gets, for an address that exists or not.
    const link = await embedLinkOn(db, reader.embedToken);
    if (!link) throw new UnauthorizedError();
    const dashboard = await db.dashboard.findFirst({
      where: { id: link.dashboardId, slug },
      select: { id: true, name: true, slug: true },
    });
    if (!dashboard) throw new UnauthorizedError();
    return {
      dashboard,
      viewer: null,
      embed: {
        id: link.id,
        label: link.label,
        showContactData: link.showContactData,
      },
    };
  }
  let viewer: { id: bigint; email: string } | null = null;
  if (reader.viewerToken) {
    viewer = await sessionViewerOn(db, reader.viewerToken);
  }
  if (!viewer && !(await isAccountReader(db, tenantId, reader.userId))) {
    throw new UnauthorizedError();
  }
  const dashboard = await db.dashboard.findFirst({
    where: { slug },
    select: {
      id: true,
      name: true,
      slug: true,
      viewerEmails: true,
      viewerDomains: true,
    },
  });
  if (!dashboard) throw dashboardNotFound();
  if (viewer && !emailAdmitted(viewer.email, dashboard)) {
    // A viewer cookie the list does not admit says nothing about the console session beside it: an
    // admin holding both still reads as a member.
    if (!(await isAccountReader(db, tenantId, reader.userId))) {
      throw dashboardNotFound();
    }
    viewer = null;
  }
  return {
    dashboard: { id: dashboard.id, name: dashboard.name, slug: dashboard.slug },
    viewer,
    embed: null,
  };
}

export async function readViewerDashboard(
  tenantId: bigint,
  slug: string,
  reader: DashboardReader,
  base: PrismaClient = basePrisma,
): Promise<{
  dashboard: DashboardWithPanelsDto;
  // Who is reading: a viewer the list admits, an embed link, or a member of the account with the
  // console's session.
  readAs: "viewer" | "embed" | "member";
  // The account, for a member only: the console resolves its tenant from the operator's stored
  // selection, so its link has to name this one (`?switchTenant`) or it opens the slug elsewhere.
  tenantId: string | null;
}> {
  return runScopedOn(base, viewerContext(tenantId), async (db) => {
    const { dashboard, viewer, embed } = await readableDashboard(
      db,
      tenantId,
      slug,
      reader,
    );
    if (viewer) await touchVisit(db, tenantId, dashboard.id, viewer.id);
    if (embed) await touchEmbedLink(db, embed.id);
    const row = await db.dashboard.findUniqueOrThrow({
      where: { id: dashboard.id },
      select: DASHBOARD_SELECT,
    });
    const dto = toDashboardDto(row);
    return {
      dashboard: {
        ...dto,
        panels: await loadPanels(db, dashboard.id),
        // A viewer's TV skips the dashboards whose list does not admit them; a member reads them all.
        // An embed link reads its own dashboard only, so its TV shows that one alone.
        tvSequence: embed
          ? []
          : await tvSequenceOf(db, dto.tvRotation, (d) =>
              viewer ? emailAdmitted(viewer.email, d) : true,
            ),
      },
      readAs: embed ? "embed" : viewer ? "viewer" : "member",
      tenantId: viewer || embed ? null : String(tenantId),
    };
  });
}

async function touchVisit(
  db: ScopedDb,
  tenantId: bigint,
  dashboardId: bigint,
  viewerId: bigint,
) {
  const now = new Date();
  const stale = new Date(now.getTime() - SEEN_GRANULARITY_MS);
  const updated = await db.dashboardViewerVisit.updateMany({
    where: { dashboardId, viewerId, lastSeenAt: { lt: stale } },
    data: { lastSeenAt: now },
  });
  if (updated.count === 0) {
    // A first visit, or a recent one: inserted once, whichever of two concurrent reads gets there.
    await db.$executeRaw`INSERT INTO dashboard_viewer_visits (tenant_id, dashboard_id, viewer_id, last_seen_at)
      VALUES (${tenantId}::bigint, ${dashboardId}::bigint, ${viewerId}::bigint, ${now}::timestamp)
      ON CONFLICT (dashboard_id, viewer_id) DO NOTHING`;
  }
  await db.dashboardViewer.updateMany({
    where: {
      id: viewerId,
      OR: [{ lastSeenAt: null }, { lastSeenAt: { lt: stale } }],
    },
    data: { lastSeenAt: now },
  });
}

// A panel's figures for a reader of the address. The access check and the read share one transaction
// on the metrics pool, under the request's metrics budget, the same as the console's read.
// Entirely on the metrics pool, the account's address included: a panel read stays answerable while
// turns and ingest hold the main pool, under the request's one metrics budget (docs/dashboard.md).
export async function readViewerPanelData(
  tenantSlug: string,
  slug: string,
  panelId: bigint,
  window: PanelWindow,
  reader: DashboardReader,
  base: PrismaClient = metricsPrisma,
) {
  assertPanelWindow(window);
  const deadline = metricsDeadline();
  if (Date.now() >= deadline) throw metricsTooSlow(deadline);
  let tenant: ResolvedTenant | null;
  try {
    tenant = await resolveTenant(tenantSlug, base, metricsBudget(deadline));
  } catch (error) {
    if (isOverMetricsBudget(error)) throw metricsTooSlow(deadline);
    throw error;
  }
  if (!tenant) throw new UnauthorizedError();
  const tenantId = tenant.id;
  const data = await runMetricsScoped(
    base,
    viewerContext(tenantId),
    async (db) => {
      const { dashboard, viewer, embed } = await readableDashboard(
        db,
        tenantId,
        slug,
        reader,
      );
      const data = await panelDataOn(db, dashboard.id, panelId, window);
      if (embed) await touchEmbedLink(db, embed.id);
      // A viewer who reads a panel without having opened the dashboard first is still someone who
      // opened it: listed on the sharing screen, and revocable there.
      if (viewer) await touchVisit(db, tenantId, dashboard.id, viewer.id);
      return data;
    },
  );
  return settlePanelData(data);
}

// A theme's conversations for a reader of the address (docs/dashboards.md, "Theme conversations").
// Who the contacts are reaches a member of the account, and an embed link only when the link says so;
// a viewer of the list reads the conversations without them. Decided here, on the server: the field is
// never sent to a reader without the right, so hiding it is not left to the page.
export async function readViewerPanelThemeConversations(
  tenantSlug: string,
  slug: string,
  panelId: bigint,
  themeId: bigint,
  ask: ThemeListAsk,
  reader: DashboardReader,
  base: PrismaClient = metricsPrisma,
): Promise<ThemeConversationList> {
  const deadline = metricsDeadline();
  if (Date.now() >= deadline) throw metricsTooSlow(deadline);
  let tenant: ResolvedTenant | null;
  try {
    tenant = await resolveTenant(tenantSlug, base, metricsBudget(deadline));
  } catch (error) {
    if (isOverMetricsBudget(error)) throw metricsTooSlow(deadline);
    throw error;
  }
  if (!tenant) throw new UnauthorizedError();
  const tenantId = tenant.id;
  return runMetricsScoped(base, viewerContext(tenantId), async (db) => {
    const { dashboard, viewer, embed } = await readableDashboard(
      db,
      tenantId,
      slug,
      reader,
    );
    // A member reads the contacts even holding a viewer cookie beside the console session; the link's
    // own switch decides for an embed, and a viewer of the list alone never gets them.
    const contacts = embed
      ? embed.showContactData
      : viewer === null || (await isAccountReader(db, tenantId, reader.userId));
    const list = await panelThemeConversationsOn(
      db,
      dashboard.id,
      panelId,
      themeId,
      { contacts, ...ask },
    );
    if (embed) await touchEmbedLink(db, embed.id);
    if (viewer) await touchVisit(db, tenantId, dashboard.id, viewer.id);
    return list;
  });
}

// A row's occurrence themes for a reader of the address (docs/dashboards.md, "Themes of a row"): the
// titles and counts only, no conversation, so every reader of the dashboard gets the same answer.
export async function readViewerPanelRowThemes(
  tenantSlug: string,
  slug: string,
  panelId: bigint,
  window: PanelWindow,
  value: string,
  reader: DashboardReader,
  base: PrismaClient = metricsPrisma,
): Promise<RowThemes> {
  assertPanelWindow(window);
  const deadline = metricsDeadline();
  if (Date.now() >= deadline) throw metricsTooSlow(deadline);
  let tenant: ResolvedTenant | null;
  try {
    tenant = await resolveTenant(tenantSlug, base, metricsBudget(deadline));
  } catch (error) {
    if (isOverMetricsBudget(error)) throw metricsTooSlow(deadline);
    throw error;
  }
  if (!tenant) throw new UnauthorizedError();
  const tenantId = tenant.id;
  return runMetricsScoped(base, viewerContext(tenantId), async (db) => {
    const { dashboard, viewer, embed } = await readableDashboard(
      db,
      tenantId,
      slug,
      reader,
    );
    const rows = await panelRowThemesOn(
      db,
      dashboard.id,
      panelId,
      window,
      value,
    );
    if (embed) await touchEmbedLink(db, embed.id);
    if (viewer) await touchVisit(db, tenantId, dashboard.id, viewer.id);
    return rows;
  });
}

export async function endViewerSession(
  tenantId: bigint,
  token: string,
  base: PrismaClient = basePrisma,
): Promise<void> {
  await runScopedOn(base, viewerContext(tenantId), (db) =>
    db.dashboardViewerSession.updateMany({
      where: { tokenHash: tokenHash(token), endedAt: null },
      data: { endedAt: new Date() },
    }),
  );
}

// ---- The account's side: the list, who signed in, revoking ----

export const viewerListSchema = z
  .object({
    emails: z.array(z.string()).max(MAX_VIEWER_ENTRIES),
    domains: z.array(z.string()).max(MAX_VIEWER_ENTRIES),
  })
  .strict();

function invalidEmail(entry: string): AppError {
  return new AppError(
    `invalid viewer address: ${entry}`,
    422,
    "errors.dashboardViewerEmailInvalid",
    { entry },
    "emails",
  );
}

function invalidDomain(entry: string): AppError {
  return new AppError(
    `invalid viewer domain: ${entry}`,
    422,
    "errors.dashboardViewerDomainInvalid",
    { entry },
    "domains",
  );
}

export function parseViewerList(input: unknown): ViewerList {
  const raw = parseInput(viewerListSchema, input);
  const emails = new Set<string>();
  for (const entry of raw.emails) {
    if (!entry.trim()) continue;
    const email = normalizeEmail(entry);
    if (!email) throw invalidEmail(entry);
    emails.add(email);
  }
  const domains = new Set<string>();
  for (const entry of raw.domains) {
    if (!entry.trim()) continue;
    const domain = normalizeDomain(entry);
    if (!domain) throw invalidDomain(entry);
    domains.add(domain);
  }
  return { emails: [...emails].sort(), domains: [...domains].sort() };
}

export interface DashboardViewerDto {
  id: string;
  email: string;
  // When this person last opened THIS dashboard.
  lastSeenAt: Date;
  // Whether a session of theirs is still open (in this account, any dashboard).
  signedIn: boolean;
  // Whether the list still admits them here: a removed address stays listed until its row is gone.
  admitted: boolean;
}

export interface DashboardViewersDto extends ViewerList {
  // The public address, `/d/<account>/<slug>`, relative to the server's origin.
  address: string;
  viewers: DashboardViewerDto[];
  // The dashboard's live embed links (docs/dashboards.md, "Embed links"), never their tokens. One that
  // has been used is also "who opened it", by its label.
  embedLinks: EmbedLinkDto[];
}

export async function getDashboardViewers(
  ctx: TenantContext,
  dashboardId: bigint,
  base: PrismaClient = basePrisma,
): Promise<DashboardViewersDto> {
  return runScopedOn(base, ctx, async (db) => {
    const dashboard = await db.dashboard.findFirst({
      where: { id: dashboardId },
      select: { slug: true, viewerEmails: true, viewerDomains: true },
    });
    if (!dashboard) throw dashboardNotFound();
    // The account's own row: `tenants` is under RLS, and this transaction is scoped to it.
    const tenant = await db.tenant.findFirstOrThrow({ select: { slug: true } });
    const visits = await db.dashboardViewerVisit.findMany({
      where: { dashboardId },
      select: {
        lastSeenAt: true,
        viewer: {
          select: {
            id: true,
            email: true,
            sessions: {
              where: { endedAt: null, expiresAt: { gt: new Date() } },
              select: { id: true },
              take: 1,
            },
          },
        },
      },
      orderBy: { lastSeenAt: "desc" },
    });
    return {
      address: `/d/${tenant.slug}/${dashboard.slug}`,
      emails: dashboard.viewerEmails,
      domains: dashboard.viewerDomains,
      viewers: visits.map((v) => ({
        id: String(v.viewer.id),
        email: v.viewer.email,
        lastSeenAt: v.lastSeenAt,
        signedIn: v.viewer.sessions.length > 0,
        admitted: emailAdmitted(v.viewer.email, dashboard),
      })),
      embedLinks: await listEmbedLinksOn(db, dashboardId),
    };
  });
}

export async function setDashboardViewerList(
  ctx: TenantContext,
  dashboardId: bigint,
  input: unknown,
  base: PrismaClient = basePrisma,
): Promise<DashboardViewersDto> {
  const list = parseViewerList(input);
  await runScopedOn(base, ctx, async (db) => {
    const before = await db.dashboard.findFirst({
      where: { id: dashboardId },
      select: { viewerEmails: true, viewerDomains: true },
    });
    if (!before) throw dashboardNotFound();
    await db.dashboard.update({
      where: { id: dashboardId },
      data: { viewerEmails: list.emails, viewerDomains: list.domains },
    });
    const prior = {
      emails: before.viewerEmails,
      domains: before.viewerDomains,
    };
    if (JSON.stringify(prior) !== JSON.stringify(list)) {
      await auditMutation(db, ctx, {
        action: "dashboard.viewers_update",
        target: `dashboard:${dashboardId}`,
        before: prior,
        after: list,
      });
    }
  });
  return getDashboardViewers(ctx, dashboardId, base);
}

// Ends every open session of this person in the account. The list is untouched: an address still on it
// can sign in again, and taking it off the list is what keeps them out.
export async function revokeDashboardViewer(
  ctx: TenantContext,
  dashboardId: bigint,
  viewerId: bigint,
  base: PrismaClient = basePrisma,
): Promise<{ ended: number }> {
  return runScopedOn(base, ctx, async (db) => {
    const visit = await db.dashboardViewerVisit.findFirst({
      where: { dashboardId, viewerId },
      select: { viewer: { select: { email: true } } },
    });
    if (!visit) {
      throw new NotFoundError(
        "viewer not found",
        "errors.dashboardViewerNotFound",
      );
    }
    const ended = await db.dashboardViewerSession.updateMany({
      where: { viewerId, endedAt: null },
      data: { endedAt: new Date() },
    });
    await auditMutation(db, ctx, {
      action: "dashboard_viewer.revoke",
      target: `dashboard_viewer:${viewerId}`,
      after: { email: visit.viewer.email, sessionsEnded: ended.count },
    });
    return { ended: ended.count };
  });
}

// Exported for the tests of the code limits.
export const __testing = { codeHash, tokenHash };
