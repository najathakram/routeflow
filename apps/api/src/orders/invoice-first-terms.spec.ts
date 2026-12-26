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

  it("a due date typed with no label and no old issue day stays when it is on or after the issue day", () => {
    expect(draftTermsOverrides([{ dueDate: new Date("2026-12-30T00:00:00Z") }], issueDay)).toEqual({
      dueDate: "2026-12-30",
    });
  });

  // R-2543: the label is dropped (an invoice built at finalize must not carry a label no rule reads) but the date is kept.
  it.each(["Due on receipt", "Net 0", "NET 7"])(
    "an unreadable label %p with a stored due date keeps the typed gap (issued 12-01, due 12-09 = 8 days: due 12-14), and no label travels",
    (label) => {
      expect(
        draftTermsOverrides(
          [
            {
              paymentTermsLabel: label,
              issueDate: new Date("2026-12-01T00:00:00Z"),
              dueDate: new Date("2026-12-09T00:00:00Z"),
            },
          ],
          issueDay,
        ),
      ).toEqual({ dueDate: "2026-12-14" });
    },
  );

  it("an unreadable label and no stored due date is Net 30 from the issue day, and no label travels", () => {
    expect(draftTermsOverrides([{ paymentTermsLabel: "NET 7" }], issueDay)).toEqual({
      dueDate: "2027-01-05",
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

  // R-2543: a label termDays cannot read ("Due on receipt", "Net 0", "NET 7": case and zero count) never overrides a stored
  // due date. The row is issued 11-17 and due 11-25 (8 days); finalized 12-07 it is due 12-15, not Net 30 (2027-01-06).
  it.each(["Due on receipt", "Net 0", "NET 7", "Net 30 days"])(
    "an unreadable label %p keeps the stored due date's gap (due 12-15), not Net 30 (2027-01-06)",
    (label) => {
      expect(restampPatch(row({ paymentTermsLabel: label }), newIssue)).toMatchObject({
        issueDate: "2026-12-07",
        dueDate: "2026-12-15",
      });
    },
  );

  it("an unreadable label with a stored due date before its issue day is floored at 0: due on the new issue day", () => {
    expect(
      restampPatch(
        row({ paymentTermsLabel: "NET 7", dueDate: new Date("2026-11-10T00:00:00Z") }),
        newIssue,
      ),
    ).toMatchObject({ issueDate: "2026-12-07", dueDate: "2026-12-07" });
  });

  it("an unreadable label and NO stored due date falls back to Net 30 (the normal issue path's default)", () => {
    expect(
      restampPatch(row({ paymentTermsLabel: "Due on receipt", dueDate: null }), newIssue),
    ).toMatchObject({ issueDate: "2026-12-07", dueDate: "2027-01-06" });
  });

  it("a READABLE label still wins over the stored due date: Net 15 from the new issue day", () => {
    expect(restampPatch(row({ paymentTermsLabel: "Net 15" }), newIssue)).toMatchObject({
      dueDate: "2026-12-22",
    });
  });

  // The clamp itself (keepTypedGap): a typed date never lands before the issue day it is counted from.
  describe("the clamp: a typed due date before the issue day lands on the issue day", () => {
    it("with an old issue day: a due date 7 days BEFORE it is floored at the new issue day", () => {
      expect(
        restampPatch(row({ dueDate: new Date("2026-11-10T00:00:00Z") }), newIssue),
      ).toMatchObject({ dueDate: "2026-12-07" });
    });

    it("with an old issue day: a due date ON it (gap 0) is the new issue day", () => {
      expect(
        restampPatch(row({ dueDate: new Date("2026-11-17T00:00:00Z") }), newIssue),
      ).toMatchObject({ dueDate: "2026-12-07" });
    });

    it("with NO old issue day: a typed date before the issue day lands on it, one after it stays", () => {
      expect(
        draftTermsOverrides([{ dueDate: new Date("2026-12-01T00:00:00Z") }], issueDay),
      ).toEqual({ dueDate: "2026-12-06" });
      expect(
        draftTermsOverrides([{ dueDate: new Date("2026-12-09T00:00:00Z") }], issueDay),
      ).toEqual({ dueDate: "2026-12-09" });
    });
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

/** W-2860: a sale saved to deliver later keeps a typed due date even beside a readable label; a saved draft is unchanged. */
describe("a due date that is not the invoice date plus the label's days", () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00Z`);
  const row = { issueDate: day("2026-12-18"), paymentTermsLabel: "Net 30" };
  it.each([
    ["typed, deliver later", "2027-03-15", true, "2027-03-15"],
    ["worked out, deliver later", "2027-01-17", true, "2027-01-21"],
    ["typed, saved draft", "2027-03-15", false, "2027-01-21"],
  ])("%s", (_name, due, deliverLater, want) => {
    const own = { ...row, dueDate: day(due) };
    const on = day("2026-12-22");
    expect(draftTermsOverrides([own], on, deliverLater)).toEqual({
      paymentTermsLabel: "Net 30",
      dueDate: want,
    });
    expect(restampPatch({ ...own, status: "DRAFT" }, on, deliverLater)?.dueDate).toBe(want);
  });
});
