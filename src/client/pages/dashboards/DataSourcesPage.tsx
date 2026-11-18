import { Globe, Pencil, Plus, Send, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  EmptyState,
  PageContainer,
  useModalController,
  useToast,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { canonicalVaultRef, formatVaultRef } from "@/client/lib/credentialRef";
import { loadVault } from "@/client/lib/vaultCache";
import {
  DataSourceModal,
  type DataSourceModalPayload,
} from "./DataSourceModal";
import type { DataSource } from "./types";

// The account's HTTP sources (docs/dashboards.md, "HTTP sources"): what panels over a source read.
// The test sends the request now and shows the start of what came back.

type TestResult = {
  status: number;
  contentType: string | null;
  excerpt: string;
  truncated: boolean;
  json: boolean;
};

export function DataSourcesPage() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [sources, setSources] = useState<DataSource[]>([]);
  const [credentialNames, setCredentialNames] = useState<Map<string, string>>(
    new Map(),
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  // A test answers for the definition it ran against: keyed by the source and its last edit, an
  // edited source shows no answer of its old URL, and a test still running for it lands nowhere.
  const [tests, setTests] = useState<Record<string, TestResult | string>>({});
  const modal = useModalController<DataSourceModalPayload>();
  const confirm = useModalController<ConfirmPayload>();

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const { data, error: err } = await api.api.v1.dashboards.sources.get();
      if (err || !data) {
        setError(true);
        return;
      }
      setSources(data.sources as DataSource[]);
      // The credential is shown by its vault name; a vault that fails to load leaves the reference.
      loadVault()
        .then((entries) =>
          setCredentialNames(
            new Map(entries.map((e) => [formatVaultRef(e.id), e.name])),
          ),
        )
        .catch(() => undefined);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const runTest = async (s: DataSource) => {
    const key = testKey(s);
    setTestingId(s.id);
    try {
      const { data, error: err } = await api.api.v1.dashboards
        .sources({ sourceId: s.id })
        .test.post(undefined, { query: {} });
      setTests((prev) => ({
        ...prev,
        [key]:
          err || !data
            ? apiErrorMessage(err) ||
              t("dashboards.sources.testFailed", "The test request failed")
            : (data.test as TestResult),
      }));
    } catch {
      setTests((prev) => ({
        ...prev,
        [key]: t("dashboards.sources.testFailed", "The test request failed"),
      }));
    } finally {
      setTestingId(null);
    }
  };

  const requestDelete = (s: DataSource) => {
    confirm.open({
      title: t("dashboards.sources.deleteTitle", "Delete data source"),
      message: t(
        "dashboards.sources.deleteMessage",
        "{{name}} will be removed. A source that panels read cannot be removed.",
        { name: s.name },
      ),
      confirmLabel: t("common.delete", "Delete"),
      danger: true,
      onConfirm: async () => {
        const { error: err } = await api.api.v1.dashboards
          .sources({ sourceId: s.id })
          .delete();
        if (err) {
          showToast(
            apiErrorMessage(err) ||
              t(
                "dashboards.sources.deleteFailed",
                "Could not delete the data source",
              ),
            "error",
          );
          throw new Error("delete failed");
        }
        showToast(
          t("dashboards.sources.deleted", "Data source deleted"),
          "success",
        );
        void load();
      },
    });
  };

  const create = (
    <Button onClick={() => modal.open({ source: null })}>
      <Plus className="h-4 w-4" aria-hidden="true" />
      {t("dashboards.sources.create", "New data source")}
    </Button>
  );

  return (
    <PageContainer className="space-y-6">
      <DataSourceModal
        modal={modal}
        onSaved={() => {
          showToast(
            t("dashboards.sources.saved", "Data source saved"),
            "success",
          );
          void load();
        }}
      />
      <ConfirmDialog modal={confirm} />
      <header className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-text-primary text-2xl font-bold">
            {t("dashboards.sources.title", "Data sources")}
          </h1>
          <p className="text-text-secondary mt-1 max-w-2xl text-sm">
            {t(
              "dashboards.sources.subtitle",
              "HTTP endpoints that answer JSON, for figures that live outside your conversations. The request runs on the server: viewers see a panel's figures, never the source.",
            )}
          </p>
        </div>
        {create}
      </header>
      <DataBoundary
        loading={loading}
        error={error}
        onRetry={() => void load()}
        isEmpty={sources.length === 0}
        empty={
          <EmptyState
            icon={Globe}
            title={t("dashboards.sources.emptyTitle", "No data sources yet")}
            description={t(
              "dashboards.sources.emptyDescription",
              "Add an endpoint, then pick it as a panel's data and map its JSON by path.",
            )}
            action={create}
          />
        }
      >
        <ul className="flex flex-col gap-3">
          {sources.map((s) => {
            const test = tests[testKey(s)];
            const credential = s.credentialRef
              ? (credentialNames.get(
                  canonicalVaultRef(s.credentialRef) ?? "",
                ) ?? s.credentialRef)
              : null;
            return (
              <li key={s.id}>
                <Card className="flex flex-col gap-3" data-source={s.name}>
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex min-w-0 flex-col gap-1">
                      <h2 className="text-text-primary font-medium">
                        {s.name}
                      </h2>
                      <p className="flex min-w-0 items-center gap-2 text-sm">
                        <Badge variant="secondary">{s.method}</Badge>
                        <span className="text-text-secondary truncate font-mono text-xs">
                          {s.url}
                        </span>
                      </p>
                      <p className="text-text-muted text-xs">
                        {credential
                          ? t(
                              "dashboards.sources.withCredential",
                              "Credential: {{name}}",
                              { name: credential },
                            )
                          : t(
                              "dashboards.sources.noCredential",
                              "No credential",
                            )}
                        {" · "}
                        {s.cacheSeconds > 0
                          ? t(
                              "dashboards.sources.cacheFor",
                              "cached for {{seconds}} s",
                              { seconds: s.cacheSeconds },
                            )
                          : t("dashboards.sources.noCache", "not cached")}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={testingId === s.id}
                        onClick={() => void runTest(s)}
                      >
                        <Send className="h-4 w-4" aria-hidden="true" />
                        {t("dashboards.sources.test", "Test")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={t("common.edit", "Edit")}
                        onClick={() => modal.open({ source: s })}
                      >
                        <Pencil className="h-4 w-4" aria-hidden="true" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={t("common.delete", "Delete")}
                        onClick={() => requestDelete(s)}
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                  {typeof test === "string" && (
                    <p className="text-error text-sm" data-test-result>
                      {test}
                    </p>
                  )}
                  {test && typeof test !== "string" && (
                    <div className="flex flex-col gap-1" data-test-result>
                      <p className="text-text-secondary text-xs">
                        {t(
                          "dashboards.sources.testStatus",
                          "Answered {{status}}",
                          { status: test.status },
                        )}
                        {test.json
                          ? ""
                          : ` · ${t("dashboards.sources.notJson", "not JSON")}`}
                        {test.truncated
                          ? ` · ${t("dashboards.sources.truncated", "trimmed: only the start is shown")}`
                          : ""}
                      </p>
                      <pre className="bg-bg-tertiary text-text-primary max-h-64 overflow-auto rounded-md p-3 font-mono text-xs break-all whitespace-pre-wrap">
                        {test.excerpt}
                      </pre>
                    </div>
                  )}
                </Card>
              </li>
            );
          })}
        </ul>
      </DataBoundary>
    </PageContainer>
  );
}

function testKey(s: DataSource): string {
  return `${s.id}@${String(s.updatedAt)}`;
}
