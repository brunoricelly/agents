// A customer's monthly message allowance (docs/client-channel.md, "Allowance per customer"). The
// embedding app's server states it in the token it signs, so its plans live on its side and the
// instance only counts: one message per turn a person starts, per customer and calendar month (UTC).
import type { PrismaClient } from "@/../generated/prisma/client";
import { AppError } from "@/lib/errors";
import { runScopedOn, type TenantContext } from "@/lib/tenancy";
import { monthStart } from "@/modules/spend-ceiling/decide";

export const ALLOWANCE_MAX = 1_000_000;

export interface Allowance {
  messages: number;
  // `scope:<scope>` when the token names a scope, else `user:<sub>`.
  customer: string;
}

// Who an allowance is counted for: the host's organization when the token names one, so every user
// of that organization draws on the same allowance, and the user alone otherwise.
export function allowanceCustomer(
  scope: string | undefined,
  sub: string,
): string {
  return scope ? `scope:${scope}` : `user:${sub}`;
}

export function allowanceReached(): AppError {
  return new AppError(
    "this customer's message allowance for this month has been reached",
    429,
    "errors.clientAllowanceReached",
    undefined,
    "allowance",
  );
}

// The month a usage row is counted in, as the `date` column stores it.
function monthOf(now: Date): string {
  return monthStart(now).toISOString().slice(0, 10);
}

// Counts one message against the allowance, or refuses it once the month's are used up. One
// statement: two turns of the same customer racing for the last message cannot both take it.
export async function reserveAllowanceMessage(
  ctx: TenantContext,
  appId: bigint,
  allowance: Allowance,
  base: PrismaClient,
  now: Date = new Date(),
): Promise<void> {
  if (allowance.messages <= 0) throw allowanceReached();
  const tenantId = ctx.tenantId as bigint;
  const month = monthOf(now);
  const counted = await runScopedOn(
    base,
    ctx,
    (db) =>
      db.$queryRaw<Array<{ messages: number }>>`
      INSERT INTO client_allowance_usage AS u
             (tenant_id, client_app_id, customer, month, messages, updated_at)
      VALUES (${tenantId}, ${appId}, ${allowance.customer}, ${month}::date, 1, now())
      ON CONFLICT (client_app_id, customer, month) DO UPDATE
         SET messages = u.messages + 1, updated_at = now()
       WHERE u.messages < ${allowance.messages}
      RETURNING u.messages`,
  );
  if (counted.length === 0) throw allowanceReached();
}

// Refuses work that leads to a message (a transcription) once the month's allowance is used up,
// without counting anything: the message the transcription becomes is what counts.
export async function assertAllowanceLeft(
  ctx: TenantContext,
  appId: bigint,
  allowance: Allowance,
  base: PrismaClient,
  now: Date = new Date(),
): Promise<void> {
  if (allowance.messages <= 0) throw allowanceReached();
  const row = await runScopedOn(base, ctx, (db) =>
    db.clientAllowanceUsage.findUnique({
      where: {
        clientAppId_customer_month: {
          clientAppId: appId,
          customer: allowance.customer,
          month: monthStart(now),
        },
      },
      select: { messages: true },
    }),
  );
  if ((row?.messages ?? 0) >= allowance.messages) throw allowanceReached();
}
