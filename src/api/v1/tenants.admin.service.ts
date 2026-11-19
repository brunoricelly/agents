import { Prisma, type PrismaClient } from "@/../generated/prisma/client";
import {
  type CreatedInvite,
  createInviteInTransaction,
} from "@/api/features/invitations/invitation.service";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import { sweepCheckpoints } from "@/graph/checkpoint-sweep";
import { getCheckpointPool } from "@/graph/checkpointer";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from "@/lib/errors";
import { isUniqueViolation } from "@/lib/pg-error";
import {
  asSuperAdminOn,
  runScopedOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { auditMutationOn } from "@/modules/audit/service";
import type { LoadChatwootClientDeps } from "@/modules/chatwoot/instance";
import {
  deleteBatch,
  disconnectChatwootDeployment,
} from "@/modules/chatwoot/management";
import { emitOutbound } from "@/modules/webhooks/outbound/service";
import {
  assertTenantCreatable,
  assertTenantUpdatable,
  TENANT_SELECT,
  type TenantCreate,
  type TenantDto,
  type TenantUpdate,
  toDto,
} from "./tenants.service";

// Tenant mutation logic (create/update/delete).

// BE DIGITAL hardening (kept over Pro): role fences are asserted in the service, not only in the
// controller, so an MCP tool or script calling it directly cannot skip them.
function assertAdmin(ctx: TenantContext): void {
  if (ctx.role !== "TENANT_ADMIN" && ctx.role !== "SUPER_ADMIN") {
    throw new ForbiddenError();
  }
}

export async function updateTenant(
  ctx: TenantContext,
  id: bigint,
  patch: TenantUpdate,
  base: PrismaClient = basePrisma,
): Promise<TenantDto> {
  assertAdmin(ctx);
  const parsed = assertTenantUpdatable(patch);
  const data: Record<string, unknown> = { name: parsed.name };
  // SUPER_ADMIN may target any tenant (asSuperAdmin); everyone else is fenced to their own by RLS
  // (updateMany → count 0 for a foreign id → NotFound, never a cross-tenant write).
  const apply = async (db: ScopedDb) => {
    // Read BEFORE the write and UNDER A LOCK, so `before` is the value this update actually replaced.
    // The lock is what makes that true: without it a concurrent rename commits between the read and
    // the `updateMany`, Postgres updates the newer row, and the audit reports replacing a name that
    // was already gone. Same reason `patchBlock` locks the tenant row before merging a settings
    // block.
    await db.$queryRaw`SELECT 1 FROM "tenants" WHERE "id" = ${id} FOR UPDATE`;
    const before = await db.tenant.findFirst({
      where: { id },
      select: TENANT_SELECT,
    });
    // BE DIGITAL: an unchanged name is not a mutation, so no write and no audit row.
    if (before && before.name === parsed.name) return before;
    const res = await db.tenant.updateMany({ where: { id }, data });
    if (res.count === 0)
      throw new NotFoundError("Tenant not found", "errors.tenantNotFound");
    const after = await db.tenant.findFirst({
      where: { id },
      select: TENANT_SELECT,
    });
    // Keyed on the tenant that CHANGED, never on the context: `asSuperAdmin` above ignores
    // `ctx.tenantId`, so a SUPER_ADMIN can rename tenant 7 while its header selects 5.
    await auditMutationOn(db, ctx, id, {
      action: "tenant.update",
      target: `tenant:${id}`,
      before: before ? { name: before.name } : null,
      after: after ? { name: after.name } : null,
    });
    return after;
  };
  const row =
    ctx.role === "SUPER_ADMIN"
      ? await asSuperAdminOn(base, apply)
      : await runScopedOn(base, ctx, apply);
  if (!row)
    throw new NotFoundError("Tenant not found", "errors.tenantNotFound");
  return toDto(row);
}

// Provision a new tenant. SUPER_ADMIN only (the Tenant INSERT needs the fleet role so RLS
// WITH CHECK passes — asSuperAdmin). A duplicate slug surfaces as a clean 409, not a 500.
export async function createTenant(
  ctx: TenantContext,
  input: TenantCreate & { adminEmail?: string },
  base: PrismaClient = basePrisma,
): Promise<TenantDto & { initialAdminInvite?: CreatedInvite }> {
  if (ctx.role !== "SUPER_ADMIN") throw new ForbiddenError();
  const parsed = assertTenantCreatable({ name: input.name, slug: input.slug });
  try {
    const rowAndInvite = await asSuperAdminOn(base, async (db) => {
      const created = await db.tenant.create({
        data: { name: parsed.name, slug: parsed.slug },
        select: TENANT_SELECT,
      });
      // Fleet-level (tenant_id NULL): provisioning is an act on the deployment, and a row filed
      // under the new tenant would be erased with it the day it is deleted.
      await auditMutationOn(db, ctx, null, {
        action: "tenant.create",
        target: `tenant:${created.id}`,
        before: null,
        after: {
          id: String(created.id),
          name: created.name,
          slug: created.slug,
        },
      });
      // BE DIGITAL: the first TENANT_ADMIN invite is issued in the same transaction as the tenant.
      const initialAdminInvite = input.adminEmail
        ? await createInviteInTransaction(db, ctx, {
            tenantId: created.id,
            email: input.adminEmail,
            role: "TENANT_ADMIN",
          })
        : undefined;
      return { created, initialAdminInvite };
    });
    const { created: row, initialAdminInvite } = rowAndInvite;
    // Fleet event, fenced to the NEW tenant's scope (RLS keys subscriptions on app.tenant_id, so
    // we cannot reuse the asSuperAdmin tx above — that bypasses RLS and would fan out to every
    // tenant's subs). A brand-new tenant has no subscriptions yet, so this is a no-op today; it is
    // wired correctly for the case where one is provisioned (e.g. via templating). Best-effort.
    try {
      await runScopedOn(
        base,
        { tenantId: row.id, userId: null, role: "TENANT_ADMIN" },
        (db) =>
          emitOutbound(db, row.id, "tenant.created", {
            tenant_id: String(row.id),
            slug: row.slug,
          }),
      );
    } catch (err) {
      logger.warn(
        "outbound emit failed (event=tenant.created): %s",
        err instanceof Error ? err.message : String(err),
      );
    }
    const dto = toDto(row);
    return initialAdminInvite ? { ...dto, initialAdminInvite } : dto;
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw new ConflictError(
        "tenant slug already in use",
        "errors.tenantSlugInUse",
        "slug",
      );
    }
    throw e;
  }
}

// The tables that grow with a tenant's traffic outside its Chatwoot accounts (those go with the
// deployment), emptied a batch per transaction before the tenant row, so the final cascade only takes
// configuration. Each leads an index with tenant_id. Keyed by `id`, save the ones named in
// `BATCH_KEYS`.
const TENANT_DELETE_BATCHES = [
  "message_reply_claims",
  "execution_logs",
  "llm_usage",
  "scheduler_jobs",
  // NOTE: the client channel's threads and their users, one row per visitor once anonymous sessions
  // are on. Before the dashboard tables, since a thread's delete queues its days as dirty. Their
  // transcripts first, which grow by the message and would otherwise cascade inside one batch.
  "client_thread_messages",
  "detached_threads",
  "external_users",
  "outbound_webhook_deliveries",
  "agent_turn_deliveries",
  "dashboard_dirty",
  "dashboard_days",
] as const;
const BATCH_KEYS: Partial<
  Record<(typeof TENANT_DELETE_BATCHES)[number], string>
> = { detached_threads: "thread_id" };

// Permanently delete a tenant and ALL its data. SUPER_ADMIN only. Not one transaction, since a real
// tenant's cascade outgrows the request's budget: its Chatwoot deployment goes first, account by
// account (`disconnectChatwootDeployment`, which also stops its traffic), then batches empty its
// other large tables, and the last transaction records and deletes the row, whose
// `tenant_id → tenants(id) ON DELETE CASCADE` FKs take the rest. Stopped anywhere between, the tenant
// is left without Chatwoot and the same call finishes it. The caller (controller) hard-gates this
// behind a re-typed tenant name + the acting user's password.
export async function deleteTenant(
  ctx: TenantContext,
  id: bigint,
  confirmName: string,
  base: PrismaClient = basePrisma,
  deps: LoadChatwootClientDeps = {},
): Promise<void> {
  if (ctx.role !== "SUPER_ADMIN") throw new ForbiddenError();
  const exists = await asSuperAdminOn(base, (db) =>
    db.tenant.findFirst({ where: { id }, select: { id: true, name: true } }),
  );
  if (!exists)
    throw new NotFoundError("Tenant not found", "errors.tenantNotFound");
  // BE DIGITAL hardening (kept over Pro): the typed name is re-checked in the service, before any
  // teardown starts, so no caller can run the destructive path without it.
  if (confirmName.trim() !== exists.name) {
    throw new AppError(
      "name confirmation does not match",
      400,
      "errors.tenantConfirmMismatch",
    );
  }
  // Before anything is deleted: a checkpoint store that cannot be reached stops the delete here.
  const pool = await getCheckpointPool();
  // The caller, retargeted: whoever asked stays the actor of every row the teardown records.
  const tenant: TenantContext = { ...ctx, tenantId: id };
  await disconnectChatwootDeployment(tenant, base, deps, { missingOk: true });
  for (const table of TENANT_DELETE_BATCHES) {
    for (;;) {
      const deleted = await runScopedOn(base, tenant, (db) =>
        deleteBatch(
          db,
          table,
          Prisma.sql`tenant_id = ${id}`,
          BATCH_KEYS[table],
        ),
      );
      if (deleted === 0) break;
    }
  }
  // Every checkpoint thread of the tenant, which no cascade reaches (src/graph/checkpoint-sweep.ts):
  // the playground's and the client channel's, and any an account removed before left behind. Before
  // the row, so a delete stopped here is finished by the same call.
  await sweepCheckpoints(pool, `${id}:`);
  const count = await asSuperAdminOn(base, async (db) => {
    // Locked before the snapshot, like the update path: a rename committing in between would leave
    // the row saying it deleted a tenant under a name that had already changed.
    await db.$queryRaw`SELECT 1 FROM "tenants" WHERE "id" = ${id} FOR UPDATE`;
    const before = await db.tenant.findFirst({
      where: { id },
      select: TENANT_SELECT,
    });
    const res = await db.tenant.deleteMany({ where: { id } });
    if (res.count === 0) return 0;
    // Fleet-level, and here that is not a stylistic choice: `audit_logs.tenant_id` is
    // ON DELETE CASCADE, so a row filed under `id` is deleted by the statement above, in the same
    // transaction, leaving the deployment's most consequential act with no record at all (measured).
    await auditMutationOn(db, ctx, null, {
      action: "tenant.delete",
      target: `tenant:${id}`,
      before: before
        ? { id: String(before.id), name: before.name, slug: before.slug }
        : null,
      after: null,
    });
    return res.count;
  });
  if (count === 0)
    throw new NotFoundError("Tenant not found", "errors.tenantNotFound");
}
