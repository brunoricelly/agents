import { useTranslation } from "react-i18next";
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { useChartPalette } from "@/client/pages/dashboard/charts";
import type { PanelResult } from "@/modules/dashboards/query";
import { bucketFullLabel, bucketLabel, hasNoPrice } from "./series";
import { useTvMode } from "./tv";

// A time series as an area chart. Its own module so the chart library loads only with a chart (see
// `PanelView`).

export default function SeriesChart({
  result,
  format,
  name,
}: {
  result: Extract<PanelResult, { kind: "series" }>;
  format: (v: number) => string;
  // The series' name in the tooltip; without it the chart shows its data key, "value".
  name: string;
}) {
  const { t: tr, i18n } = useTranslation();
  const palette = useChartPalette();
  const tv = useTvMode();
  // TV: the chart fills what the card leaves, with ticks read from across the room.
  const tickSize = tv ? 16 : 11;
  // The axis is keyed by the bucket itself, unique, and only its ticks are abbreviated; the
  // tooltip names the bucket in full, so a week of hours does not read as seven "12:00". A bucket
  // with no priced call is a gap, not a zero, and its tooltip says so.
  // An HTTP source's points are instants at any spacing: the axis is then time itself, so 00:00,
  // 00:01 and 23:00 sit as far apart as they are, not as three equal steps.
  const instant = result.bucket === "instant";
  const key = (t: string | number) =>
    typeof t === "number" ? new Date(t).toISOString() : t;
  const data = result.points.map((p) => ({
    t: instant ? Date.parse(p.t) : p.t,
    value: hasNoPrice(p) ? null : p.value,
    noPrice: hasNoPrice(p),
  }));
  // Wide enough for the longest tick at 11px, which a currency in pt-BR ("US$ 32,00") outgrows at a
  // fixed width. The top tick is near the largest value, so its label is the one measured.
  const largest = Math.max(0, ...data.map((d) => d.value ?? 0));
  const axisWidth = Math.max(
    40,
    Math.ceil(format(largest).length * tickSize * 0.6) + 12,
  );
  return (
    // On a TV the chart takes the height the panel has left, in the panel's own flow: a note under it
    // (the calls with no price) keeps its place instead of being drawn over.
    <div
      className={tv ? "relative min-h-0 w-full flex-1" : "h-48 w-full"}
      data-tv-chart={tv ? "" : undefined}
    >
      <div className={tv ? "absolute inset-0" : "h-full w-full"}>
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart
            data={data}
            margin={{ top: 4, right: 8, bottom: 0, left: 0 }}
          >
            <CartesianGrid stroke={palette.grid} vertical={false} />
            <XAxis
              dataKey="t"
              {...(instant
                ? {
                    type: "number" as const,
                    scale: "time" as const,
                    domain: ["dataMin", "dataMax"],
                  }
                : {})}
              tickFormatter={(t: string | number) =>
                bucketLabel(key(t), result.bucket, i18n.language)
              }
              tick={{ fill: palette.axis, fontSize: tickSize }}
              tickLine={false}
              axisLine={{ stroke: palette.grid }}
              minTickGap={16}
            />
            <YAxis
              tick={{ fill: palette.axis, fontSize: tickSize }}
              tickLine={false}
              axisLine={false}
              width={axisWidth}
              tickFormatter={(v: number) => format(v)}
            />
            <Tooltip
              contentStyle={{
                background: palette.tooltipBg,
                border: `1px solid ${palette.tooltipBorder}`,
                color: palette.text,
                fontSize: 12,
              }}
              // NOTE: a no-price bucket is a null value, which the tooltip drops unless told otherwise.
              filterNull={false}
              formatter={(v, _name, item) =>
                v === null || v === undefined
                  ? (item?.payload as { noPrice?: boolean } | undefined)
                      ?.noPrice
                    ? tr("dashboards.noPrice", "No price")
                    : tr("dashboards.noConversations", "No conversations")
                  : format(Number(v))
              }
              labelFormatter={(t) =>
                bucketFullLabel(
                  key(t as string | number),
                  result.bucket,
                  i18n.language,
                )
              }
            />
            <Area
              type="monotone"
              dataKey="value"
              name={name}
              stroke={palette.accent}
              fill={palette.accent}
              fillOpacity={tv ? 0.2 : 0.15}
              strokeWidth={tv ? 3 : 2}
              isAnimationActive={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
