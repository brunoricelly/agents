import { intRange } from "@/lib/number-range";

// Seconds one answer of a source serves every reader of the same window, declared once for the write
// schema and the console's field. Browser-safe.
export const CACHE_SECONDS_RANGE = intRange(0, 300);
