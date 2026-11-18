import { Route, Routes } from "react-router";
import { DashboardsList } from "@/client/pages/dashboards/DashboardsList";
import { DashboardTvPage } from "@/client/pages/dashboards/DashboardTvPage";
import { DashboardView } from "@/client/pages/dashboards/DashboardView";
import { DataSourcesPage } from "@/client/pages/dashboards/DataSourcesPage";
import { PublicDashboardPage } from "@/client/pages/dashboards/PublicDashboardPage";

// biome-ignore lint/plugin/require-page-container: a router, not a page; each page it renders wraps itself.
export function DashboardsRoutes() {
  return (
    <Routes>
      <Route index element={<DashboardsList />} />
      {/* `_` is never in a slug, so no dashboard's address can be this page's. */}
      <Route path="_sources" element={<DataSourcesPage />} />
      <Route path=":slug" element={<DashboardView />} />
    </Routes>
  );
}

// A dashboard at its public address, `/d/<account>/<slug>`, outside the console's layout and its
// sign-in: the page signs its own viewers in.
export function PublicDashboardRoute({ tv = false }: { tv?: boolean }) {
  return <PublicDashboardPage tv={tv} />;
}

// A dashboard's TV mode in the console, `/dashboards/<slug>/tv`, outside the console's layout.
// biome-ignore lint/plugin/require-page-container: a full-screen page with no console frame.
export function DashboardTvRoute() {
  return <DashboardTvPage />;
}
