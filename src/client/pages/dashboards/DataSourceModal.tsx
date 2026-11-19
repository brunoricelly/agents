import { Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  CredentialPicker,
  FormField,
  Input,
  Modal,
  ModalCancelButton,
  type ModalController,
  NumberInput,
  numberProblem,
  SegmentedControl,
  Textarea,
  useOnModalOpen,
} from "@/client/components";
import { useFieldRefusal } from "@/client/hooks/useFieldRefusal";
import { api } from "@/client/lib/api";
import { CACHE_SECONDS_RANGE } from "@/modules/dashboards/source-ranges";
import type { DataSource } from "./types";

// Create or edit an HTTP source. The credential is a vault reference picked from the vault, never a
// value typed here; header values are not secret and are shown to every admin of the account.

export interface DataSourceModalPayload {
  source: DataSource | null;
}

const FIELDS = [
  "name",
  "url",
  "method",
  "headers",
  "body",
  "credentialRef",
  "cacheSeconds",
] as const;

interface Draft {
  name: string;
  url: string;
  method: "GET" | "POST";
  headers: { name: string; value: string }[];
  body: string;
  credentialRef: string;
  cacheSeconds: string;
}

function draftOf(s: DataSource | null): Draft {
  return {
    name: s?.name ?? "",
    url: s?.url ?? "",
    method: s?.method ?? "GET",
    headers: s?.headers.map((h) => ({ ...h })) ?? [],
    body: s?.body ?? "",
    credentialRef: s?.credentialRef ?? "",
    cacheSeconds: String(s?.cacheSeconds ?? 60),
  };
}

function bodyOf(d: Draft) {
  return {
    name: d.name.trim(),
    url: d.url.trim(),
    method: d.method,
    headers: d.headers.filter((h) => h.name.trim() !== ""),
    body: d.method === "POST" && d.body.trim() !== "" ? d.body : null,
    credentialRef: d.credentialRef || null,
    cacheSeconds: Number(d.cacheSeconds),
  };
}

export function DataSourceModal({
  modal,
  onSaved,
}: {
  modal: ModalController<DataSourceModalPayload>;
  onSaved: (source: DataSource) => void;
}) {
  const { t } = useTranslation();
  const editing = modal.payload?.source ?? null;
  const [draft, setDraft] = useState<Draft>(draftOf(null));
  const [baseline, setBaseline] = useState<Draft>(draftOf(null));
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // The body is drawn for a POST only, so it is declared for a POST only.
  const refusal = useFieldRefusal(
    !modal.isOpen
      ? []
      : draft.method === "POST"
        ? FIELDS
        : FIELDS.filter((f) => f !== "body"),
  );
  const currentRef = useRef(bodyOf(draft));
  currentRef.current = bodyOf(draft);

  useOnModalOpen(modal, () => {
    refusal.clear();
    const d = draftOf(modal.payload?.source ?? null);
    setDraft(d);
    setBaseline(d);
    setError("");
  });

  const set = <K extends keyof Draft>(key: K, value: Draft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));
  const setHeader = (i: number, part: "name" | "value", value: string) =>
    setDraft((d) => ({
      ...d,
      headers: d.headers.map((h, j) => (j === i ? { ...h, [part]: value } : h)),
    }));

  const cacheValid =
    numberProblem(draft.cacheSeconds, CACHE_SECONDS_RANGE, false) === null;
  const canSave =
    draft.name.trim() !== "" &&
    /^https:\/\/\S+$/.test(draft.url.trim()) &&
    cacheValid;
  const dirty = JSON.stringify(draft) !== JSON.stringify(baseline);

  const save = async () => {
    setError("");
    setSaving(true);
    const body = bodyOf(draft);
    const held = (e: unknown) =>
      refusal.capture(
        e,
        t("dashboards.sources.saveFailed", "Could not save the data source"),
        body,
        currentRef.current,
      ) ?? "";
    try {
      const res = editing
        ? await api.api.v1.dashboards
            .sources({ sourceId: editing.id })
            .patch(body)
        : await api.api.v1.dashboards.sources.post(body);
      if (res.error || !res.data) {
        setError(held(res.error));
        return;
      }
      refusal.clear();
      onSaved(res.data.source as DataSource);
      modal.close();
    } catch (e) {
      setError(held(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      modal={modal}
      size="lg"
      unsavedChanges={dirty}
      busy={saving}
      title={
        editing
          ? t("dashboards.sources.editTitle", "Edit data source")
          : t("dashboards.sources.createTitle", "New data source")
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!saving && canSave) void save();
        }}
      >
        {error && (
          <div className="border-error bg-error-soft text-error rounded-lg border px-4 py-2 text-sm">
            {error}
          </div>
        )}
        <FormField
          label={t("dashboards.sources.name", "Name")}
          error={refusal.at("name", bodyOf(draft).name)}
        >
          <Input
            id="source-name"
            value={draft.name}
            onChange={(e) => set("name", e.target.value)}
            disabled={saving}
            required
          />
        </FormField>
        <FormField
          label={t("dashboards.sources.method", "Method")}
          group
          error={refusal.at("method", bodyOf(draft).method)}
        >
          <SegmentedControl
            value={draft.method}
            onChange={(v) => set("method", v)}
            // The request carries the draft as it was when the admin saved: nothing in it changes
            // while it is in flight, the method and the header rows included.
            disabled={saving}
            options={[
              { value: "GET", label: "GET" },
              { value: "POST", label: "POST" },
            ]}
          />
        </FormField>
        <FormField
          label={t("dashboards.sources.url", "URL")}
          error={refusal.at("url", bodyOf(draft).url)}
        >
          <Input
            id="source-url"
            value={draft.url}
            onChange={(e) => set("url", e.target.value)}
            disabled={saving}
            required
            placeholder="https://example.com/api/figures?since={since}&until={until}"
            helperText={t(
              "dashboards.sources.urlHint",
              "https only. {since} and {until} become the panel's period (ISO instants), {tz} its time zone.",
            )}
          />
        </FormField>
        {draft.method === "POST" && (
          <FormField
            label={t("dashboards.sources.body", "Body")}
            error={refusal.at("body", bodyOf(draft).body)}
          >
            <Textarea
              id="source-body"
              value={draft.body}
              onChange={(e) => set("body", e.target.value)}
              disabled={saving}
              rows={4}
              className="font-mono text-xs"
              placeholder='{"since": "{since}", "until": "{until}"}'
            />
          </FormField>
        )}
        <FormField
          label={t("dashboards.sources.headers", "Headers")}
          group
          error={refusal.at("headers", bodyOf(draft).headers)}
        >
          <div className="flex flex-col gap-2">
            {draft.headers.map((h, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own while typed.
              <div key={i} className="flex items-center gap-2">
                <Input
                  aria-label={t("dashboards.sources.headerName", "Header name")}
                  value={h.name}
                  onChange={(e) => setHeader(i, "name", e.target.value)}
                  disabled={saving}
                  placeholder="X-Api-Version"
                />
                <Input
                  aria-label={t(
                    "dashboards.sources.headerValue",
                    "Header value",
                  )}
                  value={h.value}
                  onChange={(e) => setHeader(i, "value", e.target.value)}
                  disabled={saving}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  aria-label={t(
                    "dashboards.sources.removeHeader",
                    "Remove header",
                  )}
                  onClick={() =>
                    set(
                      "headers",
                      draft.headers.filter((_, j) => j !== i),
                    )
                  }
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            ))}
            <div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={saving}
                onClick={() =>
                  set("headers", [...draft.headers, { name: "", value: "" }])
                }
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {t("dashboards.sources.addHeader", "Add header")}
              </Button>
            </div>
            <p className="text-text-muted text-xs">
              {t(
                "dashboards.sources.headersHint",
                "Shown to the account's admins: put a token in the credential below, not here.",
              )}
            </p>
          </div>
        </FormField>
        <FormField
          label={t("dashboards.sources.credential", "Credential")}
          group
          error={refusal.at("credentialRef", bodyOf(draft).credentialRef)}
        >
          <CredentialPicker
            value={draft.credentialRef}
            onChange={(v) => set("credentialRef", v)}
            disabled={saving}
            ariaLabel={t("dashboards.sources.credential", "Credential")}
          />
        </FormField>
        <FormField
          label={t("dashboards.sources.cache", "Cache (seconds)")}
          error={refusal.at("cacheSeconds", bodyOf(draft).cacheSeconds)}
        >
          <NumberInput
            id="source-cache"
            range={CACHE_SECONDS_RANGE}
            value={draft.cacheSeconds}
            onChange={(e) => set("cacheSeconds", e.target.value)}
            disabled={saving}
            helperText={t(
              "dashboards.sources.cacheHint",
              "0 to 300. Within it, every panel and viewer reading the same period shares one request.",
            )}
          />
        </FormField>
        <div className="flex justify-end gap-2">
          <ModalCancelButton disabled={saving} />
          <Button type="submit" loading={saving} disabled={!canSave}>
            {t("common.save", "Save")}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
