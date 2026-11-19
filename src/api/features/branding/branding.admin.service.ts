import { DOMParser } from "@xmldom/xmldom";
import { unlink } from "node:fs/promises";
import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError, ForbiddenError } from "@/lib/errors";
import {
  asSuperAdminOn,
  type ScopedDb,
  type TenantContext,
} from "@/lib/tenancy";
import { auditMutationOn } from "@/modules/audit/service";
import {
  ALLOWED_ASSET_FORMATS,
  ALLOWED_ASSET_TYPES,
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

// BE DIGITAL delta over Agents Pro 1.60.1: the fleet-admin fence lives in the service, uploads are
// validated by declared type, size AND magic bytes, and SVG is parsed and refused if it carries
// active content. Pro's advisory-lock + audit + file lifecycle below is otherwise untouched.

const ASSET_KINDS: readonly AssetKind[] = ["logo", "favicon", "mark"];
const ASSET_VARIANTS: readonly AssetVariant[] = ["dark", "light"];

function assertFleetAdmin(ctx: TenantContext): void {
  if (ctx.role !== "SUPER_ADMIN") throw new ForbiddenError();
}

function assertAssetTarget(kind: AssetKind, variant: AssetVariant): void {
  if (!ASSET_KINDS.includes(kind) || !ASSET_VARIANTS.includes(variant)) {
    throw new AppError("invalid branding asset target", 400);
  }
}

function unsupportedType(): AppError {
  return new AppError(
    `unsupported image type; allowed: ${ALLOWED_ASSET_FORMATS}`,
    400,
    "errors.unsupportedImageType",
    { allowed: ALLOWED_ASSET_FORMATS },
  );
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const ACTIVE_SVG_ELEMENTS = new Set([
  "animation",
  "audio",
  "canvas",
  "discard",
  "embed",
  "foreignobject",
  "handler",
  "iframe",
  "listener",
  "object",
  "script",
  "set",
  "video",
  "animate",
  "animatecolor",
  "animatemotion",
  "animatetransform",
]);
const LINK_ATTRIBUTES = new Set([
  "action",
  "formaction",
  "href",
  "poster",
  "src",
]);

function cssWithoutComments(value: string): string | null {
  if (value.includes("\\")) return null;
  let output = "";
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf("/*", cursor);
    const strayEnd = value.indexOf("*/", cursor);
    if (strayEnd !== -1 && (start === -1 || strayEnd < start)) return null;
    if (start === -1) return output + value.slice(cursor);
    output += value.slice(cursor, start);
    const end = value.indexOf("*/", start + 2);
    if (end === -1) return null;
    cursor = end + 2;
  }
  return output;
}

function hasOnlyLocalUrlFunctions(value: string): boolean {
  const withoutLocalUrls = value.replace(
    /url\s*\(\s*(['"]?)#[^\s)'"<>]+\1\s*\)/gi,
    "",
  );
  return !/url\s*\(/i.test(withoutLocalUrls);
}

function safeLocalUrlFunctions(value: string): boolean {
  const normalized = cssWithoutComments(value);
  return normalized !== null && hasOnlyLocalUrlFunctions(normalized);
}

function safeStyle(value: string): boolean {
  const normalized = cssWithoutComments(value);
  return (
    normalized !== null &&
    hasOnlyLocalUrlFunctions(normalized) &&
    !/@import|expression\s*\(|(?:^|[;\s])behavior\s*:|-moz-binding|javascript\s*:|data\s*:|vbscript\s*:|https?\s*:|\/\//i.test(
      normalized,
    )
  );
}

function safeLink(value: string): boolean {
  const normalized = value.trim();
  return (
    normalized === "" ||
    (/^#[^\s<>]+$/.test(normalized) && !normalized.includes("\\"))
  );
}

function isSafeSvg(bytes: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return false;
  }
  if (text.includes("\0")) return false;

  let xml = text.replace(/^\uFEFF/, "").trimStart();
  if (xml.startsWith("<?xml")) {
    const declaration = /^<\?xml\s+[^?]*\?>/i.exec(xml);
    if (!declaration) return false;
    xml = xml.slice(declaration[0].length);
  }
  if (/<\?|<!\s*(?!-{2})/i.test(xml)) return false;

  const parseErrors: string[] = [];
  const document = new DOMParser({
    errorHandler: {
      warning: (message) => parseErrors.push(message),
      error: (message) => parseErrors.push(message),
      fatalError: (message) => parseErrors.push(message),
    },
  }).parseFromString(xml, "image/svg+xml");
  if (parseErrors.length > 0) return false;

  const root = document.documentElement;
  if (
    root?.localName.toLowerCase() !== "svg" ||
    (root.namespaceURI !== null && root.namespaceURI !== SVG_NAMESPACE)
  ) {
    return false;
  }
  for (let index = 0; index < document.childNodes.length; index += 1) {
    const node = document.childNodes.item(index);
    if (!node) continue;
    if (node.nodeType === 1 && node !== root) return false;
    if (node.nodeType === 3 && node.nodeValue?.trim()) return false;
    if (![1, 3, 8].includes(node.nodeType)) return false;
  }

  const visit = (element: Element): boolean => {
    const elementName = element.localName.toLowerCase();
    if (
      ACTIVE_SVG_ELEMENTS.has(elementName) ||
      element.namespaceURI === HTML_NAMESPACE
    ) {
      return false;
    }

    for (let index = 0; index < element.attributes.length; index += 1) {
      const attribute = element.attributes.item(index);
      if (!attribute) continue;
      const name = attribute.localName.toLowerCase();
      const qualifiedName = attribute.name.toLowerCase();
      const value = attribute.value;
      if (
        name.startsWith("on") ||
        qualifiedName === "xml:base" ||
        /javascript\s*:|data\s*:|vbscript\s*:/i.test(value)
      ) {
        return false;
      }
      if (
        (LINK_ATTRIBUTES.has(name) || qualifiedName.endsWith(":href")) &&
        !safeLink(value)
      ) {
        return false;
      }
      if (!safeLocalUrlFunctions(value)) return false;
      if (name === "style" && !safeStyle(value)) return false;
    }

    if (elementName === "style" && !safeStyle(element.textContent ?? "")) {
      return false;
    }
    for (let child = element.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 1 && !visit(child as Element)) return false;
      if (![1, 3, 4, 8].includes(child.nodeType)) return false;
    }
    return true;
  };

  return visit(root as unknown as Element);
}

function hasSignature(type: string, bytes: Uint8Array): boolean {
  if (type === "image/png") {
    return [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every(
      (value, index) => bytes[index] === value,
    );
  }
  if (type === "image/jpeg") {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (type === "image/webp") {
    return (
      new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" &&
      new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP"
    );
  }
  if (type === "image/x-icon" || type === "image/vnd.microsoft.icon") {
    return (
      bytes[0] === 0x00 &&
      bytes[1] === 0x00 &&
      bytes[2] === 0x01 &&
      bytes[3] === 0x00
    );
  }
  if (type === "image/svg+xml") {
    return isSafeSvg(bytes);
  }
  return false;
}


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
  assertFleetAdmin(ctx);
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
  assertFleetAdmin(ctx);
  assertAssetTarget(kind, variant);
  const contentType = file.type.trim().toLowerCase().split(";", 1)[0] ?? "";
  const ext = EXT_BY_TYPE[contentType];
  if (!ext || !ALLOWED_ASSET_TYPES.includes(contentType)) {
    throw unsupportedType();
  }
  if (
    !Number.isSafeInteger(file.size) ||
    file.size < 1 ||
    file.size > ASSET_MAX_BYTES[kind]
  ) {
    throw new AppError("image too large", 400, "errors.imageTooLarge");
  }
  const col = keyColumn(kind, variant);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength < 1 || bytes.byteLength > ASSET_MAX_BYTES[kind]) {
    throw new AppError("image too large", 400, "errors.imageTooLarge");
  }
  if (file.size !== bytes.byteLength) {
    throw new AppError("image size does not match uploaded bytes", 400);
  }
  if (!hasSignature(contentType, bytes)) throw unsupportedType();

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
          mime: contentType,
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
  assertFleetAdmin(ctx);
  assertAssetTarget(kind, variant);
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
