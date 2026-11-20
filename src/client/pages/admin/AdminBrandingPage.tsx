import { Loader2, Palette, Trash2, Upload } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Navigate } from "react-router";
import {
  Button,
  Card,
  Input,
  SwitchField,
  useModalController,
  useToast,
} from "@/client/components";
import {
  type CropPayload,
  ImageCropperModal,
} from "@/client/components/ImageCropperModal";
import { useAuth } from "@/client/contexts/AuthContext";
import { useBranding } from "@/client/contexts/BrandingContext";
import { useFieldRefusal } from "@/client/hooks/useFieldRefusal";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { cn } from "@/client/lib/utils";
import { BRANDABLE_KEYS, type BrandableKey } from "@/lib/branding";
import { derivePalette, type Theme } from "@/lib/palette";

// GLOBAL identity editor (SUPER_ADMIN only). A brand name (white-label), colors in two modes —
// SIMPLE (one brand color, the rest derived per theme) and ADVANCED (explicit tokens, dark + light
// side by side) — and logo + favicon uploads (dark/light variants, cropped before upload). Every
// write re-pulls the global config so the live app updates.

// Field labels for the ADVANCED token editor, driven by the shared BRANDABLE_KEYS.
// t('branding.field.accent', 'Accent text')
// t('branding.field.accentHover', 'Accent text (hover)')
// t('branding.field.accentSoft', 'Accent tint')
// t('branding.field.accentSolid', 'Accent fill')
// t('branding.field.accentSolidHover', 'Accent fill (hover)')
// t('branding.field.accentForeground', 'Text on the accent fill')
const FIELD_DEFAULTS: Record<BrandableKey, string> = {
  accent: "Accent text",
  accentHover: "Accent text (hover)",
  accentSoft: "Accent tint",
  accentSolid: "Accent fill",
  accentSolidHover: "Accent fill (hover)",
  accentForeground: "Text on the accent fill",
};

type Tokens = Partial<Record<BrandableKey, string>>;
const DEFAULT_BRAND = "#5e6ad2";
const ASSET_KINDS = ["logo", "mark", "favicon"] as const;
const VARIANTS: Theme[] = ["dark", "light"];

// The keys of the branding patch, which are the names the route refuses by. The token maps and the
// switch are not here: neither has a single control a sentence could sit under.
const BRANDING_FIELDS = ["brandName", "siteUrl", "supportEmail"] as const;

// The single-colour picker belongs to SIMPLE mode; ADVANCED replaces it with the full palette. The
// value is written either way, so a refusal about it can arrive with no picker on screen.
const BRANDING_SIMPLE_FIELDS = [...BRANDING_FIELDS, "brandColor"] as const;

export function AdminBrandingPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { config, refresh } = useBranding();
  const { showToast } = useToast();

  const [brandName, setBrandName] = useState("");
  const [siteUrl, setSiteUrl] = useState("");
  const [supportEmail, setSupportEmail] = useState("");
  const [hideGithubLink, setHideGithubLink] = useState(false);
  const [mode, setMode] = useState<"SIMPLE" | "ADVANCED">("SIMPLE");
  const refusal = useFieldRefusal(
    mode === "SIMPLE" ? BRANDING_SIMPLE_FIELDS : BRANDING_FIELDS,
  );
  const [brandColor, setBrandColor] = useState("");
  const [tokensLight, setTokensLight] = useState<Tokens>({});
  const [tokensDark, setTokensDark] = useState<Tokens>({});
  const [saving, setSaving] = useState(false);

  // Seed the form from the canonical config (on load and after each save → refresh).
  useEffect(() => {
    if (!config) return;
    setBrandName(config.brandName ?? "");
    setSiteUrl(config.siteUrl ?? "");
    setSupportEmail(config.supportEmail ?? "");
    setHideGithubLink(config.hideGithubLink === true);
    setMode(config.colorMode);
    setBrandColor(config.brandColor ?? "");
    setTokensLight(config.tokensLight as Tokens);
    setTokensDark(config.tokensDark as Tokens);
  }, [config]);

  // What the inputs hold right now, in the server's vocabulary, and what the write sends. Above the
  // early return below, because a hook after a conditional return is not called on every render.
  const current = {
    brandName: brandName.trim() || null,
    siteUrl: siteUrl.trim() || null,
    supportEmail: supportEmail.trim() || null,
    hideGithubLink,
    colorMode: mode,
    brandColor: brandColor.trim() || null,
    tokensLight,
    tokensDark,
  };
  const currentRef = useRef(current);
  currentRef.current = current;

  // Identity is fleet-global; a tenant admin has no business here.
  if (user && user.role !== "SUPER_ADMIN") {
    return <Navigate to="/admin/users" replace />;
  }

  async function saveConfig() {
    setSaving(true);
    try {
      const sent = { ...current };
      const { error } = await api.api.v1.branding.patch(sent);
      if (error) {
        // The server's localized sentence, at the input it named. An invalid site URL and an invalid
        // support e-mail read the same in a toast; on the box there is nothing to work out.
        const toast = refusal.capture(
          error,
          t("branding.saveError", "Could not save branding."),
          sent,
          currentRef.current,
        );
        if (toast) showToast(toast, "error");
        return;
      }
      refusal.clear();
      await refresh();
      showToast(t("branding.saved", "Branding saved."), "success");
    } catch {
      showToast(t("branding.saveError", "Could not save branding."), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <header className="flex items-center gap-3">
        <Palette className="text-accent h-6 w-6" aria-hidden="true" />
        <div>
          <h2 className="text-text-primary text-xl font-semibold">
            {t("branding.title", "Branding")}
          </h2>
          <p className="text-text-muted mt-0.5 text-sm">
            {t(
              "branding.subtitle",
              "Customize the app's global appearance (name, colors, logo, favicon).",
            )}
          </p>
        </div>
      </header>

      <Card className="flex flex-col gap-5">
        {/* biome-ignore lint/a11y/noLabelWithoutControl: the nested <Input> is the control. */}
        <label className="flex flex-col gap-1.5">
          <span className="text-text-primary font-medium">
            {t("branding.brandNameLabel", "Brand name")}
          </span>
          <Input
            value={brandName}
            placeholder="fazer.ai agents"
            maxLength={64}
            onChange={(e) => setBrandName(e.target.value)}
            error={!!refusal.at("brandName", current.brandName)}
            errorMessage={
              refusal.at("brandName", current.brandName) ?? undefined
            }
          />
          <span className="text-text-muted text-sm">
            {t(
              "branding.brandNameHint",
              "Shown in the browser tab title and the auth-page footer. Leave empty to use the default (fazer.ai agents).",
            )}
          </span>
        </label>

        <div className="bg-border h-px" />

        <div className="flex flex-col gap-4">
          <div>
            <h2 className="text-text-primary font-medium">
              {t("branding.linksTitle", "Footer links")}
            </h2>
            <p className="text-text-muted mt-0.5 text-sm">
              {t(
                "branding.linksHint",
                "The external links at the bottom of the sidebar. Leave a field empty to use the default.",
              )}
            </p>
          </div>
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the nested <Input> is the control. */}
          <label className="flex flex-col gap-1.5">
            <span className="text-text-primary text-sm font-medium">
              {t("branding.siteUrlLabel", "Website URL")}
            </span>
            <Input
              type="url"
              value={siteUrl}
              placeholder="https://fazer.ai"
              maxLength={512}
              onChange={(e) => setSiteUrl(e.target.value)}
              error={!!refusal.at("siteUrl", current.siteUrl)}
              errorMessage={refusal.at("siteUrl", current.siteUrl) ?? undefined}
            />
            <span className="text-text-muted text-sm">
              {t(
                "branding.siteUrlHint",
                "Absolute http(s) URL; the link label becomes its hostname.",
              )}
            </span>
          </label>
          {/* biome-ignore lint/a11y/noLabelWithoutControl: the nested <Input> is the control. */}
          <label className="flex flex-col gap-1.5">
            <span className="text-text-primary text-sm font-medium">
              {t("branding.supportEmailLabel", "Support e-mail")}
            </span>
            <Input
              type="email"
              value={supportEmail}
              placeholder="support@fazer.ai"
              maxLength={254}
              onChange={(e) => setSupportEmail(e.target.value)}
              error={!!refusal.at("supportEmail", current.supportEmail)}
              errorMessage={
                refusal.at("supportEmail", current.supportEmail) ?? undefined
              }
            />
            <span className="text-text-muted text-sm">
              {t(
                "branding.supportEmailHint",
                'Shown in the "Need help?" support dialog.',
              )}
            </span>
          </label>
          <SwitchField
            checked={hideGithubLink}
            onCheckedChange={setHideGithubLink}
            label={t("branding.hideGithubLabel", "Hide the GitHub link")}
          />
        </div>

        <div className="bg-border h-px" />

        <div className="flex items-center justify-between gap-3">
          <h2 className="text-text-primary font-medium">
            {t("branding.colors", "Colors")}
          </h2>
          <div className="border-border inline-flex rounded-lg border p-0.5">
            {(["SIMPLE", "ADVANCED"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={cn(
                  "rounded-md px-3 py-1 text-sm font-medium transition-colors",
                  {
                    "bg-accent-solid text-accent-foreground": mode === m,
                    "text-text-secondary hover:text-text-primary": mode !== m,
                  },
                )}
              >
                {m === "SIMPLE"
                  ? t("branding.modeSimple", "Simple")
                  : t("branding.modeAdvanced", "Advanced")}
              </button>
            ))}
          </div>
        </div>

        {mode === "SIMPLE" ? (
          <div className="flex flex-col gap-4">
            <p className="text-text-muted text-sm">
              {t(
                "branding.simpleHint",
                "Pick one brand color; hover, contrast and soft tints are derived automatically for each theme.",
              )}
            </p>
            <div className="flex items-center gap-3">
              <input
                type="color"
                aria-label={t("branding.brandColor", "Brand color")}
                value={
                  /^#[0-9a-fA-F]{6}$/.test(brandColor)
                    ? brandColor
                    : DEFAULT_BRAND
                }
                onChange={(e) => setBrandColor(e.target.value)}
                className="border-border h-10 w-14 shrink-0 rounded border bg-transparent"
              />
              <Input
                value={brandColor}
                placeholder={DEFAULT_BRAND}
                onChange={(e) => setBrandColor(e.target.value)}
                error={!!refusal.at("brandColor", current.brandColor)}
                errorMessage={
                  refusal.at("brandColor", current.brandColor) ?? undefined
                }
              />
              {brandColor && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setBrandColor("")}
                >
                  {t("branding.useDefault", "Use default")}
                </Button>
              )}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              {VARIANTS.map((theme) => (
                <SimplePreview
                  key={theme}
                  theme={theme}
                  brandColor={brandColor}
                  label={
                    theme === "dark"
                      ? t("branding.themeDark", "Dark")
                      : t("branding.themeLight", "Light")
                  }
                  buttonLabel={t("branding.previewButton", "Button")}
                />
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <p className="text-text-muted text-sm">
              {t(
                "branding.advancedHint",
                "Set each token explicitly, per theme. Empty fields fall back to the default theme.",
              )}
            </p>
            <div className="grid gap-x-6 gap-y-4 sm:grid-cols-2">
              {VARIANTS.map((theme) => {
                const tokens = theme === "dark" ? tokensDark : tokensLight;
                const setTokens =
                  theme === "dark" ? setTokensDark : setTokensLight;
                return (
                  <div key={theme} className="flex flex-col gap-3">
                    <h3 className="text-text-secondary text-sm font-medium">
                      {theme === "dark"
                        ? t("branding.themeDark", "Dark")
                        : t("branding.themeLight", "Light")}
                    </h3>
                    {BRANDABLE_KEYS.map((key) => (
                      <TokenField
                        key={key}
                        // biome-ignore lint/plugin/no-dynamic-i18n-key: field keys extracted via magic comments above FIELD_DEFAULTS
                        label={t(`branding.field.${key}`, FIELD_DEFAULTS[key])}
                        value={tokens[key] ?? ""}
                        onChange={(v) =>
                          setTokens((prev) => ({ ...prev, [key]: v }))
                        }
                      />
                    ))}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="flex justify-end">
          <Button onClick={saveConfig} disabled={saving}>
            {t("branding.save", "Save")}
          </Button>
        </div>
      </Card>

      <AssetSection kind="logo" />
      <AssetSection kind="mark" />
      <AssetSection kind="favicon" />
    </div>
  );
}

// One ADVANCED token row: a live swatch that doubles as a color picker (overlay), plus a text
// input for any color token (hex, rgb, oklch, ...). The swatch always shows the true value; the
// picker writes a hex (use the text input for non-hex formats).
function TokenField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const trimmed = value.trim();
  const isHex = /^#[0-9a-fA-F]{6}$/.test(trimmed);
  return (
    <label className="flex flex-col gap-1">
      <span className="text-text-secondary text-sm">{label}</span>
      <div className="flex items-center gap-2">
        <span className="relative block h-9 w-9 shrink-0">
          <span
            aria-hidden="true"
            className="border-border block h-full w-full rounded border"
            style={{ background: trimmed || "transparent" }}
          />
          <input
            type="color"
            aria-label={label}
            value={isHex ? trimmed : "#000000"}
            onChange={(e) => onChange(e.target.value)}
            className="absolute inset-0 h-full w-full opacity-0"
          />
        </span>
        <Input
          value={value}
          placeholder="#2563eb / oklch(...)"
          onChange={(e) => onChange(e.target.value)}
        />
      </div>
    </label>
  );
}

function SimplePreview({
  theme,
  brandColor,
  label,
  buttonLabel,
}: {
  theme: Theme;
  brandColor: string;
  label: string;
  buttonLabel: string;
}) {
  const palette = derivePalette(brandColor || DEFAULT_BRAND, theme);
  // Match the real content panel (--color-bg-secondary) so the preview is faithful.
  const bg = theme === "dark" ? "#151514" : "#ffffff";
  const text = theme === "dark" ? "#f7f7f5" : "#1c1c1a";
  if (!palette) return null;
  return (
    <div
      className="border-border flex flex-col gap-2 rounded-lg border p-3"
      style={{ background: bg, color: text }}
    >
      <span className="text-xs opacity-70">{label}</span>
      <div className="flex items-center gap-2">
        <span
          className="rounded-md px-3 py-1.5 text-sm font-medium"
          style={{
            background: palette.accentSolid,
            color: palette.accentForeground,
          }}
        >
          {buttonLabel}
        </span>
        <span
          className="rounded-md px-3 py-1.5 text-sm"
          style={{ background: palette.accentSoft, color: palette.accent }}
        >
          {buttonLabel}
        </span>
      </div>
    </div>
  );
}

// Upload + preview + remove for the dark/light variants of one asset kind. Raster files are
// cropped (modal) before upload; SVG is uploaded as-is (vector, no raster crop).
function AssetSection({ kind }: { kind: (typeof ASSET_KINDS)[number] }) {
  const { t } = useTranslation();
  const { config, refresh } = useBranding();
  const { showToast } = useToast();
  const [busy, setBusy] = useState<Theme | null>(null);
  const cropModal = useModalController<CropPayload>();
  const inputs = useRef<Record<Theme, HTMLInputElement | null>>({
    dark: null,
    light: null,
  });

  const title =
    kind === "logo"
      ? t("branding.logoTitle", "Logo")
      : kind === "mark"
        ? t("branding.markTitle", "Icon")
        : t("branding.faviconTitle", "Favicon");
  const hint =
    kind === "logo"
      ? t(
          "branding.logoHint",
          "Shown in the header, sidebar and auth pages. PNG, JPEG, WEBP or SVG.",
        )
      : kind === "mark"
        ? t(
            "branding.markHint",
            "Square symbol shown in the collapsed sidebar. Without one, the favicon is used. PNG or SVG recommended.",
          )
        : t(
            "branding.faviconHint",
            "Shown in the browser tab. PNG, SVG or ICO recommended.",
          );

  const present = config?.[kind] ?? { dark: false, light: false };
  const version = config?.version ?? "0";

  async function upload(variant: Theme, blob: Blob, filename: string) {
    setBusy(variant);
    try {
      const { error } = await api.api.v1.branding
        .asset({ kind })({ variant })
        .put({ file: new File([blob], filename, { type: blob.type }) });
      if (error) {
        showToast(
          apiErrorMessage(error) ||
            t("branding.uploadError", "Could not upload the image."),
          "error",
        );
        return;
      }
      await refresh();
      showToast(t("branding.saved", "Branding saved."), "success");
    } catch {
      showToast(
        t("branding.uploadError", "Could not upload the image."),
        "error",
      );
    } finally {
      setBusy(null);
    }
  }

  // SVG bypasses the cropper (vector scales perfectly); rasters open the crop modal first.
  function onSelectFile(variant: Theme, file: File) {
    if (file.type === "image/svg+xml") {
      void upload(variant, file, file.name);
    } else {
      cropModal.open({ variant, file });
    }
  }

  async function remove(variant: Theme) {
    setBusy(variant);
    try {
      const { error } = await api.api.v1.branding
        .asset({ kind })({ variant })
        .delete();
      if (error) {
        showToast(
          apiErrorMessage(error) ||
            t("branding.uploadError", "Could not upload the image."),
          "error",
        );
        return;
      }
      await refresh();
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="flex flex-col gap-4">
      <div>
        <h2 className="text-text-primary font-medium">{title}</h2>
        <p className="text-text-muted mt-0.5 text-sm">{hint}</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        {VARIANTS.map((variant) => {
          const has = present[variant];
          return (
            <div
              key={variant}
              className="border-border flex flex-col gap-2 rounded-lg border p-3"
            >
              <span className="text-text-secondary text-sm">
                {variant === "dark"
                  ? t("branding.themeDark", "Dark")
                  : t("branding.themeLight", "Light")}
              </span>
              {/* Fixed light/dark canvas (NOT theme-aware): previews the asset on both
                  backgrounds regardless of the operator's current theme. */}
              <div
                className="border-border flex h-16 items-center justify-center rounded border"
                style={{
                  background: variant === "dark" ? "#0f0f0f" : "#ffffff",
                }}
              >
                {has ? (
                  <img
                    src={`/api/v1/branding/asset/${kind}/${variant}?v=${version}`}
                    alt=""
                    className={kind === "logo" ? "h-9 w-auto" : "h-8 w-8"}
                  />
                ) : (
                  <span className="text-text-muted text-xs">
                    {t("branding.empty", "None")}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <input
                  ref={(el) => {
                    inputs.current[variant] = el;
                  }}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/svg+xml,image/x-icon"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) onSelectFile(variant, file);
                    e.target.value = "";
                  }}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy === variant}
                  onClick={() => inputs.current[variant]?.click()}
                >
                  {busy === variant ? (
                    <Loader2
                      className="h-4 w-4 animate-spin"
                      aria-hidden="true"
                    />
                  ) : (
                    <Upload className="h-4 w-4" aria-hidden="true" />
                  )}
                  {has
                    ? t("branding.replace", "Replace")
                    : t("branding.upload", "Upload")}
                </Button>
                {has && (
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={busy === variant}
                    onClick={() => void remove(variant)}
                    aria-label={t("branding.remove", "Remove")}
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <ImageCropperModal
        modal={cropModal}
        kind={kind}
        onCropped={(variant, blob) =>
          void upload(variant, blob, `${kind}-${variant}.png`)
        }
      />
    </Card>
  );
}
