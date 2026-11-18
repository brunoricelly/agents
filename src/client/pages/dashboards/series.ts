// What a bucket and a cost figure are called on screen, shared by the series table and its chart.

// A cost row or bucket with calls and none of them priced has no figure; zero would read as free.
export function hasNoPrice(row: {
  priced?: number;
  unpriced?: number;
}): boolean {
  return row.priced === 0 && (row.unpriced ?? 0) > 0;
}

export function bucketLabel(
  t: string,
  bucket: "hour" | "day" | "instant",
  lang: string,
): string {
  // An HTTP source's point: the instant it gave, in the viewer's clock.
  if (bucket === "instant") {
    return new Date(t).toLocaleString(lang, {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  }
  const [date, time] = t.split("T");
  const [y, m, d] = (date ?? "").split("-").map(Number);
  // NOTE: an hour's key carries its UTC offset so a repeated hour stays two points; the label is the
  // local clock alone.
  if (bucket === "hour") return (time ?? t).slice(0, 5);
  return new Date(y ?? 0, (m ?? 1) - 1, d ?? 1).toLocaleDateString(lang, {
    day: "2-digit",
    month: "2-digit",
  });
}

// A bucket named in full, where a short label is ambiguous: the date, and for an hour its local clock
// and UTC offset, so the hour a fallback repeats reads as two different hours.
export function bucketFullLabel(
  t: string,
  bucket: "hour" | "day" | "instant",
  lang: string,
): string {
  if (bucket === "instant") {
    return new Date(t).toLocaleString(lang, {
      dateStyle: "short",
      timeStyle: "short",
    });
  }
  const day = bucketLabel(t, "day", lang);
  if (bucket === "day") return day;
  const offset = t.slice(16);
  return `${day} ${bucketLabel(t, "hour", lang)}${offset ? ` (UTC${offset})` : ""}`;
}
