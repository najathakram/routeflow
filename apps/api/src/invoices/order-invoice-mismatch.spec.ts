/**
 * B1659 PR-D (decision D-1, D-2): the pure out-of-step predicate. Fixtures are the shapes the order-to-invoice copier
 * writes (each invoice line carries its order line's stored subtotal; a partial pair telescopes so the halves sum to
 * the line), and the prod shape behind B1659 (product lines with no orderItemId, delivered lines on no invoice).
 */
import { computeLineSubtotal } from "@routeflow/pricing";
import {
  orderInvoiceMismatch,
  type MismatchInvoice,
  type MismatchOrder,
} from "./order-invoice-mismatch";

const line = (id: string, o: Partial<MismatchOrder["lines"][number]> = {}) => ({
  id,
  name: null,
  productId: `p-${id}`,
  qty: 1,
  deliveredQty: 0,
  invoicedQty: 1,
  subtotal: 10,
  ...o,
});
const item = (id: string, o: Partial<MismatchInvoice["items"][number]> = {}) => ({
  id,
  orderItemId: null,
  productId: null,
  systemKind: null,
  description: "x",
  qty: 1,
  subtotal: 10,
  ...o,
});

describe("orderInvoiceMismatch (B1659 PR-D)", () => {
  it("D-1 a real mirror reads in step", () => {
    // Boxed: 2 boxes + 5 pieces at 12 per box, box price 30.00 -> 29 pieces. BUY_2_GET_1: 3 units, 1 free, 4.00 each.
    const boxed = computeLineSubtotal({
      unitPrice: 30,
      qty: 29,
      boxes: 2,
      pieces: 5,
      unitsPerBox: 12,
    });
    const bogo = computeLineSubtotal({ unitPrice: 4, qty: 3, freeUnits: 1 });
    const first = computeLineSubtotal({ unitPrice: 3.33, qty: 6 });
    const pair = computeLineSubtotal({ unitPrice: 3.33, qty: 10 });
    const order: MismatchOrder = {
      id: "o1",
      status: "DELIVERED",
      lines: [
        line("l-box", { qty: 29, deliveredQty: 29, invoicedQty: 29, subtotal: boxed }),
        line("l-bogo", { qty: 3, deliveredQty: 3, invoicedQty: 3, subtotal: bogo }),
        line("l-pair", { qty: 10, deliveredQty: 10, invoicedQty: 10, subtotal: pair }),
      ],
    };
    const invoices: MismatchInvoice[] = [
      {
        id: "i1",
        status: "DRAFT",
        items: [
          item("a", { orderItemId: "l-box", productId: "p-l-box", qty: 29, subtotal: boxed }),
          item("b", { orderItemId: "l-bogo", productId: "p-l-bogo", qty: 3, subtotal: bogo }),
          item("c", { orderItemId: "l-pair", productId: "p-l-pair", qty: 6, subtotal: first }),
        ],
      },
      {
        id: "i2",
        status: "SENT",
        items: [
          item("d", {
            orderItemId: "l-pair",
            productId: "p-l-pair",
            qty: 4,
            subtotal: Math.round((pair - first) * 100) / 100,
          }),
        ],
      },
    ];
    expect(orderInvoiceMismatch(order, invoices)).toBeNull();
  });

  it("D-2 prod shape, price difference, legacy NSF line", () => {
    const order: MismatchOrder = {
      id: "o2",
      status: "OUT_FOR_DELIVERY",
      lines: [
        line("l1", { subtotal: 10 }), // linked, billed at 12.00 -> LINE_MONEY_DIFF
        line("l2", { invoicedQty: 1, deliveredQty: 1 }), // billed by an unlinked product line -> COUNTER_DRIFT
        line("l3", { invoicedQty: 0, deliveredQty: 2, qty: 2, subtotal: 20 }), // on no invoice -> DELIVERED_UNBILLED
      ],
    };
    const invoices: MismatchInvoice[] = [
      {
        id: "i9",
        status: "DRAFT",
        items: [
          item("x1", { orderItemId: "l1", productId: "p-l1", subtotal: 12 }),
          item("x2", { productId: "p-l2" }), // the B1659 lost link
          item("x3", { systemKind: "NSF_FEE", description: "Returned check fee", subtotal: 35 }),
          item("x4", { description: "Delivery fee", subtotal: 15 }), // hand-added fee: not an order line
        ],
      },
    ];
    const r = orderInvoiceMismatch(order, invoices);
    expect(r?.high).toBe(true);
    const codes = r!.findings.map((f) => `${f.code}:${f.invoiceItemId ?? f.orderItemId}`).sort();
    expect(codes).toEqual(
      [
        "BROKEN_LINK:x2",
        "COUNTER_DRIFT:l2",
        "DELIVERED_UNBILLED:l2",
        "DELIVERED_UNBILLED:l3",
        "LINE_MONEY_DIFF:l1",
      ].sort(),
    );
    expect(r!.findings.find((f) => f.code === "LINE_MONEY_DIFF")?.severity).toBe("medium");
    expect(JSON.stringify(r)).not.toMatch(/x3|x4|Returned check|Delivery fee/);
  });

  it("a deliberate 6-of-10 partial and a draft with a fee line give no high finding", () => {
    const order: MismatchOrder = {
      id: "o3",
      status: "PARTIALLY_DELIVERED",
      lines: [line("l1", { qty: 10, deliveredQty: 6, invoicedQty: 6, subtotal: 50 })],
    };
    const invoices: MismatchInvoice[] = [
      {
        id: "i3",
        status: "SENT",
        items: [
          item("y1", { orderItemId: "l1", productId: "p-l1", qty: 6, subtotal: 30 }),
          item("y2", { description: "Fuel surcharge", subtotal: 5 }),
        ],
      },
    ];
    const r = orderInvoiceMismatch(order, invoices);
    expect(r?.high).toBe(false);
    expect(r!.findings.map((f) => f.code)).toEqual(["PARTIAL_OPEN"]);
  });

  it("over-billing and a link to a line outside the order's live lines are high", () => {
    const order: MismatchOrder = {
      id: "o4",
      status: "DELIVERED",
      lines: [line("l1", { qty: 2, deliveredQty: 2, invoicedQty: 3, subtotal: 20 })],
    };
    const invoices: MismatchInvoice[] = [
      {
        id: "i4",
        status: "PAID",
        items: [
          item("z1", { orderItemId: "l1", productId: "p-l1", qty: 3, subtotal: 30 }),
          item("z2", { orderItemId: "gone", productId: "p-gone", qty: 1 }),
        ],
      },
    ];
    const codes = orderInvoiceMismatch(order, invoices)!.findings.map((f) => f.code);
    expect(codes).toEqual(expect.arrayContaining(["OVER_BILLED", "BROKEN_LINK"]));
    expect(codes).not.toContain("COUNTER_DRIFT");
  });
});
