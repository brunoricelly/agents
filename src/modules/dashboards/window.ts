import { parseQueryInstant } from "@/api/lib/query-filters";
import { normalizeTimeZone } from "@/modules/analytics/service";
import type { PanelWindow } from "./query";

// A panel's window as the console, the public page and REST send it: two ISO instants, the zone, and
// whether it is a rolling window (`rolling=true`, the last 24 hours), which no instant can tell.
export function panelWindowOf(query: {
  since: string;
  until: string;
  tz?: string;
  rolling?: "true" | "false";
}): PanelWindow {
  return {
    since: parseQueryInstant(query.since, "since") as Date,
    until: parseQueryInstant(query.until, "until") as Date,
    tz: normalizeTimeZone(query.tz),
    rolling: query.rolling === "true",
  };
}
