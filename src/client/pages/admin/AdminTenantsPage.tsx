import { Building2, Pencil, Trash2, Users } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, Navigate, useSearchParams } from "react-router";
import {
  Badge,
  Button,
  Card,
  Skeleton,
  StrongConfirmModal,
  type StrongConfirmPayload,
  useModalController,
  useToast,
} from "@/client/components";
import { CreateTenantModal } from "@/client/components/admin/CreateTenantModal";
import {
  EditTenantModal,
  type EditTenantPayload,
} from "@/client/components/admin/EditTenantModal";
import { useAuth } from "@/client/contexts/AuthContext";
import { notifyTenantsChanged } from "@/client/lib/activeTenant";
import { api } from "@/client/lib/api";
import { apiErrorMessage } from "@/client/lib/apiError";
import { formatDate } from "@/client/lib/utils";

// Tenants tab (SUPER_ADMIN only): the full tenant list with user counts and a create action.
// Each row links to the Users tab pre-filtered to that tenant.
type TenantsData = Awaited<
  ReturnType<typeof api.api.admin.tenants.get>
>["data"];
type TenantRow = NonNullable<TenantsData>["tenants"][number];

// Static keys so the skeleton rows don't key off the array index.
const TENANT_SKELETON_KEYS = [
  "tenant-0",
  "tenant-1",
  "tenant-2",
  "tenant-3",
  "tenant-4",
  "tenant-5",
];

export function AdminTenantsPage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { showToast } = useToast();
  const [tenants, setTenants] = useState<TenantRow[]>([]);
  const [loading, setLoading] = useState(true);
  const createTenantModal = useModalController();
  const editTenantModal = useModalController<EditTenantPayload>();
  const deleteTenantModal = useModalController<StrongConfirmPayload>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { open: openCreateTenant } = createTenantModal;

  const fetchTenants = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.api.admin.tenants.get();
      if (data) setTenants(data.tenants);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchTenants();
  }, [fetchTenants]);

  // Open the create dialog when arrived via the header "Create tenant" shortcut (?create=1),
  // then strip the param so a refresh/back doesn't reopen it.
  useEffect(() => {
    if (searchParams.get("create") !== "1") return;
    openCreateTenant();
    const next = new URLSearchParams(searchParams);
    next.delete("create");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, openCreateTenant]);

  // Irreversible: deletes the tenant and ALL its data (cascade). Confirm by re-typing the tenant
  // name + the acting super-admin's password.
  function openDeleteTenant(tenant: TenantRow) {
    deleteTenantModal.open({
      title: t("tenant.delete", "Delete tenant"),
      warning: t(
        "tenant.deleteWarning",
        "This permanently deletes the tenant and ALL its data: users, agents, conversations, integrations, credentials and analytics. It cannot be undone.",
      ),
      backupNote: t(
        "tenant.deleteBackup",
        "Recommended: export any data you need before continuing.",
      ),
      confirmPhrase: tenant.name,
      confirmLabel: t("tenant.deleteConfirm", "Type {{name}} to confirm", {
        name: tenant.name,
      }),
      actionLabel: t("tenant.delete", "Delete tenant"),
      onConfirm: async (password) => {
        const { error } = await api.api.v1
          .tenants({ id: tenant.id })
          .delete({ confirmName: tenant.name, password });
        if (error) {
          showToast(
            apiErrorMessage(error) ||
              t(
                "tenant.deleteError",
                "Could not delete the tenant. Check your password and try again.",
              ),
            "error",
          );
          throw error;
        }
        showToast(t("tenant.deleted", "Tenant deleted."), "success");
        void fetchTenants();
        // Of the three mutations on this page, this is the only one that can invalidate the stored
        // tenant selection, and it was the only one not announcing itself: the reconciler
        // (useTenantList) listens for this and runs otherwise only on mount, so without it the
        // header keeps the dead id and every request keeps carrying it until a reload by hand.
        notifyTenantsChanged();
      },
    });
  }

  // The Tenants tab is fleet-level; a tenant admin has no business here.
  if (user && user.role !== "SUPER_ADMIN") {
    return <Navigate to="/admin/users" replace />;
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-end">
        <Button size="sm" onClick={() => createTenantModal.open()}>
          <Building2 className="h-4 w-4" aria-hidden="true" />
          {t("admin.createTenant", "Create tenant")}
        </Button>
      </div>

      <CreateTenantModal
        modal={createTenantModal}
        onCreated={() => {
          void fetchTenants();
        }}
      />

      <EditTenantModal
        modal={editTenantModal}
        onUpdated={() => {
          void fetchTenants();
        }}
      />

      <StrongConfirmModal modal={deleteTenantModal} />

      <Card>
        {loading ? (
          <div className="py-2" role="status">
            <span className="sr-only">{t("common.loading", "Loading…")}</span>
            {TENANT_SKELETON_KEYS.map((key) => (
              <div
                key={key}
                className="border-border/50 flex items-center gap-4 border-b px-2 py-3"
              >
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-3 w-24" />
                <Skeleton className="h-4 w-8" />
                <Skeleton className="h-4 w-24" />
                <Skeleton className="ml-auto h-7 w-28 rounded" />
              </div>
            ))}
          </div>
        ) : tenants.length === 0 ? (
          <p className="text-text-muted py-10 text-center text-sm">
            {t("tenant.none", "No tenants yet.")}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-border border-b text-left">
                  <th className="text-text-secondary px-2 py-3 font-medium">
                    {t("tenant.name", "Name")}
                  </th>
                  <th className="text-text-secondary px-2 py-3 font-medium">
                    {t("tenant.slug", "Slug")}
                  </th>
                  <th className="text-text-secondary px-2 py-3 font-medium">
                    {t("admin.users", "Users")}
                  </th>
                  <th className="text-text-secondary px-2 py-3 font-medium">
                    {t("admin.createdAt", "Created")}
                  </th>
                  <th className="text-text-secondary px-2 py-3 font-medium">
                    {t("admin.actions", "Actions")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {tenants.map((tenant) => (
                  <tr
                    key={tenant.id}
                    className="border-border/50 hover:bg-bg-tertiary/50 border-b"
                  >
                    <td className="text-text-primary px-2 py-3">
                      <span className="flex items-center gap-2">
                        {tenant.name}
                        {tenant.demoMode && (
                          <Badge variant="secondary">
                            {t("tenant.demo", "Demo")}
                          </Badge>
                        )}
                      </span>
                    </td>
                    <td className="text-text-secondary px-2 py-3 font-mono text-xs">
                      {tenant.slug}
                    </td>
                    <td className="text-text-secondary px-2 py-3">
                      {tenant.userCount}
                    </td>
                    <td className="text-text-secondary px-2 py-3">
                      {formatDate(tenant.createdAt)}
                    </td>
                    <td className="px-2 py-3">
                      <div className="flex items-center gap-1">
                        <Link
                          to={`/admin/users?tenant=${tenant.id}`}
                          className="border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium transition-colors"
                        >
                          <Users className="h-3.5 w-3.5" aria-hidden="true" />
                          {t("admin.viewUsers", "View users")}
                        </Link>
                        <button
                          type="button"
                          onClick={() =>
                            editTenantModal.open({
                              id: tenant.id,
                              name: tenant.name,
                            })
                          }
                          aria-label={t("common.edit", "Edit")}
                          className="border-border text-text-secondary hover:bg-bg-hover hover:text-text-primary inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium transition-colors"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                          {t("common.edit", "Edit")}
                        </button>
                        <button
                          type="button"
                          onClick={() => openDeleteTenant(tenant)}
                          aria-label={t("tenant.delete", "Delete tenant")}
                          className="border-border text-text-secondary hover:bg-error/10 hover:text-error inline-flex items-center gap-1 rounded border px-2 py-1 text-xs font-medium transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          {t("common.delete", "Delete")}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
