"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import type { ColumnDef, Row } from "@tanstack/react-table";
import {
  Pencil,
  ToggleLeft,
  ToggleRight,
  Eye,
  CheckSquare,
  X,
  Trash2,
  Download,
  Upload,
  ArrowUpDown,
  Merge,
  UserCheck,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  ShieldCheck,
  ArrowUp,
  ArrowDown,
} from "lucide-react";
import {
  Table,
  Badge,
  Button,
  Select,
  Modal,
  cn,
  EmptyState,
  type BadgeStatus,
} from "@routeflow/ui/web";
import { useToast } from "@routeflow/ui/web";
import { useAuth } from "@/lib/auth-context";
import { isAccountAdmin } from "@/lib/auth";
import { usePageTitle } from "@/lib/page-title-context";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { CustomerFormModal } from "./_components/CustomerFormModal";
import { CUSTOMER_COLUMNS } from "./customer-columns";
import { ColumnPicker } from "@/components/list-kit/ColumnPicker";
import { useBusinessColumns } from "@/lib/hooks/useBusinessColumns";
import { useStaffAccess } from "@/lib/staff-access";
import {
  useCustomers,
  useUpdateCustomerStatus,
  useDeleteCustomer,
  useBatchDeleteCustomers,
  useCustomerTags,
  useExportCustomers,
  useMergeCustomers,
  useRestoreCustomer,
  fetchCustomer,
} from "@/lib/api/customers";
import { usePendingPortalApprovals, useApprovePortalRequest } from "@/lib/api/portal-approvals";
import { apiClient } from "@/lib/api-client";
import { useFleetAccess } from "@/lib/api/addons";
import { useInvoicesOnlyBusiness } from "@/lib/invoice-first-business";
import { useCustomerRouteAssignments } from "@/lib/api/routes";
import { useUrlFilters } from "@/lib/hooks/useUrlFilters";
import { useUrlSearch } from "@/lib/hooks/useUrlSearch";
import { useUrlPage, useResetPageOnChange, useClampPage } from "@/lib/hooks/useUrlPage";
import { ListPager } from "@/components/list-kit/ListPager";
import { useListPageSize } from "@/components/list-kit/useListPageSize";
import { fmt, displayEmail, NO_EMAIL_COPY } from "@/lib/formatting";
import { STATEMENT_UNAVAILABLE } from "@/lib/customer-statement-display";
import { shortNameList } from "@/lib/short-name-list";
import { ImportCsvPanel } from "@/components/import/ImportCsvPanel";
import { ReadOnlyHint, WriteButton, useReadOnlyGate } from "@/lib/read-only-gate";
import { CUSTOMER_IMPORT_COLUMNS, CUSTOMER_IMPORT_TEMPLATE_HEADERS } from "@routeflow/types";
import {
  OpenBalanceButton,
  useDropStatementParamNotOnPage,
} from "@/components/account-statement/OpenBalanceButton";
import { WALK_IN_PROTECTED_COPY } from "./_components/walk-in-protection";
import { CustomersMoreMenu } from "./_components/CustomersMoreMenu";
import { RecordCard, RecordCardList } from "@/components/RecordCard";
import { FiltersDisclosure, activeFilterCount } from "@/components/FiltersDisclosure";
import { ClearFiltersButton } from "@/components/list-kit/ClearFiltersButton";
import { SelectionBar, SelectionBarSpacer } from "@/components/SelectionBar";

// A module-level component, never an inline `cell:` closure: flexRender mounts a cell function as a
// component, so a closure rebuilt with `columns` is a new component type on every page render and
// remounts the button, dropping the open statement sheet (it closed itself on reload and on an early tap).
// F016: a long address ends in an ellipsis; the full text is on hover.
function EmailCell({ value }: { value: string }) {
  return (
    <span
      data-testid="email-cell"
      title={value}
      className="block max-w-[16rem] truncate text-navy/70 text-xs"
    >
      {value}
    </span>
  );
}

function OpenBalanceCell({ row }: { row: Row<Customer> }) {
  const balance = row.original.openBalance;
  return (
    <span
      data-testid="open-balance-cell"
      className={cn(
        "block text-right font-medium tabular-nums",
        balance != null && balance > 0 ? "text-danger" : "text-navy/70",
      )}
    >
      {/* IF-5a: no figure means the caller may not open the statement: a dash and no button, never $0.00. */}
      {balance == null ? (
        STATEMENT_UNAVAILABLE
      ) : (
        <OpenBalanceButton customerId={row.original.id}>{fmt(balance)}</OpenBalanceButton>
      )}
    </span>
  );
}

// Below `sm` the lower-value columns hide (a RELOCATION: phone + tags move to a secondary line in
// the Name cell, email + credits live on the customer detail page). Consumed by Table via
// `columnDef.meta.className` on both th and td.
const HIDE_BELOW_SM = { className: "hidden sm:table-cell" };
// Tighter cell padding on a phone so Name + Business + Receivables fit 390px.
// The empty state sits in a td that spans every column, which can be wider than a phone; pin it to
// the scrollport's left edge at a viewport-bound width so its text and buttons stay on screen.
const EMPTY_FIT = "sticky left-0 w-[calc(100vw-5rem)] max-w-full";
const TIGHT_BELOW_SM = { className: "px-2 sm:px-4 whitespace-normal sm:whitespace-nowrap" };
// Same, plus a smaller type size below sm for the two columns that must share a 390px row.
const TIGHT_SMALL_BELOW_SM = {
  className: "px-2 sm:px-4 whitespace-normal sm:whitespace-nowrap text-xs sm:text-sm",
};

// ─── Local type ───────────────────────────────────────────────────────────────

interface Customer {
  id: string;
  businessName: string;
  customerNumber?: string | null;
  contactName: string;
  phone?: string;
  email?: string;
  customerType?: string;
  openBalance?: number;
  unusedCredits?: number;
  /** Count of authorizations against license-requiring tracked categories (server-side, WP15). */
  regulatedCount?: number;
  tagAssignments?: Array<{ tag: { id: string; name: string; color: string } }>;
  user: { id: string; email: string; username: string; status: string };
  addresses: any[];
  /** REG-B170: set when the customer has been removed (soft-deleted). */
  deletedAt?: string | null;
  /** SA-655: the tenant's system walk-in customer (counter sales): never deactivated, deleted or merged. */
  isWalkIn?: boolean | null;
}

// ─── Import Modal ─────────────────────────────────────────────────────────────

function ImportCustomersModal({
  onClose,
  onImported,
}: {
  onClose: () => void;
  /** M7: fired once after a successful (non-dry-run) import — refetches the list, does NOT
   *  close the modal, so the result table (row plan, skip reasons, warnings) stays visible
   *  until the user closes it themselves. */
  onImported: () => void;
}) {
  const [imported, setImported] = React.useState(false);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-xl bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-surface-border px-6 py-4">
          <h2 className="text-base font-semibold text-navy">Import customers</h2>
          <button
            onClick={onClose}
            className="rounded p-1 text-navy/70 hover:text-navy transition-colors"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-6 py-5">
          {/* B858/B859 (FIX5): same preview-then-import panel as settings/import — one renderer
           *  for one result shape, so the modal shows the same plan/diff before writing. */}
          <ImportCsvPanel
            endpoint="/import/contacts"
            title="Customers"
            columns={CUSTOMER_IMPORT_COLUMNS}
            template={{
              headers: CUSTOMER_IMPORT_TEMPLATE_HEADERS,
              fileName: "customers-template.csv",
            }}
            testIdPrefix="import-customers-modal"
            onImported={() => {
              setImported(true);
              onImported();
            }}
          />
        </div>

        {/* Footer */}
        <div className="flex justify-end gap-2 border-t border-surface-border px-6 py-4">
          <button
            onClick={onClose}
            className="rounded-lg border border-surface-border px-4 py-2 text-sm text-navy hover:bg-surface-raised transition-colors"
          >
            {imported ? "Close" : "Cancel"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function CustomersPage() {
  const router = useRouter();
  const { setTitle } = usePageTitle();

  React.useEffect(() => {
    setTitle("Customers");
  }, [setTitle]);

  // ── Local state ──────────────────────────────────────────────────────────
  const [search, setSearch, debouncedSearch] = useUrlSearch();
  // status + regulated are URL-synced so filtered views are shareable (house pattern — see
  // products/inventory/invoices pages). Both live in the same hook instance so neither
  // clobbers the other's query param on change.
  const [urlFilters, setUrlFilter, clearUrlFilters] = useUrlFilters({
    status: "",
    regulated: false,
    unassigned: false,
    removed: false,
  });
  const statusFilter = urlFilters.status;
  // W-3531: a ready-made access looks a customer up and adds one: no licence, route or removed list, no changes.
  const { limited } = useStaffAccess();
  const regulatedFilter = !limited && urlFilters.regulated;
  // REG-B156: URL-synced like status/regulated, and sent to the server (see
  // customersQueryParams) instead of filtering client-side over one page.
  // Fleet-off: there are no routes to be unassigned from, so the filter (and ?unassigned=1) is inert.
  const invoicesOnly = useInvoicesOnlyBusiness();
  const fleet = useFleetAccess().fleet && !limited && !invoicesOnly;
  const unassignedFilter = fleet && urlFilters.unassigned;
  React.useEffect(() => {
    if (!fleet && urlFilters.unassigned) setUrlFilter("unassigned", false);
  }, [fleet, urlFilters.unassigned, setUrlFilter]);
  // REG-B170: an explicit trash view — never mixed with live customers.
  const removedFilter = !limited && urlFilters.removed;
  const [typeFilter, setTypeFilter] = React.useState("");
  const [tagFilter, setTagFilter] = React.useState("");
  // Seed the tag filter from ?tag= (bell notification deep-links, e.g. the
  // GoHighLevel handoff card's "routeflow-customer" tag chip) — read-once per
  // param change, never overwrites an operator's own in-page selection.
  const searchParams = useSearchParams();
  React.useEffect(() => {
    const t = searchParams.get("tag");
    if (t) setTagFilter(t);
  }, [searchParams]);
  const [isAddOpen, setIsAddOpen] = React.useState(false);
  // B1019: the command palette's "New customer" (and /customers/create) deep-link here with
  // ?action=new. Open the same Add modal the New customer button opens — unless the workspace is
  // read-only, where that button is disabled too — and consume the param as soon as it is honored
  // (this effect re-runs on every searchParams change; search/filters write to the URL), so
  // a refresh, Back or the next keystroke never reopens the modal. Same pattern as products.
  const { readOnly: writesBlocked } = useReadOnlyGate();
  React.useEffect(() => {
    if (searchParams.get("action") !== "new") return;
    if (!writesBlocked) setIsAddOpen(true);
    const params = new URLSearchParams(window.location.search);
    params.delete("action");
    const qs = params.toString();
    router.replace(qs ? `/customers?${qs}` : "/customers", { scroll: false });
  }, [searchParams, router, writesBlocked]);
  const [isImportOpen, setIsImportOpen] = React.useState(false);
  // POST /import/contacts is admin-only on the api.
  const canImport = isAccountAdmin(useAuth().user);
  const [editingCustomer, setEditingCustomer] = React.useState<any>(null);
  const [openingEditId, setOpeningEditId] = React.useState<string | null>(null);
  const [selectMode, setSelectMode] = React.useState(false);
  const [selected, setSelected] = React.useState<Set<string>>(new Set());
  const [isDeleting, setIsDeleting] = React.useState(false);
  const [showBulkDeleteConfirm, setShowBulkDeleteConfirm] = React.useState(false);
  const [deactivatingCustomer, setDeactivatingCustomer] = React.useState<{
    id: string;
    name: string;
  } | null>(null);
  const [page, setPage] = useUrlPage("page", debouncedSearch);
  // IF-9b: the person's rows per page, else the business default, else 20.
  const pageSize = useListPageSize("customers");
  const limit = pageSize.limit;
  const [sortBy, setSortBy] = React.useState("");
  const [sortDir, setSortDir] = React.useState<"asc" | "desc">("asc");
  const { toast } = useToast();

  // Reset page when filters change — but not on mount: page now lives in the
  // URL (useUrlPage), so a mount-time reset would clobber the ?page= just
  // restored when the operator presses Back from a customer.
  useResetPageOnChange(setPage, [
    debouncedSearch,
    statusFilter,
    typeFilter,
    tagFilter,
    regulatedFilter,
    unassignedFilter,
    removedFilter,
  ]);

  // REG-B154 class fix: selection used to accumulate across page/search/filter
  // changes with no reset (toggleSelect only ever adds/removes one id — see
  // below), so a bulk action could silently include ids from a page/filter the
  // operator is no longer looking at. Reset whenever the visible set changes —
  // deps must cover EVERY input of customersQueryParams below (page size and
  // sort re-fetch a different set without ever changing `page`).
  React.useEffect(() => {
    setSelected(new Set());
    setShowBulkDeleteConfirm(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    page,
    limit,
    debouncedSearch,
    statusFilter,
    typeFilter,
    tagFilter,
    regulatedFilter,
    unassignedFilter,
    removedFilter,
    sortBy,
    sortDir,
  ]);

  // ── API data ─────────────────────────────────────────────────────────────
  // Built as a separate variable (not an inline literal) so the extra `regulated` param —
  // not yet part of useCustomers' declared param type; the API side lands in WP15 — passes
  // through without an excess-property type error. apiClient forwards it as a plain query param.
  const customersQueryParams = {
    search: debouncedSearch || undefined,
    status: statusFilter || undefined,
    page,
    limit,
    tag: tagFilter || undefined,
    customerType: typeFilter || undefined,
    sortBy: sortBy || undefined,
    sortDir: sortBy ? sortDir : undefined,
    regulated: regulatedFilter ? "1" : undefined,
    // REG-B156: sent to the server (customers.service's shared where-builder)
    // instead of filtered client-side over one page.
    unassigned: unassignedFilter ? "1" : undefined,
    removed: removedFilter ? "1" : undefined,
  };
  const customersQuery = useCustomers(customersQueryParams, { enabled: pageSize.ready });
  const { data: result, isError, refetch } = customersQuery;
  // W-2863: the columns the business shows (display only).
  const businessColumns = useBusinessColumns("customers", CUSTOMER_COLUMNS);
  const show = businessColumns.show;
  const showPhone = show("phone");
  const showTags = show("tags");
  // Held until the page size is known; a held read is still loading, not an empty list.
  const isLoading =
    customersQuery.isLoading || (!pageSize.ready && !result) || businessColumns.loading;
  const customers: Customer[] = result?.data ?? [];
  const meta = result?.meta;
  const rowIds = React.useMemo(() => result?.data?.map((c: Customer) => c.id), [result?.data]);
  useDropStatementParamNotOnPage(rowIds);
  // W-2863: a `?statement=<id>` link opens the statement with Open balance hidden too, so no cell is there to take it.
  const [linkedStatement] = React.useState(() => searchParams.get("statement"));
  useClampPage(setPage, page, meta?.totalPages);

  const { data: assignments } = useCustomerRouteAssignments({ enabled: !limited });
  const { data: tags } = useCustomerTags();
  const exportCustomers = useExportCustomers();
  const mergeCustomers = useMergeCustomers();

  const updateStatus = useUpdateCustomerStatus();
  const deleteCustomer = useDeleteCustomer();
  const batchDelete = useBatchDeleteCustomers();
  const restoreCustomer = useRestoreCustomer();

  // ── Pending portal approvals ──────────────────────────────────────────────
  const { data: pendingApprovals = [] } = usePendingPortalApprovals({
    enabled: !limited,
  });
  const approveFromList = useApprovePortalRequest();
  const [approvalsExpanded, setApprovalsExpanded] = React.useState(true);

  // REG-B158: export now shares the list's own filters (search/status/type/tag/regulated/
  // unassigned/removed) — page/limit/sortBy/sortDir are dropped, the export always dumps every
  // matching row, not one page. Previously this sent {} and exported the whole tenant regardless
  // of the screen's filters.
  const exportParams = {
    search: debouncedSearch || undefined,
    status: statusFilter || undefined,
    tag: tagFilter || undefined,
    customerType: typeFilter || undefined,
    regulated: regulatedFilter ? "1" : undefined,
    unassigned: unassignedFilter ? "1" : undefined,
    removed: removedFilter ? "1" : undefined,
  };

  const visibleCustomers = customers;

  const toggleSelect = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelected(new Set());
  };

  // F3: the trash view never offers bulk actions — a selection carried in from the live
  // view (or made before toggling into trash) must not survive the switch.
  React.useEffect(() => {
    if (removedFilter) exitSelectMode();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [removedFilter]);

  const handleBulkDelete = async () => {
    if (isDeleting || selected.size === 0) return;
    setIsDeleting(true);
    try {
      const res = await batchDelete.mutateAsync(Array.from(selected));
      if (res.failed.length === 0) {
        toast({
          title: `${res.deleted} customer${res.deleted !== 1 ? "s" : ""} deleted`,
          variant: "success",
        });
      } else {
        // R5/REG-B130: surface the 409/failed[] breakdown by reason instead of
        // a bare count — the per-customer ConflictException message names the
        // blocking relation (PAID/SENT invoices, etc).
        toast({
          title: `Deleted ${res.deleted}, ${res.failed.length} failed`,
          description: res.failed
            .map((f) => f.reason)
            .join("; ")
            .replace(/\.?$/, res.deleted === 0 ? ". Nothing was deleted." : "$&"),
          variant: res.deleted > 0 ? "success" : "error",
        });
      }
      if (res.failed.length === 0) exitSelectMode();
      else setSelected(new Set(res.failed.map((f) => f.id))); // shows which ones were not deleted
    } catch (err: any) {
      // R5/REG-B130: batchDelete's PAID/SENT pre-flight throws a ConflictException
      // for the WHOLE batch, so the per-customer breakdown arrives as a 409 message
      // rather than in failed[]. Surface it, same shape as the branch above.
      // W-2984: that breakdown lists customer ids, every one of them; say at most three names and a count
      // instead. Nothing was deleted, so the whole selection stays ticked.
      const text = err?.response?.data?.message;
      const blocked =
        typeof text === "string" ? Array.from(selected).filter((id) => text.includes(id)) : [];
      // The list can refresh and drop a ticked customer: that one is counted, never shown by id.
      const names = blocked.flatMap((id) => {
        const c = customers.find((x) => x.id === id);
        return c?.businessName?.trim() || c?.contactName || [];
      });
      const who = names.length
        ? shortNameList(names, blocked.length - names.length)
        : `${blocked.length} customer${blocked.length !== 1 ? "s" : ""} not shown in this list`;
      toast({
        title: "Failed to delete customers",
        description: blocked.length
          ? `${text.slice(0, Math.min(...blocked.map((id) => text.indexOf(id))))}${who}. Nothing was deleted.`
          : text,
        variant: "error",
      });
    } finally {
      setIsDeleting(false);
    }
  };

  const handleMerge = async () => {
    if (selected.size !== 2) return;
    const [primaryId, secondaryId] = Array.from(selected);
    try {
      await mergeCustomers.mutateAsync({ primaryId, secondaryId });
      toast({ title: "Customers merged successfully", variant: "success" });
      exitSelectMode();
    } catch {
      // The app-wide mutation handler toasts the refusal (once); a second toast here would stack on it.
    }
  };

  // ── Sorting ──────────────────────────────────────────────────────────────
  const handleSort = (col: string) => {
    if (sortBy === col) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(col);
      setSortDir("asc");
    }
  };

  const SortHeader = ({ col, children }: { col: string; children: React.ReactNode }) => (
    <button onClick={() => handleSort(col)} className="flex items-center gap-1 group">
      {children}
      <ArrowUpDown
        className={cn(
          "h-3 w-3 transition-colors",
          sortBy === col ? "text-navy" : "text-navy/30 group-hover:text-navy/70",
        )}
      />
    </button>
  );

  // The phone sort control (below md) drives the same sortBy / sortDir as the table's headers.
  // Nothing sorted shows as "Newest" (the list's own order); picking a column sorts like the
  // table header's first click (ascending), picking Newest clears the sort. The direction button
  // only works once a column is picked.
  const handlePhoneSortChange = (col: string) => {
    if (!col) {
      setSortBy("");
      setSortDir("asc");
    } else if (col !== sortBy) {
      handleSort(col);
    }
  };
  const togglePhoneDirection = () => {
    if (sortBy) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
  };

  // ── Edit door (SA-1084 A-2) ──────────────────────────────────────────────
  // The list row carries no tax ID, so the form is opened with the customer's detail (the only read that carries
  // the last 4). It opens once that read has loaded (the form resets when its data changes); a failed read opens
  // nothing and says so, because a blank box would read as "nothing on file".
  const openEdit = React.useCallback(
    async (id: string) => {
      setOpeningEditId(id);
      try {
        setEditingCustomer(await fetchCustomer(id));
      } catch {
        toast({
          title: "Couldn't open this customer",
          description: "Check your connection and try again.",
          variant: "error",
        });
      } finally {
        setOpeningEditId(null);
      }
    },
    [toast],
  );

  // ── Status toggle ────────────────────────────────────────────────────────
  const toggleStatus = React.useCallback(
    (id: string, currentStatus: string, businessName: string) => {
      if (currentStatus === "ACTIVE") {
        // Deactivating requires confirmation
        setDeactivatingCustomer({ id, name: businessName });
      } else {
        // Reactivating is safe — no confirmation needed
        updateStatus.mutate({ id, status: "ACTIVE" });
      }
    },
    [updateStatus],
  );

  // ── Column definitions ───────────────────────────────────────────────────
  const allVisible = visibleCustomers;
  // The walk-in customer can never be bulk-deleted or merged (the server refuses it): it is not selectable.
  const allVisibleIds = allVisible.filter((c) => !c.isWalkIn).map((c) => c.id);
  const allChecked = allVisibleIds.length > 0 && allVisibleIds.every((id) => selected.has(id));
  const someChecked = allVisibleIds.some((id) => selected.has(id));

  const columns = React.useMemo<ColumnDef<Customer, unknown>[]>(
    () => [
      ...(selectMode
        ? [
            {
              id: "select",
              header: () => (
                <input
                  type="checkbox"
                  checked={allChecked}
                  ref={(el) => {
                    if (el) el.indeterminate = someChecked && !allChecked;
                  }}
                  onChange={() => {
                    if (allChecked) setSelected(new Set());
                    else setSelected(new Set(allVisibleIds));
                  }}
                  className="h-4 w-4 cursor-pointer rounded border-navy/30 accent-brand-500"
                />
              ),
              cell: ({ row }: { row: { original: Customer } }) => (
                <input
                  type="checkbox"
                  checked={selected.has(row.original.id)}
                  disabled={row.original.isWalkIn === true}
                  title={row.original.isWalkIn ? WALK_IN_PROTECTED_COPY : undefined}
                  onChange={() => toggleSelect(row.original.id)}
                  onClick={(e) => e.stopPropagation()}
                  className="h-4 w-4 cursor-pointer rounded border-navy/30 accent-brand-500"
                />
              ),
              enableSorting: false,
              size: 40,
            } as ColumnDef<Customer, unknown>,
          ]
        : []),
      {
        accessorKey: "contactName",
        meta: TIGHT_BELOW_SM,
        header: () => <SortHeader col="contactName">Name</SortHeader>,
        cell: ({ row }) => {
          const c = row.original;
          const tagList = c.tagAssignments ?? [];
          const phone = showPhone ? c.phone : undefined;
          const shownTags = showTags ? tagList : [];
          const hasSecondary = Boolean(phone) || shownTags.length > 0;
          return (
            <div className="min-w-0 max-w-[4.5rem] [overflow-wrap:anywhere] sm:max-w-none">
              <Link
                href={`/customers/${c.id}`}
                onClick={(e) => {
                  // Select mode: the row click toggles selection, so don't navigate.
                  if (selectMode) e.preventDefault();
                  else e.stopPropagation();
                }}
                className="font-medium text-navy hover:underline focus-visible:underline"
              >
                {c.contactName}
              </Link>
              {hasSecondary && (
                // Phone + tags are hidden columns below sm; keep them reachable on a phone.
                <div
                  data-testid="name-secondary-line"
                  className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-navy/70 sm:hidden"
                >
                  {phone && (
                    <a
                      data-testid="name-secondary-phone"
                      href={`tel:${phone.replace(/[^\d+]/g, "")}`}
                      onClick={(e) => e.stopPropagation()}
                      className="font-mono text-[11px] tabular-nums underline"
                    >
                      {phone}
                    </a>
                  )}
                  {shownTags.slice(0, 2).map((ta) => (
                    <span
                      key={ta.tag.id}
                      data-testid="name-secondary-tag"
                      title={ta.tag.name}
                      className="inline-block max-w-[7rem] truncate rounded-full px-2 py-0.5 align-bottom text-[10px] font-medium text-white"
                      style={{ backgroundColor: ta.tag.color }}
                    >
                      {ta.tag.name}
                    </span>
                  ))}
                  {shownTags.length > 2 && <span>+{shownTags.length - 2}</span>}
                </div>
              )}
            </div>
          );
        },
      },
      {
        accessorKey: "businessName",
        meta: TIGHT_SMALL_BELOW_SM,
        header: () => <SortHeader col="businessName">Business name</SortHeader>,
        cell: ({ row }) => {
          const name = row.original.businessName ?? "";
          // F014: no separate business name (blank, or just the contact's own name) is a dash.
          const sameAsContact =
            name.trim().toLowerCase() === row.original.contactName?.trim().toLowerCase();
          const initials =
            name
              .split(/\s+/)
              .filter(Boolean)
              .slice(0, 2)
              .map((w) => w[0]?.toUpperCase() ?? "")
              .join("") || "—";
          return (
            <div className="flex items-center gap-2.5">
              <span className="hidden h-6 w-6 shrink-0 items-center justify-center rounded-full bg-brand-50 sm:flex text-[10px] font-semibold text-brand-600">
                {initials}
              </span>
              <span className="max-w-[4rem] text-navy/80 [overflow-wrap:anywhere] sm:max-w-none">
                {name && !sameAsContact ? name : "—"}
              </span>
              {(row.original.regulatedCount ?? 0) > 0 && (
                <span
                  title="Sells regulated items"
                  className="inline-flex shrink-0 items-center text-amber-600"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                </span>
              )}
            </div>
          );
        },
      },
      {
        accessorKey: "customerNumber",
        header: "Customer number",
        enableSorting: false,
        meta: HIDE_BELOW_SM,
        cell: ({ row }) => row.original.customerNumber ?? "—",
      },
      {
        accessorKey: "email",
        header: "Email",
        enableSorting: false,
        meta: HIDE_BELOW_SM,
        cell: ({ row }) => (
          <EmailCell
            value={
              displayEmail(row.original.email) ??
              displayEmail(row.original.user?.email) ??
              NO_EMAIL_COPY
            }
          />
        ),
      },
      {
        accessorKey: "phone",
        header: "Phone",
        enableSorting: false,
        meta: HIDE_BELOW_SM,
        cell: ({ row }) => (
          <span data-testid="phone-cell" className="font-mono text-xs tabular-nums text-navy/70">
            {row.original.phone ?? "—"}
          </span>
        ),
      },
      {
        id: "receivables",
        meta: TIGHT_SMALL_BELOW_SM,
        header: "Open balance",
        enableSorting: false, // not a server sort key: the API ignores it
        cell: OpenBalanceCell,
      },
      {
        id: "credits",
        header: "Credit",
        enableSorting: false,
        meta: HIDE_BELOW_SM,
        cell: ({ row }) => {
          const val = row.original.unusedCredits ?? 0;
          return (
            <span
              data-testid="credits-cell"
              className={cn(
                "block text-right font-medium tabular-nums",
                val > 0 ? "text-success" : "text-navy/70",
              )}
            >
              {fmt(val)}
            </span>
          );
        },
      },
      {
        id: "tags",
        header: "Tags",
        enableSorting: false,
        meta: HIDE_BELOW_SM,
        cell: ({ row }) => {
          const tagList = row.original.tagAssignments ?? [];
          if (!tagList.length)
            return (
              <span data-testid="tags-cell" className="text-navy/30 text-xs">
                —
              </span>
            );
          return (
            <div data-testid="tags-cell" className="flex flex-wrap gap-1">
              {tagList.slice(0, 2).map((ta) => (
                <span
                  key={ta.tag.id}
                  className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-medium text-white"
                  style={{ backgroundColor: ta.tag.color }}
                >
                  {ta.tag.name}
                </span>
              ))}
              {tagList.length > 2 && (
                <span className="text-xs text-navy/70">+{tagList.length - 2}</span>
              )}
            </div>
          );
        },
      },
      {
        id: "status",
        header: "Status",
        enableSorting: false, // not a server sort key
        accessorFn: (row) => row.user?.status ?? "ACTIVE",
        cell: ({ row }) =>
          row.original.deletedAt ? (
            <Badge variant="danger" label="Removed" />
          ) : (
            <Badge status={(row.original.user?.status ?? "ACTIVE") as BadgeStatus} />
          ),
      },
      {
        id: "actions",
        header: "",
        enableSorting: false,
        cell: ({ row }) => {
          const status = row.original.user?.status ?? "ACTIVE";
          // REG-B170: a removed row offers Restore (+ View, reads still work) instead of
          // Edit/toggle-status — those would 409 server-side ("Restore the customer first").
          if (row.original.deletedAt) {
            return (
              <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                <button
                  title="Restore customer"
                  aria-label="Restore customer"
                  onClick={() => restoreCustomer.mutate({ id: row.original.id })}
                  disabled={restoreCustomer.isPending}
                  className="rounded p-1.5 text-brand-600 hover:bg-brand-50 transition-colors"
                >
                  <UserCheck className="h-4 w-4" />
                </button>
                <button
                  title="View customer"
                  aria-label="View customer"
                  onClick={() => router.push(`/customers/${row.original.id}`)}
                  className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
                >
                  <Eye className="h-4 w-4" />
                </button>
              </div>
            );
          }
          return (
            <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
              <button
                title="Edit customer"
                aria-label="Edit customer"
                disabled={openingEditId !== null}
                onClick={() => void openEdit(row.original.id)}
                className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
              >
                <Pencil className="h-4 w-4" />
              </button>
              {row.original.isWalkIn ? null : (
                <button
                  title={status === "ACTIVE" ? "Deactivate" : "Activate"}
                  aria-label={status === "ACTIVE" ? "Deactivate customer" : "Activate customer"}
                  onClick={() => toggleStatus(row.original.id, status, row.original.businessName)}
                  className={cn(
                    "rounded p-1.5 transition-colors",
                    status === "ACTIVE"
                      ? "text-success hover:bg-success-bg"
                      : "text-navy/30 hover:bg-surface-raised hover:text-navy",
                  )}
                >
                  {status === "ACTIVE" ? (
                    <ToggleRight className="h-4 w-4" />
                  ) : (
                    <ToggleLeft className="h-4 w-4" />
                  )}
                </button>
              )}
              <button
                title="View customer"
                aria-label="View customer"
                onClick={() => router.push(`/customers/${row.original.id}`)}
                className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
              >
                <Eye className="h-4 w-4" />
              </button>
            </div>
          );
        },
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      router,
      toggleStatus,
      openEdit,
      openingEditId,
      restoreCustomer,
      assignments,
      selectMode,
      selected,
      allChecked,
      someChecked,
      sortBy,
      sortDir,
      showPhone,
      showTags,
    ],
  );

  const anyFilterActive = Boolean(
    search ||
    statusFilter ||
    typeFilter ||
    tagFilter ||
    regulatedFilter ||
    unassignedFilter ||
    removedFilter,
  );
  // The "No matching customers" empty state renders its own Clear filters; show only one.
  const emptyStateHasOwnClear =
    !isLoading &&
    !isError &&
    visibleCustomers.length === 0 &&
    !removedFilter &&
    !unassignedFilter &&
    Boolean(search || statusFilter || typeFilter || tagFilter || regulatedFilter);
  const clearAllFilters = () => {
    setSearch("");
    setTypeFilter("");
    setTagFilter("");
    // One clearAll, not two setFilter calls: each setFilter rebuilds the
    // query string from the same render's searchParams, so the second
    // replace would restore the param the first one removed.
    clearUrlFilters();
  };

  // The sort control (below md only) sits beside the Filters button, or on its own row when
  // Type is the only filter.
  const phoneSort =
    !isLoading && !isError && customers.length > 0 ? (
      <div className="flex min-w-0 flex-1 items-center gap-1.5 md:hidden">
        <div className="min-w-0 flex-1">
          <Select
            aria-label="Sort customers by"
            options={[
              { value: "", label: "Newest" },
              { value: "contactName", label: "Name" },
              { value: "businessName", label: "Business name" },
            ]}
            value={sortBy}
            onChange={(e) => handlePhoneSortChange(e.target.value)}
            className="h-11"
          />
        </div>
        <button
          type="button"
          onClick={togglePhoneDirection}
          disabled={!sortBy}
          aria-label={sortDir === "desc" ? "Sort ascending" : "Sort descending"}
          className="grid h-11 w-11 shrink-0 place-items-center rounded-ctl border border-surface-border bg-white text-navy hover:bg-surface-raised disabled:opacity-40"
        >
          {sortDir === "desc" ? <ArrowDown className="h-4 w-4" /> : <ArrowUp className="h-4 w-4" />}
        </button>
      </div>
    ) : undefined;

  // Type and Tag: a visible label below md, a screen-reader label from md up (the bar is as before).
  const typeField = (
    <div className="flex flex-col gap-1 md:order-1 md:w-32">
      <label
        htmlFor="customers-type-filter"
        className="text-xs font-medium text-navy/70 md:sr-only"
      >
        Type
      </label>
      <Select
        id="customers-type-filter"
        size="sm"
        options={[
          { value: "", label: "All types" },
          { value: "BUSINESS", label: "Business" },
          { value: "INDIVIDUAL", label: "Individual" },
        ]}
        value={typeFilter}
        onChange={(e) => setTypeFilter(e.target.value)}
      />
    </div>
  );
  const tagField =
    tags && tags.length > 0 ? (
      <div className="flex flex-col gap-1 md:order-1 md:w-32">
        <label
          htmlFor="customers-tag-filter"
          className="text-xs font-medium text-navy/70 md:sr-only"
        >
          Tag
        </label>
        <Select
          id="customers-tag-filter"
          size="sm"
          options={[
            { value: "", label: "All tags" },
            ...tags.map((t) => ({ value: t.id, label: t.name })),
          ]}
          value={tagFilter}
          onChange={(e) => setTagFilter(e.target.value)}
        />
      </div>
    ) : null;

  return (
    <div className="space-y-5 p-6">
      {/* Header: below md the title and New customer share one row, the description is hidden and
          Import / Export / Select live in a More menu; from md up it is the PageHeader layout with
          plain buttons. */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="shrink">
          <h2 className="whitespace-nowrap text-2xl font-bold text-navy">Customers</h2>
          <p className="mt-1 hidden text-sm text-navy/70 md:block">
            {meta?.total != null
              ? `${meta.total} customer${meta.total !== 1 ? "s" : ""} · filters are saved in this page's link`
              : "Filters are saved in this page's link"}
          </p>
        </div>
        {/* B749: this row's own wrap is still needed so the content has somewhere to go. */}
        <div className="max-w-full shrink-0">
          <div className="flex flex-wrap items-center justify-end gap-2">
            {canImport && (
              <Button
                variant="secondary"
                leftIcon={<Upload className="h-4 w-4" />}
                onClick={() => setIsImportOpen(true)}
                className="hidden md:inline-flex"
              >
                Import
              </Button>
            )}
            {!limited && (
              <>
                <Button
                  variant="secondary"
                  leftIcon={<Download className="h-4 w-4" />}
                  onClick={() => exportCustomers.mutate(exportParams)}
                  loading={exportCustomers.isPending}
                  className="hidden md:inline-flex"
                >
                  Export
                </Button>
                {!removedFilter && (
                  <Button
                    variant="secondary"
                    leftIcon={
                      selectMode ? <X className="h-4 w-4" /> : <CheckSquare className="h-4 w-4" />
                    }
                    onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                    className="hidden md:inline-flex"
                  >
                    {selectMode ? "Cancel" : "Select"}
                  </Button>
                )}
                <CustomersMoreMenu
                  items={[
                    ...(canImport
                      ? [{ label: "Import", onSelect: () => setIsImportOpen(true) }]
                      : []),
                    {
                      label: "Export",
                      onSelect: () => exportCustomers.mutate(exportParams),
                      disabled: exportCustomers.isPending,
                    },
                    ...(!removedFilter
                      ? [
                          {
                            label: selectMode ? "Cancel" : "Select",
                            onSelect: () => (selectMode ? exitSelectMode() : setSelectMode(true)),
                          },
                        ]
                      : []),
                  ]}
                />
              </>
            )}
            <WriteButton className="min-h-[44px] md:min-h-0" onClick={() => setIsAddOpen(true)}>
              New customer
            </WriteButton>
          </div>
        </div>
      </div>

      <ReadOnlyHint className="px-1 text-xs text-slate-600" />

      {/* Selection action bar — never shown in the trash view (F3): the operator can only
          View + inline Restore a removed row, never bulk-act on it. */}
      {!removedFilter && selectMode && selected.size > 0 && (
        <SelectionBar
          className="flex items-center justify-between rounded-lg border border-danger/30 bg-danger-bg px-4 py-3 max-md:flex-wrap max-md:gap-2"
          selectAll={{
            checked: allChecked,
            indeterminate: someChecked && !allChecked,
            label: "Select all customers on this page",
            onChange: () => {
              if (allChecked) setSelected(new Set());
              else setSelected(new Set(allVisibleIds));
            },
          }}
        >
          <span className="text-sm font-medium text-navy">
            {selected.size} customer{selected.size !== 1 ? "s" : ""} selected
          </span>
          <div className="flex items-center gap-2 max-md:flex-wrap">
            <button
              onClick={() => setSelected(new Set())}
              className="text-sm text-navy/70 hover:text-navy transition-colors max-md:min-h-[44px]"
            >
              Deselect all
            </button>
            {selected.size === 2 && (
              <Button
                variant="secondary"
                className="max-md:min-h-[44px]"
                leftIcon={<Merge className="h-4 w-4" />}
                onClick={handleMerge}
                loading={mergeCustomers.isPending}
              >
                Merge
              </Button>
            )}
            <Button
              variant="danger"
              className="max-md:min-h-[44px]"
              leftIcon={<Trash2 className="h-4 w-4" />}
              loading={isDeleting}
              onClick={() => setShowBulkDeleteConfirm(true)}
            >
              Delete {selected.size}
            </Button>
          </div>
        </SelectionBar>
      )}

      {/* Pending portal connection approvals */}
      {pendingApprovals.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 overflow-hidden">
          {/* Header */}
          <button
            onClick={() => setApprovalsExpanded((v) => !v)}
            className="flex w-full items-center justify-between px-4 py-3 text-left hover:bg-amber-100/60 transition-colors"
          >
            <div className="flex items-center gap-2.5">
              <div className="flex h-6 w-6 items-center justify-center rounded-full bg-amber-500 text-white text-xs font-bold shrink-0">
                {pendingApprovals.length}
              </div>
              <span className="text-sm font-semibold text-amber-900">
                Pending Buyer Portal {pendingApprovals.length === 1 ? "Connection" : "Connections"}
              </span>
              <span className="text-xs text-amber-700">
                — review and approve buyers requesting access to their accounts
              </span>
            </div>
            {approvalsExpanded ? (
              <ChevronUp className="h-4 w-4 text-amber-600 shrink-0" />
            ) : (
              <ChevronDown className="h-4 w-4 text-amber-600 shrink-0" />
            )}
          </button>

          {/* Rows */}
          {approvalsExpanded && (
            <div className="border-t border-amber-200 divide-y divide-amber-100">
              {pendingApprovals.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between gap-4 px-4 py-3 bg-white/60"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <UserCheck className="h-4 w-4 text-amber-500 shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-navy truncate">
                        {item.customer.contactName || item.customer.businessName}
                        {item.customer.contactName && item.customer.businessName && (
                          <span className="ml-1.5 text-navy/70 font-normal text-xs">
                            · {item.customer.businessName}
                          </span>
                        )}
                      </p>
                      <p className="text-xs text-navy/70 truncate">
                        Buyer account:{" "}
                        <span className="font-medium text-navy/80">
                          {displayEmail(item.buyerAccount?.email) ??
                            displayEmail(item.customer.email) ??
                            NO_EMAIL_COPY}
                        </span>
                        {item.buyerAccount?.name && (
                          <span className="ml-1 text-navy/70">({item.buyerAccount.name})</span>
                        )}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={() => router.push(`/customers/${item.customer.id}`)}
                      title="View customer"
                      aria-label="View customer"
                      className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
                    >
                      <ExternalLink className="h-4 w-4" />
                    </button>
                    <button
                      onClick={() => approveFromList.mutate(item.customer.id)}
                      disabled={approveFromList.isPending}
                      className="flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-600 disabled:opacity-50 transition-colors"
                    >
                      <UserCheck className="h-3.5 w-3.5" />
                      Approve
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Filter + table card */}
      <div className="rounded-lg border border-surface-border bg-white shadow-card">
        {/* Filter bar: search is always visible and first below md; the status and other chips are one
            sideways row; Type and Tag open from "Filters (n)" next to the sort control. From md up it
            is the same inline bar in the same order (the chip row uses md:contents, the md:order-*
            classes keep each item where it was). */}
        <div className="flex flex-col gap-2 border-b border-surface-border px-4 py-3 md:flex-row md:flex-wrap md:items-center md:gap-2.5">
          <div className="order-2 flex snap-x items-center gap-2 overflow-x-auto scrollbar-hide md:contents">
            {/* Status filter chips */}
            {[
              { value: "", label: "All" },
              { value: "ACTIVE", label: "Active" },
              { value: "INACTIVE", label: "Inactive" },
              { value: "SUSPENDED", label: "Suspended" },
            ].map((o) => (
              <button
                key={o.value || "all"}
                onClick={() => setUrlFilter("status", o.value)}
                className={cn(
                  "inline-flex h-11 shrink-0 snap-start items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors md:h-7",
                  statusFilter === o.value
                    ? "border-navy bg-navy text-white"
                    : "border-surface-border bg-white text-navy hover:bg-surface-raised",
                )}
              >
                {o.label}
              </button>
            ))}

            {/* Regulated filter chip — customers holding at least one authorization against a
                license-requiring tracked category (API side: WP15) */}
            {!limited && (
              <button
                title="Customers who sell regulated items such as tobacco"
                onClick={() => setUrlFilter("regulated", !regulatedFilter)}
                className={cn(
                  "inline-flex h-11 shrink-0 snap-start items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors md:h-7",
                  regulatedFilter
                    ? "border-navy bg-navy text-white"
                    : "border-surface-border bg-white text-navy hover:bg-surface-raised",
                )}
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                Regulated
              </button>
            )}

            {/* Unassigned only toggle chip (fleet accounts only) */}
            {fleet && (
              <button
                title="Customers not on any delivery route yet"
                onClick={() => setUrlFilter("unassigned", !unassignedFilter)}
                className={cn(
                  "inline-flex h-11 shrink-0 snap-start items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors md:h-7 md:order-2",
                  unassignedFilter
                    ? "border-brand-500 bg-brand-50 text-brand-600"
                    : "border-surface-border bg-white text-navy hover:bg-surface-raised",
                )}
              >
                <span
                  className={cn(
                    "inline-flex h-3.5 w-3.5 items-center justify-center rounded-full border text-[10px]",
                    unassignedFilter
                      ? "border-brand-500 bg-brand-500 text-white"
                      : "border-navy/30",
                  )}
                >
                  {unassignedFilter && "✓"}
                </span>
                Unassigned only
              </button>
            )}

            {/* REG-B170: removed (soft-deleted) customers trash view */}
            {!limited && (
              <button
                title="Show removed customers instead of the live list"
                onClick={() => setUrlFilter("removed", !removedFilter)}
                className={cn(
                  "inline-flex h-11 shrink-0 snap-start items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors max-md:order-first md:h-7 md:order-2",
                  removedFilter
                    ? "border-danger bg-danger-bg text-danger"
                    : "border-surface-border bg-white text-navy hover:bg-surface-raised",
                )}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Show removed
              </button>
            )}
          </div>

          {/* Type + Tag filters, and the phone sort control */}
          <div className="order-3 md:contents">
            {tags && tags.length > 0 ? (
              <FiltersDisclosure
                layout="contents"
                count={activeFilterCount({ typeFilter, tagFilter })}
                toolbar={phoneSort}
              >
                <div className="flex flex-col gap-2 md:contents">
                  {typeField}
                  {tagField}
                </div>
              </FiltersDisclosure>
            ) : (
              <div className="flex flex-col gap-2 md:contents">
                {phoneSort}
                {typeField}
              </div>
            )}
          </div>

          <div className="order-4 md:order-3">
            <ClearFiltersButton
              active={anyFilterActive && !emptyStateHasOwnClear}
              onClear={clearAllFilters}
            />
          </div>

          {!businessColumns.loading &&
            !show("receivables") &&
            customers.some((c) => c.id === linkedStatement && c.openBalance != null) && (
              <OpenBalanceButton customerId={linkedStatement} className="hidden">
                {null}
              </OpenBalanceButton>
            )}

          {businessColumns.picker && (
            <div className="order-5 md:order-4 md:ml-auto">
              <ColumnPicker {...businessColumns.picker} onPhone business />
            </div>
          )}

          {/* Search — first at every width (F012) */}
          <input
            type="search"
            placeholder="Search customers by name, business or phone…"
            aria-label="Search customers"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="order-1 h-11 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/40 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:order-first md:h-8 md:w-72 md:text-xs"
          />
        </div>

        {/* Phone cards below md (the table takes over from md up); loading, error and an empty list
            keep the table's own states at every width. */}
        {!isLoading && !isError && customers.length > 0 && (
          <div className="p-3 md:hidden">
            <RecordCardList>
              {customers.map((c) => {
                const name = c.contactName || c.businessName;
                const status = c.user?.status ?? "ACTIVE";
                const balance = c.openBalance;
                const tagList = showTags ? (c.tagAssignments ?? []) : [];
                const showBalance = show("receivables");
                const tap =
                  "grid min-h-[44px] min-w-[44px] place-items-center rounded p-1.5 transition-colors";
                return (
                  <RecordCard
                    key={c.id}
                    href={`/customers/${c.id}`}
                    title={name}
                    titleKind="name"
                    amount={
                      // IF-5a: a hidden balance is a dash with no statement button, as in the table cell.
                      !showBalance ? null : balance == null ? (
                        STATEMENT_UNAVAILABLE
                      ) : (
                        <OpenBalanceButton
                          customerId={c.id}
                          className="relative z-10 -my-2.5 min-w-[44px] justify-end sm:min-h-[44px]"
                        >
                          {fmt(balance)}
                        </OpenBalanceButton>
                      )
                    }
                    amountLabel={showBalance ? "Open balance" : undefined}
                    amountTone={balance != null && balance > 0 ? "danger" : "default"}
                    subtitle={
                      [
                        c.businessName !== name && c.businessName,
                        show("customerNumber") && c.customerNumber && `#${c.customerNumber}`,
                      ]
                        .filter(Boolean)
                        .join(" · ") || undefined
                    }
                    badges={
                      <>
                        {!show("status") ? null : c.deletedAt ? (
                          <Badge variant="danger" label="Removed" />
                        ) : (
                          <Badge status={status as BadgeStatus} />
                        )}
                        {(c.regulatedCount ?? 0) > 0 && (
                          <span title="Sells regulated items" className="shrink-0 text-amber-600">
                            <ShieldCheck className="h-3.5 w-3.5" />
                          </span>
                        )}
                        {tagList.slice(0, 2).map((ta) => (
                          <span
                            key={ta.tag.id}
                            title={ta.tag.name}
                            className="inline-block max-w-[7rem] truncate rounded-full px-2 py-0.5 text-[10px] font-medium text-white"
                            style={{ backgroundColor: ta.tag.color }}
                          >
                            {ta.tag.name}
                          </span>
                        ))}
                        {tagList.length > 2 && (
                          <span className="text-xs text-navy/70">+{tagList.length - 2}</span>
                        )}
                      </>
                    }
                    meta={
                      showPhone && c.phone ? (
                        <a
                          href={`tel:${c.phone.replace(/[^\d+]/g, "")}`}
                          className="relative z-10 inline-flex min-h-[44px] items-center font-mono text-[11px] tabular-nums underline"
                        >
                          {c.phone}
                        </a>
                      ) : undefined
                    }
                    actions={
                      limited ? undefined : c.deletedAt ? (
                        <button
                          type="button"
                          aria-label={`Restore ${name}`}
                          onClick={() => restoreCustomer.mutate({ id: c.id })}
                          disabled={restoreCustomer.isPending}
                          className={`${tap} text-brand-600 hover:bg-brand-50`}
                        >
                          <UserCheck className="h-4 w-4" />
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            aria-label={`Edit ${name}`}
                            disabled={openingEditId !== null}
                            onClick={() => void openEdit(c.id)}
                            className={`${tap} text-navy/70 hover:bg-surface-raised hover:text-navy`}
                          >
                            <Pencil className="h-4 w-4" />
                          </button>
                          {!c.isWalkIn && (
                            <button
                              type="button"
                              aria-label={`${status === "ACTIVE" ? "Deactivate" : "Activate"} ${name}`}
                              onClick={() => toggleStatus(c.id, status, c.businessName)}
                              className={cn(
                                tap,
                                "ml-2",
                                status === "ACTIVE"
                                  ? "text-success hover:bg-success-bg"
                                  : "text-navy/30 hover:bg-surface-raised hover:text-navy",
                              )}
                            >
                              {status === "ACTIVE" ? (
                                <ToggleRight className="h-4 w-4" />
                              ) : (
                                <ToggleLeft className="h-4 w-4" />
                              )}
                            </button>
                          )}
                        </>
                      )
                    }
                    selected={selected.has(c.id)}
                    onSelectedChange={selectMode ? () => toggleSelect(c.id) : undefined}
                    tapToSelect
                    selectDisabled={c.isWalkIn === true}
                    selectDisabledReason={WALK_IN_PROTECTED_COPY}
                  />
                );
              })}
            </RecordCardList>
          </div>
        )}

        {/* Loading / Error / Table */}
        {isLoading ? (
          <div className="animate-pulse space-y-3 p-4">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="h-12 rounded bg-surface-raised" />
            ))}
          </div>
        ) : isError ? (
          <div className="m-4 flex items-center gap-2 rounded-lg border border-danger/30 bg-danger-bg px-4 py-3">
            <span className="text-sm text-danger">
              Failed to load customers. Please try refreshing the page.
            </span>
          </div>
        ) : (
          <div className={cn(customers.length > 0 && "hidden md:block")}>
            <Table
              className="border-0 rounded-none overflow-x-auto"
              data={visibleCustomers}
              columns={columns}
              columnVisibility={{
                ...Object.fromEntries(CUSTOMER_COLUMNS.map((c) => [c.id, show(c.id)])),
                actions: !limited, // the name and the row open the customer
              }}
              // F023: the server sorts; without these the th click also client-sorts the page and the two disagree
              sorting={sortBy ? [{ id: sortBy, desc: sortDir === "desc" }] : []}
              manualSorting
              rowClassName={(row) =>
                (row.original.user?.status ?? "ACTIVE") !== "ACTIVE" ? "opacity-90" : undefined
              }
              onRowClick={(row) => {
                if (selectMode) toggleSelect(row.original.id);
                else router.push(`/customers/${row.original.id}`);
              }}
              emptyState={
                removedFilter ? (
                  <EmptyState
                    className={EMPTY_FIT}
                    variant="customers"
                    title="No removed customers"
                    description="Nothing is in the trash right now."
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setUrlFilter("removed", false)}
                      >
                        Show all customers
                      </Button>
                    }
                  />
                ) : unassignedFilter ? (
                  <EmptyState
                    className={EMPTY_FIT}
                    variant="customers"
                    title="No unassigned customers"
                    description="Every customer is already assigned to a route."
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setUrlFilter("unassigned", false)}
                      >
                        Show all customers
                      </Button>
                    }
                  />
                ) : search || statusFilter || typeFilter || tagFilter || regulatedFilter ? (
                  <EmptyState
                    className={EMPTY_FIT}
                    variant="customers"
                    title="No matching customers"
                    description="No customers match your current search and filters."
                    action={
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        {search && (
                          <Button variant="secondary" size="sm" onClick={() => setSearch("")}>
                            Clear search
                          </Button>
                        )}
                        <Button variant="secondary" size="sm" onClick={clearAllFilters}>
                          Clear filters
                        </Button>
                      </div>
                    }
                  />
                ) : (
                  <EmptyState
                    className={EMPTY_FIT}
                    variant="customers"
                    title="No customers yet"
                    description="Add your first customer to start taking orders and sending invoices."
                    action={
                      <WriteButton size="sm" onClick={() => setIsAddOpen(true)}>
                        Add customer
                      </WriteButton>
                    }
                  />
                )
              }
            />
          </div>
        )}

        {/* Pagination footer: the list kit pager (IF-9b) */}
        {!isLoading && !isError && meta && (
          <div className="border-t border-surface-border px-4 py-3">
            <ListPager
              page={page}
              setPage={setPage}
              limit={limit}
              total={meta.total}
              totalPages={meta.totalPages ?? 1}
              noun="customers"
              limits={pageSize.limits}
              onLimitChange={pageSize.setLimit}
            />
          </div>
        )}
      </div>

      {/* Room for the fixed selection bar below md, after the pagination footer so the footer
          stays reachable. h-44 covers the bar: select-all row, count, and the wrapped
          Deselect / Merge / Delete controls. Same condition as the bar. */}
      {!removedFilter && selectMode && selected.size > 0 && <SelectionBarSpacer className="h-44" />}

      {/* Bulk delete confirmation — names the selected customers where feasible
          (REG-B130), falling back to a bare count past a readable cap. */}
      <ConfirmDialog
        open={showBulkDeleteConfirm}
        onClose={() => setShowBulkDeleteConfirm(false)}
        onConfirm={async () => {
          await handleBulkDelete();
          setShowBulkDeleteConfirm(false);
        }}
        title={`Delete ${selected.size} customer${selected.size !== 1 ? "s" : ""}?`}
        description={(() => {
          const names = customers.filter((c) => selected.has(c.id)).map((c) => c.businessName);
          const preview =
            names.length > 0
              ? names.slice(0, 5).join(", ") +
                (names.length > 5 ? `, and ${names.length - 5} more` : "")
              : `${selected.size} customer${selected.size !== 1 ? "s" : ""}`;
          return `${preview} will be deleted. Customers with orders, invoices, or returns are deactivated instead of hard-deleted; customers with paid or issued invoices cannot be deleted here.`;
        })()}
        confirmLabel="Delete"
        variant="danger"
        loading={isDeleting}
      />

      {/* Deactivate confirmation modal */}
      <Modal
        open={deactivatingCustomer !== null}
        onClose={() => setDeactivatingCustomer(null)}
        title="Deactivate customer?"
        description={`Deactivate ${deactivatingCustomer?.name ?? "this customer"}?`}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setDeactivatingCustomer(null)}
              disabled={updateStatus.isPending}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              loading={updateStatus.isPending}
              onClick={() => {
                if (!deactivatingCustomer) return;
                updateStatus.mutate(
                  { id: deactivatingCustomer.id, status: "INACTIVE" },
                  { onSettled: () => setDeactivatingCustomer(null) },
                );
              }}
            >
              Deactivate
            </Button>
          </>
        }
      >
        <p className="text-sm text-navy/70">
          Deactivating <strong>{deactivatingCustomer?.name}</strong> will{" "}
          {fleet ? "hide them from route assignment and they will" : "mean they"} no longer be able
          to log in.
        </p>
      </Modal>

      {/* Import modal */}
      {isImportOpen && (
        <ImportCustomersModal
          onClose={() => setIsImportOpen(false)}
          onImported={() => refetch?.()}
        />
      )}

      {/* Add modal */}
      <CustomerFormModal isOpen={isAddOpen} onClose={() => setIsAddOpen(false)} mode="add" />

      {/* Edit modal */}
      <CustomerFormModal
        isOpen={editingCustomer !== null}
        onClose={() => setEditingCustomer(null)}
        mode="edit"
        initialData={editingCustomer ?? undefined}
      />
    </div>
  );
}
