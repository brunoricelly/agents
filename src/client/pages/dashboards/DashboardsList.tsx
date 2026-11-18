import { Globe, LayoutDashboard, Plus } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import {
  Button,
  Card,
  DataBoundary,
  EmptyState,
  PageContainer,
  useModalController,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { formatRelativeTime } from "@/client/lib/utils";
import { DashboardSettingsModal } from "./DashboardSettingsModal";
import type { Dashboard, DashboardSummary } from "./types";

// Every dashboard of the account. Each one opens at its own address, so the list is also where an
// admin copies the link to send.

export function DashboardsList() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [dashboards, setDashboards] = useState<DashboardSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const createModal = useModalController<{ dashboard: Dashboard | null }>();

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const { data, error: err } = await api.api.v1.dashboards.get();
      if (err || !data) {
        setError(true);
        return;
      }
      setDashboards(data.dashboards);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = (
    <Button onClick={() => createModal.open({ dashboard: null })}>
      <Plus className="h-4 w-4" aria-hidden="true" />
      {t("dashboards.create", "New dashboard")}
    </Button>
  );

  return (
    <PageContainer className="space-y-6">
      <DashboardSettingsModal
        modal={createModal}
        onSaved={(saved) => navigate(`/dashboards/${saved.slug}`)}
      />
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-text-primary text-2xl font-bold">
            {t("dashboards.title", "Dashboards")}
          </h1>
          <p className="text-text-secondary mt-1 text-sm">
            {t(
              "dashboards.subtitle",
              "Panels you arrange yourself over your conversations and AI usage, each at its own address.",
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            onClick={() => navigate("/dashboards/_sources")}
          >
            <Globe className="h-4 w-4" aria-hidden="true" />
            {t("dashboards.sources.title", "Data sources")}
          </Button>
          {create}
        </div>
      </header>

      <DataBoundary
        loading={loading}
        error={error}
        onRetry={() => void load()}
        isEmpty={dashboards.length === 0}
        empty={
          <EmptyState
            icon={LayoutDashboard}
            title={t("dashboards.emptyTitle", "No dashboards yet")}
            description={t(
              "dashboards.emptyDescription",
              "Create one, then add panels: conversations by attribute, by label or by outcome, AI cost by model, and more.",
            )}
            action={create}
          />
        }
      >
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {dashboards.map((d) => (
            <li key={d.id}>
              <Link to={`/dashboards/${d.slug}`} className="block h-full">
                <Card className="hover:border-accent flex h-full flex-col gap-2 transition-colors">
                  <div className="flex items-center gap-2">
                    <LayoutDashboard
                      className="text-accent h-4 w-4 shrink-0"
                      aria-hidden="true"
                    />
                    <h2 className="text-text-primary truncate font-medium">
                      {d.name}
                    </h2>
                  </div>
                  <p className="text-text-muted truncate font-mono text-xs">
                    {`/dashboards/${d.slug}`}
                  </p>
                  <p className="text-text-secondary mt-auto text-xs">
                    {t("dashboards.panelCount", "{{count}} panels", {
                      count: d.panelCount,
                    })}
                    {" · "}
                    {t("dashboards.updated", "updated {{when}}", {
                      when: formatRelativeTime(d.updatedAt, i18n.language),
                    })}
                  </p>
                </Card>
              </Link>
            </li>
          ))}
        </ul>
      </DataBoundary>
    </PageContainer>
  );
}
