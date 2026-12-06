import { draftTermsOverrides } from "./invoice-first-terms";

/**
 * IF-1S.7 7b fix 3, values only: what an invoice built at FINALIZE takes from the draft's own invoice, and the day its
 * "Net N" term is counted from (the send day, passed in by finalize in the tenant's zone).
 */
const sendDay = new Date("2026-12-06T00:00:00Z");

describe("draftTermsOverrides", () => {
  it("nothing stored: no overrides (the tenant default applies)", () => {
    expect(draftTermsOverrides([], sendDay)).toBeUndefined();
  });

  it("takes the OLDEST invoice's label and T&C; a Net 15 label is due on the send day + 15", () => {
    expect(
      draftTermsOverrides(
        [
          { paymentTermsLabel: "Net 60", terms: "Later", createdAt: new Date(5) },
          { paymentTermsLabel: "Net 15", terms: " Draft T&C ", createdAt: new Date(1) },
        ],
        sendDay,
      ),
    ).toEqual({ terms: "Draft T&C", paymentTermsLabel: "Net 15", dueDate: "2026-12-21" });
  });

  it("a due date typed with no label is kept as typed (no term drove it)", () => {
    expect(draftTermsOverrides([{ dueDate: new Date("2026-12-30T00:00:00Z") }], sendDay)).toEqual({
      dueDate: "2026-12-30",
    });
  });

  it("Due on Receipt is due on the send day", () => {
    expect(draftTermsOverrides([{ paymentTermsLabel: "Due on Receipt" }], sendDay)).toEqual({
      paymentTermsLabel: "Due on Receipt",
      dueDate: "2026-12-06",
    });
  });
});
