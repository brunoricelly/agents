import { Elysia, t } from "elysia";
import { authPlugin } from "@/api/lib/auth";
import { doc, errors } from "@/api/lib/openapi";
import config from "@/config";
import { requireDbId } from "@/lib/db-id";
import { UnauthorizedError } from "@/lib/errors";
import { EMBED_HEADER } from "@/modules/dashboards/embed-links";
import { themeListAskOf } from "@/modules/dashboards/service";
import {
  type DashboardReader,
  endViewerSession,
  readViewerDashboard,
  readViewerPanelData,
  readViewerPanelRowThemes,
  readViewerPanelThemeConversations,
  requestViewerCode,
  resolveTenant,
  signInMethods,
  signInViewerWithGoogle,
  VIEWER_COOKIE,
  VIEWER_SESSION_DAYS,
  type ViewerSessionGrant,
  verifyViewerCode,
} from "@/modules/dashboards/viewers";
import { panelWindowOf } from "@/modules/dashboards/window";

// The error catalog this controller's routes answer with (`bun i18n:extract` reads these lines).
// translate('errors.dashboardViewerSignInRefused', 'The code is wrong or has expired, or this address cannot open this dashboard.')
// translate('errors.dashboardViewerMethodOff', 'This sign-in method is not set up on this server.')

// A dashboard by its public address, `/d/<tenant>/<slug>` (docs/dashboards.md, "Viewer access"). Pro:
// this controller leaves the Free tree. Nothing here reads the console's session for anything but
// "may this person open the dashboard in the console", and nothing outside here reads the viewer's
// cookie, so a viewer session reaches these routes and no other.

const tenantParam = t.String({
  description: "The account's slug, the first part of the address.",
});
const slugParam = t.String({
  description: "The dashboard's slug, the second part of the address.",
});

const INSTANT =
  "ISO instant (2026-01-01T00:00:00Z). A value that is not one is refused with a 400 naming the parameter.";

// The viewer cookie lives under its account's address only, so two accounts' sessions in one browser
// are two cookies, and neither is sent anywhere else.
function cookiePath(tenant: string): string {
  return `/api/d/${tenant}`;
}

function cookieOptions(tenant: string) {
  return {
    httpOnly: true,
    secure: config.env === "production",
    sameSite: "lax" as const,
    path: cookiePath(tenant),
  };
}

// An account the address does not name answers like a dashboard nobody is signed in to: the sign-in
// screen, where asking for a code sends nothing. A 404 here would tell a visitor which account slugs
// exist.
async function tenantOrThrow(slug: string): Promise<bigint> {
  const tenant = await resolveTenant(slug);
  if (!tenant) throw new UnauthorizedError();
  return tenant.id;
}

// Who a request reads as. An embed link's token (docs/dashboards.md, "Embed links"): when its header is
// there, it is the only reader, so a link never reads through a session the frame happens to share,
// and the console's session is not even looked up.
export async function readerOf(
  headers: Headers,
  viewerCookie: unknown,
  sessionIdentity: () => Promise<{ userId: bigint } | null | undefined>,
): Promise<DashboardReader> {
  const embed = headers.get(EMBED_HEADER);
  if (embed !== null) return { embedToken: embed.trim() };
  const identity = await sessionIdentity();
  return {
    ...(typeof viewerCookie === "string" && viewerCookie
      ? { viewerToken: viewerCookie }
      : {}),
    ...(identity ? { userId: identity.userId } : {}),
  };
}

export const dashboardViewerController = new Elysia({
  prefix: "/d/:tenant",
  tags: ["Dashboard viewers"],
})
  .use(authPlugin)
  .derive(({ cookie, getSessionIdentity, request }) => ({
    async dashboardReader(): Promise<DashboardReader> {
      return readerOf(
        request.headers,
        cookie[VIEWER_COOKIE]?.value,
        getSessionIdentity,
      );
    },
    grantSession(tenant: string, grant: ViewerSessionGrant) {
      cookie[VIEWER_COOKIE]?.set({
        value: grant.token,
        ...cookieOptions(tenant),
        maxAge: VIEWER_SESSION_DAYS * 24 * 60 * 60,
        expires: grant.expiresAt,
      });
    },
  }))
  .get("/:slug/access", () => ({ methods: signInMethods() }), {
    detail: doc(
      "Sign-in methods",
      "How this server signs a viewer in: by a code sent by e-mail, with Google, both or neither. The same answer for every address, so it says nothing about whether the dashboard exists.",
    ),
    params: t.Object({ tenant: tenantParam, slug: slugParam }),
  })
  .post(
    "/:slug/code",
    async ({ params, body, set }) => {
      await requestViewerCode(params.tenant, params.slug, body.email);
      set.status = 202;
      return { accepted: true };
    },
    {
      detail: doc(
        "Ask for a sign-in code",
        "Sends a 6-digit code to the address when the dashboard's list admits it. The answer is the same whether or not a code went out (off the list, unknown dashboard, cooldown, daily cap). 404 when this server sends no e-mail.",
      ),
      response: errors(404, 422, 429),
      params: t.Object({ tenant: tenantParam, slug: slugParam }),
      body: t.Object({
        email: t.String({ description: "The address to send the code to." }),
      }),
    },
  )
  .post(
    "/:slug/verify",
    async ({ params, body, grantSession }) => {
      grantSession(
        params.tenant,
        await verifyViewerCode(
          params.tenant,
          params.slug,
          body.email,
          body.code,
        ),
      );
      return { signedIn: true };
    },
    {
      detail: doc(
        "Sign in with a code",
        `Trades the code for a viewer session (a cookie good for ${VIEWER_SESSION_DAYS} days). A wrong code counts against every live code of the address.`,
      ),
      response: errors(401, 404, 422, 429),
      params: t.Object({ tenant: tenantParam, slug: slugParam }),
      body: t.Object({
        email: t.String({ description: "The address the code was sent to." }),
        code: t.String({ description: "The 6-digit code." }),
      }),
    },
  )
  .post(
    "/:slug/google",
    async ({ params, body, grantSession }) => {
      grantSession(
        params.tenant,
        await signInViewerWithGoogle(
          params.tenant,
          params.slug,
          body.credential,
        ),
      );
      return { signedIn: true };
    },
    {
      detail: doc(
        "Sign in with Google",
        "Trades a Google ID token whose verified address the dashboard's list admits for a viewer session.",
      ),
      response: errors(401, 404, 422, 429),
      params: t.Object({ tenant: tenantParam, slug: slugParam }),
      body: t.Object({
        credential: t.String({ description: "The Google ID token." }),
      }),
    },
  )
  .post(
    "/logout",
    async ({ params, cookie }) => {
      const token = cookie[VIEWER_COOKIE]?.value;
      if (typeof token === "string" && token) {
        const tenant = await resolveTenant(params.tenant);
        if (tenant) await endViewerSession(tenant.id, token);
      }
      cookie[VIEWER_COOKIE]?.set({
        value: "",
        ...cookieOptions(params.tenant),
        maxAge: 0,
      });
      return { signedOut: true };
    },
    {
      detail: doc(
        "Sign out",
        "Ends the viewer session of this account in this browser.",
      ),
      params: t.Object({ tenant: tenantParam }),
    },
  )
  .get(
    "/:slug",
    async ({ params, dashboardReader }) =>
      readViewerDashboard(
        await tenantOrThrow(params.tenant),
        params.slug,
        await dashboardReader(),
      ),
    {
      detail: doc(
        "Read a dashboard by its address",
        "The dashboard and its panels, for a viewer the list admits, an embed link of this dashboard (its token in the `x-dashboard-embed` header), or a member of the account who may open it in the console. 401 without any of them, and for a token that is wrong, revoked or of another dashboard.",
      ),
      response: errors(401, 404),
      params: t.Object({ tenant: tenantParam, slug: slugParam }),
    },
  )
  .get(
    "/:slug/panels/:panelId/data",
    async ({ params, query, dashboardReader }) => ({
      ...(await readViewerPanelData(
        params.tenant,
        params.slug,
        requireDbId(params.panelId),
        panelWindowOf(query),
        await dashboardReader(),
      )),
    }),
    {
      detail: doc(
        "Panel data by the dashboard's address",
        "A panel's figures over the period given, for the same readers as the dashboard. The list is checked on every read.",
      ),
      response: errors(400, 401, 404, 422, 503),
      params: t.Object({
        tenant: tenantParam,
        slug: slugParam,
        panelId: t.String({ description: "Panel id (BigInt as a string)." }),
      }),
      query: t.Object({
        since: t.String({
          description: `Start of the period, inclusive. ${INSTANT}`,
        }),
        until: t.String({
          description: `End of the period, exclusive. ${INSTANT}`,
        }),
        tz: t.Optional(
          t.String({
            description:
              "IANA zone hour and day buckets are cut in (America/Sao_Paulo). Absent means UTC.",
          }),
        ),
        rolling: t.Optional(
          t.Union([t.Literal("true"), t.Literal("false")], {
            description:
              "true for a window that keeps its length (the last 24 hours): a number compares with the same length right before.",
          }),
        ),
      }),
    },
  )
  .get(
    "/:slug/panels/:panelId/row-themes",
    async ({ params, query, dashboardReader }) =>
      readViewerPanelRowThemes(
        params.tenant,
        params.slug,
        requireDbId(params.panelId),
        panelWindowOf(query),
        query.value,
        await dashboardReader(),
      ),
    {
      detail: doc(
        "A row's occurrence themes by the dashboard's address",
        "On a panel of conversations grouped by an attribute, the occurrence themes of one row's conversations in the period, by monitor, for the same readers as the dashboard (the console's row-themes route). Titles and counts only.",
      ),
      response: errors(400, 401, 404, 422, 503),
      params: t.Object({
        tenant: tenantParam,
        slug: slugParam,
        panelId: t.String({ description: "Panel id (BigInt as a string)." }),
      }),
      query: t.Object({
        since: t.String({
          description: `Start of the period, inclusive. ${INSTANT}`,
        }),
        until: t.String({
          description: `End of the period, exclusive. ${INSTANT}`,
        }),
        tz: t.Optional(
          t.String({
            description:
              "IANA zone hour and day buckets are cut in (America/Sao_Paulo). Absent means UTC.",
          }),
        ),
        rolling: t.Optional(t.Union([t.Literal("true"), t.Literal("false")])),
        value: t.String({
          minLength: 1,
          description: "The row's value of the attribute (the row's `key`).",
        }),
      }),
    },
  )
  .get(
    "/:slug/panels/:panelId/themes/:themeId/conversations",
    async ({ params, query, dashboardReader }) =>
      readViewerPanelThemeConversations(
        params.tenant,
        params.slug,
        requireDbId(params.panelId),
        requireDbId(params.themeId),
        themeListAskOf(query),
        await dashboardReader(),
      ),
    {
      detail: doc(
        "A theme's conversations by the dashboard's address",
        "The conversations of one theme of an occurrences panel, newest first, for the same readers as the dashboard. The contacts' name, phone and e-mail come to a member of the account, and to an embed link whose contact data is on; a viewer of the list and a link with it off get the conversations without them (`contactData` false).",
      ),
      response: errors(400, 401, 404, 422, 503),
      params: t.Object({
        tenant: tenantParam,
        slug: slugParam,
        panelId: t.String({ description: "Panel id (BigInt as a string)." }),
        themeId: t.String({ description: "Theme id (BigInt as a string)." }),
      }),
      query: t.Object({
        reference: t.Optional(
          t.String({
            description:
              "Keep the conversations whose reference reads as this canonical name.",
          }),
        ),
        noReference: t.Optional(
          t.Union([t.Literal("true"), t.Literal("false")], {
            description:
              "true keeps the conversations with no canonical reference. Not with `reference`.",
          }),
        ),
        period: t.Optional(
          t.Union([t.Literal("window"), t.Literal("day"), t.Literal("all")], {
            description:
              "The span listed: the monitor's window (`window`), the last 24 hours (`day`) or every conversation (`all`, the default).",
          }),
        ),
        episode: t.Optional(
          t.String({
            description:
              "One flag episode of the theme (its id, as a past period's panel row gives it): the list reads the episode's span, from one window before the flag started to its end (or now while it is open), instead of a period. Not with `period`.",
          }),
        ),
        monitor: t.Optional(
          t.String({
            description:
              "On a panel of conversations grouped by an attribute, the monitor of the row's theme.",
          }),
        ),
      }),
    },
  );
