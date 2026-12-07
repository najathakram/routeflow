import { draftTermsOverrides, restampPatch } from "./invoice-first-terms";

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

  it("equal createdAt: the lower invoice NUMBER is the OLDEST (base before -R1), whatever the ids and the row order", () => {
    const createdAt = new Date(5);
    const rows = [
      { id: "a", invoiceNumber: "INV-9-R1", paymentTermsLabel: "Net 60", createdAt },
      { id: "b", invoiceNumber: "INV-9", paymentTermsLabel: "Net 15", createdAt },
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

/** W-1806 round 1: restampPatch, values only (calendar days). */
describe("restampPatch", () => {
  const row = (extra: Record<string, unknown> = {}) => ({
    status: "DRAFT",
    issueDate: new Date("2026-11-17T00:00:00Z"),
    dueDate: new Date("2026-11-25T00:00:00Z"), // typed, 8 days after the issue day
    paymentTermsLabel: null,
    updatedAt: new Date("2026-11-17T10:00:00Z"),
    ...extra,
  });
  const newIssue = new Date("2026-12-07T00:00:00Z");

  it("a typed due date keeps its gap from the issue day: issued 12-07 is not due 11-25", () => {
    expect(restampPatch(row(), newIssue)).toMatchObject({
      issueDate: "2026-12-07",
      dueDate: "2026-12-15",
    });
  });

  it("a typed due date before the old issue day is never earlier than the new issue day", () => {
    expect(
      restampPatch(row({ dueDate: new Date("2026-11-10T00:00:00Z") }), newIssue),
    ).toMatchObject({
      issueDate: "2026-12-07",
      dueDate: "2026-12-07",
    });
  });

  it("a typed deposit due date keeps its gap; one on the old issue day moves onto the new one", () => {
    expect(
      restampPatch(row({ depositDueDate: new Date("2026-11-20T00:00:00Z") }), newIssue),
    ).toMatchObject({ depositDueDate: "2026-12-10" });
    expect(
      restampPatch(row({ depositDueDate: new Date("2026-11-17T00:00:00Z") }), newIssue),
    ).toMatchObject({ depositDueDate: "2026-12-07" });
  });

  it("a label that does not parse falls back to Net 30 like the normal issue path, not the old due date", () => {
    expect(
      restampPatch(
        row({ paymentTermsLabel: "Net 30 days", dueDate: new Date("2026-12-17T00:00:00Z") }),
        newIssue,
      ),
    ).toMatchObject({ issueDate: "2026-12-07", dueDate: "2027-01-06" });
  });

  it("nothing to move: the issue day is the same and the gap is already right", () => {
    expect(
      restampPatch(
        row({ issueDate: newIssue, dueDate: new Date("2026-12-15T00:00:00Z") }),
        newIssue,
      ),
    ).toBeNull();
  });
});
