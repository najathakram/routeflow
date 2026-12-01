/**
 * Lead 7328399827 (n3, owner ruling 12-01): a line on a PLAIN invoice (one with no order behind it) counts toward the
 * customer's last price paid, so a price set on a plain invoice is the last price staff see on the next order. A line
 * billed from an order is never read twice: only invoices with no `orderId` are read, and the order line already counts.
 *
 * Like price-history-unit-lines.spec.ts, the Prisma client is a FAKE THAT EVALUATES the `where` the query really builds
 * (and throws on a key it does not model), so dropping a filter from the query turns a case here red.
 */
import { InvoiceStatus, OrderStatus, PriceType } from "@prisma/client";
import { loadCustomerPriceHistory } from "./customer-price-history-query";

interface Line {
  productId: string;
  unitPrice: number;
  originalPrice: number | null;
  priceType: PriceType;
  unitLabel: string | null;
  updatedAt: number;
}
interface OrderLine extends Line {
  order: { customerId: string; status: OrderStatus; isWalkIn: boolean | null };
}
interface InvoiceLine extends Line {
  invoice: {
    customerId: string;
    orderId: string | null;
    status: InvoiceStatus;
    isWalkIn: boolean | null;
  };
}

const walkInOk = (where: any, isWalkIn: boolean | null) => {
  const or = where?.customer?.OR as Array<{ isWalkIn: boolean | null }> | undefined;
  return !or || or.some((c) => c.isWalkIn === isWalkIn);
};

function lineFilter(where: Record<string, any>, parentKey: "order" | "invoice", allowed: string[]) {
  for (const key of Object.keys(where)) {
    if (!allowed.includes(key)) throw new Error(`fake does not model where.${key}`);
  }
  return (r: any): boolean => {
    const p = where[parentKey];
    const parent = r[parentKey];
    if (p) {
      for (const k of Object.keys(p)) {
        if (!["customerId", "customer", "status", "orderId"].includes(k)) {
          throw new Error(`fake does not model where.${parentKey}.${k}`);
        }
      }
      if (parent.customerId !== p.customerId) return false;
      if (p.status?.notIn?.includes(parent.status)) return false;
      if (p.status && "not" in p.status && parent.status === p.status.not) return false;
      if ("orderId" in p && p.orderId === null && parent.orderId !== null) return false;
      if (!walkInOk(p, parent.isWalkIn)) return false;
    }
    if (where.productId && "not" in where.productId && r.productId === null) return false;
    if (where.originalPrice && "not" in where.originalPrice && r.originalPrice === null)
      return false;
    if (where.priceType && "not" in where.priceType && r.priceType === where.priceType.not)
      return false;
    if ("unitLabel" in where && where.unitLabel === null && r.unitLabel !== null) return false;
    return true;
  };
}

function fakeFindMany<T extends Line>(rows: T[], parentKey: "order" | "invoice") {
  return async (args: { where: Record<string, any>; orderBy?: unknown; distinct?: string[] }) => {
    const keep = lineFilter(args.where, parentKey, [
      parentKey,
      "productId",
      "originalPrice",
      "priceType",
      "unitLabel",
    ]);
    let out = rows.filter(keep);
    if (args.orderBy) out = [...out].sort((a, b) => b.updatedAt - a.updatedAt);
    if (args.distinct?.[0] === "productId") {
      const seen = new Set<string>();
      out = out.filter((r) => (seen.has(r.productId) ? false : (seen.add(r.productId), true)));
    }
    return out.map((r) => ({ ...r, updatedAt: new Date(r.updatedAt * 1000) }));
  };
}

const history = (orders: OrderLine[], invoices: InvoiceLine[], customerId = "c1") =>
  loadCustomerPriceHistory(
    {
      orderItem: { findMany: fakeFindMany(orders, "order") },
      invoiceItem: { findMany: fakeFindMany(invoices, "invoice") },
    } as any,
    customerId,
  );

const base: Line = {
  productId: "p1",
  unitPrice: 50,
  originalPrice: 42,
  priceType: PriceType.MANUAL,
  unitLabel: null,
  updatedAt: 1,
};
const orderLine = (over: Partial<OrderLine> = {}): OrderLine => ({
  ...base,
  order: { customerId: "c1", status: OrderStatus.CONFIRMED, isWalkIn: null },
  ...over,
});
const invoiceLine = (over: Partial<InvoiceLine> = {}): InvoiceLine => ({
  ...base,
  invoice: { customerId: "c1", orderId: null, status: InvoiceStatus.SENT, isWalkIn: null },
  ...over,
});

describe("last price paid reads plain-invoice lines (n3 owner ruling)", () => {
  it("a price set on a plain invoice is the customer's last price", async () => {
    expect(
      await history([], [invoiceLine({ unitPrice: 39, priceType: PriceType.DISCOUNTED })]),
    ).toEqual({
      p1: { lastPrice: 39, stickyPrice: null, listPriceAtTime: 42 },
    });
  });

  it("a staff-set (MANUAL) price on a plain invoice is remembered like one on an order", async () => {
    expect(await history([], [invoiceLine({ unitPrice: 55 })])).toEqual({
      p1: { lastPrice: 55, stickyPrice: 55, listPriceAtTime: 42 },
    });
  });

  it("the newest saved line wins across orders and plain invoices, either way round", async () => {
    const olderOrder = orderLine({ unitPrice: 50, updatedAt: 1 });
    const newerInvoice = invoiceLine({
      unitPrice: 39,
      priceType: PriceType.DISCOUNTED,
      updatedAt: 2,
    });
    expect((await history([olderOrder], [newerInvoice])).p1.lastPrice).toBe(39);

    const olderInvoice = invoiceLine({
      unitPrice: 39,
      priceType: PriceType.DISCOUNTED,
      updatedAt: 1,
    });
    const newerOrder = orderLine({ unitPrice: 50, updatedAt: 2 });
    expect(await history([newerOrder], [olderInvoice])).toEqual({
      p1: { lastPrice: 50, stickyPrice: 50, listPriceAtTime: 42 },
    });
  });

  it("counted once: a line billed from an order is never read from its invoice (the order line counts)", async () => {
    // INV-1 was issued from the order; its copy of the line is NEWER and carries a different price
    const billedCopy = invoiceLine({
      unitPrice: 1,
      updatedAt: 9,
      invoice: { customerId: "c1", orderId: "o1", status: InvoiceStatus.SENT, isWalkIn: null },
    });
    expect(await history([orderLine({ unitPrice: 50 })], [billedCopy])).toEqual({
      p1: { lastPrice: 50, stickyPrice: 50, listPriceAtTime: 42 },
    });
    expect(await history([], [billedCopy])).toEqual({});
  });

  it("a VOID plain invoice counts for nothing", async () => {
    const voided = invoiceLine({
      invoice: { customerId: "c1", orderId: null, status: InvoiceStatus.VOID, isWalkIn: null },
    });
    expect(await history([], [voided])).toEqual({});
  });

  it("keeps every order-side exclusion on invoice lines: PROMO, a unit line, no original price, a walk-in, another customer", async () => {
    const rows = [
      invoiceLine({ priceType: PriceType.PROMO }),
      invoiceLine({ unitLabel: "Case" }),
      invoiceLine({ originalPrice: null }),
      invoiceLine({
        invoice: { customerId: "c1", orderId: null, status: InvoiceStatus.SENT, isWalkIn: true },
      }),
      invoiceLine({
        invoice: { customerId: "c2", orderId: null, status: InvoiceStatus.SENT, isWalkIn: null },
      }),
    ];
    expect(await history([], rows)).toEqual({});
  });

  it("a newer excluded invoice line (a Case) never shadows the real pack price", async () => {
    const pack = orderLine({ unitPrice: 50, updatedAt: 1 });
    const newerCase = invoiceLine({ unitLabel: "Case", unitPrice: 450, updatedAt: 2 });
    expect((await history([pack], [newerCase])).p1.lastPrice).toBe(50);
  });

  it("the fake refuses a where key it does not model", async () => {
    await expect(fakeFindMany([], "invoice")({ where: { somethingNew: 1 } })).rejects.toThrow(
      /does not model/,
    );
  });
});
