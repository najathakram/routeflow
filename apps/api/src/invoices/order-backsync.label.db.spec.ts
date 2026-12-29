/**
 * W-3621 (T10), real Postgres and the real invoice save: when an invoice line gets a new price, its order line takes the
 * price's label with it. It used to keep the old one: 25.00 as "Discounted", 25.00 struck, "deal for A".
 * Throwaway `qa-w3621-*` tenants, acme-style dummy data.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Logger } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { recomputeOrderFromInvoices } from "./order-backsync";
import { issuedEditDbHarness } from "./testing/issued-edit-db-harness";

const DEAL = {
  priceType: "DISCOUNTED" as const,
  originalPrice: 25,
  overrideReason: "deal for A",
  overriddenBy: "acme-admin",
};
const LIST = {
  priceType: "STANDARD",
  originalPrice: null,
  overrideReason: null,
  overriddenBy: null,
};

describeDb("W-3621: the order line takes the invoice line's label", () => {
  const h = issuedEditDbHarness("w3621", "order-backsync.label.db.spec.ts");

  /** A delivered sale of 5 Cola at 20.00 (list 25.00, "deal for A"), billed in `parts`. */
  async function sale(label: string, parts = [5]) {
    const { prisma } = h.ctx;
    const s = await h.seed(label, {
      status: "DRAFT",
      withOrder: true,
      lines: parts.map((qty) => ({ qty, unitPrice: 20, subtotal: qty * 20 })),
    });
    await prisma.product.update({ where: { id: s.product.id }, data: { pricePerUnit: 25 } });
    const line = await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId!,
        productId: s.product.id,
        qty: 5,
        deliveredQty: 5,
        invoicedQty: parts.reduce((a, b) => a + b, 0),
        unitPrice: 20,
        subtotal: 100,
        status: "DELIVERED",
        ...DEAL,
      },
    });
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.inv.id },
      data: { orderItemId: line.id, ...DEAL },
    });
    const orderLine = async () => {
      const r = await prisma.orderItem.findUniqueOrThrow({ where: { id: line.id } });
      return {
        unitPrice: Number(r.unitPrice),
        priceType: r.priceType,
        originalPrice: r.originalPrice == null ? null : Number(r.originalPrice),
        overrideReason: r.overrideReason,
        overriddenBy: r.overriddenBy,
      };
    };
    return { ...s, orderLine };
  }

  it("the order line takes the invoice line's label", async () => {
    const s = await sale("follows");
    await h.save(s, { items: h.screen(s, { unitPrice: 25 }) });
    expect(await s.orderLine()).toEqual({ unitPrice: 25, ...LIST });
  });

  it("a save that leaves the price leaves the label", async () => {
    const s = await sale("same-price");
    await h.save(s, { items: h.screen(s, { qty: 4 }) });
    expect(await s.orderLine()).toEqual({ unitPrice: 20, ...DEAL });
  });

  it("two invoice lines with different labels behind it: it keeps its own", async () => {
    const s = await sale("two", [3, 2]);
    const [first, second] = h.screen(s);
    await h.save(s, { items: [first, { ...second, unitPrice: 25 }] });
    expect(await s.orderLine()).toMatchObject(DEAL);
  });

  it("a line billed short takes the label with the price", async () => {
    const s = await sale("short", [3]);
    await h.ctx.prisma.invoiceItem.updateMany({
      where: { invoiceId: s.inv.id },
      data: { unitPrice: 25, subtotal: 75, ...LIST } as never,
    });
    const host = {
      prisma: h.ctx.prisma,
      logger: new Logger("test"),
      featureConfig: { getEffectiveMode: async () => "on" } as never,
    };
    await h.run(s.tenantId, () => recomputeOrderFromInvoices(host, s.orderId!));
    expect(await s.orderLine()).toEqual({ unitPrice: 25, ...LIST });
  });
});
