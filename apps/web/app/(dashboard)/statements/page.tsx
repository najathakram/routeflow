"use client";

import * as React from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { PageHeader, EmptyState, cn } from "@routeflow/ui/web";
import { useClampPage } from "@/lib/hooks/useUrlPage";
import { usePageTitle } from "@/lib/page-title-context";
import { useCustomers, type Customer } from "@/lib/api/customers";
import { useMayOpenStatement } from "@/lib/api/account-statement";
import { fmt } from "@/lib/formatting";
import { STATEMENT_UNAVAILABLE } from "@/lib/customer-statement-display";
import {
  OpenBalanceButton,
  useDropStatementParamNotOnPage,
} from "@/components/account-statement/OpenBalanceButton";
import { ListTable } from "@/components/list-kit/ListTable";
import { ListPager } from "@/components/list-kit/ListPager";
import {
  useListKit,
  useMemoryColumnStore,
  type ListKitColumn,
} from "@/components/list-kit/useListKit";

// IF-5b (AZ-005, invoice-first decision §3 IF-5): one click from the menu to a customer's statement. The customer list
// (GET /customers, 100 rows, server search) on the list kit; "View statement" opens the one statement sheet.

const PAGE_SIZE = 100;

const KIT_COLUMNS: readonly ListKitColumn[] = [
  { id: "customer", label: "Customer", hideable: false, sortKey: "businessName" },
  { id: "balance", label: "Open balance", hideable: true },
  { id: "credit", label: "Credit", hideable: true },
  { id: "action", label: "Statement", hideable: false },
];

/**
 * IF-5a: no figure means this caller may not see it: a dash, never $0.00. A real 0 is still $0.00. SA-1078 U21: a printed
 * figure is the statement button, as on the customers list.
 */
function BalanceCell({ customer }: { customer: Customer }) {
  const balance = customer.openBalance;
  return (
    <span
      data-testid="statement-balance"
      className={cn(
        "block text-right font-medium tabular-nums",
        balance != null && balance > 0 ? "text-danger" : "text-navy/70",
      )}
    >
      {balance == null ? (
        STATEMENT_UNAVAILABLE
      ) : (
        <OpenBalanceButton customerId={customer.id}>{fmt(balance)}</OpenBalanceButton>
      )}
    </span>
  );
}

/** A component of its own (not a closure in `columns`), so a re-render never remounts the button and its open sheet. */
function ViewStatementCell({ customer }: { customer: Customer }) {
  const may = useMayOpenStatement();
  if (!may) return null;
  return (
    <OpenBalanceButton
      customerId={customer.id}
      className="min-h-[44px] whitespace-nowrap font-medium text-brand-600 md:min-h-0"
    >
      View statement
    </OpenBalanceButton>
  );
}

/** The customers list hides Credit below sm the same way, so the table does not scroll sideways at 390 px. */
const HIDE_BELOW_SM = { className: "hidden sm:table-cell" };

/** At 390 px the sort chevron made the table 13 px too wide; 8 px less padding per cell below sm gives it back. */
const TIGHT_BELOW_SM = { className: "px-2 sm:px-4" };

const COLUMNS: ColumnDef<Customer, unknown>[] = [
  {
    id: "customer",
    meta: TIGHT_BELOW_SM,
    // An accessor is what lets the header sort (getCanSort); the list is fetched and sorted by businessName
    accessorKey: "businessName",
    header: "Customer",
    cell: ({ row }) => {
      const c = row.original;
      // The list is fetched and sorted by businessName, so that is the name on top (R-1764); the contact sits under it
      const name = c.businessName || c.contactName;
      return (
        <span className="flex flex-col">
          <span className="font-medium text-navy">{name}</span>
          {c.contactName && c.contactName !== name && (
            <span className="text-xs text-navy/70">{c.contactName}</span>
          )}
        </span>
      );
    },
  },
  {
    id: "balance",
    meta: TIGHT_BELOW_SM,
    header: () => <span className="block text-right">Open balance</span>,
    cell: ({ row }) => <BalanceCell customer={row.original} />,
  },
  {
    id: "credit",
    meta: HIDE_BELOW_SM,
    header: () => <span className="block text-right">Credit</span>,
    cell: ({ row }) => (
      <span data-testid="statement-credit" className="block text-right tabular-nums text-navy/70">
        {fmt(row.original.unusedCredits ?? 0)}
      </span>
    ),
  },
  {
    id: "action",
    meta: TIGHT_BELOW_SM,
    header: () => <span className="sr-only">Statement</span>,
    cell: ({ row }) => <ViewStatementCell customer={row.original} />,
  },
];

export default function StatementsPage() {
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    setTitle("Customer statements");
  }, [setTitle]);

  const store = useMemoryColumnStore();
  const kit = useListKit({
    columns: KIT_COLUMNS,
    store,
    defaultSort: { key: "businessName", dir: "asc" },
  });

  const query = useCustomers({
    search: kit.debouncedSearch || undefined,
    page: kit.page,
    limit: PAGE_SIZE,
    sortBy: kit.sort.key,
    sortDir: kit.sort.dir,
  });
  const customers: Customer[] = query.data?.data ?? [];
  const meta = query.data?.meta;
  const rowIds = React.useMemo(() => query.data?.data?.map((c: Customer) => c.id), [query.data]);
  useDropStatementParamNotOnPage(rowIds);
  // A page past the last one (a search from page 2 with fewer hits) steps back instead of showing an empty list
  useClampPage(kit.setPage, kit.page, meta?.totalPages);

  return (
    <div className="space-y-5 p-4 md:p-6">
      <PageHeader title="Customer statements" subtitle="As of today or a calendar month" />

      <div className="rounded-xl border border-surface-border bg-white">
        <div className="border-b border-surface-border p-3">
          <input
            type="search"
            placeholder="Name, business or phone…"
            aria-label="Search customers"
            value={kit.search}
            onChange={(e) => kit.setSearch(e.target.value)}
            className="h-11 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/40 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-8 md:w-72 md:text-xs"
          />
        </div>
        {/* At 390px the table keeps its columns and scrolls sideways inside this frame. */}
        <div className="overflow-x-auto">
          <ListTable
            data={customers}
            columns={COLUMNS}
            kitColumns={KIT_COLUMNS}
            kit={kit}
            isLoading={query.isLoading}
            emptyState={
              <EmptyState
                title={query.isError ? "Couldn't load customers" : "No customers found"}
                description={
                  query.isError
                    ? "Check your connection and try again."
                    : kit.debouncedSearch
                      ? "No customer matches this search."
                      : "Customers you add show up here."
                }
              />
            }
          />
        </div>
        {meta && (
          <div className="border-t border-surface-border p-3">
            <ListPager
              page={kit.page}
              setPage={kit.setPage}
              limit={PAGE_SIZE}
              total={meta.total}
              totalPages={meta.totalPages}
              noun="customers"
            />
          </div>
        )}
      </div>
    </div>
  );
}
