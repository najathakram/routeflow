import { addDays } from "@routeflow/pricing";
import { calendarDateFromIso } from "@/lib/calendar-date";
import { daysPastDue } from "@/lib/days-past-due";
import type { VendorBill } from "@/lib/api/vendor-bills";

// Moved unchanged out of page.tsx (size ratchet, W-2214 B).

// Both judge the due day on the business's day (`today`); unknown yet (zone loading) claims nothing.
export function isOverdue(bill: VendorBill, today: string | undefined) {
  return (
    !!today &&
    bill.status !== "PAID" &&
    bill.status !== "VOID" &&
    daysPastDue(today, bill.dueDate) > 0
  );
}

/** Remaining balance on a bill — arithmetic, never status (PARTIAL is overloaded). */
export function billBalance(bill: VendorBill) {
  return Math.max(0, Number(bill.totalOwed ?? 0) - Number(bill.totalPaid ?? 0));
}

export function dueThisWeek(bill: VendorBill, today: string | undefined) {
  if (!today || bill.status === "PAID" || bill.status === "VOID") return false;
  const due = calendarDateFromIso(bill.dueDate);
  return !!due && due >= today && due <= addDays(today, 7);
}
