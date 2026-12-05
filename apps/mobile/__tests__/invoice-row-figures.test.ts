/**
 * Row 02 follow-up (LT-4): the mobile invoice list shows what the web history shows. Paid is the server's cash
 * `paidAmount`; credit (credit notes plus advances) is shown beside it, never folded in; days overdue only when the
 * server says the invoice is overdue, counted on the business's own calendar day. Mirrors apps/web/lib
 * (`invoiceRowFigures`, `daysPastDue`, `calendarDayInZone`).
 */
import { calendarDayInZone, daysPastDue, invoiceRowFigures } from "../lib/invoice-row-figures";

describe("calendarDayInZone", () => {
  it("is the business's own today, not the phone's [UTC would say 11-30]", () => {
    const now = new Date("2026-11-30T05:00:00Z");
    expect(calendarDayInZone("America/Chicago", now)).toBe("2026-11-29");
    expect(calendarDayInZone("UTC", now)).toBe("2026-11-30");
  });
  it("an unknown zone falls back to UTC, never throws", () => {
    expect(calendarDayInZone("Not/AZone", new Date("2026-11-30T05:00:00Z"))).toBe("2026-11-30");
  });
});

describe("daysPastDue", () => {
  it("counts whole calendar days after the due date", () => {
    expect(daysPastDue("2026-11-29", "2026-11-10T00:00:00.000Z")).toBe(19);
  });
  it("is 0 when due today, not yet due, or with no due date", () => {
    expect(daysPastDue("2026-11-29", "2026-11-29T00:00:00.000Z")).toBe(0);
    expect(daysPastDue("2026-11-29", "2026-12-05T00:00:00.000Z")).toBe(0);
    expect(daysPastDue("2026-11-29", null)).toBe(0);
    expect(daysPastDue("not-a-day", "2026-11-10T00:00:00.000Z")).toBe(0);
  });
});

describe("invoiceRowFigures", () => {
  const inv = {
    paidAmount: 20,
    creditApplied: 5.1,
    advanceApplied: 0.2,
    isOverdue: true,
    dueDate: "2026-11-10T00:00:00.000Z",
  };
  it("cash paid, credit-note and advance money each apart (R-455), days overdue on the tenant day [folded: 25.30 paid or 5.30 credit]", () => {
    expect(invoiceRowFigures(inv, "2026-11-29")).toEqual({
      paid: 20,
      credit: 5.1,
      advance: 0.2,
      daysOverdue: 19,
    });
  });
  it("no days overdue unless the server says overdue, or before the tenant day is known", () => {
    expect(invoiceRowFigures({ ...inv, isOverdue: false }, "2026-11-29").daysOverdue).toBeNull();
    expect(invoiceRowFigures(inv, undefined).daysOverdue).toBeNull();
  });
  it("missing amounts read 0", () => {
    expect(invoiceRowFigures({ dueDate: null }, "2026-11-29")).toEqual({
      paid: 0,
      credit: 0,
      advance: 0,
      daysOverdue: null,
    });
  });
});
