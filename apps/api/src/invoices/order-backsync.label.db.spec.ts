/**
 * W-3621 (T10), real Postgres and the real invoice save: when an invoice line gets a new price, its order line takes the
 * price's label with it. It used to keep the old one: 25.00 as "Discounted", 25.00 struck, "deal for A".
 * Throwaway `qa-w3621-*` tenants, acme-style dummy data.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Logger } from "@nestjs/common";
import { customerLinePrice, lastGivenStart } from "@routeflow/pricing";
import { describeDb } from "../common/testing/db-spec";
import { loadCustomerPriceHistory } from "../orders/customer-price-history-query";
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
  originalPrice: 25, // the price beside itself: never struck, and it ends an older remembered price
  overrideReason: null,
  overriddenBy: null,
};

describeDb("W-3621: the order line takes the invoice line's label", () => {
  const h = issuedEditDbHarness("w3621", "order-backsync.label.db.spec.ts");

  /** A delivered sale of 5 Cola at 20.00 (list 25.00, "deal for A") or as `start` says, billed in `parts`. */
  async function sale(label: string, parts = [5], start: object = DEAL, unitPrice = 20) {
    const { prisma } = h.ctx;
    const s = await h.seed(label, {
      status: "DRAFT",
      withOrder: true,
      lines: parts.map((qty) => ({ qty, unitPrice, subtotal: qty * unitPrice })),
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
        unitPrice,
        subtotal: 5 * unitPrice,
        status: "DELIVERED",
        ...start,
      },
    });
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: s.inv.id },
      data: { orderItemId: line.id, ...start },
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
    /** What the customer's next order reads for Cola. */
    const remembered = async () => {
      const all = await h.run(s.tenantId, () =>
        loadCustomerPriceHistory(prisma.forTenant(), s.customerId),
      );
      return all[s.product.id];
    };
    /** What staff's next order starts Cola at, once its list price is `list`. */
    const nextPrice = async (list: number) => {
      const linePrice = customerLinePrice({ product: { pricePerUnit: list }, tier: 1 });
      const start = lastGivenStart({ linePrice, listPrice: list, hist: await remembered() });
      return start?.unitPrice ?? linePrice.price;
    };
    return { ...s, orderLine, remembered, nextPrice };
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

  it("two invoice lines with different labels behind it: it keeps its own until they agree", async () => {
    const between: number[] = [];
    for (const part of [0, 1]) {
      const s = await sale(`two-${part}`, [3, 2]);
      const lines = h.screen(s);
      await h.save(s, { items: lines.map((l, i) => (i === part ? { ...l, unitPrice: 25 } : l)) });
      const line = await s.orderLine();
      expect(line).toMatchObject(DEAL);
      between.push(line.unitPrice);

      await h.save(s, { items: lines.map((l) => ({ ...l, unitPrice: 25 })) });
      expect(await s.orderLine()).toEqual({ unitPrice: 25, ...LIST });
    }
    // the line read last gives the price: in one of the two sales it had moved before the label could
    expect(between).toContain(25);
  });

  it("back at list 25.00, an older 30.00 doesn't price the next order", async () => {
    const s = await sale("older");
    const past = new Date(Date.now() - 30 * 86_400_000);
    await h.ctx.prisma.order.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderNumber: `OLD-${s.orderId}`,
        status: "DELIVERED",
        orderDate: past,
        createdAt: past,
        subtotal: 30,
        total: 30,
        lineItems: {
          create: {
            tenantId: s.tenantId,
            productId: s.product.id,
            qty: 1,
            unitPrice: 30,
            subtotal: 30,
            priceType: "MANUAL",
            originalPrice: 25,
          },
        },
      },
    });
    await h.save(s, { items: h.screen(s, { unitPrice: 25 }) });
    expect(await s.remembered()).toBeUndefined();
    expect(await s.nextPrice(25)).toBe(25);
  });

  const plain = { ...LIST, originalPrice: null };
  it.each([
    ["plain, typed down and back", plain, 25, [20, 25]],
    ["plain, typed up and back", plain, 25, [28, 25]],
    ["promotion", { ...plain, priceType: "PROMO", originalPrice: 25 }, 20, [25]],
    ["discounted", DEAL, 20, [25]],
  ])(
    "back at list 25.00 (%s), a list raised to 30.00 is the next price",
    async (_, start, at, typed) => {
      const s = await sale("raised", [5], start, at);
      for (const unitPrice of typed) await h.save(s, { items: h.screen(s, { unitPrice }) });
      expect(await s.orderLine()).toEqual({ unitPrice: 25, ...LIST });
      expect(await s.nextPrice(30)).toBe(30);
    },
  );

  it("typed above list and saved twice it is remembered; back at 20.00 it is not", async () => {
    const s = await sale("up-and-back");
    for (const unitPrice of [30, 30]) {
      await h.save(s, { items: h.screen(s, { unitPrice }) });
      expect(await s.orderLine()).toMatchObject({ unitPrice: 30, priceType: "MANUAL" });
      expect(await s.remembered()).toMatchObject({ stickyPrice: 30 });
    }
    await h.save(s, { items: h.screen(s, { unitPrice: 20 }) });
    expect(await s.orderLine()).toMatchObject({ unitPrice: 20, priceType: "DISCOUNTED" });
    expect(await s.remembered()).toMatchObject({ stickyPrice: null, lastPrice: 20 });
  });

  it("a line billed short takes the label with the price", async () => {
    const s = await sale("short", [3]);
    await h.ctx.prisma.invoiceItem.updateMany({
      where: { invoiceId: s.inv.id },
      data: { unitPrice: 25, subtotal: 75, ...LIST, originalPrice: null } as never,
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
