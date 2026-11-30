/**
 * W-1467: the staff statement's "due soon" figure. Open, issued invoices that still owe, are not overdue and
 * fall due from the tenant's today through today + 7, on the tenant's own calendar.
 */
import { DUE_SOON_WINDOW_DAYS, statementDueSoon } from "./statement-due-soon";

const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
const inv = (
  status: string,
  due: string | null,
  total: number,
  paid = 0,
): Parameters<typeof statementDueSoon>[0][number] => ({
  status,
  total,
  dueDate: due ? day(due) : null,
  payments: paid ? [{ amount: paid, status: "PAID" }] : [],
});

describe("statementDueSoon (W-1467)", () => {
  it("T1: counts the open, owing, not-overdue invoices due today through today + 7", () => {
    const now = new Date("2026-03-10T15:00:00Z");
    const res = statementDueSoon(
      [
        inv("SENT", "2026-03-10", 100), // A in
        inv("SENT", "2026-03-17", 50.25), // B in
        inv("SENT", "2026-03-18", 70), // C out: past the window
        inv("SENT", "2026-03-09", 80), // D out: overdue
        inv("PAID", "2026-03-12", 90), // E out: settled
        inv("SENT", "2026-03-12", 60, 60), // F out: fully paid
        inv("SENT", null, 40), // G out: no due date
        inv("DRAFT", "2026-03-11", 30), // H out: not issued
      ],
      "America/Chicago",
      now,
    );
    expect(res).toEqual({ count: 2, balance: 150.25, nextDueDate: "2026-03-10", windowDays: 7 });
  });

  it("T2: no invoices reads count 0, balance 0, no next date", () => {
    expect(statementDueSoon([], "America/Chicago", new Date("2026-03-10T15:00:00Z"))).toEqual({
      count: 0,
      balance: 0,
      nextDueDate: null,
      windowDays: DUE_SOON_WINDOW_DAYS,
    });
    expect(DUE_SOON_WINDOW_DAYS).toBe(7);
  });

  it("T3: the window follows the tenant's calendar day, not UTC's", () => {
    const now = new Date("2026-03-11T03:00:00Z"); // Chicago still 03-10, UTC already 03-11
    const chicago = statementDueSoon(
      [inv("SENT", "2026-03-17", 10), inv("SENT", "2026-03-18", 20)],
      "America/Chicago",
      now,
    );
    expect(chicago).toMatchObject({ count: 1, balance: 10, nextDueDate: "2026-03-17" });

    const utc = statementDueSoon(
      [inv("SENT", "2026-03-18", 20), inv("SENT", "2026-03-10", 5)],
      null,
      now,
    );
    expect(utc).toMatchObject({ count: 1, balance: 20, nextDueDate: "2026-03-18" });
  });
});
