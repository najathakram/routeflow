import {
  fromCents,
  statementEventDay,
  toCents,
  type StatementLedgerEvent,
} from "@routeflow/pricing";
import {
  calendarDateFromIso,
  collectedDayOf,
  settleDayOf,
  tenantTodayDay,
} from "../common/calendar-date";
import {
  ADVANCE_METHOD,
  CONFIRMED_STATUS,
  CREDIT_NOTE_METHOD,
  collectedDateOf,
} from "../invoices/payment-predicates";

/**
 * W-1989 (W-1475 PR-A2): the dated events of an ACTIVITY statement, from ONE source: every invoice of the statement
 * basis (the reader's basis at the period's end: not VOID, a DRAFT only on a delivered order, WRITTEN_OFF only while its
 * write-off is after the period) with the payments on it. Pure: no clock, no database. Every amount is in cents here and
 * only the final figures leave as money.
 *
 * The rules are the reader's historical body (`receivablesAtSql`) restated as events, so `statementLedger` foots to the
 * reader's closing balance, and a gap is a coded 500, never a plug:
 * - an invoice is a charge on its issue day, at today's total (A4);
 * - a confirmed payment is a payment (or, on a credit-note or advance method, a credit applied) on its collection day,
 *   never before the invoice's issue day (B7 `statementEventDay`); its part above the invoice's balance then is an
 *   "Overpaid" line (B2), so a clamped invoice reconciles;
 * - a VOID payment counted until `voidedAt ?? bouncedAt` (none of the two: it never counted) and then comes back as a
 *   "Returned payment", the part that was only excess comes off the excess, not the balance;
 * - a WRITTEN_OFF invoice is "Written off" for its balance on the write-off day; with no write-off date it is out at
 *   every date (A3); nothing after the write-off day touches it;
 * - when the period ends today (`current`) a payment collected after today still counts, as the reader's today body
 *   counts every confirmed payment: it lands on the last day.
 */

export interface ActivityPaymentInput {
  amount: number;
  status: string;
  method: string;
  reference: string | null;
  paidAt: Date | null;
  settledAt: Date | null;
  voidedAt: Date | null;
  bouncedAt: Date | null;
}

export interface ActivityInvoiceInput {
  id: string;
  invoiceNumber: string;
  status: string;
  /** today's total (A4) */
  total: number;
  issueDate: Date;
  dueDate: Date | null;
  writtenOffAt: Date | null;
  /** W-2099: with the last confirmed payment's day, the day a PAID invoice settled (`settleDayOf`) */
  paidAt?: Date | null;
  payments: readonly ActivityPaymentInput[];
}

export interface ActivityEvent extends StatementLedgerEvent {
  invoiceId: string;
  invoiceNumber: string;
  /** a payment or credit line: how it was taken */
  method?: string;
  reference?: string | null;
}

/** An invoice's standing at the period's end. `out` = written off in the period: not on the balance at all. */
export interface ActivityInvoiceEnd {
  invoiceId: string;
  balance: number;
  /** confirmed money net of returns at the period's end */
  paid: number;
  out: boolean;
}

type Step =
  | { day: string; rank: 0 }
  | { day: string; rank: 1; cents: number; credit: boolean; p: ActivityPaymentInput }
  | { day: string; rank: 2; cents: number; p: ActivityPaymentInput }
  | { day: string; rank: 3 | 4 };

const WRITTEN_OFF = "WRITTEN_OFF";

export function activityEvents(
  invoices: readonly ActivityInvoiceInput[],
  opts: { zone: string | null; toDay: string; current: boolean },
): { events: ActivityEvent[]; ends: ActivityInvoiceEnd[] } {
  const { zone, toDay, current } = opts;
  const events: ActivityEvent[] = [];
  const ends: ActivityInvoiceEnd[] = [];

  for (const inv of invoices) {
    if (inv.status === WRITTEN_OFF && !inv.writtenOffAt) continue; // A3: out at every date
    if (inv.total < 0) continue; // a credit-only document: the reader owes nothing on it (clamped at 0); W-1769
    let issueDay = calendarDateFromIso(inv.issueDate);
    if (issueDay > toDay) {
      // Dated after today on a period that ends today: the reader's today body owes it (no issue cut), so it lands on the last day.
      if (!current) continue;
      issueDay = toDay;
    }
    const base = { invoiceId: inv.id, invoiceNumber: inv.invoiceNumber };
    const settle =
      inv.status === "PAID"
        ? settleDayOf(
            inv.paidAt,
            inv.payments
              .filter((p) => p.status === CONFIRMED_STATUS)
              .map((p) => collectedDateOf(p) as Date | null),
            zone,
          )
        : null;
    if (inv.status === "PAID" && !settle) continue; // no paidAt and no payment: out at every date (A3)

    const steps: Step[] = [{ day: issueDay, rank: 0 }];
    for (const p of inv.payments) {
      const taken = collectedDateOf(p);
      if (!taken) continue;
      const confirmed = p.status === CONFIRMED_STATUS;
      const voidAt = p.voidedAt ?? p.bouncedAt;
      if (!confirmed && !(p.status === "VOID" && voidAt)) continue; // PENDING, DRAFT, an undated void: never counted
      let day = statementEventDay(collectedDayOf(taken as Date, zone), issueDay);
      if (day > toDay) {
        if (!current) continue;
        day = toDay;
      }
      const cents = toCents(p.amount);
      steps.push({
        day,
        rank: 1,
        cents,
        credit: p.method === CREDIT_NOTE_METHOD || p.method === ADVANCE_METHOD,
        p,
      });
      if (!confirmed) {
        const back = statementEventDay(tenantTodayDay(zone, voidAt as Date), day);
        if (back <= toDay) steps.push({ day: back, rank: 2, cents, p });
      }
    }
    let wDay: string | null = null;
    if (inv.status === WRITTEN_OFF) {
      wDay = statementEventDay(tenantTodayDay(zone, inv.writtenOffAt as Date), issueDay);
      if (wDay <= toDay) steps.push({ day: wDay, rank: 3 });
    }
    if (settle) {
      const day = statementEventDay(settle, issueDay);
      if (day <= toDay) steps.push({ day, rank: 4 });
      else if (current) steps.push({ day: toDay, rank: 4 }); // today's body reads a PAID invoice as settled, post-dated or not
    }
    // stable on a tie: the invoice, its payments, the returns, then the write-off
    steps.sort((a, b) => (a.day === b.day ? a.rank - b.rank : a.day < b.day ? -1 : 1));

    let balance = 0; // cents owed on the invoice
    let excess = 0; // cents paid above the invoice that no return has taken back
    let net = 0; // confirmed cents net of returns
    let out = false;
    for (const s of steps) {
      if (out) break;
      if (s.rank === 0) {
        balance = toCents(inv.total);
        events.push({ ...base, kind: "invoice", amount: fromCents(balance), day: s.day });
      } else if (s.rank === 1) {
        const applied = Math.min(s.cents, balance);
        const over = s.cents - applied;
        balance -= applied;
        excess += over;
        net += s.cents;
        events.push({
          ...base,
          kind: s.credit ? "credit" : "payment",
          amount: fromCents(s.cents),
          day: s.day,
          method: s.p.method,
          reference: s.p.reference,
        });
        if (over > 0)
          events.push({ ...base, kind: "overpaid", amount: fromCents(over), day: s.day });
      } else if (s.rank === 2) {
        const fromExcess = Math.min(s.cents, excess);
        excess -= fromExcess;
        const restored = s.cents - fromExcess;
        balance += restored;
        net -= s.cents;
        if (restored > 0)
          events.push({
            ...base,
            kind: "returned_payment",
            amount: fromCents(restored),
            day: s.day,
            method: s.p.method,
            reference: s.p.reference,
          });
      } else if (s.rank === 4) {
        // PAID says settled: whatever its payments fall short of closes on the settle day, after that day's payments
        if (balance > 0)
          events.push({ ...base, kind: "marked_paid", amount: fromCents(balance), day: s.day });
        balance = 0;
      } else {
        if (balance > 0)
          events.push({ ...base, kind: "written_off", amount: fromCents(balance), day: s.day });
        balance = 0;
        out = true;
      }
    }
    ends.push({ invoiceId: inv.id, balance: fromCents(balance), paid: fromCents(net), out });
  }
  return { events, ends };
}
