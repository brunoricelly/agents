import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useParams } from "react-router";
import { DataBoundary } from "@/client/components";
import { api } from "@/client/lib/api";
import type { PanelDataFetcher } from "./PanelCard";
import { TV_FIRST_READ_RETRY_MS, TvDashboard } from "./TvDashboard";
import type { Dashboard } from "./types";

// A dashboard's TV mode in the console, `/dashboards/<slug>/tv`: outside the console's layout, with
// the console's session. Its panels read by the dashboard's id, as on the console screen.
// A session that lost the dashboard (signed out, demoted to a role that cannot read it) reloads the
// page, so the console's own guards decide where it lands; a TV never keeps figures it may no longer
// show. A seam for the tests, which cannot reload.
export const tvAccess = { lost: () => window.location.reload() };

const lostAccess = (status: number | undefined) =>
  status === 401 || status === 403;

export function DashboardTvPage() {
  const { slug = "" } = useParams();
  const { t } = useTranslation();
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [failed, setFailed] = useState(false);
  // Bumped when this page leaves or moves to another address: a read that answers after that is about
  // a screen no longer open, and its refusal must not reload whatever page is open now.
  const generation = useRef(0);
  // A read asked after the page left is no screen's: its refusal must not reload anything either.
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);

  // By id: the console can rename a dashboard's address while its TV is on. This page's dashboard
  // deleted reloads too, so the screen lands on "not found"; another stop deleted is left.
  const pageDashboardId = dashboard?.id;
  const loadDashboard = useCallback(
    async (_slug: string, id: string): Promise<Dashboard | null | "gone"> => {
      const asked = generation.current;
      const res = await api.api.v1
        .dashboards({ id })
        .get()
        .catch(() => null);
      const status = res?.error?.status;
      if (left.current || asked !== generation.current) return null;
      if (lostAccess(status) || (status === 404 && id === pageDashboardId)) {
        tvAccess.lost();
      }
      if (status === 404) return "gone";
      return (res?.data?.dashboard as Dashboard | undefined) ?? null;
    },
    [pageDashboardId],
  );

  const fetchDataFor = useCallback(
    (d: Dashboard): PanelDataFetcher =>
      async (panelId, w) => {
        const asked = generation.current;
        const res = await api.api.v1
          .dashboards({ id: d.id })
          .panels({ panelId })
          .data.get({ query: w });
        if (
          !left.current &&
          asked === generation.current &&
          lostAccess(res.error?.status)
        ) {
          tvAccess.lost();
        }
        return { data: res.data ?? null, error: res.error };
      },
    [],
  );

  useEffect(() => {
    let stale = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // Another dashboard's address: what showed the last one leaves before this one is read, so a
    // refusal of this one never leaves the last one on screen.
    setDashboard(null);
    setFailed(false);
    const first = async () => {
      const res = await api.api.v1.dashboards
        .slug({ slug })
        .get()
        .catch(() => null);
      if (stale) return;
      const d = res?.data?.dashboard as Dashboard | undefined;
      if (d) {
        setDashboard(d);
        return;
      }
      // Only an answer that the dashboard is not there, or not this session's, is final.
      const status = res?.error?.status;
      if (status === 404 || status === 401 || status === 403) {
        setFailed(true);
        return;
      }
      retry = setTimeout(() => void first(), TV_FIRST_READ_RETRY_MS);
    };
    void first();
    return () => {
      stale = true;
      generation.current += 1;
      clearTimeout(retry);
    };
  }, [slug]);

  if (!dashboard) {
    return (
      <div className="bg-bg-primary flex min-h-dvh items-center justify-center p-4">
        <DataBoundary
          loading={!failed}
          error={failed}
          errorLabel={t("dashboards.notFound", "Dashboard not found.")}
        >
          {null}
        </DataBoundary>
      </div>
    );
  }
  return (
    <TvDashboard
      // The screen holds its layers and its rotation from its first dashboard: another one is a new screen.
      key={dashboard.id}
      dashboard={dashboard}
      fetchDataFor={fetchDataFor}
      loadDashboard={loadDashboard}
      exitTo={(d) => `/dashboards/${encodeURIComponent(d.slug)}`}
    />
  );
}
