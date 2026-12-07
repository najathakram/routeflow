import { draftTermsOverrides } from "./invoice-first-terms";

/**
 * IF-1S.7 7b fix 3, values only: what an invoice built at FINALIZE takes from the draft's own invoice, and the day its
 * "Net N" term is counted from (the issue day finalize passes in: orderInvoiceIssueDate, the order date of a backdated
 * draft, else the tenant's today).
 */
const issueDay = new Date("2026-12-06T00:00:00Z");

describe("draftTermsOverrides", () => {
  it("nothing stored: no overrides (the tenant default applies)", () => {
    expect(draftTermsOverrides([], issueDay)).toBeUndefined();
  });

  it("takes the OLDEST invoice's label and T&C; a Net 15 label is due on the issue day + 15", () => {
    expect(
      draftTermsOverrides(
        [
          { paymentTermsLabel: "Net 60", terms: "Later", createdAt: new Date(5) },
          { paymentTermsLabel: "Net 15", terms: " Draft T&C ", createdAt: new Date(1) },
        ],
        issueDay,
      ),
    ).toEqual({ terms: "Draft T&C", paymentTermsLabel: "Net 15", dueDate: "2026-12-21" });
  });

  it("equal createdAt: the lower id is the OLDEST, whatever order the rows came in", () => {
    const createdAt = new Date(5);
    const rows = [
      { id: "b", paymentTermsLabel: "Net 60", createdAt },
      { id: "a", paymentTermsLabel: "Net 15", createdAt },
    ];
    const want = { paymentTermsLabel: "Net 15", dueDate: "2026-12-21" };
    expect(draftTermsOverrides(rows, issueDay)).toEqual(want);
    expect(draftTermsOverrides([...rows].reverse(), issueDay)).toEqual(want);
  });

  it("a due date typed with no label is kept as typed (no term drove it)", () => {
    expect(draftTermsOverrides([{ dueDate: new Date("2026-12-30T00:00:00Z") }], issueDay)).toEqual({
      dueDate: "2026-12-30",
    });
  });

  it("Due on Receipt is due on the issue day", () => {
    expect(draftTermsOverrides([{ paymentTermsLabel: "Due on Receipt" }], issueDay)).toEqual({
      paymentTermsLabel: "Due on Receipt",
      dueDate: "2026-12-06",
    });
  });
});
