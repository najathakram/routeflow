import * as React from "react";
import { Check } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { fmtCalendarDate } from "@/lib/formatting";
import { addDaysIso } from "@/lib/invoice-terms";
import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";

/** New invoice's "Going out today?" block (moved out of page.tsx, W-2585). */
export function DeliveryQuestion({
  invoiceFirst,
  saleToday,
  deliveredNow,
  setDeliveredNow,
  deliveredOn,
  setDeliveredOn,
  pickedRef,
}: {
  /** An invoice-first business reads about its invoice, never an order. */
  invoiceFirst: boolean;
  saleToday: string | undefined;
  deliveredNow: boolean;
  setDeliveredNow: (now: boolean) => void;
  deliveredOn: string;
  setDeliveredOn: React.Dispatch<React.SetStateAction<string>>;
  pickedRef: React.MutableRefObject<boolean>;
}) {
  // W-3531: with a ready-made access "delivered" is today; any later day is his, an earlier one the admin's.
  const { limited } = useStaffAccess();
  const notHis = limited && !deliveredNow && !!saleToday && deliveredOn <= saleToday;
  const day = deliveredOn ? fmtCalendarDate(deliveredOn) : "";
  const outcome =
    !deliveredOn || !saleToday || notHis
      ? ""
      : deliveredOn > saleToday
        ? invoiceFirst
          ? `Scheduled: a draft invoice is saved, for delivery on ${day}.`
          : `Scheduled — the order is created and delivers on ${day}.`
        : deliveredOn === saleToday
          ? invoiceFirst
            ? "Delivered today: the invoice is issued now."
            : "Delivered today — the order is marked delivered and the invoice is issued now."
          : invoiceFirst
            ? `Delivered on ${day}: the invoice is issued now.`
            : `Delivered — the order is marked delivered on ${day} and the invoice is issued now.`;
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-surface-border bg-white p-4 sm:flex-row sm:items-center sm:justify-between">
      <div>
        <p className="text-sm font-semibold text-navy">Going out today?</p>
        <p className="text-sm text-navy/70">{outcome}</p>
      </div>
      <div className="flex shrink-0 flex-wrap items-end gap-2 max-md:grid max-md:w-full max-md:grid-cols-2">
        <button
          type="button"
          onClick={() => {
            setDeliveredNow(true);
            if (saleToday) {
              pickedRef.current = true;
              setDeliveredOn(saleToday);
            }
          }}
          className={cn(
            "flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm font-medium transition-colors",
            deliveredNow
              ? "border-brand-500 bg-brand-50 text-brand-700"
              : "border-surface-border bg-white text-navy/70 hover:text-navy",
          )}
        >
          {deliveredNow && <Check className="h-4 w-4" />} Yes, delivered today
        </button>
        <button
          type="button"
          onClick={() => {
            setDeliveredNow(false);
            // Deliver-later defaults to tomorrow, but only if the field isn't
            // already scheduled in the future — don't clobber a chosen date.
            if (saleToday) {
              setDeliveredOn((prev) => (prev > saleToday ? prev : addDaysIso(saleToday, 1)));
              pickedRef.current = true;
            }
          }}
          className={cn(
            "flex items-center gap-1.5 rounded-lg border px-3 py-2 text-sm font-medium transition-colors",
            !deliveredNow
              ? "border-brand-500 bg-brand-50 text-brand-700"
              : "border-surface-border bg-white text-navy/70 hover:text-navy",
          )}
        >
          {!deliveredNow && <Check className="h-4 w-4" />} No, deliver later
        </button>
        <div className="max-md:col-span-2">
          <label className="mb-1 block text-[11px] font-medium text-navy/60">Delivery date</label>
          <input
            type="date"
            value={deliveredOn}
            min={limited ? saleToday : undefined}
            disabled={limited && deliveredNow}
            onChange={(e) => {
              const value = e.target.value;
              if (!value) return;
              // The date drives the semantics: a future pick auto-switches to
              // deliver-later, and stepping it back to today/the past switches
              // back to delivered (possibly backdated) — the two buttons above
              // just reflect this, they don't independently gate it.
              pickedRef.current = true;
              setDeliveredOn(value);
              // His field is fixed once it says today, so that waits until he has finished typing.
              if (saleToday && !limited) setDeliveredNow(value <= saleToday);
            }}
            onBlur={() => {
              if (!notHis) return;
              setDeliveredOn(saleToday);
              setDeliveredNow(true);
            }}
            className="h-9 w-32 rounded-lg border border-surface-border bg-white px-2 text-sm text-navy disabled:bg-surface-raised focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          {limited && (deliveredNow || notHis) && (
            <p className="mt-1 text-xs text-navy/70">{STAFF_ACCESS_COPY.fixedDay}</p>
          )}
        </div>
      </div>
    </div>
  );
}
