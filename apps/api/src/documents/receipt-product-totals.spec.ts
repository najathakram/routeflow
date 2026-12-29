import { Logger } from "@nestjs/common";
import { buildCounterReceipt, receiptModelFromOrder } from "../../../web/lib/counter-receipt";
import { buildCounterSaleResponse } from "../orders/counter-sale/counter-sale-readback";
import { createMockPrisma } from "../testing/prisma-mock";
import { readReceiptProductTotals, receiptProductTotals } from "./receipt-product-totals";
import { BRANDING, INVOICE, orderFixture } from "./receipt.fixtures";
import type { ReceiptLineInput } from "./receipt-model";
import { renderOrderReceipt } from "./render-order-receipt";

const flavor = (id: string, variantName: string, qty: number): ReceiptLineInput => ({
  id: `li-${id}`,
  name: null,
  status: "DELIVERED",
  productId: id,
  qty,
  unitPrice: "1.00",
  unitsPerBox: null,
  boxes: null,
  pieces: null,
  product: {
    id,
    name: variantName,
    variantName,
    parentProductId: "fam",
    tenantId: "t1",
    parent: { name: "Acme Pod <1>", tenantId: "t1" },
    unit: "each",
    unitsPerBox: null,
  },
});
const lineItems = [
  flavor("a", "Grape", 12),
  flavor("b", "Lime", 8),
  { ...flavor("c", "Mint", 99), status: "CANCELLED" },
];
const order = orderFixture({ lineItems });
const email = (productTotals: boolean) =>
  renderOrderReceipt(order, [INVOICE], [], { ...BRANDING, productTotals }, "UTC");

describe("receipt: Total by product (W-2719)", () => {
  it("prints the same rows on the first print, the reprint and the email copy", () => {
    const rows = receiptProductTotals(lineItems);
    expect(rows.map((r) => [r.name, r.headline])).toEqual([["Acme Pod <1>", "20 pcs"]]);
    const live = buildCounterReceipt({
      receipt: {
        orderId: "o",
        orderNumber: "ORD-1",
        invoiceId: "i",
        invoiceNumber: "INV-1",
        total: 20,
        paid: 20,
        balanceDue: 0,
        paymentRecorded: true,
        productTotals: rows,
      },
      lines: [],
      enteredTender: null,
      profile: null,
      now: new Date("2026-10-07T15:00:00Z"),
    });
    const reprintFor = (productTotalsPlaces: string[]) =>
      receiptModelFromOrder({
        order: {
          orderNumber: "ORD-1",
          total: 20,
          lineItems: lineItems.map((l) => ({
            ...l,
            qty: Number(l.qty),
            unitPrice: 1,
            originalPrice: null,
            priceType: null,
          })),
        },
        sale: {
          invoiceId: "i",
          invoiceNumber: "INV-1",
          paid: 20,
          balanceDue: 0,
          methods: [],
          createdAt: order.createdAt,
        },
        profile: { productTotalsPlaces },
      });
    const reprint = reprintFor(["receipt"]);
    expect(reprintFor(["invoicePdf"])).not.toHaveProperty("productTotals");
    expect(live.productTotals).toEqual(rows);
    expect(reprint.productTotals).toEqual(rows);
    expect(email(true).model.productTotals).toEqual(rows);
  });

  it("escapes the name in the email and prints it in both bodies", () => {
    const { html, text } = email(true);
    expect(html).toContain("Total by product");
    expect(html).toContain("Acme Pod &lt;1&gt;");
    expect(text).toContain("Total by product\nAcme Pod <1>: 20 pcs");
  });

  it("adds nothing when the receipt is not picked", () => {
    const { model, html, text } = email(false);
    expect(model).not.toHaveProperty("productTotals");
    expect(html + text).not.toContain("Total by product");
  });

  describe("readReceiptProductTotals (the till's answer)", () => {
    const db = (value: string | null, lines: unknown = lineItems) => {
      const prisma = createMockPrisma();
      prisma.systemConfig.findFirst.mockResolvedValue(value == null ? null : { value });
      prisma.order.findFirst.mockResolvedValue({ lineItems: lines });
      return prisma;
    };

    it("answers the rows when the receipt is picked", async () => {
      await expect(readReceiptProductTotals(db('["receipt"]'), "o")).resolves.toEqual({
        productTotals: receiptProductTotals(lineItems),
      });
    });

    it.each([null, "[]", '["invoicePdf"]'])("reads no line when not picked (%s)", async (v) => {
      const prisma = db(v);
      await expect(readReceiptProductTotals(prisma, "o")).resolves.toEqual({});
      expect(prisma.order.findFirst).not.toHaveBeenCalled();
    });

    it("reaches the till inside the sale response itself", () => {
      const sale = { order: { id: "o", orderNumber: "1" }, replayed: true };
      const invoices = [{ id: "i", total: 20 }];
      const totals = { productTotals: receiptProductTotals(lineItems) };
      expect(buildCounterSaleResponse({ ...sale, invoices, totals })).toMatchObject(totals);
      expect(buildCounterSaleResponse({ ...sale, invoices, totals: {} })).not.toHaveProperty(
        "productTotals",
      );
    });

    it("never fails a finished sale, and says why the list is missing", async () => {
      const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      const prisma = db('["receipt"]');
      prisma.order.findFirst.mockRejectedValue(new Error("down"));
      await expect(readReceiptProductTotals(prisma, "o")).resolves.toEqual({});
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("down");
      warn.mockRestore();
    });
  });

  it("a picked product line: the till, the reprint and the email show the same row", async () => {
    // two unlinked flavors: one row only once a person put them in a line
    const products = ["Mango", "Lime"].map((f) => `Acme Kit 30K ${f} 5-CT`);
    const picked = [{ name: "Acme Kit 30K", products }];
    const kits = ["Mango", "Lime"].map((f, i) => {
      const line = flavor(`k${i}`, `Acme Kit 30K ${f} 5-CT`, 3);
      return { ...line, product: { ...line.product!, parentProductId: null, parent: null } };
    });
    const stored: Record<string, string> = {
      "invoice.productTotalsPlaces": '["receipt"]',
      "invoice.productLines": JSON.stringify(picked),
    };
    const prisma = createMockPrisma();
    prisma.systemConfig.findFirst.mockImplementation(async (q: { where: { key: string } }) => ({
      value: stored[q.where.key],
    }));
    prisma.order.findFirst.mockResolvedValue({ lineItems: kits });
    const { productTotals: rows } = await readReceiptProductTotals(prisma, "o");
    expect(rows?.map((r) => [r.name, r.headline])).toEqual([["Acme Kit 30K", "6 pcs"]]);
    const mailed = renderOrderReceipt(
      orderFixture({ lineItems: kits }),
      [INVOICE],
      [],
      { ...BRANDING, productTotals: true, productLines: picked },
      "UTC",
    );
    expect(mailed.model.productTotals).toEqual(rows);
    const reprint = receiptModelFromOrder({
      order: {
        orderNumber: "ORD-1",
        total: 6,
        lineItems: kits.map((l) => ({
          ...l,
          qty: Number(l.qty),
          unitPrice: 1,
          originalPrice: null,
          priceType: null,
        })),
      },
      sale: {
        invoiceId: "i",
        invoiceNumber: "INV-1",
        paid: 6,
        balanceDue: 0,
        methods: [],
        createdAt: order.createdAt,
      },
      profile: null,
      picked,
    });
    expect(reprint.productTotals).toEqual(rows);
  });
});
