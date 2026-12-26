import { invoiceLineQtyText } from "@routeflow/pricing";
import { buildEstimatePdfModel, type EstimatePdfSource } from "./estimate-pdf-model";

// W-2474: every word and figure on the estimate PDF comes from this one builder, from the estimate the server stores.
// Money is formatted, never recomputed: a row prints the stored line subtotal, the foot the stored totals.
const source = (over: Partial<EstimatePdfSource> = {}): EstimatePdfSource => ({
  estimateNumber: "EST-2026-0001",
  revision: 1,
  issueDate: "2026-12-01T00:00:00.000Z",
  createdAt: "2026-11-30T15:00:00.000Z",
  expiresAt: "2027-01-31T00:00:00.000Z",
  notes: "Deliver to the back door.",
  terms: "Net 30",
  subtotal: "25.80",
  discount: "0.00",
  taxAmount: "8.26",
  total: "34.06",
  customer: { businessName: "Acme Market", contactName: "Pat Acme" },
  items: [
    {
      description: "Cola 12oz",
      qty: "24",
      boxes: 2,
      pieces: 0,
      unitLabel: null,
      unitPrice: "12.90",
      subtotal: "25.80",
    },
  ],
  ...over,
});

describe("buildEstimatePdfModel (W-2474)", () => {
  it("a boxed line prints the shared qty text and the stored line total", () => {
    const m = buildEstimatePdfModel(source(), "America/Chicago");
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0].qty).toBe(
      invoiceLineQtyText({ qty: 24, boxes: 2, pieces: 0, unitLabel: null }),
    );
    expect(m.rows[0].total).toBe("$25.80");
    expect(m.rows[0].unitPrice).toBe("$12.90");
    // the purchase-order row shape would have printed 24 and 309.60
    expect(m.rows[0].total).not.toBe("$309.60");
  });

  it("the totals are the stored ones and the tax row prints no rate", () => {
    const m = buildEstimatePdfModel(source(), "America/Chicago");
    const tax = m.totals.find((t) => t.label === "Tax");
    expect(tax?.value).toBe("$8.26");
    expect(m.totals.map((t) => t.label)).toEqual(["Subtotal", "Tax"]);
    for (const t of m.totals) expect(t.value).not.toContain("%");
    expect(m.total).toBe("$34.06");
    expect(m.subtotal).toBe("$25.80");
    // the same stored figures print again whatever rate the business holds now
    expect(buildEstimatePdfModel(source(), "America/Chicago").totals).toEqual(m.totals);
  });

  it("prints the discount row only when the stored discount is not zero", () => {
    const m = buildEstimatePdfModel(
      source({ discount: "5.00", total: "29.06" }),
      "America/Chicago",
    );
    expect(m.totals.map((t) => t.label)).toEqual(["Subtotal", "Discount", "Tax"]);
    expect(m.totals[1].value).toBe("-$5.00");
  });

  it("a null issue date prints the business's day of createdAt (W-3064)", () => {
    const evening = source({ issueDate: null, createdAt: "2026-12-01T02:00:00.000Z" }); // 8 PM on Nov 30
    expect(buildEstimatePdfModel(evening, "America/Chicago").dateLabel).toBe("Nov 30, 2026");
    expect(buildEstimatePdfModel(evening, null).dateLabel).toBe("Dec 1, 2026");
    expect(buildEstimatePdfModel(source(), "America/Chicago").dateLabel).toBe("Dec 1, 2026");
  });

  it("a null expiry prints no Valid until row", () => {
    expect(
      buildEstimatePdfModel(source({ expiresAt: null }), "America/Chicago").validUntilLabel,
    ).toBeNull();
    expect(buildEstimatePdfModel(source(), "America/Chicago").validUntilLabel).toBe("Jan 31, 2027");
  });

  it("Rev 2 shows at revision 2 and nothing at revision 1", () => {
    expect(buildEstimatePdfModel(source({ revision: 2 }), "America/Chicago").revisionLabel).toBe(
      "Rev 2",
    );
    expect(
      buildEstimatePdfModel(source({ revision: 1 }), "America/Chicago").revisionLabel,
    ).toBeNull();
  });
});
