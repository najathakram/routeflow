import { invoiceFingerprint, type FingerprintSource } from "./invoice-send-state";

/**
 * W-1485 / SA-1308 (R6). The send fingerprint hashes the line grouping and each line's snapshotted category label ONLY
 * when the invoice is grouped; a null invoice must hash byte-for-byte as it did before the columns existed, or every
 * already-sent invoice would read "changed since sent".
 */
const fixture = (): FingerprintSource => ({
  invoiceNumber: "INV-2001",
  issueDate: "2026-11-01T12:00:00.000Z",
  dueDate: "2026-12-01T12:00:00.000Z",
  paymentTermsLabel: "Net 30",
  variant: "final",
  notes: "Thanks from Acme Beverages",
  terms: "Pay within 30 days",
  subtotal: "150.00",
  taxAmount: "12.00",
  discount: "0",
  shippingFee: "5",
  total: "167.00",
  depositPercent: null,
  customer: {
    businessName: "Acme Beverages",
    contactName: "Pat Example",
    phone: "555-0100",
    addresses: [{ line1: "1 Main St", line2: null, city: "Austin", state: "TX", zip: "78701" }],
  },
  items: [
    {
      description: "Cola 12 pack",
      qty: "2",
      unitPrice: "50.00",
      discount: "0",
      priceType: "STANDARD",
      taxRate: "0.08",
      subtotal: "100.00",
      categoryTaxAmount: "0",
      unitLabel: "case",
      product: { unitSku: "COLA-12", barcode: null, sku: null },
      components: [
        { name: "Cola can", qty: "12", position: 1 },
        { name: "Tray", qty: "1", position: 0 },
      ],
    },
    {
      description: "Chips party size",
      qty: "5",
      unitPrice: "10.00",
      discount: "0",
      priceType: "STANDARD",
      taxRate: "0.08",
      subtotal: "50.00",
      categoryTaxAmount: "0",
      unitLabel: null,
      trackedCategory: { name: "Snacks" },
      components: [{ name: "Chip bag", qty: "5", position: 0 }],
    },
  ],
  payments: [
    {
      amount: "100.00",
      method: "CHECK",
      status: "CONFIRMED",
      paidAt: "2026-11-05T12:00:00.000Z",
      reference: "1042",
    },
    {
      amount: "20.00",
      method: "CASH",
      status: "DRAFT",
      paidAt: "2026-11-06T12:00:00.000Z",
      reference: null,
    },
  ],
});

/** Computed on master 8fdcb57272, before any grouping code existed. Never edit this value to make a change pass. */
const GUARD_NULL_HASH = "v1:ee9a01d8417897e6af3162cc1cd728ced3ae5dddae5ad9b41adbe1b6a2b70ca3";

describe("invoiceFingerprint, W-1485 line grouping", () => {
  it("GUARD: an ungrouped invoice hashes byte-for-byte as it did before the grouping columns", () => {
    expect(invoiceFingerprint(fixture())).toBe(GUARD_NULL_HASH);
  });
});

const withLabels = (grouping: string | null, first: string | null, second: string | null) => {
  const s = fixture();
  s.lineGrouping = grouping;
  s.items![0].productCategoryLabel = first;
  s.items![1].productCategoryLabel = second;
  return invoiceFingerprint(s);
};

describe("invoiceFingerprint, W-1485 grouped invoices", () => {
  it("T2: a grouped invoice hashes its line labels, so changing one label changes the fingerprint", () => {
    const a = withLabels("category", "Beverages", "Snacks");
    const b = withLabels("category", "Snacks", "Snacks");
    expect(a).not.toBe(b);
  });

  it("T2: a grouped invoice hashes differently from the same invoice ungrouped", () => {
    expect(withLabels("category", "Beverages", "Snacks")).not.toBe(invoiceFingerprint(fixture()));
  });

  it("an ungrouped invoice ignores a stray label (the label is hashed only under a grouping)", () => {
    expect(withLabels(null, "Beverages", "Snacks")).toBe(GUARD_NULL_HASH);
  });
});
