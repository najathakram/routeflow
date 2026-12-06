import * as api from "./invoice-two-fact-status";

/**
 * L-261: the API never value-imports @routeflow/types, so the two-fact invoice status the PDF badge reads is an API
 * literal. A spec may import the shared copy; this pins the two to identical output over every status x payment x time
 * case, and the words, tones and open set by value.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const shared: typeof api & { INVOICE_STATUS_BUYER_LABEL?: unknown } = require("@routeflow/types");

const STATUSES = [...shared.INVOICE_STATUS_VALUES, "SOMETHING_NEW"];
const PAYMENTS = { paid: 0, part: 40, unpaid: 100 };
const TOTAL = 100;
const TIMES = {
  "not due": { dueDate: "2026-12-20", isOverdue: false },
  "due today": { dueDate: "2026-12-06", isOverdue: false },
  overdue: { dueDate: "2026-12-01", isOverdue: true },
  "no due date": { dueDate: null, isOverdue: false },
  "zone unknown": { dueDate: "2026-12-01T00:00:00.000Z", isOverdue: true, tenantDay: null },
};

describe("invoice-two-fact-status: the API literal is pinned to packages/types", () => {
  it("the status list, open set, words and tones are equal", () => {
    expect([...api.INVOICE_STATUS_VALUES]).toEqual([...shared.INVOICE_STATUS_VALUES]);
    expect([...api.OPEN_INVOICE_STATUS_VALUES]).toEqual([...shared.OPEN_INVOICE_STATUS_VALUES]);
    expect(api.INVOICE_STATUS_LABEL).toEqual(shared.INVOICE_STATUS_LABEL);
    expect(api.INVOICE_STATUS_TONE).toEqual(shared.INVOICE_STATUS_TONE);
  });

  it("invoiceStatusTone answers identically, an unknown status included", () => {
    for (const s of STATUSES) expect(api.invoiceStatusTone(s)).toBe(shared.invoiceStatusTone(s));
  });

  it.each(STATUSES)(
    "invoiceTwoFactView(%s) is identical over every payment x time case",
    (status) => {
      let cases = 0;
      for (const [pn, balanceDue] of Object.entries(PAYMENTS)) {
        for (const [tn, t] of Object.entries(TIMES)) {
          const input = { status, total: TOTAL, balanceDue, tenantDay: "2026-12-06", ...t };
          expect({ case: `${pn}/${tn}`, view: api.invoiceTwoFactView(input) }).toEqual({
            case: `${pn}/${tn}`,
            view: (shared as unknown as typeof api).invoiceTwoFactView(input),
          });
          cases++;
        }
      }
      expect(cases).toBe(15);
    },
  );

  it("string figures and a missing tenant day read the same too", () => {
    const input = {
      status: "PARTIAL",
      total: "100.00",
      balanceDue: "40.00",
      isOverdue: true,
      dueDate: "2026-12-01",
      tenantDay: undefined,
    };
    expect(api.invoiceTwoFactView(input)).toEqual(
      (shared as unknown as typeof api).invoiceTwoFactView(input),
    );
  });
});
