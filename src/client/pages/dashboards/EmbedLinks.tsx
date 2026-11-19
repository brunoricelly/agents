import { Check, Copy, KeyRound, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Button,
  ConfirmDialog,
  type ConfirmPayload,
  FormField,
  Input,
  SwitchField,
  useModalController,
  useToast,
} from "@/client/components";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { formatDateTime, formatRelativeTime } from "@/client/lib/utils";

// Embed links (docs/dashboards.md, "Embed links"): a link that opens this dashboard, read-only, inside
// another app's page, a Chatwoot Dashboard App, with no sign-in. Shown in the dashboard's Share screen,
// under who can view. The token is in the link, and the link is on screen once, right after creating or
// rotating it; the list never has it.

export interface EmbedLink {
  id: string;
  label: string;
  origins: string[];
  createdAt: string | Date;
  lastUsedAt: string | Date | null;
  // Whether a read through it carries the contact's name, phone and e-mail (a theme's conversations).
  showContactData: boolean;
}

// A link being filled in and not created yet. Held by the Share screen, above the list's loading
// boundary, so a refresh that fails and is retried does not drop it.
export interface EmbedDraft {
  label: string;
  origins: string;
  showContactData: boolean;
}

export const EMPTY_EMBED_DRAFT: EmbedDraft = {
  label: "",
  origins: "",
  showContactData: false,
};

export function isEmbedDraft(draft: EmbedDraft): boolean {
  return (
    draft.label.trim() !== "" ||
    draft.origins.trim() !== "" ||
    draft.showContactData
  );
}

export interface IssuedEmbedLink {
  label: string;
  url: string;
  tvUrl: string;
}

// The same link at another address of its dashboard (`/d/<account>/<slug>`, after a slug saved while
// it is on screen), keeping its token.
export function withAddress(
  issued: IssuedEmbedLink,
  address: string,
): IssuedEmbedLink {
  const move = (url: string, tv: boolean) => {
    try {
      const moved = new URL(url);
      moved.pathname = `${address}${tv ? "/tv" : ""}`;
      return moved.toString();
    } catch {
      return url;
    }
  };
  const url = move(issued.url, false);
  const tvUrl = move(issued.tvUrl, true);
  return url === issued.url && tvUrl === issued.tvUrl
    ? issued
    : { ...issued, url, tvUrl };
}

function CopyField({
  id,
  label,
  value,
}: {
  id: string;
  label: string;
  value: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // The link stays selectable on screen.
    }
  }
  return (
    <FormField label={label}>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          readOnly
          value={value}
          onFocus={(e) => e.currentTarget.select()}
        />
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={() => void copy()}
          aria-label={t("dashboards.embed.copy", "Copy {{what}}", {
            what: label,
          })}
        >
          {copied ? (
            <Check className="h-4 w-4" aria-hidden="true" />
          ) : (
            <Copy className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
      </div>
    </FormField>
  );
}

// The link just created or rotated, on screen once. Rendered by the Share screen above its own error
// boundary, so a refresh that fails right after does not take the only copy of the token with it.
export function IssuedLink({
  issued,
  onDone,
}: {
  issued: IssuedEmbedLink;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="border-accent bg-bg-tertiary flex flex-col gap-3 rounded-lg border p-3"
      role="status"
    >
      <p className="text-text-primary text-sm">
        {t(
          "dashboards.embed.issued",
          "Link for {{label}}. Copy it now: it is not shown again.",
          { label: issued.label },
        )}
      </p>
      <CopyField
        id="embed-url"
        label={t("dashboards.embed.url", "Link")}
        value={issued.url}
      />
      <CopyField
        id="embed-tv-url"
        label={t("dashboards.embed.tvUrl", "Link in TV mode")}
        value={issued.tvUrl}
      />
      <div className="flex justify-end">
        <Button type="button" variant="ghost" size="sm" onClick={onDone}>
          {t("dashboards.embed.done", "Done")}
        </Button>
      </div>
    </div>
  );
}

// `onBusy` reports a write on its way to the enclosing modal, which holds its close meanwhile
// (docs/modals.md): closing it would unmount this screen and lose the token the write answers.
// `draft` is the link being filled in, held by the caller.
export function EmbedLinks({
  dashboardId,
  links,
  onChanged,
  onBusy,
  onIssued,
  issuing,
  busy,
  draft,
  onDraftChange,
}: {
  dashboardId: string;
  links: EmbedLink[];
  // Reads the Share screen again: the list, and who opened it.
  onChanged: () => Promise<void>;
  onBusy: (busy: boolean) => void;
  onIssued: (issued: IssuedEmbedLink) => void;
  // A link answered earlier is still on screen: another create or rotation would replace its token
  // before it was copied, so they wait for it to be dismissed.
  issuing: boolean;
  // A write the caller holds as still on its way: a remount (the list's retry after a failed refresh)
  // starts this screen over, while a create sent before it may not have answered yet.
  busy: boolean;
  draft: EmbedDraft;
  onDraftChange: (draft: EmbedDraft) => void;
}) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const confirm = useModalController<ConfirmPayload>();
  const { label, origins, showContactData } = draft;
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One write at a time: each answers a token shown once, and a second answer would replace the first
  // on screen before it was copied.
  const [mutatingHere, setMutating] = useState(false);
  const mutating = mutatingHere || busy;
  const hold = (holding: boolean) => {
    setMutating(holding);
    onBusy(holding);
  };

  const route = api.api.v1.dashboards({ id: dashboardId })["embed-links"];
  const saveError = t("dashboards.saveError", "Could not save.");

  async function create(e: FormEvent) {
    e.preventDefault();
    const list = origins
      .split(/[\s,;]+/)
      .map((o) => o.trim())
      .filter(Boolean);
    if (mutating || issuing || !label.trim() || list.length === 0) return;
    setCreating(true);
    hold(true);
    setError(null);
    try {
      const res = await route.post({
        label: label.trim(),
        origins: list,
        showContactData,
      });
      if (res.error || !res.data) {
        setError(apiErrorMessage(res.error) ?? saveError);
        return;
      }
      onIssued({
        label: res.data.link.label,
        url: res.data.url,
        tvUrl: res.data.tvUrl,
      });
      onDraftChange(EMPTY_EMBED_DRAFT);
      await onChanged();
    } catch (err) {
      setError(apiErrorMessage(err) ?? saveError);
    } finally {
      setCreating(false);
      hold(false);
    }
  }

  function rotate(link: EmbedLink) {
    confirm.open({
      title: t("dashboards.embed.rotateTitle", "New link for {{label}}", {
        label: link.label,
      }),
      message: t(
        "dashboards.embed.rotateMessage",
        "The current link stops working now. Put the new one in the other app.",
      ),
      confirmLabel: t("dashboards.embed.rotate", "New link"),
      onConfirm: async () => {
        hold(true);
        try {
          const res = await route({ linkId: link.id }).rotate.post();
          if (res.error || !res.data) {
            showToast(apiErrorMessage(res.error) ?? saveError, "error");
            throw res.error ?? new Error("rotate failed");
          }
          onIssued({
            label: res.data.link.label,
            url: res.data.url,
            tvUrl: res.data.tvUrl,
          });
          await onChanged();
        } finally {
          hold(false);
        }
      },
    });
  }

  // The contact data switch of a live link: it holds on the next read through it, with no new token.
  async function setContactData(link: EmbedLink, on: boolean) {
    if (mutating) return;
    hold(true);
    try {
      const res = await route({ linkId: link.id }).patch({
        showContactData: on,
      });
      if (res.error || !res.data) {
        showToast(apiErrorMessage(res.error) ?? saveError, "error");
        return;
      }
      await onChanged();
    } catch (err) {
      showToast(apiErrorMessage(err) ?? saveError, "error");
    } finally {
      hold(false);
    }
  }

  const contactDataLabel = t(
    "dashboards.embed.contactData",
    "Show contact data",
  );
  const contactDataHelp = t(
    "dashboards.embed.contactDataHelp",
    "The contact's name, phone and e-mail in a theme's conversations on an occurrences panel.\n\nOff, the link lists the conversations without them, and the server does not send them.\n\nOn, whoever has the link sees them with no sign-in.",
  );

  function revoke(link: EmbedLink) {
    confirm.open({
      title: t("dashboards.embed.revokeTitle", "Revoke {{label}}", {
        label: link.label,
      }),
      message: t(
        "dashboards.embed.revokeMessage",
        "The link stops working now, and the page in the other app says access was revoked.",
      ),
      confirmLabel: t("dashboards.embed.revoke", "Revoke"),
      danger: true,
      onConfirm: async () => {
        hold(true);
        try {
          const res = await route({ linkId: link.id }).revoke.post();
          if (res.error) {
            showToast(apiErrorMessage(res.error) ?? saveError, "error");
            throw res.error;
          }
          await onChanged();
        } finally {
          hold(false);
        }
      },
    });
  }

  return (
    <section
      className="border-border flex flex-col gap-4 border-t pt-4"
      aria-labelledby="embed-links"
    >
      <ConfirmDialog modal={confirm} />
      <div>
        <h3
          id="embed-links"
          className="text-text-primary text-sm font-semibold"
        >
          {t("dashboards.embed.title", "Embed in another app")}
        </h3>
        <p className="text-text-secondary mt-1 text-xs">
          {t(
            "dashboards.embed.hint",
            "A link that opens this dashboard, read-only and with no sign-in, inside another app's page, such as a Chatwoot Dashboard App. Only the origins you list can show it.",
          )}
        </p>
      </div>

      {links.length === 0 ? (
        <p className="text-text-muted text-sm">
          {t("dashboards.embed.empty", "No embed links.")}
        </p>
      ) : (
        <ul
          className="divide-border flex flex-col divide-y"
          aria-label={t("dashboards.embed.listLabel", "Embed links")}
        >
          {links.map((link) => (
            <li
              key={link.id}
              className="flex flex-wrap items-center justify-between gap-2 py-2"
            >
              <div className="min-w-0">
                <p className="text-text-primary truncate text-sm">
                  {link.label}
                </p>
                <p className="text-text-muted truncate text-xs">
                  {link.origins.join(", ")}
                </p>
                <p className="text-text-muted text-xs">
                  {t("dashboards.embed.created", "Created {{at}}", {
                    at: formatDateTime(link.createdAt, i18n.language),
                  })}
                  {" · "}
                  {link.lastUsedAt
                    ? t("dashboards.embed.lastUsed", "Last used {{when}}", {
                        when: formatRelativeTime(
                          link.lastUsedAt,
                          i18n.language,
                        ),
                      })
                    : t("dashboards.embed.neverUsed", "Never used")}
                </p>
                <SwitchField
                  id={`embed-contact-data-${link.id}`}
                  className="mt-1"
                  checked={link.showContactData}
                  disabled={mutating}
                  onCheckedChange={(on) => void setContactData(link, on)}
                  label={contactDataLabel}
                  help={contactDataHelp}
                />
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={mutating || issuing}
                  onClick={() => rotate(link)}
                >
                  <KeyRound className="h-4 w-4" aria-hidden="true" />
                  {t("dashboards.embed.rotate", "New link")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={mutating}
                  onClick={() => revoke(link)}
                >
                  <Trash2 className="h-4 w-4" aria-hidden="true" />
                  {t("dashboards.embed.revoke", "Revoke")}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <form className="flex flex-col gap-2" onSubmit={create}>
        <FormField label={t("dashboards.embed.label", "Name")}>
          <Input
            id="embed-label"
            value={label}
            disabled={creating}
            maxLength={100}
            onChange={(e) => onDraftChange({ ...draft, label: e.target.value })}
            placeholder={t("dashboards.embed.labelPlaceholder", "Chatwoot SAC")}
          />
        </FormField>
        <FormField
          label={t("dashboards.embed.origins", "Allowed origins")}
          description={t(
            "dashboards.embed.originsHint",
            "The address of the app that shows it, with https and nothing after the domain (https://atendimento.example.com). Several, separated by commas, work too.",
          )}
        >
          <Input
            id="embed-origins"
            value={origins}
            disabled={creating}
            onChange={(e) =>
              onDraftChange({ ...draft, origins: e.target.value })
            }
            placeholder="https://atendimento.example.com"
          />
        </FormField>
        <SwitchField
          id="embed-contact-data"
          checked={showContactData}
          disabled={creating}
          onCheckedChange={(on) =>
            onDraftChange({ ...draft, showContactData: on })
          }
          label={contactDataLabel}
          help={contactDataHelp}
        />
        {error && (
          <p className="text-error text-sm" role="alert">
            {error}
          </p>
        )}
        <div className="flex justify-end">
          <Button
            type="submit"
            size="sm"
            loading={creating}
            disabled={mutating || issuing || !label.trim() || !origins.trim()}
          >
            {t("dashboards.embed.create", "Create link")}
          </Button>
        </div>
      </form>
    </section>
  );
}
