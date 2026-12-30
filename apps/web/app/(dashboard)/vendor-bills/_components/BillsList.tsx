"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronUp, ChevronsUpDown, Eye, Loader2 } from "lucide-react";
import { Badge, Button, cn, EmptyState } from "@routeflow/ui/web";
import { RecordCard, RecordCardList } from "@/components/RecordCard";
import type { ListKitColumn } from "@/components/list-kit/useListKit";
import type { VendorBill } from "@/lib/api/vendor-bills";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { billBalance, isOverdue, shownBillStatus } from "../bill-due";
import { SupplierNameLink } from "./SupplierBillsFilter";
import { TakenOutOfStockMark } from "./TakenOutOfStock";

/**
 * The bill table's columns, in order (W-2855). Every header is here: a new column goes in this list, so the business
 * can hide it. Bill # and Supplier tell one row from the next and always show.
 */
export const BILL_COLUMNS: readonly ListKitColumn[] = [
  { id: "billNumber", label: "Bill #", hideable: false },
  { id: "supplier", label: "Supplier", hideable: false },
  { id: "supplierInvoiceNumber", label: "Supplier's invoice no.", hideable: true },
  { id: "poNumber", label: "PO #", hideable: true },
  { id: "billDate", label: "Bill date", hideable: true },
  { id: "dueDate", label: "Due date", hideable: true },
  { id: "total", label: "Total", hideable: true },
  { id: "paid", label: "Paid", hideable: true },
  { id: "balance", label: "Balance", hideable: true },
  { id: "status", label: "Status", hideable: true },
];

export interface BillsListProps {
  /** Whether the business shows a column (display only). */
  show: (id: string) => boolean;
  bills: VendorBill[];
  sortedBills: VendorBill[];
  isLoading: boolean;
  isError: boolean;
  today: string | undefined;
  selectedBills: Map<string, number>;
  allOnPageSelected: boolean;
  toggleSelect: (bill: VendorBill) => void;
  toggleSelectAll: () => void;
  sortCol: string;
  sortDir: "asc" | "desc";
  toggleSort: (col: string) => void;
  hasFilters: boolean;
  onClearFilters: () => void;
  onNewBill: () => void;
}

/** The supplier bills list: phone cards below md, the table from md up (W-2855: moved out of page.tsx). */
export function BillsList({
  show,
  bills,
  sortedBills,
  isLoading,
  isError,
  today,
  selectedBills,
  allOnPageSelected,
  toggleSelect,
  toggleSelectAll,
  sortCol,
  sortDir,
  toggleSort,
  hasFilters,
  onClearFilters,
  onNewBill,
}: BillsListProps) {
  const router = useRouter();
  // The tick box, Bill #, Supplier and the actions, plus the columns the business shows.
  const span = 4 + BILL_COLUMNS.filter((c) => c.hideable && show(c.id)).length;
  const SortIcon = ({ col }: { col: string }) => {
    if (sortCol !== col)
      return <ChevronsUpDown className="h-3 w-3 ml-0.5 text-current/40 inline" />;
    return sortDir === "asc" ? (
      <ChevronUp className="h-3 w-3 ml-0.5 inline" />
    ) : (
      <ChevronDown className="h-3 w-3 ml-0.5 inline" />
    );
  };

  return (
    <>
      {/* Phone cards below md; the table takes over from md up. Loading, error and empty keep the
        table's own state rows at every width. Same balance rule and selection as the table. */}
      {!isLoading && !isError && bills.length > 0 && (
        <>
          {/* While bills are selected the fixed bar covers the bottom of the screen: pad the list. */}
          <RecordCardList>
            {sortedBills.map((bill: VendorBill) => {
              const overdue = isOverdue(bill, today);
              const balance = billBalance(bill);
              return (
                <RecordCard
                  key={bill.id}
                  href={`/vendor-bills/${bill.id}`}
                  title={bill.billNumber}
                  amountLabel={show("balance") ? "Balance" : undefined}
                  amount={show("balance") ? fmt(balance) : null}
                  amountTone={balance > 0 ? "danger" : "default"}
                  subtitle={bill.supplier?.name ?? "—"}
                  badges={
                    <>
                      {show("status") && <Badge status={shownBillStatus(bill)} />}
                      {bill.takenOutOfStock && <TakenOutOfStockMark />}
                      {bill.status === "DRAFT" &&
                        ((bill.items ?? []).length === 0 ||
                          (bill.items ?? []).some((i) => !i.productId)) && (
                          <span className="inline-flex items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                            needs items
                          </span>
                        )}
                    </>
                  }
                  meta={
                    <span className="flex flex-wrap gap-x-2 gap-y-0.5">
                      {show("supplierInvoiceNumber") && bill.supplierInvoiceNumber && (
                        <span>
                          Supplier&apos;s invoice no.{" "}
                          <span className="break-all font-mono">{bill.supplierInvoiceNumber}</span>
                        </span>
                      )}
                      {show("billDate") && (
                        <span>{fmtCalendarDate(bill.billDate ?? bill.createdAt)}</span>
                      )}
                      {/* A late bill says so even with Due date hidden. */}
                      {(show("dueDate") || overdue) && (
                        <span className={cn(overdue && "font-medium text-red-600")}>
                          {show("dueDate") && <>Due {fmtCalendarDate(bill.dueDate)} </>}
                          {overdue && (
                            <span className="text-xs font-semibold text-red-500">Overdue</span>
                          )}
                        </span>
                      )}
                      {show("total") && <span>Total {fmt(Number(bill.totalOwed ?? 0))}</span>}
                      {show("paid") && <span>Paid {fmt(Number(bill.totalPaid ?? 0))}</span>}
                      {show("poNumber") && bill.purchaseOrder?.poNumber && (
                        <span>PO {bill.purchaseOrder.poNumber}</span>
                      )}
                    </span>
                  }
                  selected={selectedBills.has(bill.id)}
                  onSelectedChange={() => toggleSelect(bill)}
                />
              );
            })}
          </RecordCardList>
        </>
      )}

      {/* Table */}
      <div
        className={cn(
          "overflow-hidden rounded-lg border border-surface-border",
          !isLoading && !isError && bills.length > 0 && "hidden md:block",
        )}
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-surface-border bg-surface-raised">
              <tr>
                <th className="w-10 px-4 py-3">
                  <input
                    type="checkbox"
                    checked={allOnPageSelected}
                    onChange={toggleSelectAll}
                    className="h-4 w-4 rounded border-surface-border text-brand-500 accent-brand-500"
                  />
                </th>
                <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">Bill #</th>
                <th
                  className="px-4 py-3 text-left text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                  onClick={() => toggleSort("supplier")}
                >
                  Supplier <SortIcon col="supplier" />
                </th>
                {show("supplierInvoiceNumber") && (
                  <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">
                    Supplier&apos;s invoice no.
                  </th>
                )}
                {show("poNumber") && (
                  <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">PO #</th>
                )}
                {show("billDate") && (
                  <th
                    className="px-4 py-3 text-left text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                    onClick={() => toggleSort("billDate")}
                  >
                    Bill date <SortIcon col="billDate" />
                  </th>
                )}
                {show("dueDate") && (
                  <th
                    className="px-4 py-3 text-left text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                    onClick={() => toggleSort("dueDate")}
                  >
                    Due date <SortIcon col="dueDate" />
                  </th>
                )}
                {show("total") && (
                  <th
                    className="px-4 py-3 text-right text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                    onClick={() => toggleSort("total")}
                  >
                    Total <SortIcon col="total" />
                  </th>
                )}
                {show("paid") && (
                  <th className="px-4 py-3 text-right text-xs font-medium text-navy/70">Paid</th>
                )}
                {show("balance") && (
                  <th className="px-4 py-3 text-right text-xs font-medium text-navy/70">Balance</th>
                )}
                {show("status") && (
                  <th
                    className="px-4 py-3 text-left text-xs font-medium text-navy/70 cursor-pointer select-none hover:text-navy"
                    onClick={() => toggleSort("status")}
                  >
                    Status <SortIcon col="status" />
                  </th>
                )}
                <th className="w-10 px-3 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border bg-white">
              {isLoading ? (
                <tr>
                  <td colSpan={span} className="px-4 py-12 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-navy/70" />
                  </td>
                </tr>
              ) : isError ? (
                <tr>
                  <td colSpan={span} className="px-4 py-12 text-center text-sm text-danger">
                    Failed to load. Please try again.
                  </td>
                </tr>
              ) : bills.length === 0 ? (
                <tr>
                  <td colSpan={span} className="p-0">
                    {hasFilters ? (
                      <EmptyState
                        variant="data"
                        title="No matching bills"
                        description="No bills match your current search and filters."
                        action={
                          <Button variant="secondary" size="sm" onClick={onClearFilters}>
                            Clear filters
                          </Button>
                        }
                      />
                    ) : (
                      <EmptyState
                        variant="data"
                        title="No supplier bills yet"
                        description="Record a supplier bill to track inventory spend."
                        action={
                          <Button size="sm" onClick={onNewBill}>
                            New bill
                          </Button>
                        }
                      />
                    )}
                  </td>
                </tr>
              ) : (
                sortedBills.map((bill: VendorBill) => {
                  const overdue = isOverdue(bill, today);
                  return (
                    <tr
                      key={bill.id}
                      onClick={() => router.push(`/vendor-bills/${bill.id}`)}
                      className={cn(
                        "cursor-pointer transition-colors hover:bg-surface-raised",
                        overdue && "border-l-4 !border-l-red-400",
                        selectedBills.has(bill.id) && "bg-brand-50",
                      )}
                    >
                      <td className="w-10 px-4 py-3" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={selectedBills.has(bill.id)}
                          onChange={() => toggleSelect(bill)}
                          className="h-4 w-4 rounded border-surface-border text-brand-500 accent-brand-500"
                        />
                      </td>
                      <td className="px-4 py-3 font-mono text-xs font-semibold text-navy">
                        {bill.billNumber}
                        {bill.takenOutOfStock && (
                          <span className="ml-2 font-sans">
                            <TakenOutOfStockMark />
                          </span>
                        )}
                        {/* With Due date hidden the late mark moves here. */}
                        {!show("dueDate") && overdue && (
                          <span className="ml-1.5 font-sans text-xs font-semibold text-red-500">
                            Overdue
                          </span>
                        )}
                        {bill.status === "DRAFT" &&
                          ((bill.items ?? []).length === 0 ||
                            (bill.items ?? []).some((i) => !i.productId)) && (
                            <span
                              title="No items or unmapped lines — receiving won't update inventory costs"
                              className="ml-2 inline-flex items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800"
                            >
                              needs items
                            </span>
                          )}
                      </td>
                      <td className="px-4 py-3 font-medium text-navy">
                        <SupplierNameLink supplier={bill.supplier} />
                      </td>
                      {show("supplierInvoiceNumber") && (
                        <td className="px-4 py-3 text-navy font-mono text-xs">
                          {bill.supplierInvoiceNumber || (
                            <>
                              <span aria-hidden="true">—</span>
                              <span className="sr-only">not recorded</span>
                            </>
                          )}
                        </td>
                      )}
                      {show("poNumber") && (
                        <td className="px-4 py-3 text-navy font-mono text-xs">
                          {bill.purchaseOrder?.poNumber ?? "—"}
                        </td>
                      )}
                      {show("billDate") && (
                        <td className="px-4 py-3 text-navy">
                          {fmtCalendarDate(bill.billDate ?? bill.createdAt)}
                        </td>
                      )}
                      {show("dueDate") && (
                        <td
                          className={cn(
                            "px-4 py-3",
                            overdue ? "text-red-600 font-medium" : "text-navy",
                          )}
                        >
                          {fmtCalendarDate(bill.dueDate)}
                          {overdue && (
                            <span className="ml-1.5 text-xs font-semibold text-red-500">
                              Overdue
                            </span>
                          )}
                        </td>
                      )}
                      {show("total") && (
                        <td className="px-4 py-3 text-right font-medium text-navy">
                          {fmt(Number(bill.totalOwed ?? 0))}
                        </td>
                      )}
                      {show("paid") && (
                        <td className="px-4 py-3 text-right text-navy">
                          {fmt(Number(bill.totalPaid ?? 0))}
                        </td>
                      )}
                      {show("balance") && (
                        <td className="px-4 py-3 text-right">
                          {(() => {
                            const bal = Math.max(
                              0,
                              Number(bill.totalOwed ?? 0) - Number(bill.totalPaid ?? 0),
                            );
                            return (
                              <span
                                className={cn("font-medium", bal > 0 ? "text-danger" : "text-navy")}
                              >
                                {fmt(bal)}
                              </span>
                            );
                          })()}
                        </td>
                      )}
                      {show("status") && (
                        <td className="px-4 py-3">
                          <Badge status={shownBillStatus(bill)} />
                        </td>
                      )}
                      <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                        <button
                          title="View bill"
                          onClick={() => router.push(`/vendor-bills/${bill.id}`)}
                          className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
                        >
                          <Eye className="h-4 w-4" />
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
