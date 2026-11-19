import type { api } from "@/client/lib/api";

type GetData = Awaited<
  ReturnType<ReturnType<typeof api.api.v1.dashboards>["get"]>
>["data"];
export type Dashboard = NonNullable<GetData>["dashboard"];
export type Panel = Dashboard["panels"][number];

type ListData = Awaited<ReturnType<typeof api.api.v1.dashboards.get>>["data"];
export type DashboardSummary = NonNullable<ListData>["dashboards"][number];

type SourcesData = Awaited<
  ReturnType<typeof api.api.v1.dashboards.sources.get>
>["data"];
export type DataSource = NonNullable<SourcesData>["sources"][number];
