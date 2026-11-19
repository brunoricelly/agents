import { useTranslation } from "react-i18next";

// Why a theme is flagged, in words: the themes panel and a row's themes (RowThemes.tsx) say it alike.
export function useFlagLabel(): (f: string) => string {
  const { t } = useTranslation();
  return (f) =>
    f === "new"
      ? t("occurrences.flagNew", "new")
      : f === "above_usual"
        ? t("occurrences.flagAboveUsual", "above its usual")
        : f === "concentrated"
          ? t(
              "occurrences.flagConcentratedReference",
              "concentrated on one reference",
            )
          : f;
}
