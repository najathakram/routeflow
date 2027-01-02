"use client";

import { useCostDisplay } from "@/components/cost/CostDisplay";
import { AlertCircle, ExternalLink } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import type { DuplicateVendorBillInfo } from "@/lib/api/vendor-bills";
import { SavedTryNotice } from "@/components/SavedTryNotice";
import type { SavedTry } from "@/lib/create-key";

/**
 * Shown when `POST /vendor-bills` or `PATCH /vendor-bills/:id` answers 409 DUPLICATE_VENDOR_BILL.
 * Two shapes, because the recovery differs: a DRAFT match is resumable (finish that bill), an
 * already-received match is not (a second one would double stock). Mirrors the banner in
 * ScanInvoiceModal so both entry points read the same. W-2214: shared by New bill and bill edit.
 */
export function DuplicateBillBanner({
  duplicate,
  disabled,
  onCreateAnyway,
  invoiceNumber,
  actionLabel = "Create anyway",
}: {
  duplicate: DuplicateVendorBillInfo;
  disabled?: boolean;
  onCreateAnyway: () => void;
  /** The number the operator typed, so the banner names it ("INV-1001 is already recorded as ..."). */
  invoiceNumber?: string;
  actionLabel?: string;
}) {
  const resumable = duplicate.resumable;
  const { shown } = useCostDisplay();
  const seenOn = duplicate.receivedDate ?? duplicate.billDate;
  const same = duplicate.matchedBy === "quantities" && "An invoice with the same quantities";
  const subject = same || invoiceNumber?.trim() || null;
  return (
    <div
      className={cn(
        "flex items-start gap-2 rounded-lg border p-2.5",
        resumable ? "border-amber-200 bg-amber-50" : "border-danger/30 bg-danger-bg",
      )}
      data-testid="duplicate-banner"
      role="alert"
    >
      <AlertCircle
        className={cn("mt-0.5 h-4 w-4 shrink-0", resumable ? "text-amber-600" : "text-danger")}
      />
      <div className="min-w-0 flex-1">
        <p className={cn("text-xs", resumable ? "text-amber-800" : "text-danger")}>
          {resumable ? (
            <>
              <span className="font-semibold">
                {subject
                  ? `${subject} is already on draft bill ${duplicate.billNumber}`
                  : `A draft bill for this invoice already exists — ${duplicate.billNumber}`}
                {shown && `, ${fmt(duplicate.totalOwed)}`}.
              </span>{" "}
              Finish that one instead of creating a second bill.
            </>
          ) : (
            <>
              <span className="font-semibold">
                {subject ? `${subject} is already recorded as ` : "Already recorded as "}
                {duplicate.billNumber}
                {seenOn ? ` on ${fmtCalendarDate(seenOn)}` : ""}.
              </span>{" "}
              Creating it again would double stock and the amount owed.
            </>
          )}
        </p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <a
            href={`/vendor-bills/${duplicate.billId}`}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 rounded-lg bg-brand-600 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-brand-700"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            View existing bill
          </a>
          <button
            type="button"
            onClick={onCreateAnyway}
            disabled={disabled}
            className="rounded-lg border border-surface-border bg-white px-2.5 py-1 text-xs font-medium text-navy transition-colors hover:border-brand-300 hover:text-brand-600 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {actionLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** New bill: the "first try was saved" notice (W-3004) and the duplicate banner; a saved bill hides the banner. */
export function BillCreateAnswer({
  saved,
  duplicate,
  ...rest
}: Omit<Parameters<typeof DuplicateBillBanner>[0], "duplicate"> & {
  saved: SavedTry | null;
  duplicate: DuplicateVendorBillInfo | null;
}) {
  return (
    <>
      {saved && (
        <SavedTryNotice
          saved={saved}
          disabled={rest.disabled}
          onCreateAnyway={rest.onCreateAnyway}
        />
      )}
      {duplicate && !saved?.link && <DuplicateBillBanner duplicate={duplicate} {...rest} />}
    </>
  );
}
