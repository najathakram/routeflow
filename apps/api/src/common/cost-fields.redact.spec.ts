import {
  redactMovementsPage,
  redactPoCharge,
  redactPurchaseOrder,
  redactPurchaseOrderPage,
} from "./cost-fields";

const po = () => ({
  id: "po1",
  poNumber: "PO-1",
  status: "PARTIAL",
  totalAmount: "240.00",
  items: [
    {
      id: "i1",
      qtyOrdered: "24",
      qtyReceived: "12",
      packSize: 12,
      unitCost: "10.0000",
      totalCost: "240.00",
    },
  ],
  charges: [{ id: "c1", kind: "ESTIMATE", label: "Freight", amount: 25, taxAmount: 0 }],
  receipts: [{ id: "m1", quantity: 12, unitCost: 10 }],
  gapsDetected: [],
});

describe("purchase order and movement redactors (shared cost rule)", () => {
  it("redaction keeps a line note for cost-hidden roles", () => {
    const withNote = po();
    (withNote.items[0] as Record<string, unknown>).note = "check dates";
    const hidden = redactPurchaseOrder(withNote, false) as { items: { note?: string }[] };
    expect(hidden.items[0].note).toBe("check dates");
  });

  it("a visible order keeps every figure and says costVisible true", () => {
    expect(redactPurchaseOrder(po(), true)).toEqual({ ...po(), costVisible: true });
  });

  it("a hidden order has exact nulls, never 0, and keeps quantities, pack, status and labels", () => {
    expect(redactPurchaseOrder(po(), false)).toEqual({
      id: "po1",
      poNumber: "PO-1",
      status: "PARTIAL",
      totalAmount: null,
      items: [
        {
          id: "i1",
          qtyOrdered: "24",
          qtyReceived: "12",
          packSize: 12,
          unitCost: null,
          totalCost: null,
        },
      ],
      charges: [{ id: "c1", kind: "ESTIMATE", label: "Freight", amount: null, taxAmount: null }],
      receipts: [{ id: "m1", quantity: 12, unitCost: null }],
      gapsDetected: [],
      costVisible: false,
    });
  });

  it("does not touch the input, and a shape without items or charges is fine (send, close, cancel)", () => {
    const input = po();
    redactPurchaseOrder(input, false);
    expect(input).toEqual(po());
    expect(redactPurchaseOrder({ id: "x", totalAmount: "5.00" }, false)).toEqual({
      id: "x",
      totalAmount: null,
      costVisible: false,
    });
  });

  it("the list page redacts every row and puts costVisible beside data and meta", () => {
    const page = { data: [po(), po()], meta: { total: 2 } };
    const hidden = redactPurchaseOrderPage(page, false);
    expect(hidden.costVisible).toBe(false);
    expect(hidden.meta).toEqual({ total: 2 });
    expect(
      hidden.data.every(
        (r) => r.totalAmount === null && (r as { costVisible?: boolean }).costVisible === false,
      ),
    ).toBe(true);
    expect(redactPurchaseOrderPage(page, true).costVisible).toBe(true);
  });

  it("a charge row loses amount and tax only when hidden", () => {
    const c = { id: "c1", label: "Freight", amount: 25, taxAmount: 1 };
    expect(redactPoCharge(c, true)).toEqual(c);
    expect(redactPoCharge(c, false)).toEqual({
      id: "c1",
      label: "Freight",
      amount: null,
      taxAmount: null,
    });
  });

  it("movements: cost columns null on the rows, costVisible on the page and not on the rows", () => {
    const row = {
      id: "m1",
      quantity: "5",
      unitCost: "2.5000",
      avgCostAfter: "2.4000",
      costValue: null,
      stockAfter: "9",
    };
    const hidden = redactMovementsPage({ data: [row], meta: { total: 1 } }, false);
    expect(hidden.data[0]).toEqual({
      id: "m1",
      quantity: "5",
      unitCost: null,
      avgCostAfter: null,
      costValue: null,
      stockAfter: "9",
    });
    expect(hidden.costVisible).toBe(false);
    expect(hidden.data[0]).not.toHaveProperty("costVisible");
    const visible = redactMovementsPage({ data: [row], meta: { total: 1 } }, true);
    expect(visible.data[0]).toEqual(row);
    expect(visible.costVisible).toBe(true);
  });
});
