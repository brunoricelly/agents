import { Check, Copy, LogOut, X } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  DataBoundary,
  FormField,
  Input,
  useModalController,
  useToast,
  useUnsavedChanges,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { formatDateTime, formatRelativeTime } from "@/client/lib/utils";
import {
  EMPTY_EMBED_DRAFT,
  type EmbedDraft,
  EmbedLinks,
  type IssuedEmbedLink,
  IssuedLink,
  isEmbedDraft,
  withAddress,
} from "./EmbedLinks";

// Who can open a dashboard at its public address (docs/dashboards.md, "Viewer access"): the list of
// addresses and domains, the link to send, and everyone who has opened it there, with a way to sign
// any of them out. Shown in the dashboard's settings.

type ViewersData = NonNullable<
  Awaited<
    ReturnType<ReturnType<typeof api.api.v1.dashboards>["viewers"]["get"]>
  >["data"]
>;

const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// One field takes both: an entry with a local part is an address, anything else a domain.
function classify(raw: string): { kind: "email" | "domain"; value: string } {
  const value = raw.trim().toLowerCase();
  if (EMAIL_SHAPE.test(value)) return { kind: "email", value };
  return { kind: "domain", value: value.replace(/^@+/, "") };
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// `onBusy` reports the list's save to the enclosing modal, which holds its close while the write is on
// its way (docs/modals.md, "Guard user-driven close while loading"); `onDirty`, an edit not saved yet,
// so a modal that closes itself after another save keeps it open instead; `onEmbedDraft`, the same
// for an embed link filled in and not created.
export function ViewerAccess({
  dashboardId,
  addressKey,
  onBusy,
  onIssuedShown,
  onDirty,
  onEmbedDraft,
}: {
  dashboardId: string;
  // What the address is built from (the dashboard's slug): when it changes, the link is read again,
  // and the list being edited is kept.
  addressKey?: string;
  onBusy?: (busy: boolean) => void;
  // Whether a link just created or rotated is on screen and not dismissed: its token is shown only
  // there, so a modal that would close itself after another save stays open instead.
  onIssuedShown?: (shown: boolean) => void;
  onDirty?: (dirty: boolean) => void;
  onEmbedDraft?: (draft: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const confirm = useModalController<ConfirmPayload>();
  const [data, setData] = useState<ViewersData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [emails, setEmails] = useState<string[]>([]);
  const [domains, setDomains] = useState<string[]>([]);
  const [entry, setEntry] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // An embed link's write on its way, and the link it answered: held here, above the boundary a failed
  // refresh swaps the content for, so a token shown once is never lost to a list that did not reload.
  const [embedBusy, setEmbedBusy] = useState(false);
  const [issued, setIssued] = useState<
    (IssuedEmbedLink & { readsBefore: number }) | null
  >(null);
  // And a link being filled in and not created yet, for the same reason.
  const [embedDraft, setEmbedDraft] = useState<EmbedDraft>(EMPTY_EMBED_DRAFT);
  const hasEmbedDraft = isEmbedDraft(embedDraft);
  useUnsavedChanges(hasEmbedDraft);
  useEffect(() => {
    onEmbedDraft?.(hasEmbedDraft);
  }, [hasEmbedDraft, onEmbedDraft]);
  // Every read of this screen is numbered when it STARTS. The address a link opens is the server's
  // answer at the time of the write, and only a read that started after that answer arrived knows a
  // newer one: an older read's address may be the stale one, and rewriting with it breaks the link.
  const reads = useRef(0);
  const applied = useRef(0);
  const [addressRead, setAddressRead] = useState<{
    address: string;
    read: number;
  } | null>(null);
  const showIssued = useCallback((link: IssuedEmbedLink) => {
    setIssued({ ...link, readsBefore: reads.current });
  }, []);

  useEffect(() => {
    onBusy?.(saving || embedBusy);
  }, [saving, embedBusy, onBusy]);
  useEffect(() => {
    onIssuedShown?.(issued !== null);
  }, [issued, onIssuedShown]);
  // A new address saved while the link is on screen, or one the write did not know yet: the token is
  // the same, and the address it opens is the one a later read found (a link reads its dashboard by
  // the slug the address names). `withAddress` hands back the same link when nothing moves.
  useEffect(() => {
    if (!addressRead || !issued || addressRead.read <= issued.readsBefore) {
      return;
    }
    // The same object when nothing moves, so this does not run again; the spread keeps `readsBefore`.
    setIssued((prev) =>
      prev ? (withAddress(prev, addressRead.address) as typeof prev) : prev,
    );
  }, [addressRead, issued]);

  const route = api.api.v1.dashboards({ id: dashboardId }).viewers;

  // `keepDraft` refreshes who has opened it without touching the list being edited: signing someone out
  // must not throw away an entry taken off the list and not saved yet.
  const load = useCallback(
    async (keepDraft = false) => {
      setError(false);
      const read = ++reads.current;
      try {
        const res = await api.api.v1
          .dashboards({ id: dashboardId })
          .viewers.get();
        // A read that started earlier and answered after a later one is older than what is on
        // screen: its list, its links and its address are all dropped (docs/modals.md).
        if (read < applied.current) return;
        if (res.error || !res.data) {
          setError(true);
          return;
        }
        applied.current = read;
        setData(res.data);
        setAddressRead({ address: res.data.address, read });
        if (keepDraft) return;
        setEmails(res.data.emails);
        setDomains(res.data.domains);
      } catch {
        setError(true);
      } finally {
        setLoading(false);
      }
    },
    [dashboardId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  const shownKey = useRef(addressKey);
  useEffect(() => {
    if (shownKey.current === addressKey) return;
    shownKey.current = addressKey;
    void load(true);
  }, [addressKey, load]);

  const dirty =
    data !== null &&
    (entry.trim() !== "" ||
      !sameList([...emails].sort(), data.emails) ||
      !sameList([...domains].sort(), data.domains));
  useUnsavedChanges(dirty);
  useEffect(() => {
    onDirty?.(dirty);
  }, [dirty, onDirty]);

  const link = data ? `${window.location.origin}${data.address}` : "";

  // The field's entries merged into the list. Save takes them too: typing an address and pressing Save
  // without Add must not save a list without it.
  function withEntry(): { emails: string[]; domains: string[] } {
    const parts = entry
      .split(/[\s,;]+/)
      .map((p) => p.trim())
      .filter(Boolean);
    const nextEmails = new Set(emails);
    const nextDomains = new Set(domains);
    for (const part of parts) {
      const { kind, value } = classify(part);
      (kind === "email" ? nextEmails : nextDomains).add(value);
    }
    return { emails: [...nextEmails], domains: [...nextDomains] };
  }

  // The list is held while it is being saved: the answer replaces it, and an edit made meanwhile would
  // be lost under it.
  function add(e?: FormEvent) {
    e?.preventDefault();
    if (saving || !entry.trim()) return;
    const next = withEntry();
    setEmails(next.emails);
    setDomains(next.domains);
    setEntry("");
  }

  async function save() {
    setSaving(true);
    setSaveError(null);
    // Numbered like a read: its answer replaces the screen too, and a read that started after it (an
    // embed link created or revoked meanwhile) may already show newer links and who opened it.
    const read = ++reads.current;
    try {
      const res = await route.put(withEntry());
      if (res.error || !res.data) {
        setSaveError(
          apiErrorMessage(res.error) ??
            t("dashboards.saveError", "Could not save."),
        );
        return;
      }
      const answer = res.data;
      if (read < applied.current) {
        // Older than what is on screen: only the list it saved is news.
        setData((prev) =>
          prev
            ? { ...prev, emails: answer.emails, domains: answer.domains }
            : answer,
        );
      } else {
        applied.current = read;
        setData(answer);
        setAddressRead({ address: answer.address, read });
      }
      setEmails(res.data.emails);
      setDomains(res.data.domains);
      setEntry("");
      showToast(t("dashboards.viewers.saved", "List saved."), "success");
    } catch (e) {
      setSaveError(
        apiErrorMessage(e) ?? t("dashboards.saveError", "Could not save."),
      );
    } finally {
      setSaving(false);
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // The link stays selectable on screen.
    }
  }

  function revoke(viewer: ViewersData["viewers"][number]) {
    confirm.open({
      title: t("dashboards.viewers.revokeTitle", "Sign {{email}} out", {
        email: viewer.email,
      }),
      message: t(
        "dashboards.viewers.revokeMessage",
        "Their open sessions in this account end now. While the address is on a list, they can sign in again; take it off the list to keep them out.",
      ),
      confirmLabel: t("dashboards.viewers.revoke", "Sign out"),
      danger: true,
      onConfirm: async () => {
        const res = await api.api.v1
          .dashboards({ id: dashboardId })
          .viewers({ viewerId: viewer.id })
          .revoke.post();
        if (res.error) {
          showToast(
            apiErrorMessage(res.error) ??
              t("dashboards.saveError", "Could not save."),
            "error",
          );
          throw res.error;
        }
        await load(true);
      },
    });
  }

  // A link someone read the dashboard through is "who opened it" too, by its label: it stands for a
  // screen in another app, not for a person.
  const usedLinks = (data?.embedLinks ?? []).filter((l) => l.lastUsedAt);

  const chips = [
    ...emails.map((value) => ({ kind: "email" as const, value })),
    ...domains.map((value) => ({ kind: "domain" as const, value })),
  ];

  return (
    <section className="flex flex-col gap-4" aria-labelledby="viewer-access">
      <ConfirmDialog modal={confirm} />
      <div>
        <h3
          id="viewer-access"
          className="text-text-primary text-sm font-semibold"
        >
          {t("dashboards.viewers.title", "Who can view")}
        </h3>
        <p className="text-text-secondary mt-1 text-xs">
          {t(
            "dashboards.viewers.hint",
            "People outside the account open this dashboard at its link, after signing in with a code sent to their e-mail or with Google. A domain admits every address at exactly that domain. Taking an entry off cuts its access on the next request.",
          )}
        </p>
      </div>
      {issued && <IssuedLink issued={issued} onDone={() => setIssued(null)} />}
      <DataBoundary
        loading={loading}
        error={error}
        // A retry after the list has loaded keeps the draft: the refresh that failed was one that
        // keeps it (a sign-out, a new slug), and a plain reload would put back what was taken off.
        onRetry={() => void load(data !== null)}
        isEmpty={false}
      >
        {data && (
          <>
            <FormField label={t("dashboards.viewers.link", "Link")}>
              <div className="flex items-center gap-2">
                <Input
                  id="viewer-link"
                  readOnly
                  value={link}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => void copy()}
                  aria-label={t("dashboards.viewers.copy", "Copy link")}
                >
                  {copied ? (
                    <Check className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Copy className="h-4 w-4" aria-hidden="true" />
                  )}
                </Button>
              </div>
            </FormField>

            <form className="flex flex-col gap-2" onSubmit={add}>
              <FormField
                label={t("dashboards.viewers.add", "Addresses and domains")}
                description={t(
                  "dashboards.viewers.addHint",
                  "Type an e-mail (ana@empresa.com) or a domain (empresa.com) and press Enter. Several at once, separated by commas, work too.",
                )}
              >
                <div className="flex items-center gap-2">
                  <Input
                    id="viewer-entry"
                    value={entry}
                    disabled={saving}
                    onChange={(e) => setEntry(e.target.value)}
                    placeholder="ana@empresa.com, parceiro.com.br"
                  />
                  <Button
                    type="submit"
                    variant="secondary"
                    size="sm"
                    disabled={saving || !entry.trim()}
                  >
                    {t("dashboards.viewers.addAction", "Add")}
                  </Button>
                </div>
              </FormField>
            </form>

            {chips.length === 0 ? (
              <p className="text-text-muted text-sm">
                {t(
                  "dashboards.viewers.empty",
                  "Nobody outside the account can open this dashboard.",
                )}
              </p>
            ) : (
              <ul
                className="flex flex-wrap gap-2"
                aria-label={t("dashboards.viewers.listLabel", "Who can view")}
              >
                {chips.map((c) => (
                  <li
                    key={`${c.kind}:${c.value}`}
                    className="border-border bg-bg-tertiary text-text-primary flex items-center gap-1 rounded-full border py-0.5 pr-1 pl-3 text-sm"
                  >
                    <span>{c.kind === "domain" ? `@${c.value}` : c.value}</span>
                    <button
                      type="button"
                      className="text-text-muted hover:bg-bg-hover hover:text-text-primary rounded-full p-0.5 disabled:opacity-50"
                      disabled={saving}
                      aria-label={t(
                        "dashboards.viewers.remove",
                        "Remove {{entry}}",
                        {
                          entry: c.value,
                        },
                      )}
                      onClick={() =>
                        c.kind === "email"
                          ? setEmails(emails.filter((v) => v !== c.value))
                          : setDomains(domains.filter((v) => v !== c.value))
                      }
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {saveError && (
              <p className="text-error text-sm" role="alert">
                {saveError}
              </p>
            )}
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                onClick={() => void save()}
                loading={saving}
                disabled={!dirty}
              >
                {t("dashboards.viewers.save", "Save list")}
              </Button>
            </div>

            <EmbedLinks
              dashboardId={dashboardId}
              links={data.embedLinks ?? []}
              onChanged={() => load(true)}
              onBusy={setEmbedBusy}
              onIssued={showIssued}
              issuing={issued !== null}
              busy={embedBusy}
              draft={embedDraft}
              onDraftChange={setEmbedDraft}
            />

            <div className="border-border flex flex-col gap-2 border-t pt-4">
              <h4 className="text-text-primary text-sm font-medium">
                {t("dashboards.viewers.who", "Who has opened it")}
              </h4>
              {usedLinks.length > 0 && (
                <ul
                  className="divide-border flex flex-col divide-y"
                  aria-label={t(
                    "dashboards.embed.openedBy",
                    "Opened through an embed link",
                  )}
                >
                  {usedLinks.map((l) => (
                    <li
                      key={`embed:${l.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 py-2"
                    >
                      <div className="min-w-0">
                        <p className="text-text-primary truncate text-sm">
                          {l.label}
                        </p>
                        <p className="text-text-muted text-xs">
                          <time
                            dateTime={new Date(
                              l.lastUsedAt as Date,
                            ).toISOString()}
                          >
                            {t(
                              "dashboards.viewers.lastSeen",
                              "Last opened {{when}} · {{at}}",
                              {
                                when: formatRelativeTime(
                                  l.lastUsedAt as Date,
                                  i18n.language,
                                ),
                                at: formatDateTime(
                                  l.lastUsedAt as Date,
                                  i18n.language,
                                ),
                              },
                            )}
                          </time>
                        </p>
                      </div>
                      <Badge variant="secondary">
                        {t("dashboards.embed.badge", "Embed link")}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
              {data.viewers.length === 0 && usedLinks.length === 0 ? (
                <p className="text-text-muted text-sm">
                  {t(
                    "dashboards.viewers.nobody",
                    "Nobody has opened it at its link yet.",
                  )}
                </p>
              ) : (
                <ul className="divide-border flex flex-col divide-y">
                  {data.viewers.map((v) => (
                    <li
                      key={v.id}
                      className="flex flex-wrap items-center justify-between gap-2 py-2"
                    >
                      <div className="min-w-0">
                        <p className="text-text-primary truncate text-sm">
                          {v.email}
                        </p>
                        <p className="text-text-muted text-xs">
                          <time dateTime={new Date(v.lastSeenAt).toISOString()}>
                            {t(
                              "dashboards.viewers.lastSeen",
                              "Last opened {{when}} · {{at}}",
                              {
                                when: formatRelativeTime(
                                  v.lastSeenAt,
                                  i18n.language,
                                ),
                                at: formatDateTime(v.lastSeenAt, i18n.language),
                              },
                            )}
                          </time>
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        {!v.admitted && (
                          <Badge variant="warning">
                            {t("dashboards.viewers.offList", "Off the list")}
                          </Badge>
                        )}
                        {v.signedIn ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => revoke(v)}
                          >
                            <LogOut className="h-4 w-4" aria-hidden="true" />
                            {t("dashboards.viewers.revoke", "Sign out")}
                          </Button>
                        ) : (
                          <Badge variant="secondary">
                            {t("dashboards.viewers.signedOut", "Signed out")}
                          </Badge>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </DataBoundary>
    </section>
  );
}
