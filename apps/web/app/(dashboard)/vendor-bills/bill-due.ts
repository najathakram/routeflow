import { addDays } from "@routeflow/pricing";
import { calendarDateFromIso } from "@/lib/calendar-date";
import { daysPastDue } from "@/lib/days-past-due";
import type { VendorBill, VendorBillStatus } from "@/lib/api/vendor-bills";

// Moved unchanged out of page.tsx (size ratchet, W-2214 B).

// Both judge the due day on the business's day (`today`); unknown yet (zone loading) claims nothing.
export function isOverdue(bill: VendorBill, today: string | undefined) {
  return !!today && !closed(bill) && daysPastDue(today, bill.dueDate) > 0;
}

/** Remaining balance on a bill — arithmetic, never status (PARTIAL is overloaded). */
export function billBalance(bill: VendorBill) {
  return Math.max(0, Number(bill.totalOwed ?? 0) - Number(bill.totalPaid ?? 0));
}

/** Supplier credit pays a bill without moving its stored status (W-3323); `findAll` filters by the same rule. */
export function shownBillStatus(bill: VendorBill): VendorBillStatus {
  const received = bill.status === "RECEIVED" || bill.status === "PARTIAL";
  return received && Number(bill.totalPaid) > 0 && !billBalance(bill) ? "PAID" : bill.status;
}
/** Nothing left to pay is never due, also on a draft or a bill of 0.00. */
const closed = (bill: VendorBill) => ["PAID", "VOID"].includes(bill.status) || !billBalance(bill);

export function dueThisWeek(bill: VendorBill, today: string | undefined) {
  if (!today || closed(bill)) return false;
  const due = calendarDateFromIso(bill.dueDate);
  return !!due && due >= today && due <= addDays(today, 7);
}
