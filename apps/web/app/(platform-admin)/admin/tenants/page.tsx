"use client";

import * as React from "react";
import Link from "next/link";
import { superAdminClient } from "@/lib/admin-api";
import { bulkPriceMailNote } from "@/lib/platform-admin/price-mail-note";
import { AdminBadge, planLabel } from "../../_components/AdminBadge";
import { AdminModal } from "../../_components/AdminModal";
import { tenantDisplayName } from "@/lib/tenant-display-name";
import {
  DeleteTenantDialog,
  TENANT_ACTION_COPY,
  deleteFailureCopy,
  statusFailureCopy,
} from "../../_components/TenantActionDialogs";
import { usePlanOptions, withCurrentPlan } from "../../_components/usePlanOptions";
import { PlanMoveReasonField, usePlanMoveReason } from "../../_components/PlanMoveReason";
import { ChevronUp, ChevronDown, X } from "lucide-react";

interface Tenant {
  id: string;
  slug: string;
  name: string;
  status: string;
  plan: string;
  // SA-140/B556: resolved through the tenant's subscription first, falling back to `plan` only
  // when no subscription.planKey is set — the display fix for a tenant whose legacy plan enum
  // and real billing plan have drifted. `plan` itself is unchanged (API compatibility).
  planKey: string;
  trialEndsAt: string | null;
  businessName: string | null;
  counts: { users: number; customers: number; orders: number } | null;
  createdAt: string;
}

interface TenantsResponse {
  data: Tenant[];
  meta: { total: number; page: number; limit: number; pages: number; deletedCount: number };
}

type SortKey = "slug" | "name" | "status" | "plan" | "users" | "createdAt";
type SortDir = "asc" | "desc";

/** Whole days until a trial ends (negative once expired). */
function trialDaysLeft(trialEndsAt: string): number {
  return Math.ceil((new Date(trialEndsAt).getTime() - Date.now()) / (1000 * 60 * 60 * 24));
}

export default function AdminTenantsPage() {
  const [data, setData] = React.useState<TenantsResponse | null>(null);
  const [page, setPage] = React.useState(1);
  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<string | null>(null);
  const [actionLoading, setActionLoading] = React.useState<string | null>(null);

  const [impersonationEnded, setImpersonationEnded] = React.useState(false);
  React.useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("impersonation") !== "expired") return;
    setImpersonationEnded(true);
    url.searchParams.delete("impersonation");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, []);

  // Filters
  const [search, setSearch] = React.useState("");
  const [statusFilter, setStatusFilter] = React.useState("");
  const [planFilter, setPlanFilter] = React.useState("");
  const [showDeleted, setShowDeleted] = React.useState(false);

  // Sort
  const [sortKey, setSortKey] = React.useState<SortKey>("createdAt");
  const [sortDir, setSortDir] = React.useState<SortDir>("desc");

  // Bulk selection
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [bulkAction, setBulkAction] = React.useState<string | null>(null);
  const [bulkPlan, setBulkPlan] = React.useState("STARTER");
  // R49: a plan move needs a reason; the bulk move sends the same one for every business.
  const planMoveReason = usePlanMoveReason();
  // B857: bulk Change Plan offers the published catalog, not a hand-typed legacy list.
  const planOptions = usePlanOptions();
  React.useEffect(() => {
    if (planOptions.planKeys.length && !planOptions.planKeys.includes(bulkPlan)) {
      setBulkPlan(planOptions.planKeys[0]!);
    }
  }, [planOptions.planKeys, bulkPlan]);
  // Closing the dialog (Cancel, Escape, done) forgets the reason, so the next move starts empty.
  React.useEffect(() => {
    if (!bulkAction) planMoveReason.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkAction]);
  const headerCheckboxRef = React.useRef<HTMLInputElement>(null);
  // Monotonic request id so a slow earlier fetch can't overwrite a newer one.
  const reqSeqRef = React.useRef(0);

  // Debounce the search box so typing doesn't fire a request per keystroke.
  const [debouncedSearch, setDebouncedSearch] = React.useState("");
  React.useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 400);
    return () => clearTimeout(t);
  }, [search]);

  // Any filter/sort change returns to page 1 so the pager can't outrun the results.
  React.useEffect(() => {
    setPage(1);
  }, [debouncedSearch, statusFilter, planFilter, showDeleted, sortKey, sortDir]);

  const fetchTenants = React.useCallback(
    (p: number) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      const params = new URLSearchParams({ page: String(p), limit: "50", sortKey, sortDir });
      if (debouncedSearch) params.set("search", debouncedSearch);
      if (statusFilter) params.set("status", statusFilter);
      if (planFilter) params.set("plan", planFilter);
      if (showDeleted) params.set("includeDeleted", "true");
      superAdminClient
        .get<TenantsResponse>(`/platform-admin/tenants?${params}`)
        .then((res) => {
          if (seq === reqSeqRef.current) setData(res.data);
        })
        .catch((err) => {
          if (seq === reqSeqRef.current)
            setError(err?.response?.data?.message ?? "Failed to load tenants");
        })
        .finally(() => {
          if (seq === reqSeqRef.current) setLoading(false);
        });
    },
    [debouncedSearch, statusFilter, planFilter, showDeleted, sortKey, sortDir],
  );

  React.useEffect(() => {
    fetchTenants(page);
  }, [page, fetchTenants]);

  // Selection is scoped to the loaded page — clear it when the result set changes
  // so the header checkbox can't look "checked" over rows that aren't selected.
  React.useEffect(() => {
    setSelected(new Set());
  }, [page, debouncedSearch, statusFilter, planFilter, showDeleted]);

  const [deletingTenant, setDeletingTenant] = React.useState<Tenant | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const [bulkError, setBulkError] = React.useState<string | null>(null);
  const [mailNote, setMailNote] = React.useState<string | null>(null);

  const deleteTenant = async () => {
    if (!deletingTenant) return; // DeleteTenantDialog only confirms once the slug is typed exactly
    setActionLoading(deletingTenant.id + "-del");
    setActionError(null);
    try {
      await superAdminClient.delete(`/platform-admin/tenants/${deletingTenant.id}`);
      const deletedId = deletingTenant.id;
      setDeletingTenant(null);
      // Remove deleted tenant from local state immediately; re-fetch to sync
      setData((prev) =>
        prev
          ? {
              ...prev,
              data: prev.data.filter((t) => t.id !== deletedId),
              meta: { ...prev.meta, total: prev.meta.total - 1 },
            }
          : prev,
      );
      fetchTenants(page);
    } catch (err: unknown) {
      setActionError(deleteFailureCopy(err));
    } finally {
      setActionLoading(null);
    }
  };

  // Suspend and Impersonate live on the tenant page only; the list keeps the one safe, undoable
  // action (Reactivate) and Delete for a suspended tenant.
  const reactivate = async (tenant: Tenant) => {
    setActionLoading(tenant.id);
    setActionError(null);
    try {
      await superAdminClient.patch(`/platform-admin/tenants/${tenant.id}/status`, {
        status: "ACTIVE",
      });
      fetchTenants(page);
    } catch (err: unknown) {
      setActionError(statusFailureCopy(err));
    } finally {
      setActionLoading(null);
    }
  };

  // The server applies search / status / plan / sort / includeDeleted, so this
  // page's rows render exactly as returned (no client-side re-filtering).
  const rows = data?.data ?? [];

  // Header checkbox shows an indeterminate glyph on partial selection.
  React.useEffect(() => {
    if (headerCheckboxRef.current) {
      headerCheckboxRef.current.indeterminate = selected.size > 0 && selected.size < rows.length;
    }
  }, [selected, rows.length]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const SortIcon = ({ col }: { col: SortKey }) => {
    if (sortKey !== col) return <span className="text-slate-400 ml-1">&#8597;</span>;
    return sortDir === "asc" ? (
      <ChevronUp className="inline h-3 w-3 ml-0.5" />
    ) : (
      <ChevronDown className="inline h-3 w-3 ml-0.5" />
    );
  };

  const toggleSelect = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selected.size === rows.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(rows.map((t) => t.id)));
    }
  };

  const executeBulk = async () => {
    if (!bulkAction || selected.size === 0) return;
    // Validated before anything is sent: an empty reason shows its message and moves focus to the field.
    const moveReason = bulkAction === "change-plan" ? planMoveReason.validate() : null;
    if (bulkAction === "change-plan" && moveReason === null) return;
    setActionLoading("bulk");
    setBulkError(null);
    setMailNote(null);
    const ids = Array.from(selected);
    const nameOf = new Map(data?.data.map((t) => [t.id, tenantDisplayName(t)]));
    const moved: Parameters<typeof bulkPriceMailNote>[0] = [];
    try {
      for (const id of ids) {
        if (bulkAction === "suspend") {
          await superAdminClient.patch(`/platform-admin/tenants/${id}/status`, {
            status: "SUSPENDED",
          });
        } else if (bulkAction === "activate") {
          await superAdminClient.patch(`/platform-admin/tenants/${id}/status`, {
            status: "ACTIVE",
          });
        } else if (bulkAction === "change-plan") {
          const { data } = await superAdminClient.patch(`/platform-admin/tenants/${id}/plan`, {
            plan: bulkPlan,
            reason: moveReason,
            ...(moved.some((m) => m.cardUnread) && { skipCardRead: true }),
          });
          moved.push({ ...data, name: nameOf.get(id) ?? data.slug });
        }
      }
      setSelected(new Set());
      setBulkAction(null);
      fetchTenants(page);
    } catch (err: unknown) {
      setBulkError(
        (err as { response?: { data?: { message?: string } } })?.response?.data?.message ??
          "Bulk action failed",
      );
    } finally {
      setMailNote(bulkPriceMailNote(moved));
      setActionLoading(null);
    }
  };

  const filtersActive = search !== "" || statusFilter !== "" || planFilter !== "" || showDeleted;
  const deletedCount = data?.meta.deletedCount ?? 0;

  return (
    <div className="p-6">
      {/* #1544: an expired impersonation lands here; say so once, then drop the flag from the address. */}
      {impersonationEnded && (
        <div
          role="status"
          className="mb-4 flex items-center justify-between rounded-lg bg-slate-800 px-4 py-3 text-sm text-slate-200 ring-1 ring-slate-600"
        >
          <span>Impersonation ended. The session expired.</span>
          <button
            onClick={() => setImpersonationEnded(false)}
            aria-label="Dismiss"
            className="ml-4 shrink-0 text-slate-400 hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {mailNote && (
        <div
          role="status"
          className="mb-4 rounded-lg bg-slate-800 px-4 py-3 text-sm text-slate-200 ring-1 ring-slate-600"
        >
          {mailNote}
        </div>
      )}

      {/* Action error banner */}
      {actionError && (
        <div
          role="alert"
          className="mb-4 flex items-center justify-between rounded-lg bg-red-900/40 px-4 py-3 text-sm text-red-400 ring-1 ring-red-700"
        >
          <span>{actionError}</span>
          <button
            onClick={() => setActionError(null)}
            className="ml-4 shrink-0 text-red-400 hover:text-red-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* Header */}
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-white">Tenants</h1>
          <p className="mt-1 text-sm text-slate-400">{data ? `${data.meta.total} total` : ""}</p>
        </div>
        <Link
          href="/admin/tenants/new"
          className="admin-tap rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-500"
        >
          + Create tenant
        </Link>
      </div>

      {/* Search & Filters */}
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <input
          aria-label="Search tenants"
          type="text"
          placeholder="Search by slug or name…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="h-9 w-64 rounded-lg border border-slate-600 bg-slate-800 px-3 text-sm text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/30"
        />
        <select
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="h-9 rounded-lg border border-slate-600 bg-slate-800 px-3 text-sm text-white focus:border-indigo-500 focus:outline-none"
        >
          <option value="">All statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="TRIAL">Trial</option>
          <option value="SUSPENDED">Suspended</option>
          <option value="CANCELLED">Cancelled</option>
        </select>
        <select
          aria-label="Filter by plan"
          value={planFilter}
          onChange={(e) => setPlanFilter(e.target.value)}
          className="h-9 rounded-lg border border-slate-600 bg-slate-800 px-3 text-sm text-white focus:border-indigo-500 focus:outline-none"
        >
          <option value="">All plans</option>
          {/* SA-1: the same plan list every other plan control offers (usePlanOptions); the server
              filters on the real billing plan (subscription.planKey). */}
          {withCurrentPlan(planOptions.planKeys, planFilter).map((p) => (
            <option key={p} value={p}>
              {planLabel(p)}
            </option>
          ))}
        </select>
        <button
          onClick={() => setShowDeleted((v) => !v)}
          className={`rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors ${
            showDeleted
              ? "border-slate-500 bg-slate-700 text-slate-300"
              : "border-slate-700 text-slate-400 hover:border-slate-500 hover:text-slate-400"
          }`}
        >
          {showDeleted
            ? "Hide deleted"
            : `Show deleted${deletedCount > 0 ? ` (${deletedCount})` : ""}`}
        </button>
        <span className="ml-auto text-sm text-slate-400">{data ? `${rows.length} shown` : ""}</span>
        {filtersActive && (
          <button
            onClick={() => {
              setSearch("");
              setStatusFilter("");
              setPlanFilter("");
              setShowDeleted(false);
            }}
            className="text-xs text-slate-400 hover:text-slate-300"
          >
            Clear filters
          </button>
        )}
      </div>

      {/* Bulk actions bar */}
      {selected.size > 0 && (
        <div className="mb-4 flex items-center gap-3 rounded-lg bg-indigo-900/30 px-4 py-2 ring-1 ring-indigo-700/40">
          <span className="text-sm text-indigo-300">{selected.size} selected</span>
          <button
            onClick={() => setBulkAction("suspend")}
            className="rounded px-3 py-1 text-xs font-medium text-yellow-400 hover:bg-yellow-900/30"
          >
            Suspend All
          </button>
          <button
            onClick={() => setBulkAction("activate")}
            className="rounded px-3 py-1 text-xs font-medium text-green-400 hover:bg-green-900/30"
          >
            Activate All
          </button>
          <button
            onClick={() => setBulkAction("change-plan")}
            className="rounded px-3 py-1 text-xs font-medium text-blue-400 hover:bg-blue-900/30"
          >
            Change plan
          </button>
          <button
            onClick={() => setSelected(new Set())}
            className="ml-auto text-xs text-slate-400 hover:text-slate-300"
          >
            Clear selection
          </button>
        </div>
      )}

      {/* Bulk Action Modal */}
      <AdminModal
        open={!!bulkAction}
        onClose={() => setBulkAction(null)}
        title={
          bulkAction === "suspend"
            ? `Suspend ${selected.size} ${selected.size === 1 ? "tenant" : "tenants"}?`
            : bulkAction === "activate"
              ? `Activate ${selected.size} ${selected.size === 1 ? "tenant" : "tenants"}?`
              : `Change plan for ${selected.size} ${selected.size === 1 ? "tenant" : "tenants"}`
        }
        footer={
          <>
            <button
              onClick={() => setBulkAction(null)}
              className="rounded-lg px-4 py-2 text-sm text-slate-400 hover:bg-slate-700"
            >
              Cancel
            </button>
            <button
              disabled={actionLoading === "bulk"}
              onClick={executeBulk}
              // SA-1100 §2: a plan move changes what several businesses pay, so its confirm is the red one.
              className={`rounded-lg px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 ${
                bulkAction === "change-plan"
                  ? "bg-red-600 hover:bg-red-500"
                  : "bg-indigo-600 hover:bg-indigo-500"
              }`}
            >
              {actionLoading === "bulk" ? "Processing…" : "Confirm"}
            </button>
          </>
        }
      >
        {bulkError && (
          <div
            role="alert"
            className="mb-3 rounded-lg bg-red-900/40 px-3 py-2 text-sm text-red-400 ring-1 ring-red-700"
          >
            {bulkError}
          </div>
        )}
        {bulkAction === "change-plan" && (
          <div className="mb-3">
            <label className="mb-1 block text-sm text-slate-400">New plan</label>
            <select
              aria-label="New plan"
              value={bulkPlan}
              onChange={(e) => setBulkPlan(e.target.value)}
              className="h-9 w-full rounded-lg border border-slate-600 bg-slate-700 px-3 text-sm text-white"
            >
              {/* Always includes bulkPlan, so the select never submits a plan it isn't showing
                  (e.g. while the catalog is still loading). */}
              {withCurrentPlan(planOptions.planKeys, bulkPlan).map((p) => (
                <option key={p} value={p}>
                  {planLabel(p)}
                </option>
              ))}
            </select>
            {planOptions.unavailable && (
              <p className="mt-1 text-xs text-amber-400">
                Plan catalog unavailable — showing all plans without live pricing.
              </p>
            )}
          </div>
        )}
        {bulkAction === "change-plan" && (
          <PlanMoveReasonField state={planMoveReason} disabled={actionLoading === "bulk"} />
        )}
        <p className="text-sm text-slate-300">
          This action will be applied to {selected.size} selected{" "}
          {selected.size === 1 ? "tenant" : "tenants"}.
        </p>
        {bulkAction === "suspend" && (
          <p className="mt-2 text-sm text-slate-400">{TENANT_ACTION_COPY.suspendAutoReinstate}</p>
        )}
      </AdminModal>

      {/* Delete confirmation: the shared type-the-slug dialog (the tenant page uses the same one). */}
      <DeleteTenantDialog
        open={!!deletingTenant}
        tenant={deletingTenant ?? { name: "", slug: "" }}
        busy={actionLoading === deletingTenant?.id + "-del"}
        error={actionError}
        onClose={() => setDeletingTenant(null)}
        onConfirm={deleteTenant}
      />

      {loading && <div className="text-center text-slate-400 py-12">Loading tenants…</div>}
      {error && (
        <div
          role="alert"
          className="rounded-lg bg-red-900/40 px-4 py-3 text-sm text-red-400 ring-1 ring-red-700 mb-4"
        >
          {error}
        </div>
      )}

      {data && (
        <>
          <div className="rounded-xl bg-slate-800 ring-1 ring-white/5 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-700 text-xs uppercase tracking-wider text-slate-400">
                    <th className="px-3 py-3 text-left w-8">
                      <input
                        aria-label="Select all tenants"
                        ref={headerCheckboxRef}
                        type="checkbox"
                        checked={selected.size === rows.length && rows.length > 0}
                        onChange={toggleSelectAll}
                        className="rounded border-slate-600 bg-slate-700"
                      />
                    </th>
                    <th
                      className="px-4 py-3 text-left cursor-pointer select-none"
                      onClick={() => toggleSort("slug")}
                    >
                      Slug <SortIcon col="slug" />
                    </th>
                    <th
                      className="px-4 py-3 text-left cursor-pointer select-none"
                      onClick={() => toggleSort("name")}
                    >
                      Business Name <SortIcon col="name" />
                    </th>
                    <th
                      className="px-4 py-3 text-left cursor-pointer select-none"
                      onClick={() => toggleSort("status")}
                    >
                      Status <SortIcon col="status" />
                    </th>
                    <th
                      className="px-4 py-3 text-left cursor-pointer select-none"
                      onClick={() => toggleSort("plan")}
                    >
                      Plan <SortIcon col="plan" />
                    </th>
                    <th
                      className="px-4 py-3 text-right cursor-pointer select-none"
                      onClick={() => toggleSort("users")}
                    >
                      Users <SortIcon col="users" />
                    </th>
                    <th
                      className="px-4 py-3 text-left cursor-pointer select-none"
                      onClick={() => toggleSort("createdAt")}
                    >
                      Created <SortIcon col="createdAt" />
                    </th>
                    <th className="px-4 py-3 text-left">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-700/50">
                  {rows.map((t) => (
                    <tr
                      key={t.id}
                      className={`hover:bg-slate-700/30 transition-colors ${selected.has(t.id) ? "bg-indigo-900/10" : ""}`}
                    >
                      <td className="px-3 py-3">
                        <input
                          aria-label={`Select ${t.slug}`}
                          type="checkbox"
                          checked={selected.has(t.id)}
                          onChange={() => toggleSelect(t.id)}
                          className="rounded border-slate-600 bg-slate-700"
                        />
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-300">{t.slug}</td>
                      <td className="px-4 py-3 text-white">{tenantDisplayName(t)}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1.5">
                          <AdminBadge>{t.status}</AdminBadge>
                          {t.status === "TRIAL" &&
                            t.trialEndsAt &&
                            (() => {
                              const d = trialDaysLeft(t.trialEndsAt);
                              return (
                                <span
                                  className={
                                    d <= 2
                                      ? "text-xs font-semibold text-red-400"
                                      : "text-xs text-slate-400"
                                  }
                                >
                                  · {d <= 0 ? "expired" : `${d}d left`}
                                </span>
                              );
                            })()}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <AdminBadge variant="plan">{t.planKey ?? t.plan}</AdminBadge>
                      </td>
                      <td className="px-4 py-3 text-right text-slate-400">
                        {t.counts?.users ?? 0}
                      </td>
                      <td className="px-4 py-3 text-slate-400">
                        {new Date(t.createdAt).toLocaleDateString()}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2">
                          <Link
                            href={`/admin/tenants/${t.id}`}
                            className="admin-tap rounded px-2 py-1 text-xs font-medium text-indigo-400 hover:bg-indigo-900/30 hover:text-indigo-300"
                          >
                            View
                          </Link>
                          {t.status === "SUSPENDED" && (
                            <button
                              disabled={actionLoading === t.id}
                              onClick={() => reactivate(t)}
                              className="rounded px-2 py-1 text-xs font-medium text-green-400 transition-colors hover:bg-green-900/30 disabled:opacity-50"
                            >
                              Reactivate
                            </button>
                          )}
                          {t.status === "SUSPENDED" && (
                            <button
                              disabled={!!actionLoading}
                              onClick={() => {
                                setDeletingTenant(t);
                                setActionError(null);
                              }}
                              className="rounded px-2 py-1 text-xs font-medium text-red-400 hover:bg-red-900/30 disabled:opacity-50"
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={8} className="px-4 py-10 text-center text-slate-400">
                        {filtersActive ? (
                          "No tenants match your filters."
                        ) : (
                          <>
                            No tenants yet.{" "}
                            <Link
                              href="/admin/tenants/new"
                              className="admin-inline text-indigo-400 hover:underline"
                            >
                              Create one
                            </Link>
                          </>
                        )}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {data.meta.pages > 1 && (
            <div className="mt-4 flex items-center justify-center gap-2">
              <button
                disabled={page <= 1}
                onClick={() => setPage((p) => p - 1)}
                className="rounded-lg px-3 py-1.5 text-sm text-slate-400 hover:bg-slate-800 disabled:opacity-40"
              >
                Prev
              </button>
              <span className="text-sm text-slate-400">
                Page {data.meta.page} of {data.meta.pages}
              </span>
              <button
                disabled={page >= data.meta.pages}
                onClick={() => setPage((p) => p + 1)}
                className="rounded-lg px-3 py-1.5 text-sm text-slate-400 hover:bg-slate-800 disabled:opacity-40"
              >
                Next
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
