import { Check, Copy } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/client/components/Button";
import { Input } from "@/client/components/Input";
import {
  Modal,
  type ModalController,
  useOnModalOpen,
} from "@/client/components/Modal";
import { useFieldRefusal } from "@/client/hooks/useFieldRefusal";
import { notifyTenantsChanged } from "@/client/lib/activeTenant";
import { api } from "@/client/lib/api";
import { isValidSlug, slugify } from "@/client/lib/utils";

// SUPER_ADMIN "create tenant" modal. Optionally seeds the first TENANT_ADMIN via an invite (the
// new-tenant + first-user journey); on success the one-time accept link is shown to copy.
const labelCls = "mb-1 block font-medium text-sm text-text-primary";

// The keys of the body this modal writes: the route refuses by them, and a duplicate slug answers
// 409 "tenant slug already in use" naming `slug`.
const TENANT_FIELDS = ["name", "slug", "adminEmail"] as const;

export function CreateTenantModal({
  modal,
  onCreated,
}: {
  modal: ModalController;
  onCreated: () => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  // The slug auto-derives from the name until the operator edits it directly.
  const [slugEdited, setSlugEdited] = useState(false);
  const [adminEmail, setAdminEmail] = useState("");
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const refusal = useFieldRefusal(modal.isOpen ? TENANT_FIELDS : []);

  const slugInvalid = slug.length > 0 && !isValidSlug(slug);

  // The result view (link set) means the tenant is already saved; the auto-derived slug is
  // not an independent dirty signal, so only count a manually edited slug.
  const isDirty =
    !link &&
    (name.trim() !== "" ||
      (slugEdited && slug.trim() !== "") ||
      adminEmail.trim() !== "");

  useOnModalOpen(modal, () => {
    // The component outlives the dialog, so a mark from the last session is still held here.
    refusal.clear();
    setName("");
    setSlug("");
    setSlugEdited(false);
    setAdminEmail("");
    setLink(null);
    setCopied(false);
    setError("");
  });

  const handleNameChange = (value: string) => {
    setName(value);
    if (!slugEdited) setSlug(slugify(value));
  };

  // What the inputs hold right now, in the server's vocabulary, and what the write sends. The slug
  // is the one that refuses in practice: a duplicate answers 409 and names it.
  const current = {
    name,
    slug,
    adminEmail: adminEmail.trim() || undefined,
  };
  const currentRef = useRef(current);
  currentRef.current = current;

  const handleSubmit = async () => {
    setError("");
    setLoading(true);
    const body = { ...current };
    const held = (e: unknown) =>
      refusal.capture(
        e,
        t("tenant.createFailed", "Could not create the tenant"),
        body,
        currentRef.current,
      ) ?? "";
    try {
      const { data, error: apiError } = await api.api.v1.tenants.post(body);
      if (apiError) {
        setError(held(apiError));
        return;
      }
      refusal.clear();
      onCreated();
      // Let the header switcher (and any other cached list) refetch so the new tenant is
      // immediately selectable without a full reload.
      notifyTenantsChanged();
      if (data?.invite) {
        setLink(data.invite.acceptUrl);
      } else {
        modal.close();
      }
    } catch (e) {
      setError(held(e));
    } finally {
      setLoading(false);
    }
  };

  const copyLink = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch {
      // Clipboard may be unavailable (insecure context); the link stays selectable.
    }
  };

  return (
    <Modal
      modal={modal}
      title={t("tenant.create", "Create tenant")}
      size="md"
      unsavedChanges={isDirty}
    >
      {link ? (
        <div className="space-y-4">
          <p className="text-text-secondary text-sm">
            {t(
              "invite.linkHint",
              "Send this one-time link to the invitee. It is shown only once.",
            )}
          </p>
          <div className="flex items-center gap-2">
            <code className="border-border bg-bg-tertiary text-text-primary flex-1 truncate rounded-lg border px-3 py-2 text-xs">
              {link}
            </code>
            <Button size="sm" variant="secondary" onClick={copyLink}>
              {copied ? (
                <Check className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Copy className="h-4 w-4" aria-hidden="true" />
              )}
              {copied ? t("common.copied", "Copied") : t("common.copy", "Copy")}
            </Button>
          </div>
          <div className="flex justify-end">
            <Button onClick={modal.close}>{t("common.done", "Done")}</Button>
          </div>
        </div>
      ) : (
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!loading) void handleSubmit();
          }}
        >
          {error && (
            <div className="border-error bg-error-soft text-error rounded-lg border px-4 py-2 text-sm">
              {error}
            </div>
          )}
          <div>
            <label htmlFor="tenant-name" className={labelCls}>
              {t("tenant.name", "Name")}
            </label>
            <Input
              id="tenant-name"
              type="text"
              value={name}
              onChange={(e) => handleNameChange(e.target.value)}
              required
              disabled={loading}
              error={!!refusal.at("name", current.name)}
              errorMessage={refusal.at("name", current.name) ?? undefined}
            />
          </div>
          <div>
            <label htmlFor="tenant-slug" className={labelCls}>
              {t("tenant.slug", "Slug")}
            </label>
            <Input
              id="tenant-slug"
              type="text"
              value={slug}
              onChange={(e) => {
                setSlugEdited(true);
                setSlug(e.target.value);
              }}
              required
              disabled={loading}
              placeholder="acme-co"
              error={!!refusal.at("slug", current.slug)}
              errorMessage={
                slugInvalid
                  ? t(
                      "tenant.slugInvalid",
                      "Use lowercase letters, numbers and single hyphens (no leading/trailing hyphen).",
                    )
                  : (refusal.at("slug", current.slug) ?? undefined)
              }
              helperText={t(
                "tenant.slugHint",
                "Lowercase letters, numbers and hyphens.",
              )}
            />
          </div>
          <div>
            <label htmlFor="tenant-admin-email" className={labelCls}>
              {t("tenant.adminEmail", "First admin email (optional)")}
            </label>
            <Input
              id="tenant-admin-email"
              type="email"
              value={adminEmail}
              onChange={(e) => setAdminEmail(e.target.value)}
              disabled={loading}
              placeholder={t("auth.emailPlaceholder", "you@example.com")}
              error={!!refusal.at("adminEmail", current.adminEmail)}
              errorMessage={
                refusal.at("adminEmail", current.adminEmail) ?? undefined
              }
              helperText={t(
                "tenant.adminEmailHint",
                "If set, an invitation link for the tenant admin is generated.",
              )}
            />
          </div>
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              onClick={modal.close}
              disabled={loading}
            >
              {t("common.cancel", "Cancel")}
            </Button>
            <Button
              type="submit"
              loading={loading}
              disabled={loading || !name.trim() || !slug.trim() || slugInvalid}
            >
              {t("tenant.create", "Create tenant")}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}
