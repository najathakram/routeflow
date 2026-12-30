import { buildPurchaseOrderPdfModel, type PoPdfSource } from "./purchase-order-pdf-model";

// W-1477 S3a (row 11, send to supplier): every word and figure on the PO PDF comes from this one builder, from the
// PO the server already stores. Money is formatted, never re-summed: a line shows its stored `totalCost`, the foot the
// stored `totalAmount`. A boxed line reads in cases plus loose pieces through @routeflow/pricing, like the web detail.
const source = (over: Partial<PoPdfSource> = {}): PoPdfSource => ({
  poNumber: "PO-2026-0007",
  createdAt: "2026-11-30T15:00:00.000Z",
  expectedDate: "2026-12-04T00:00:00.000Z",
  notes: "Deliver to the back door.",
  totalAmount: "119.40",
  supplier: {
    name: "Acme Supply Co",
    contactName: "Pat Acme",
    email: "orders@acme.test",
    phone: "555-0100",
    addressLine1: "1 Acme Way",
    addressLine2: null,
    city: "Springfield",
    state: "IL",
    zip: "62701",
  },
  items: [
    {
      qtyOrdered: "26",
      unitCost: "2.5000",
      totalCost: "65.00",
      sku: "AC-12",
      packSize: 12,
      unitLabel: null,
      product: {
        name: "Cola 12oz",
        unit: "pc",
        unitsPerBox: 12,
        variantName: null,
        nameIsWhole: false,
        parentProductId: null,
        parent: null,
      },
    },
    {
      qtyOrdered: "18",
      unitCost: "3.0222",
      totalCost: "54.40",
      sku: null,
      packSize: null,
      unitLabel: null,
      product: {
        name: "Lime",
        unit: "pc",
        unitsPerBox: null,
        variantName: "Lime",
        nameIsWhole: false,
        parentProductId: "prod-sw",
        parent: { name: "Sparkling Water" },
      },
    },
  ],
  ...over,
});

describe("buildPurchaseOrderPdfModel (W-1477 S3a)", () => {
  it("heads the document with the number, dates and the supplier block", () => {
    const m = buildPurchaseOrderPdfModel(source());
    expect(m.title).toBe("Purchase order PO-2026-0007");
    expect(m.poNumber).toBe("PO-2026-0007");
    expect(m.dateLabel).toBe("Nov 30, 2026");
    expect(m.expectedLabel).toBe("Dec 4, 2026");
    expect(m.supplierLines).toEqual([
      "Acme Supply Co",
      "Attn: Pat Acme",
      "1 Acme Way",
      "Springfield, IL 62701",
      "555-0100",
      "orders@acme.test",
    ]);
    expect(m.notes).toBe("Deliver to the back door.");
  });

  it("a boxed line reads in cases plus loose pieces, priced per case; a loose line per piece", () => {
    const [boxed, loose] = buildPurchaseOrderPdfModel(source()).rows;
    expect(boxed).toEqual({
      name: "Cola 12oz",
      sku: "AC-12",
      qty: "2 cases of 12 + 2 pcs",
      cost: "$30.00 / case",
      total: "$65.00",
    });
    expect(loose).toEqual({
      name: "Sparkling Water - Lime",
      sku: "",
      qty: "18 pc",
      cost: "$3.0222",
      total: "$54.40",
    });
  });

  it("a line with its own unit name uses it for the pack", () => {
    const items = [
      { ...source().items[0], unitLabel: "tray", qtyOrdered: "24", totalCost: "60.00" },
    ];
    const [row] = buildPurchaseOrderPdfModel(source({ items })).rows;
    expect(row.qty).toBe("2 trays of 12");
    expect(row.cost).toBe("$30.00 / tray");
  });

  it("the total is the stored PO total, not a re-sum of the lines", () => {
    const m = buildPurchaseOrderPdfModel(source({ totalAmount: "120.00" }));
    expect(m.total).toBe("$120.00");
  });

  it("money reads through fmtPdfMoney, grouped like every other PDF (BF-7)", () => {
    expect(buildPurchaseOrderPdfModel(source({ totalAmount: "12345.6" })).total).toBe("$12,345.60");
  });

  it("missing optional fields drop out rather than print blanks", () => {
    const m = buildPurchaseOrderPdfModel(
      source({
        expectedDate: null,
        notes: "  ",
        supplier: {
          name: "Acme Supply Co",
          contactName: null,
          email: null,
          phone: null,
          addressLine1: null,
          addressLine2: null,
          city: null,
          state: null,
          zip: null,
        },
      }),
    );
    expect(m.expectedLabel).toBeNull();
    expect(m.notes).toBeNull();
    expect(m.supplierLines).toEqual(["Acme Supply Co"]);
  });
});
