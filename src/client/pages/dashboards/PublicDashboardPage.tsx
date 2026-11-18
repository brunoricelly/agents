import { treaty } from "@elysiajs/eden";
import { LayoutDashboard, LogOut, Monitor, RefreshCw } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Navigate, useLocation, useNavigate, useParams } from "react-router";
import type { App } from "@/app";
import {
  BrandFooter,
  Button,
  DataBoundary,
  EmptyState,
  GoogleSignInButton,
  Input,
  Logo,
  SegmentedControl,
} from "@/client/components";
import { apiErrorMessage } from "@/client/lib/apiError";
import i18n from "@/client/lib/i18n";
import { cn } from "@/client/lib/utils";
import { SWITCH_TENANT_PARAM } from "@/lib/console-params";
import type { DashboardRange } from "@/modules/dashboards/query-schema";
import { PanelCard, type PanelDataFetcher } from "./PanelCard";
import { periodWindow, RANGE_OPTIONS, useRangeLabels } from "./period";
import type { RowThemesFetcher } from "./RowThemes";
import type { ThemeConversationsFetcher } from "./ThemeConversations";
import { TV_FIRST_READ_RETRY_MS, TvDashboard } from "./TvDashboard";
import type { Dashboard } from "./types";

// A dashboard at its public address, `/d/<account>/<slug>` (docs/dashboards.md, "Viewer access"). A
// person the dashboard's list admits signs in here with a code sent by e-mail or with Google, and reads
// the dashboard as it is, with no editing; a member of the account who may open it in the console
// reads it without signing in.
//
// Its own API client: the console's sends the selected tenant and turns any 401 into "signed out of the
// console", and a 401 here only means "not signed in to this dashboard".
const viewerApi = treaty<App>(window.location.origin, {
  headers: () => ({
    "Accept-Language": i18n.language,
    ...(embedToken ? { [EMBED_HEADER]: embedToken } : {}),
  }),
  parseDate: false,
});

// An embed link (docs/dashboards.md, "Embed links"): the page is framed in another app, and its link
// carries a token in the fragment (`#embed=<token>`), which no request ever sends. The page takes it
// out of the address and sends it in a header on every call. It survives a reload of the frame in
// session storage, keyed by the dashboard's address and by the frame, and is never put in a cookie
// (third-party inside an iframe, refused) or in local storage (it would outlive the frame).
const EMBED_HEADER = "x-dashboard-embed";
const EMBED_FRAGMENT = /^#(?:.*&)?embed=([^&]+)/;
let embedToken: string | null = null;

// Two frames of one tab on this origin share its session storage, and each may carry another link of
// the same dashboard: the frame's name, which survives its reloads, tells them apart. A frame the
// host left unnamed gets a random one; a name the host gave it is kept, since the host may target it.
function frameName(): string {
  try {
    if (!window.name) window.name = `fazerai-embed-${crypto.randomUUID()}`;
    return window.name;
  } catch {
    return "";
  }
}

function embedStorageKey(tenant: string, slug: string): string {
  return `fazerai_dashboard_embed:${tenant}/${slug}:${frameName()}`;
}

export function isFramed(): boolean {
  try {
    return window.self !== window.top;
  } catch {
    // A cross-origin parent refuses even the comparison.
    return true;
  }
}

// The TV address of an embed link, for its page's TV mode action: the token rides the fragment again,
// which the new tab takes out of its address as this page does, so no request and no Referer carries
// it. The period on screen goes along, so the TV opens on what was being read.
export function embedTvHref(
  tenant: string,
  slug: string,
  token: string,
  period: DashboardRange | null = null,
): string {
  const path = `/d/${encodeURIComponent(tenant)}/${encodeURIComponent(slug)}/tv`;
  const query = period ? `?${new URLSearchParams({ period })}` : "";
  return `${path}${query}#embed=${encodeURIComponent(token)}`;
}

export function takeEmbedToken(tenant: string, slug: string): string | null {
  const key = embedStorageKey(tenant, slug);
  const match = EMBED_FRAGMENT.exec(window.location.hash);
  if (match?.[1]) {
    let token = match[1];
    try {
      token = decodeURIComponent(token);
    } catch {
      // Kept as written: a token is URL-safe, so there is nothing to decode.
    }
    try {
      sessionStorage.setItem(key, token);
    } catch {
      // Storage refused (a strict browser setting): the token lives for this page only.
    }
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}`,
    );
    return token;
  }
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

type Methods = { code: boolean; googleClientId: string | null };

type PageState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "signIn"; methods: Methods }
  | { status: "noAccess" }
  | { status: "revoked" }
  | {
      status: "ready";
      dashboard: Dashboard;
      viewer: boolean;
      // Read through an embed link: no sign-out, and nothing that leads into the console.
      embedded: boolean;
      tenantId: string | null;
      // When this read happened: a TV starts over from it, so a stop the viewer lost is not kept.
      readAt: number;
    };

export function PublicDashboardPage({ tv = false }: { tv?: boolean }) {
  const { tenant = "", slug = "" } = useParams();
  const [state, setState] = useState<PageState>({ status: "loading" });
  const generation = useRef(0);

  // A frame whose link was rotated may be pointed at the new one with only its fragment changed, which
  // the browser does without loading the page again: the new token is taken, and the page reads again.
  const [fragmentChanges, setFragmentChanges] = useState(0);
  useEffect(() => {
    const changed = () => {
      if (EMBED_FRAGMENT.test(window.location.hash)) {
        setFragmentChanges((n) => n + 1);
      }
    };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);

  // Before the first read: the client's header reads it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `fragmentChanges` takes a new token from the address.
  const embed = useMemo(
    () => takeEmbedToken(tenant, slug),
    [tenant, slug, fragmentChanges],
  );
  embedToken = embed;

  // The router keeps its own copy of the address, and `replaceState` above does not reach it: a later
  // navigation built from it (the TV's period written into the address) would put the token back.
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    if (!EMBED_FRAGMENT.test(location.hash)) return;
    void navigate(
      { pathname: location.pathname, search: location.search, hash: "" },
      { replace: true, state: location.state },
    );
  }, [location, navigate]);

  const route = useMemo(
    () => viewerApi.api.d({ tenant })({ slug }),
    [tenant, slug],
  );

  // The address on screen now. A screen this page left (another dashboard's TV, a revoked one) may
  // still answer a read with a refusal and ask for its reload: that reload is of an address no longer
  // open, and it must not put that dashboard back over the one the address names.
  const currentRoute = useRef(route);
  currentRoute.current = route;

  const load = useCallback(async () => {
    if (currentRoute.current !== route) return;
    const mine = ++generation.current;
    try {
      const res = await route.get();
      if (mine !== generation.current) return;
      if (res.data) {
        setState({
          status: "ready",
          dashboard: res.data.dashboard as Dashboard,
          viewer: res.data.readAs !== "member",
          embedded: res.data.readAs === "embed",
          tenantId: res.data.tenantId,
          readAt: Date.now(),
        });
        return;
      }
      // A link revoked or rotated away: there is nobody to sign in inside a frame.
      if (res.error?.status === 401 && embed) {
        setState({ status: "revoked" });
        return;
      }
      if (res.error?.status === 401) {
        const access = await route.access.get();
        if (mine !== generation.current) return;
        if (!access.data) {
          setState({ status: "error" });
          return;
        }
        setState({ status: "signIn", methods: access.data.methods });
        return;
      }
      if (res.error?.status === 404) {
        setState({ status: "noAccess" });
        return;
      }
      setState({ status: "error" });
    } catch {
      if (mine === generation.current) setState({ status: "error" });
    }
  }, [route, embed]);

  useEffect(() => {
    setState({ status: "loading" });
    void load();
  }, [load]);

  // A TV whose read failed for the network or the server asks again on its own, as the console's
  // does: nobody stands in front of a wall to press Retry.
  useEffect(() => {
    if (!tv || state.status !== "error") return;
    const handle = setTimeout(() => void load(), TV_FIRST_READ_RETRY_MS);
    return () => clearTimeout(handle);
    // On the state itself, not its status: a retry that fails again sets a new error, and that one
    // schedules the next.
  }, [tv, state, load]);

  const signOut = useCallback(async () => {
    await viewerApi.api
      .d({ tenant })
      .logout.post()
      .catch(() => {});
    setState({ status: "loading" });
    void load();
  }, [tenant, load]);

  // A member of the account reads it in the console, with its navigation and the editing it allows.
  // Inside a frame (an embed link's origin may share the site, and so the console's cookie) the
  // console is a new document, which answers with its own refusal to be framed: a navigation inside
  // this one would put the editable console in a frame the server never allowed.
  if (state.status === "ready" && !state.viewer) {
    const href = consoleHref(
      state.dashboard.slug,
      state.tenantId,
      tv,
      new URLSearchParams(globalThis.location?.search ?? "").get("period"),
    );
    if (isFramed()) {
      window.location.replace(href);
      return null;
    }
    return <Navigate to={href} replace />;
  }
  if (state.status === "ready" && tv) {
    return (
      <ViewerTv
        key={state.readAt}
        tenant={tenant}
        dashboard={state.dashboard}
        onReload={load}
      />
    );
  }
  if (state.status === "ready") {
    return (
      <ReadOnlyDashboard
        tenant={tenant}
        dashboard={state.dashboard}
        onReload={load}
        onSignOut={state.embedded ? undefined : signOut}
        embedToken={state.embedded ? embed : null}
      />
    );
  }

  return (
    <div className="bg-bg-primary flex min-h-dvh flex-col items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="mb-12 text-center">
          <Logo className="mx-auto h-10" />
        </div>
        {state.status === "loading" && (
          <div className="border-border bg-bg-secondary rounded-2xl border p-8">
            <DataBoundary loading error={false} isEmpty={false}>
              {null}
            </DataBoundary>
          </div>
        )}
        {state.status === "error" && (
          <div className="border-border bg-bg-secondary rounded-2xl border p-8">
            <DataBoundary
              loading={false}
              error
              isEmpty={false}
              onRetry={() => void load()}
            >
              {null}
            </DataBoundary>
          </div>
        )}
        {state.status === "signIn" && (
          <SignIn
            tenant={tenant}
            slug={slug}
            methods={state.methods}
            onSignedIn={() => void load()}
          />
        )}
        {state.status === "noAccess" && <NoAccess onSignOut={signOut} />}
        {state.status === "revoked" && <Revoked />}
      </div>
      <BrandFooter />
    </div>
  );
}

function Revoked() {
  const { t } = useTranslation();
  return (
    <div
      className="border-border bg-bg-secondary space-y-4 rounded-2xl border p-8 text-center"
      role="alert"
    >
      <h1 className="text-text-primary text-xl font-semibold">
        {t("dashboards.embed.revokedTitle", "Access revoked")}
      </h1>
      <p className="text-text-secondary text-sm">
        {t(
          "dashboards.embed.revokedBody",
          "This link no longer opens the dashboard. Ask the account for a new one.",
        )}
      </p>
    </div>
  );
}

function NoAccess({ onSignOut }: { onSignOut: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="border-border bg-bg-secondary space-y-4 rounded-2xl border p-8 text-center">
      <h1 className="text-text-primary text-xl font-semibold">
        {t(
          "dashboards.viewer.noAccessTitle",
          "This dashboard is not open to you",
        )}
      </h1>
      <p className="text-text-secondary text-sm">
        {t(
          "dashboards.viewer.noAccessBody",
          "The address may be wrong, or the account may have taken yours off this dashboard's list. Ask whoever sent you the link.",
        )}
      </p>
      <Button variant="secondary" onClick={onSignOut}>
        <LogOut className="h-4 w-4" aria-hidden="true" />
        {t("dashboards.viewer.signInAnother", "Sign in with another address")}
      </Button>
    </div>
  );
}

function SignIn({
  tenant,
  slug,
  methods,
  onSignedIn,
}: {
  tenant: string;
  slug: string;
  methods: Methods;
  onSignedIn: () => void;
}) {
  const { t } = useTranslation();
  const route = viewerApi.api.d({ tenant })({ slug });
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<"email" | "code">("email");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generic = t(
    "dashboards.viewer.genericError",
    "Something went wrong. Try again.",
  );

  async function askCode(e?: FormEvent) {
    e?.preventDefault();
    if (!email.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await route.code.post({ email: email.trim() });
      if (res.error) {
        setError(apiErrorMessage(res.error) ?? generic);
        return;
      }
      setStep("code");
    } catch (err) {
      setError(apiErrorMessage(err) ?? generic);
    } finally {
      setBusy(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await route.verify.post({ email: email.trim(), code });
      if (res.error) {
        setError(apiErrorMessage(res.error) ?? generic);
        return;
      }
      onSignedIn();
    } catch (err) {
      setError(apiErrorMessage(err) ?? generic);
    } finally {
      setBusy(false);
    }
  }

  async function google(credential: string) {
    setBusy(true);
    setError(null);
    try {
      const res = await route.google.post({ credential });
      if (res.error) {
        setError(apiErrorMessage(res.error) ?? generic);
        return;
      }
      onSignedIn();
    } catch (err) {
      setError(apiErrorMessage(err) ?? generic);
    } finally {
      setBusy(false);
    }
  }

  const none = !methods.code && !methods.googleClientId;

  return (
    <div className="border-border bg-bg-secondary space-y-4 rounded-2xl border p-8">
      <h1 className="text-text-primary text-center text-2xl font-semibold">
        {t("dashboards.viewer.signInTitle", "Sign in to view this dashboard")}
      </h1>
      {none ? (
        <p className="text-text-secondary text-center text-sm" role="status">
          {t(
            "dashboards.viewer.noMethod",
            "This server has no way to sign viewers in yet: neither e-mail nor Google is set up. Ask whoever sent you the link.",
          )}
        </p>
      ) : (
        <p className="text-text-secondary text-center text-sm">
          {t(
            "dashboards.viewer.signInHint",
            "Only the addresses this dashboard was shared with can open it.",
          )}
        </p>
      )}

      {error && (
        <div
          className="border-error bg-error-soft text-error rounded-lg border px-4 py-2 text-sm"
          role="alert"
        >
          {error}
        </div>
      )}

      {methods.googleClientId && step === "email" && (
        <>
          <div className={cn({ "opacity-50": busy })} aria-busy={busy}>
            <GoogleSignInButton
              clientId={methods.googleClientId}
              onCredential={(c) => void google(c)}
              disabled={busy}
              onError={() =>
                setError(
                  t("dashboards.viewer.googleFailed", "Google sign-in failed."),
                )
              }
            />
          </div>
          {methods.code && (
            <div className="flex items-center gap-3">
              <div className="bg-border h-px flex-1" />
              <span className="text-text-secondary text-xs uppercase">
                {t("auth.or", "or")}
              </span>
              <div className="bg-border h-px flex-1" />
            </div>
          )}
        </>
      )}

      {methods.code && step === "email" && (
        <form className="space-y-4" onSubmit={askCode}>
          <div>
            <label
              htmlFor="viewer-email"
              className="text-text-primary mb-1 block text-sm font-medium"
            >
              {t("dashboards.viewer.email", "Your e-mail")}
            </label>
            <Input
              id="viewer-email"
              type="email"
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              required
              disabled={busy}
              placeholder={t("auth.emailPlaceholder", "you@example.com")}
            />
          </div>
          <Button type="submit" className="w-full" loading={busy}>
            {t("dashboards.viewer.sendCode", "Send me a code")}
          </Button>
        </form>
      )}

      {methods.code && step === "code" && (
        <form className="space-y-4" onSubmit={verify}>
          <p className="text-text-secondary text-sm" role="status">
            {t(
              "dashboards.viewer.codeSent",
              "If {{email}} can open this dashboard, a 6-digit code is on its way. It works for 15 minutes.",
              { email: email.trim() },
            )}
          </p>
          <div>
            <label
              htmlFor="viewer-code"
              className="text-text-primary mb-1 block text-sm font-medium"
            >
              {t("dashboards.viewer.code", "Code")}
            </label>
            <Input
              id="viewer-code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9 ]{6,7}"
              maxLength={7}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              required
              disabled={busy}
              autoFocus
            />
          </div>
          <Button type="submit" className="w-full" loading={busy}>
            {t("dashboards.viewer.enter", "Open the dashboard")}
          </Button>
          <div className="flex justify-between text-sm">
            <button
              type="button"
              className="text-text-secondary hover:text-text-primary"
              onClick={() => {
                setStep("email");
                setCode("");
                setError(null);
              }}
            >
              {t("dashboards.viewer.otherAddress", "Use another address")}
            </button>
            <button
              type="button"
              className="text-accent hover:underline disabled:opacity-50"
              disabled={busy}
              onClick={() => void askCode()}
            >
              {t("dashboards.viewer.resend", "Send a new code")}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

// The console address of a dashboard, switching to its account: an operator whose console has another
// account selected opens this dashboard and not one of the same slug over there.
// The TV's chosen period goes along (`period`), so a copied public TV address opens the console's
// screen on the same period.
export function consoleHref(
  slug: string,
  tenantId: string | null,
  tv = false,
  period: string | null = null,
): string {
  const path = `/dashboards/${encodeURIComponent(slug)}${tv ? "/tv" : ""}`;
  const params = new URLSearchParams();
  if (tenantId) params.set(SWITCH_TENANT_PARAM, tenantId);
  if (tv && period) params.set("period", period);
  const query = params.toString();
  return query ? `${path}?${query}` : path;
}

// The TV mode at the public address: the same screen as the console's, its panels and its rotation
// read through the viewer's session. A session the account revoked sends the page to the sign-in.
function ViewerTv({
  tenant,
  dashboard,
  onReload,
}: {
  tenant: string;
  dashboard: Dashboard;
  onReload: () => Promise<void>;
}) {
  const fetchDataFor = useCallback(
    (d: Dashboard): PanelDataFetcher =>
      async (panelId, w) => {
        const res = await viewerApi.api
          .d({ tenant })({ slug: d.slug })
          .panels({ panelId })
          .data.get({ query: w });
        // A session the account revoked, or an address it took off this dashboard's list: the page
        // reloads to the sign-in or to "no access" instead of keeping figures this viewer may no longer see.
        if (res.error?.status === 401 || res.error?.status === 404) {
          void onReload();
        }
        return { data: res.data ?? null, error: res.error };
      },
    [tenant, onReload],
  );
  const loadDashboard = useCallback(
    async (slug: string): Promise<Dashboard | null> => {
      const res = await viewerApi.api
        .d({ tenant })({ slug })
        .get()
        .catch(() => null);
      // The definition's own refusal says the access ended (a session revoked, an address taken off
      // the list), even while the panels fail for another reason, a 503 of the metrics pool, and so
      // would never say it.
      if (res?.error?.status === 401 || res?.error?.status === 404) {
        void onReload();
      }
      return res?.data && res.data.readAs !== "member"
        ? (res.data.dashboard as Dashboard)
        : null;
    },
    [tenant, onReload],
  );
  return (
    <TvDashboard
      dashboard={dashboard}
      fetchDataFor={fetchDataFor}
      loadDashboard={loadDashboard}
      exitTo={(d) =>
        `/d/${encodeURIComponent(tenant)}/${encodeURIComponent(d.slug)}`
      }
    />
  );
}

function ReadOnlyDashboard({
  tenant,
  dashboard,
  onReload,
  onSignOut,
  embedToken = null,
}: {
  tenant: string;
  dashboard: Dashboard;
  onReload: () => Promise<void>;
  // Absent for an embed link, which has no session to end.
  onSignOut?: () => void;
  // The embed link this page reads through: its TV mode opens in a new tab with it.
  embedToken?: string | null;
}) {
  const { t } = useTranslation();
  const rangeLabels = useRangeLabels();
  const [range, setRange] = useState<DashboardRange>(dashboard.defaultRange);
  const [tick, setTick] = useState(0);

  const refresh = useCallback(() => {
    setTick((n) => n + 1);
    void onReload();
  }, [onReload]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `tick` re-cuts the window on refresh.
  const window = useMemo(() => periodWindow(range), [range, tick]);

  // The same rule as the console: the dashboard's interval, paused while the tab is hidden.
  useEffect(() => {
    const seconds = dashboard.refreshSeconds;
    if (!seconds) return;
    const handle = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, seconds * 1000);
    return () => clearInterval(handle);
  }, [dashboard.refreshSeconds, refresh]);

  const fetchData = useCallback<PanelDataFetcher>(
    async (panelId, w) => {
      const res = await viewerApi.api
        .d({ tenant })({ slug: dashboard.slug })
        .panels({ panelId })
        .data.get({ query: w });
      // A session the account just revoked, or an address it took off the list: the page, not the
      // card, is what changes, so it reloads to the sign-in screen.
      if (res.error?.status === 401 || res.error?.status === 404) {
        void onReload();
      }
      return { data: res.data ?? null, error: res.error };
    },
    [tenant, dashboard.slug, onReload],
  );

  // A themes row's conversations, by the address too: the contact data come as the server decides for
  // this reader (an embed link with them off gets none).
  const fetchThemeConversations = useCallback<ThemeConversationsFetcher>(
    async (panelId, themeId, filter) => {
      const res = await viewerApi.api
        .d({ tenant })({ slug: dashboard.slug })
        .panels({ panelId })
        .themes({ themeId })
        .conversations.get({ query: filter });
      if (res.error?.status === 401) void onReload();
      return { data: res.data ?? null, error: res.error };
    },
    [tenant, dashboard.slug, onReload],
  );

  // A row's occurrence themes, by the address too (titles and counts, the same for every reader).
  const fetchRowThemes = useCallback<RowThemesFetcher>(
    async (panelId, value, w) => {
      const res = await viewerApi.api
        .d({ tenant })({ slug: dashboard.slug })
        .panels({ panelId })
        ["row-themes"].get({ query: { ...w, value } });
      if (res.error?.status === 401) void onReload();
      return { data: res.data ?? null, error: res.error };
    },
    [tenant, dashboard.slug, onReload],
  );

  return (
    <div className="bg-bg-primary min-h-dvh px-4 py-6 md:px-8">
      <div className="mx-auto max-w-screen-2xl space-y-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <Logo className="mb-2 h-6" />
            <h1 className="text-text-primary truncate text-2xl font-bold">
              {dashboard.name}
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              value={range}
              onChange={(v) => setRange(v)}
              aria-label={t("dashboards.period", "Period")}
              options={RANGE_OPTIONS.map((r) => ({
                value: r,
                label: rangeLabels[r],
              }))}
            />
            <Button
              variant="ghost"
              size="sm"
              onClick={refresh}
              aria-label={t("dashboards.refreshNow", "Refresh now")}
            >
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
            </Button>
            {embedToken && (
              <Button
                variant="ghost"
                size="sm"
                // A new tab, since a frame cannot go full screen over the app that frames it. Opened by
                // script, not a link, so the token is in no `href` a hover or a copied link would show;
                // `noopener` keeps the TV from reaching back into this frame, `noreferrer` sends no
                // Referer. `globalThis`: `window` here is the period's.
                onClick={() =>
                  globalThis.open(
                    embedTvHref(tenant, dashboard.slug, embedToken, range),
                    "_blank",
                    "noopener,noreferrer",
                  )
                }
              >
                <Monitor className="h-4 w-4" aria-hidden="true" />
                {t("dashboards.tv.open", "TV mode")}
              </Button>
            )}
            {onSignOut && (
              <Button variant="ghost" size="sm" onClick={onSignOut}>
                <LogOut className="h-4 w-4" aria-hidden="true" />
                {t("dashboards.viewer.signOut", "Sign out")}
              </Button>
            )}
          </div>
        </header>
        {dashboard.panels.length === 0 ? (
          <EmptyState
            icon={LayoutDashboard}
            title={t("dashboards.viewer.emptyTitle", "No panels yet")}
            description={t(
              "dashboards.viewer.emptyBody",
              "The account has not added anything to this dashboard yet.",
            )}
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-6">
            {dashboard.panels.map((panel, i) => (
              <PanelCard
                key={`${panel.id}:${range}:${panel.updatedAt}`}
                dashboardId={dashboard.id}
                fetchData={fetchData}
                fetchThemeConversations={fetchThemeConversations}
                fetchRowThemes={fetchRowThemes}
                panel={panel}
                window={window}
                tick={tick}
                editing={false}
                first={i === 0}
                last={i === dashboard.panels.length - 1}
                onEdit={() => {}}
                onDelete={() => {}}
                onMove={() => {}}
                onResize={() => {}}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
