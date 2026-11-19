import type { PrismaClient } from "@/../generated/prisma/client";
import logger from "@/api/lib/logger";
import basePrisma from "@/api/lib/prisma";
import {
  frameAncestorsFor,
  withFrameAncestors,
} from "@/modules/dashboards/embed-links";

// The document of a dashboard's public address, `/d/<account>/<slug>` and its TV mode, framed by the
// origins of the dashboard's live embed links (docs/dashboards.md, "Embed links"). Every other response
// of the app keeps helmet's `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`, the console
// included. Pro: this file leaves the Free tree with its directory, and the Free document is never
// frameable. In development the document is served by Bun's native routes, with no helmet headers at
// all (src/app.ts), so this only acts in production.

type DocumentContext = {
  params: { tenant: string; slug: string };
  set: { headers: Record<string, string | number> };
};

const CSP_HEADERS = [
  "Content-Security-Policy",
  "Content-Security-Policy-Report-Only",
];

export async function frameEmbeddableDocument(
  ctx: DocumentContext,
  base: PrismaClient = basePrisma,
): Promise<void> {
  let origins: string[];
  try {
    origins = await frameAncestorsFor(ctx.params.tenant, ctx.params.slug, base);
  } catch (error) {
    // The page still loads; it just stays unframeable, as when the dashboard has no link.
    logger.warn({ error }, "Embed origins could not be read for a document");
    return;
  }
  if (origins.length === 0) return;
  for (const name of CSP_HEADERS) {
    const csp = ctx.set.headers[name];
    if (typeof csp === "string") {
      ctx.set.headers[name] = withFrameAncestors(csp, origins);
    }
  }
  // `frame-ancestors` supersedes it in every browser that reads both, and it has no way to name an
  // origin, so with origins to allow it goes.
  delete ctx.set.headers["X-Frame-Options"];
}
