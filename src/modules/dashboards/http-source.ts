import type { PrismaClient } from "@/../generated/prisma/client";
import basePrisma from "@/api/lib/prisma";
import { AppError } from "@/lib/errors";
import { fetchBoundedBytes, OutboundTimeoutError } from "@/lib/outbound";
import { assertSafeOutboundUrl, type SafeUrlOptions } from "@/lib/ssrf";
import { clipText } from "@/lib/text";
import { metricsTooSlow } from "@/modules/analytics/budget";
import { parseIsoInstant } from "@/modules/flowlog/settings";
import { resolveInjectableCredentialEntry } from "@/modules/vault/injectable";
import { resolveSecretInjection } from "@/modules/vault/secret-types";
import type {
  GroupRow,
  MappingProblem,
  PanelResult,
  PanelWindow,
} from "./query";
import { DEFAULT_GROUP_ROWS, type HttpMap } from "./query-schema";

// HTTP sources (docs/dashboards.md, "HTTP sources"): the request a panel's figures come from, run on
// the server under the request's metrics budget, and the mapping of its JSON by path. Nothing of the
// source's URL, headers, credential or raw body leaves this module except through `testSource`,
// which only an admin reaches.

export const MAX_SOURCE_BYTES = 1_000_000;
// A source's own cap, under the metrics budget: a slow source fails its panel, never the request.
export const SOURCE_TIMEOUT_MS = 8_000;
export const MAX_REDIRECTS = 3;
export const TEST_EXCERPT_CHARS = 2_000;

export interface SourceHeader {
  name: string;
  value: string;
}

export interface DataSource {
  id: bigint;
  tenantId: bigint;
  url: string;
  method: string;
  headers: SourceHeader[];
  body: string | null;
  credentialRef: string | null;
  cacheSeconds: number;
  updatedAt: Date;
}

export interface HttpSourceDeps {
  fetchImpl?: typeof fetch;
  lookup?: SafeUrlOptions["lookup"];
  // The main pool: the vault read runs outside the metrics transaction, as an HTTP tool's does.
  base?: PrismaClient;
  now?: () => number;
}

// Each with its own key, written out, so the error catalog sees every one and the values it takes.
function sourceFailed(
  why:
    | "credential"
    | "timeout"
    | "request"
    | "redirects"
    | "tooLarge"
    | "notJson",
): AppError {
  switch (why) {
    case "credential":
      return new AppError(
        "the data source did not answer: its credential is missing",
        502,
        "errors.dashboardSourceCredential",
      );
    case "timeout":
      return new AppError(
        "the data source did not answer: it took too long",
        502,
        "errors.dashboardSourceTimeout",
      );
    case "request":
      return new AppError(
        "the data source did not answer: the request failed",
        502,
        "errors.dashboardSourceUnreachable",
      );
    case "redirects":
      return new AppError(
        "the data source did not answer: too many redirects",
        502,
        "errors.dashboardSourceRedirects",
      );
    case "tooLarge":
      return new AppError(
        `the data source did not answer: the answer is over ${MAX_SOURCE_BYTES} bytes`,
        502,
        "errors.dashboardSourceTooLarge",
        { max: MAX_SOURCE_BYTES },
      );
    case "notJson":
      return new AppError(
        "the data source did not answer: the answer is not JSON",
        502,
        "errors.dashboardSourceNotJson",
      );
  }
}

function sourceStatus(status: number): AppError {
  return new AppError(
    `the data source did not answer: it answered ${status}`,
    502,
    "errors.dashboardSourceStatus",
    { status },
  );
}

// `{since}`, `{until}` and `{tz}` with the panel's window; URL-encoded in the URL, as written in a body.
export function fillWindow(
  text: string,
  w: PanelWindow,
  encode: (v: string) => string = (v) => v,
): string {
  return text
    .replaceAll("{since}", encode(w.since.toISOString()))
    .replaceAll("{until}", encode(w.until.toISOString()))
    .replaceAll("{tz}", encode(w.tz));
}

// ─── the request ─────────────────────────────────────────────────────────────────────────────────

interface Answer {
  status: number;
  contentType: string | null;
  text: string;
}

async function requestOnce(
  source: DataSource,
  w: PanelWindow,
  deadline: number,
  deps: HttpSourceDeps,
): Promise<Answer> {
  const now = deps.now ?? Date.now;
  let url = fillWindow(source.url, w, encodeURIComponent);
  let method = source.method;
  let body =
    method === "POST" && source.body ? fillWindow(source.body, w) : undefined;
  const headers: Record<string, string> = {};
  for (const h of source.headers) headers[h.name] = h.value;
  if (body !== undefined && !Object.keys(headers).some(isContentType)) {
    headers["Content-Type"] = "application/json";
  }
  // The credential's own header, or `{{secret}}` written in a header's value, as an HTTP tool's.
  const secretHeaders = new Set<string>();
  let secretQuery: { name: string; value: string } | null = null;
  if (source.credentialRef) {
    // A credential that refreshes (OAuth) calls out itself, and its refusal can name the token
    // endpoint and its address: it leaves this module as the source's credential failure only.
    const entry = await resolveInjectableCredentialEntry(
      deps.base ?? basePrisma,
      source.tenantId,
      source.credentialRef,
    ).catch(() => null);
    if (!entry) throw sourceFailed("credential");
    for (const [name, value] of Object.entries(headers)) {
      if (value.includes("{{secret}}")) {
        // A callback, so `$$` or `$&` in a secret reach the source as written.
        headers[name] = value.replaceAll("{{secret}}", () => entry.value);
        secretHeaders.add(name);
      }
    }
    const inj = resolveSecretInjection(
      entry.kind,
      entry.value,
      entry.paramName,
    );
    if (inj?.target === "header") {
      const taken = Object.keys(headers).some(
        (h) => h.toLowerCase() === inj.name.toLowerCase(),
      );
      if (!taken) {
        headers[inj.name] = inj.value;
        secretHeaders.add(inj.name);
      }
    } else if (inj?.target === "query") {
      const u = new URL(url);
      if (!u.searchParams.has(inj.name)) {
        u.searchParams.set(inj.name, inj.value);
        secretQuery = { name: inj.name, value: inj.value };
      }
      url = u.toString();
    }
  }
  const origin = new URL(url).origin;
  // One budget for the whole chain: a redirect does not start the source's time over.
  const sourceDeadline = now() + SOURCE_TIMEOUT_MS;
  for (let hop = 0; ; hop++) {
    // The refusal names the host and, at times, the address it resolved to: a viewer of the panel
    // must never read either, so it becomes the source's plain failure.
    // Resolving the name counts against the source's eight seconds, as the request does.
    let resolveTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        assertSafeOutboundUrl(
          url,
          deps.lookup ? { lookup: deps.lookup } : {},
        ).catch(() => {
          throw sourceFailed("request");
        }),
        new Promise<never>((_, reject) => {
          resolveTimer = setTimeout(
            () => reject(sourceFailed("timeout")),
            Math.max(0, sourceDeadline - now()),
          );
        }),
      ]);
    } finally {
      clearTimeout(resolveTimer);
    }
    const left = deadline - now() - 250;
    if (left <= 0) throw metricsTooSlow(deadline);
    const sourceLeft = sourceDeadline - now();
    if (sourceLeft <= 0) throw sourceFailed("timeout");
    let res: Response;
    let bytes: { bytes: Uint8Array; tooLarge: boolean } | null;
    try {
      ({ res, body: bytes } = await fetchBoundedBytes(
        url,
        { method, headers, body, redirect: "manual" },
        {
          timeoutMs: Math.min(sourceLeft, left),
          maxBytes: MAX_SOURCE_BYTES,
          fetchImpl: deps.fetchImpl,
          readWhen: (r) => !isRedirect(r.status),
        },
      ));
    } catch (error) {
      if (error instanceof OutboundTimeoutError) {
        throw sourceFailed("timeout");
      }
      throw sourceFailed("request");
    }
    if (isRedirect(res.status)) {
      const location = res.headers.get("location");
      if (!location || hop >= MAX_REDIRECTS) {
        throw sourceFailed("redirects");
      }
      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        // A Location that is no URL is the source's failure, not this server's.
        throw sourceFailed("redirects");
      }
      // A redirect to another origin carries no credential along: neither the vault's nor one an
      // admin wrote by hand, in any header. The vault's query parameter follows the same rule: kept on
      // the source's own origin, which a relative Location would otherwise drop, and removed from any
      // other.
      if (secretQuery) {
        if (next.origin === origin) {
          if (!next.searchParams.has(secretQuery.name))
            next.searchParams.set(secretQuery.name, secretQuery.value);
        } else {
          // Every value of the name goes, not only the first: `?k=public&k=<secret>` would carry it.
          next.searchParams.delete(secretQuery.name);
        }
      }
      url = next.toString();
      if (next.origin !== origin) {
        for (const name of Object.keys(headers)) {
          if (
            secretHeaders.has(name) ||
            !FORWARDED_HEADERS.has(name.toLowerCase())
          ) {
            delete headers[name];
          }
        }
      }
      if (res.status === 303 || (res.status !== 307 && res.status !== 308)) {
        method = "GET";
        body = undefined;
      }
      continue;
    }
    if (!bytes || bytes.tooLarge) {
      throw sourceFailed("tooLarge");
    }
    return {
      status: res.status,
      contentType: res.headers.get("content-type"),
      text: new TextDecoder().decode(bytes.bytes),
    };
  }
}

// What a cross-origin redirect carries along: only what describes the request. Any header an admin
// wrote may authenticate it (`X-Api-Key`, `X-Auth-Token`), and no list of names can tell which.
const FORWARDED_HEADERS = new Set(["accept", "content-type"]);

function isRedirect(status: number): boolean {
  return status >= 300 && status < 400;
}

function isContentType(name: string): boolean {
  return name.toLowerCase() === "content-type";
}

// One request per source, window and definition inside the source's cache time, whoever reads: two
// panels and two viewers on the same window share the request in flight and then its answer.
// A refresh asks for a new window, so a new key: expired entries are swept on every write and the map
// is bounded, the oldest entry leaving first, so parsed answers never pile up in memory.
const cache = new Map<string, { expires: number; json: Promise<unknown> }>();
export const MAX_CACHED_ANSWERS = 200;

function remember(
  key: string,
  entry: { expires: number; json: Promise<unknown> },
  at: number,
): void {
  for (const [k, v] of cache) if (v.expires <= at) cache.delete(k);
  while (cache.size >= MAX_CACHED_ANSWERS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, entry);
}

export function cachedAnswersForTests(): number {
  return cache.size;
}

export function resetSourceCacheForTests(): void {
  cache.clear();
}

function cacheKey(source: DataSource, w: PanelWindow): string {
  return [
    source.tenantId,
    source.id,
    source.updatedAt.getTime(),
    w.since.toISOString(),
    w.until.toISOString(),
    w.tz,
  ].join("|");
}

// This reader's own budget over everything it waits on: the vault, the resolver, and an answer another
// reader's request is still bringing. The work it waits on goes on; this reader stops waiting for it.
function withinDeadline<T>(
  work: Promise<T>,
  deadline: number,
  now: () => number,
): Promise<T> {
  // The work goes on whatever this reader does: its failure is observed here, so a reader that stopped
  // waiting never leaves it unhandled.
  work.catch(() => undefined);
  const left = deadline - now() - 250;
  if (left <= 0) return Promise.reject(metricsTooSlow(deadline));
  let handle: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(metricsTooSlow(deadline)), left);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(handle));
}

export async function readSourceJson(
  source: DataSource,
  w: PanelWindow,
  deadline: number,
  deps: HttpSourceDeps = {},
): Promise<unknown> {
  const now = deps.now ?? Date.now;
  const key = cacheKey(source, w);
  const hit = cache.get(key);
  if (hit && hit.expires > now())
    return withinDeadline(hit.json, deadline, now);
  // The request is shared, so it is bounded by the source's own time, never by this reader's: a reader
  // short of time would otherwise cut it for every reader after it. This reader's deadline is
  // `withinDeadline`'s, below.
  const json = requestOnce(source, w, Number.POSITIVE_INFINITY, deps).then(
    (a) => {
      if (a.status < 200 || a.status >= 300) {
        throw sourceStatus(a.status);
      }
      try {
        return JSON.parse(a.text) as unknown;
      } catch {
        throw sourceFailed("notJson");
      }
    },
  );
  if (source.cacheSeconds > 0) {
    // Shared while in flight, however long the source takes; the cache time starts when it answers.
    const entry = { expires: Number.POSITIVE_INFINITY, json };
    remember(key, entry, now());
    json.then(
      () => {
        entry.expires = now() + source.cacheSeconds * 1000;
      },
      () => undefined,
    );
    // A failed answer is not kept: the next read asks again.
    json.catch(() => {
      if (cache.get(key)?.json === json) cache.delete(key);
    });
  }
  return withinDeadline(json, deadline, now);
}

// An admin's "send a request now": what came back, trimmed, never cached and never mapped.
export async function testSource(
  source: DataSource,
  w: PanelWindow,
  deadline: number,
  deps: HttpSourceDeps = {},
): Promise<{
  status: number;
  contentType: string | null;
  excerpt: string;
  truncated: boolean;
  json: boolean;
}> {
  const a = await withinDeadline(
    requestOnce(source, w, deadline, deps),
    deadline,
    deps.now ?? Date.now,
  );
  let json = true;
  try {
    JSON.parse(a.text);
  } catch {
    json = false;
  }
  return {
    status: a.status,
    contentType: a.contentType,
    excerpt: clipText(a.text, TEST_EXCERPT_CHARS),
    truncated: a.text.length > TEST_EXCERPT_CHARS,
    json,
  };
}

// ─── the mapping ─────────────────────────────────────────────────────────────────────────────────

const MISSING = Symbol("missing");

// `data.items[1].total` and `data.items.1.total` alike; MISSING when any step finds nothing.
export function readPath(json: unknown, path: string): unknown {
  // `$` alone is the answer itself, for a source that answers with a bare array or value.
  if (path === "$") return json;
  let at: unknown = json;
  for (const step of path.replace(/\[(\d+)\]/g, ".$1").split(".")) {
    if (at === null || typeof at !== "object") return MISSING;
    if (!Object.hasOwn(at, step)) return MISSING;
    at = (at as Record<string, unknown>)[step];
  }
  return at;
}

function numberOf(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  // A JSON number's own shape, exponent included (`"1e-7"`), written as a string.
  if (
    typeof v === "string" &&
    /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(v.trim())
  ) {
    // Three hundred digits pass the shape and read as Infinity: it is no figure, as a number's is not.
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function itemsOf(
  json: unknown,
  path: string,
  problems: MappingProblem[],
): unknown[] {
  const items = readPath(json, path);
  if (items === MISSING) {
    problems.push({ path, issue: "missing" });
    return [];
  }
  if (!Array.isArray(items)) {
    problems.push({ path, issue: "notArray" });
    return [];
  }
  return items;
}

// A field that fails in some items is reported once, by path and count, and those items are left out.
function counted(
  problems: MappingProblem[],
  path: string,
  issue: MappingProblem["issue"],
  n: number,
) {
  if (n > 0) problems.push({ path, issue, rows: n });
}

export function mapSourceJson(
  json: unknown,
  map: HttpMap,
  limit: number = DEFAULT_GROUP_ROWS,
): PanelResult {
  const problems: MappingProblem[] = [];
  const with_ = <T extends PanelResult>(r: T): T =>
    problems.length > 0 ? { ...r, problems } : r;
  switch (map.kind) {
    case "value": {
      const read = (path: string): number | null => {
        const v = readPath(json, path);
        if (v === MISSING) {
          problems.push({ path, issue: "missing" });
          return null;
        }
        const n = numberOf(v);
        if (n === null) problems.push({ path, issue: "notNumber" });
        return n;
      };
      const value = read(map.value);
      const previous = map.previous ? read(map.previous) : null;
      return with_({ kind: "value", value, previous });
    }
    case "series": {
      const items = itemsOf(json, map.items, problems);
      let badTime = 0;
      let badValue = 0;
      const points: { t: string; value: number }[] = [];
      for (const item of items) {
        const raw = readPath(item, map.time);
        // An instant with its offset, on a real calendar day: a date `Date.parse` would move (February
        // 30th) or read in the server's own zone (no offset) is a mapping problem, not a point.
        const at = parseIsoInstant(raw)?.getTime() ?? Number.NaN;
        if (Number.isNaN(at)) {
          badTime++;
          continue;
        }
        const value = numberOf(readPath(item, map.value));
        if (value === null) {
          badValue++;
          continue;
        }
        points.push({ t: new Date(at).toISOString(), value });
      }
      counted(problems, `${map.items}[].${map.time}`, "notInstant", badTime);
      counted(problems, `${map.items}[].${map.value}`, "notNumber", badValue);
      points.sort((a, b) => a.t.localeCompare(b.t));
      return with_({ kind: "series", bucket: "instant", points });
    }
    case "rows": {
      const items = itemsOf(json, map.items, problems);
      let badName = 0;
      let badValue = 0;
      let badLink = 0;
      const rows: GroupRow[] = [];
      // A row's key is its identity on screen: two rows of the same name (or key) would share it, and
      // a refresh that reorders them would leave one behind. A repeat takes the first `#n` no row has
      // taken yet, a name that already reads `A#2` included: `A`, `A`, `A#2` become `A`, `A#2`, `A#2#2`.
      const used = new Set<string>();
      // Where each name's search for a free `#n` resumes, so a thousand rows of one name stay linear.
      const nextSuffix = new Map<string, number>();
      for (const item of items) {
        const name = readPath(item, map.name);
        if (typeof name !== "string" && typeof name !== "number") {
          badName++;
          continue;
        }
        const value = numberOf(readPath(item, map.value));
        if (value === null) {
          badValue++;
          continue;
        }
        const read = map.key ? readPath(item, map.key) : MISSING;
        const base =
          typeof read === "string" || typeof read === "number"
            ? String(read)
            : String(name);
        let key = base;
        if (used.has(key)) {
          let n = nextSuffix.get(base) ?? 2;
          while (used.has(`${base}#${n}`)) n++;
          key = `${base}#${n}`;
          nextSuffix.set(base, n + 1);
        }
        used.add(key);
        const row: GroupRow = {
          key,
          label: String(name),
          value,
        };
        if (map.link) {
          const link = readPath(item, map.link);
          if (typeof link === "string" && isHttpsUrl(link)) row.href = link;
          else if (link !== MISSING && link !== null) badLink++;
        }
        rows.push(row);
      }
      counted(problems, `${map.items}[].${map.name}`, "notName", badName);
      counted(problems, `${map.items}[].${map.value}`, "notNumber", badValue);
      counted(problems, `${map.items}[].${map.link}`, "notLink", badLink);
      const total = rows.reduce((s, r) => s + (r.value ?? 0), 0);
      const other = rows.slice(limit).reduce((s, r) => s + (r.value ?? 0), 0);
      return with_({
        kind: "groups",
        rows: rows.slice(0, limit),
        other,
        total,
        compare: null,
      });
    }
  }
}

function isHttpsUrl(v: string): boolean {
  if (!URL.canParse(v)) return false;
  return new URL(v).protocol === "https:";
}
