import { unlink } from "node:fs/promises";
import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import {
  asSuperAdminOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { auditMutationOn } from "@/modules/audit/service";
import {
  ALLOWED_ASSET_FORMATS,
  ASSET_MAX_BYTES,
  type AssetKind,
  type AssetVariant,
  assertBrandingColorsUpdatable,
  assetPath,
  type BrandingRow,
  type ColorUpdate,
  DEFAULT_DTO,
  EXT_BY_TYPE,
  type GlobalBrandingDto,
  keyColumn,
  SINGLETON_ID,
  toDto,
} from "./branding.service";

// Branding mutation logic (colors + assets).
//
// Every write here runs inside `asSuperAdmin` and records a FLEET-LEVEL audit row (`tenant_id` NULL)
// in that same transaction. Two reasons it cannot be the plain per-tenant record. This table is the
// whole deployment's identity, not a tenant's, and the actor is a SUPER_ADMIN who may well have a
// tenant selected in the console. Keyed on the context, a change to everyone's login page would be
// filed under whichever tenant that header named, and erased the day it is deleted.

// What the trail says a branding write changed. The identity itself, which is public on every page
// this deployment serves, so there is nothing here to withhold; the asset columns are projected as
// presence by `toDto` and never as bytes.
function auditProjection(dto: GlobalBrandingDto) {
  return {
    brandName: dto.brandName,
    colorMode: dto.colorMode,
    brandColor: dto.brandColor,
    tokensLight: dto.tokensLight,
    tokensDark: dto.tokensDark,
    siteUrl: dto.siteUrl,
    supportEmail: dto.supportEmail,
    hideGithubLink: dto.hideGithubLink,
    logo: dto.logo,
    favicon: dto.favicon,
    mark: dto.mark,
  };
}

const dtoOf = (row: BrandingRow | null) => (row ? toDto(row) : DEFAULT_DTO);

// Serializes branding writes so the `before` an audit row reports is the value that write replaced.
//
// A transaction-scoped ADVISORY lock rather than `SELECT … FOR UPDATE`, because this table is a
// singleton that may not exist yet: a row lock on a row nobody has created locks nothing, and two
// concurrent first writes would each read "no branding" and each report creating it. The key is a
// constant; `app_branding` has exactly one row by CHECK constraint, so there is nothing to key on.
// (`patchBlock` locks a tenant row directly, which it can, because that row always exists.)
const BRANDING_LOCK_KEY = 0x62726e64; // "brnd"

async function lockBranding(db: ScopedDb): Promise<void> {
  // NOTE: `$executeRaw`, not `$queryRaw`. The function returns `void`, which Prisma's raw QUERY path
  // cannot deserialize ("Failed to deserialize column of type 'void'"); the neighbouring
  // `SELECT 1 … FOR UPDATE` gets away with `$queryRaw` because it returns an int.
  await db.$executeRaw`SELECT pg_advisory_xact_lock(${BRANDING_LOCK_KEY})`;
}

export async function updateBrandingColors(
  ctx: TenantContext,
  input: ColorUpdate,
  base: PrismaClient = basePrisma,
): Promise<GlobalBrandingDto> {
  const data = assertBrandingColorsUpdatable(input);
  return asSuperAdminOn(base, async (db) => {
    await lockBranding(db);
    const before = dtoOf(
      await db.appBranding.findUnique({ where: { id: SINGLETON_ID } }),
    );
    const row = await db.appBranding.upsert({
      where: { id: SINGLETON_ID },
      create: { id: SINGLETON_ID, ...data },
      update: data,
    });
    const after = toDto(row);
    await auditMutationOn(db, ctx, null, {
      action: "branding.set",
      target: "branding:global",
      before: auditProjection(before),
      after: auditProjection(after),
    });
    return after;
  });
}

// Removes a file only if the COMMITTED row no longer names it, under the same lock the writes take.
// Both callers run after their transaction, when the name can have been re-adopted: two uploads of
// the same image share a content-addressed name, so the file one considers superseded is the one the
// other just made live, and on the rollback path `filename` IS the live key when the bytes matched.
// Same shape as `dropUnreferencedLogo` in `modules/documents/company.ts`. Best-effort past the check:
// the row does not name the file, so a failure here costs disk.
async function dropUnreferencedAsset(
  base: PrismaClient,
  col: string,
  filename: string | null,
): Promise<void> {
  if (!filename) return;
  await asSuperAdminOn(base, async (db) => {
    await lockBranding(db);
    const row = await db.appBranding.findUnique({
      where: { id: SINGLETON_ID },
    });
    if (row && (row[col as keyof typeof row] as string | null) === filename) {
      return;
    }
    await deleteFileIfPresent(filename);
  }).catch(() => undefined);
}

async function deleteFileIfPresent(filename: string | null): Promise<void> {
  if (!filename) return;
  try {
    await unlink(assetPath(filename));
  } catch {
    // NOTE: a missing file on replace/clear is not an error — the row is the source of truth.
  }
}

export async function setBrandingAsset(
  ctx: TenantContext,
  kind: AssetKind,
  variant: AssetVariant,
  file: { type: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> },
  base: PrismaClient = basePrisma,
): Promise<GlobalBrandingDto> {
  const ext = EXT_BY_TYPE[file.type];
  if (!ext) {
    throw new AppError(
      "unsupported image type",
      400,
      "errors.unsupportedImageType",
      { allowed: ALLOWED_ASSET_FORMATS },
    );
  }
  if (file.size > ASSET_MAX_BYTES[kind]) {
    throw new AppError("image too large", 400, "errors.imageTooLarge");
  }
  const col = keyColumn(kind, variant);
  const bytes = new Uint8Array(await file.arrayBuffer());

  // The filename carries the whole digest of the bytes, so an upload never overwrites a file
  // anything serves, concurrent uploads get distinct paths, and since `readBrandingAsset` resolves
  // the name from the row, pointer and bytes go public together at the commit. A fixed
  // `${kind}-${variant}.${ext}` breaks in either order: written first, a rollback leaves the row
  // naming different bytes; written after, a reader gets old bytes under an `immutable` year-long
  // URL. Not a prefix: `tests/lib/astral-cap-sweep.test.ts` inventories every truncated hex cut.
  const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  const filename = `${kind}-${variant}-${digest}.${ext}`;

  let committed = false;
  try {
    const { after, previous } = await asSuperAdminOn(base, async (db) => {
      await lockBranding(db);
      // The bytes land INSIDE the lock, which is what puts the file's whole lifecycle under one
      // mechanism. Written outside it, this ordering is broken in the other direction: a concurrent
      // request could write this file, block on the lock, watch the holder delete it as superseded,
      // and then commit a row naming a file that no longer exists. Nothing names it yet either way,
      // so writing it publishes nothing; `Bun.write` creates parent dirs.
      await Bun.write(assetPath(filename), bytes);
      const existing = await db.appBranding.findUnique({
        where: { id: SINGLETON_ID },
      });
      const row = await db.appBranding.upsert({
        where: { id: SINGLETON_ID },
        create: { id: SINGLETON_ID, [col]: filename },
        update: { [col]: filename },
      });
      const dto = toDto(row);
      await auditMutationOn(db, ctx, null, {
        action: "branding_asset.set",
        target: `branding:asset:${kind}:${variant}`,
        // Metadata only, never the image bytes: which variant, whether one was replaced, and how big
        // the new file is.
        before: { kind, variant, present: dtoOf(existing)[kind][variant] },
        after: {
          kind,
          variant,
          present: dto[kind][variant],
          mime: file.type,
          bytes: file.size,
        },
      });
      return {
        after: dto,
        previous: existing ? (existing[col] as string | null) : null,
      };
    });
    committed = true;
    // The commit published the new file, so the one it superseded is unreferenced unless somebody
    // re-adopted it in between, which is what the helper rechecks. `previous` equals `filename` only
    // when the very same bytes were re-uploaded, where there is nothing to drop.
    if (previous && previous !== filename) {
      await dropUnreferencedAsset(base, col, previous);
    }
    return after;
  } finally {
    if (!committed) await dropUnreferencedAsset(base, col, filename);
  }
}

export async function clearBrandingAsset(
  ctx: TenantContext,
  kind: AssetKind,
  variant: AssetVariant,
  base: PrismaClient = basePrisma,
): Promise<GlobalBrandingDto> {
  const col = keyColumn(kind, variant);
  const cleared = await asSuperAdminOn(base, async (db) => {
    await lockBranding(db);
    const existing = await db.appBranding.findUnique({
      where: { id: SINGLETON_ID },
    });
    if (!existing) return null;
    // Nothing to clear is not a clearance. The row can exist because colors or another variant were
    // configured, and writing anyway would record a `branding_asset.clear` reading `present: false`
    // on BOTH sides and bump `updatedAt`, which is the cache-busting version every visitor's browser
    // keys its copy of every asset on. It still answers with the branding that IS stored: reporting
    // the default here would have the console re-render the fallback identity over a configured one.
    if (existing[col] === null) return { dto: toDto(existing), filename: null };
    const row = await db.appBranding.update({
      where: { id: SINGLETON_ID },
      data: { [col]: null },
    });
    const dto = toDto(row);
    await auditMutationOn(db, ctx, null, {
      action: "branding_asset.clear",
      target: `branding:asset:${kind}:${variant}`,
      before: { kind, variant, present: toDto(existing)[kind][variant] },
      after: { kind, variant, present: dto[kind][variant] },
    });
    return { dto, filename: existing[col] as string | null };
  });
  if (!cleared) return DEFAULT_DTO;
  // After the commit: the file is what the row pointed at, and a rollback would leave the row
  // pointing at bytes this call had already deleted.
  await dropUnreferencedAsset(base, col, cleared.filename);
  return cleared.dto;
}
