/**
 * Lead 7328399827 (n3, owner ruling 12-01): a line on a PLAIN invoice (one with no order behind it) counts toward the
 * customer's last price paid, so a price set on a plain invoice is the last price staff see on the next order. A line
 * billed from an order is never read twice: only invoices with no `orderId` are read, and the order line already counts.
 *
 * Like price-history-unit-lines.spec.ts, the Prisma client is a FAKE THAT EVALUATES the `where` and the `orderBy` the
 * query really builds (and throws on a key it does not model), so dropping a filter or flipping a sort turns a case red.
 * Times are whole days (1 = Mon, 2 = Tue, 3 = Wed).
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
  order: {
    customerId: string;
    status: OrderStatus;
    isWalkIn: boolean | null;
    orderDate: number | null;
    createdAt: number;
  };
}
interface InvoiceLine extends Line {
  invoice: {
    customerId: string;
    orderId: string | null;
    status: InvoiceStatus;
    isWalkIn: boolean | null;
    issueDate: number;
  };
}

const day = (n: number) => new Date(Date.UTC(2026, 10, n));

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
        if (!["customerId", "customer", "status", "orderId", "orderDate"].includes(k)) {
          throw new Error(`fake does not model where.${parentKey}.${k}`);
        }
      }
      if (parent.customerId !== p.customerId) return false;
      if (p.status?.notIn?.includes(parent.status)) return false;
      if (p.status && "not" in p.status && parent.status === p.status.not) return false;
      if ("orderId" in p && p.orderId === null && parent.orderId !== null) return false;
      // orders read dated (orderDate not null) and undated (null) apart
      if ("orderDate" in p && p.orderDate === null && parent.orderDate !== null) return false;
      if (p.orderDate && "not" in p.orderDate && parent.orderDate === null) return false;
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
    // Evaluates the sort the query asks for: `updatedAt` and `<parent>.issueDate`/`orderDate`/`createdAt`, each "asc" or "desc", in order.
    const keys = [args.orderBy ?? []].flat() as Array<Record<string, any>>;
    const valueOf = (r: any, k: Record<string, any>): [number, string] => {
      if (k.updatedAt) return [r.updatedAt, k.updatedAt];
      const [field] = Object.keys(k[parentKey] ?? {});
      if (field === "issueDate" || field === "orderDate" || field === "createdAt")
        return [r[parentKey][field], k[parentKey][field]];
      throw new Error(`fake does not model orderBy ${JSON.stringify(k)}`);
    };
    out = [...out].sort((a, b) => {
      for (const k of keys) {
        const [x, dir] = valueOf(a, k);
        const [y] = valueOf(b, k);
        if (x !== y) return dir === "desc" ? y - x : x - y;
      }
      return 0;
    });
    if (args.distinct?.[0] === "productId") {
      const seen = new Set<string>();
      out = out.filter((r) => (seen.has(r.productId) ? false : (seen.add(r.productId), true)));
    }
    return out.map((r: any) => ({
      ...r,
      updatedAt: day(r.updatedAt),
      ...(parentKey === "order"
        ? {
            order: {
              ...r.order,
              orderDate: r.order.orderDate == null ? null : day(r.order.orderDate),
              createdAt: day(r.order.createdAt),
            },
          }
        : { invoice: { ...r.invoice, issueDate: day(r.invoice.issueDate) } }),
    }));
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
  ...over,
  order: {
    customerId: "c1",
    status: OrderStatus.CONFIRMED,
    isWalkIn: null,
    orderDate: null,
    createdAt: 1,
    ...over.order,
  },
});
const invoiceLine = (over: Partial<InvoiceLine> = {}): InvoiceLine => ({
  ...base,
  ...over,
  invoice: {
    customerId: "c1",
    orderId: null,
    status: InvoiceStatus.SENT,
    isWalkIn: null,
    issueDate: 1,
    ...over.invoice,
  },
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

  it("review MAJOR: the newest SALE wins, not the newest touch. Billing an older order does not beat a newer plain invoice", async () => {
    // Mon: order O1, p1 at $55 (MANUAL). Tue: a plain invoice sells p1 at $50 (MANUAL). Wed: O1 is billed, which bumps
    // its line's updatedAt. The last price paid is Tuesday's $50.
    const o1 = orderLine({ unitPrice: 55, updatedAt: 3, order: { createdAt: 1 } as any });
    const tue = invoiceLine({ unitPrice: 50, updatedAt: 2, invoice: { issueDate: 2 } as any });
    expect(await history([o1], [tue])).toEqual({
      p1: { lastPrice: 50, stickyPrice: 50, listPriceAtTime: 42 },
    });
    // and the other way round: a notes edit on an old plain-invoice line never makes its price the newest
    const oldInvoice = invoiceLine({
      unitPrice: 39,
      updatedAt: 9,
      invoice: { issueDate: 1 } as any,
    });
    const thuOrder = orderLine({ unitPrice: 55, updatedAt: 4, order: { createdAt: 4 } as any });
    expect((await history([thuOrder], [oldInvoice])).p1.lastPrice).toBe(55);
  });

  it("an order's business date (orderDate) is its sale date when set, not its entry time", async () => {
    const backDated = orderLine({ unitPrice: 55, order: { orderDate: 1, createdAt: 5 } as any });
    const tue = invoiceLine({ unitPrice: 50, invoice: { issueDate: 2 } as any });
    expect((await history([backDated], [tue])).p1.lastPrice).toBe(50);
  });

  it("among plain invoices the newest issue date wins, whatever was saved last", async () => {
    const tue = invoiceLine({ unitPrice: 50, updatedAt: 2, invoice: { issueDate: 2 } as any });
    const monEditedLater = invoiceLine({
      unitPrice: 39,
      updatedAt: 9,
      invoice: { issueDate: 1 } as any,
    });
    expect((await history([], [monEditedLater, tue])).p1.lastPrice).toBe(50);
  });

  it("on the same sale date the newest save wins, either way round", async () => {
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

  it("among ORDER lines too the newest sale wins: an older order's line, touched later, never beats a newer order", async () => {
    // A: sold Mon, its line bumped Fri by delivery ($55). B: sold Wed, saved Wed ($60).
    const a = orderLine({
      unitPrice: 55,
      updatedAt: 5,
      order: { orderDate: 1, createdAt: 1 } as any,
    });
    const b = orderLine({
      unitPrice: 60,
      updatedAt: 3,
      order: { orderDate: 3, createdAt: 3 } as any,
    });
    expect((await history([a, b], [])).p1.lastPrice).toBe(60);
  });

  it("an older order's line touched later never lets a plain invoice beat the newest order", async () => {
    const a = orderLine({
      unitPrice: 55,
      updatedAt: 5,
      order: { orderDate: 1, createdAt: 1 } as any,
    });
    const b = orderLine({
      unitPrice: 60,
      updatedAt: 3,
      order: { orderDate: 3, createdAt: 3 } as any,
    });
    const tue = invoiceLine({ unitPrice: 50, updatedAt: 2, invoice: { issueDate: 2 } as any });
    expect((await history([a, b], [tue])).p1.lastPrice).toBe(60);
  });

  it("an order with no orderDate sells on its entry time", async () => {
    const a = orderLine({
      unitPrice: 55,
      updatedAt: 5,
      order: { orderDate: 1, createdAt: 1 } as any,
    });
    const b = orderLine({
      unitPrice: 60,
      updatedAt: 3,
      order: { orderDate: 3, createdAt: 3 } as any,
    });
    // an order with no orderDate sells on its entry time, so it ranks against a dated one by that
    const undated = orderLine({
      unitPrice: 62,
      updatedAt: 2,
      order: { orderDate: null, createdAt: 4 } as any,
    });
    expect((await history([a, b, undated], [])).p1.lastPrice).toBe(62);
  });

  it("counted once: a line billed from an order is never read from its invoice (the order line counts)", async () => {
    // INV-1 was issued from the order; its copy of the line is NEWER and carries a different price
    const billedCopy = invoiceLine({
      unitPrice: 1,
      updatedAt: 9,
      invoice: {
        customerId: "c1",
        orderId: "o1",
        status: InvoiceStatus.SENT,
        isWalkIn: null,
        issueDate: 1,
      },
    });
    expect(await history([orderLine({ unitPrice: 50 })], [billedCopy])).toEqual({
      p1: { lastPrice: 50, stickyPrice: 50, listPriceAtTime: 42 },
    });
    expect(await history([], [billedCopy])).toEqual({});
  });

  it("a VOID or DRAFT plain invoice counts for nothing (never a sale / not issued yet)", async () => {
    const voided = invoiceLine({ invoice: { status: InvoiceStatus.VOID } as any });
    const draft = invoiceLine({ invoice: { status: InvoiceStatus.DRAFT } as any });
    expect(await history([], [voided])).toEqual({});
    expect(await history([], [draft])).toEqual({});
  });

  it("a written-off or paid plain invoice still counts: the price was charged", async () => {
    for (const status of [InvoiceStatus.WRITTEN_OFF, InvoiceStatus.PAID, InvoiceStatus.OVERDUE]) {
      expect((await history([], [invoiceLine({ invoice: { status } as any })])).p1.lastPrice).toBe(
        50,
      );
    }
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
