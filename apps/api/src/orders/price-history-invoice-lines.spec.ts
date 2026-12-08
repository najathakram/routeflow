/**
 * Lead 7328399827 (n3, owner ruling 12-01): a line on a PLAIN invoice (one with no order behind it) counts toward the
 * customer's last price paid. A line billed from an order is never read twice (only invoices with no `orderId` are read).
 * The newest SALE wins, on the tenant's sale DAY, then by when it was entered, then by line id. `updatedAt` (a touch by
 * billing, delivery or a notes edit) never ranks.
 *
 * Like price-history-unit-lines.spec.ts, the Prisma client is a FAKE THAT EVALUATES the `where` and the `orderBy` the
 * query really builds (and throws on a key it does not model), so dropping a filter or flipping a sort turns a case red.
 * Times are days of Nov 2026 with a fraction for the time of day (2.5 = Tue noon UTC). A whole number is the house day
 * stamp (midnight UTC); a fraction is a real instant (what an invoice converted from an estimate stores, W-1803).
 */
import { InvoiceStatus, OrderStatus, PriceType } from "@prisma/client";
import { loadCustomerPriceHistory } from "./customer-price-history-query";

interface Line {
  id: string;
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
    createdAt: number;
  };
}

const at = (n: number) => new Date(Date.UTC(2026, 10, 1) + Math.round((n - 1) * 86_400_000));
const hours = (h: number) => h / 24;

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
      if ("orderId" in p && p.orderId === null && parent.orderId !== null) return false;
      if ("orderDate" in p && p.orderDate === null && parent.orderDate !== null) return false;
      if (p.orderDate && "not" in p.orderDate && parent.orderDate === null) return false;
      if (!walkInOk(p, parent.isWalkIn)) return false;
    }
    // the candidate window: a line of this product entered at or after the window start
    if (where.OR) {
      const inWindow = (where.OR as Array<Record<string, any>>).some(
        (c) => c.productId === r.productId && at(parent.createdAt) >= c[parentKey].createdAt.gte,
      );
      if (!inWindow) return false;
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
      "OR",
      "productId",
      "originalPrice",
      "priceType",
      "unitLabel",
    ]);
    // Evaluates the sort the query asks for, each "asc" or "desc", in order: the line `id` and `<parent>.createdAt`.
    // `updatedAt` is NOT modelled, so a query that ranks by touch throws here.
    const keys = [args.orderBy ?? []].flat() as Array<Record<string, any>>;
    const valueOf = (r: any, k: Record<string, any>): [number | string, string] => {
      if (k.id) return [r.id, k.id];
      for (const f of ["issueDate", "orderDate"] as const) {
        if (k[parentKey]?.[f]) return [at(r[parentKey][f]).getTime(), k[parentKey][f]];
      }
      if (k[parentKey]?.createdAt)
        return [at(r[parentKey].createdAt).getTime(), k[parentKey].createdAt];
      throw new Error(`fake does not model orderBy ${JSON.stringify(k)}`);
    };
    let out = rows.filter(keep).sort((a, b) => {
      for (const k of keys) {
        const [x, dir] = valueOf(a, k);
        const [y] = valueOf(b, k);
        if (x !== y) return (x < y ? -1 : 1) * (dir === "desc" ? -1 : 1);
      }
      return 0;
    });
    if (args.distinct?.[0] === "productId") {
      const seen = new Set<string>();
      out = out.filter((r) => (seen.has(r.productId) ? false : (seen.add(r.productId), true)));
    }
    return out.map((r: any) => ({
      ...r,
      ...(parentKey === "order"
        ? {
            order: {
              ...r.order,
              orderDate: r.order.orderDate == null ? null : at(r.order.orderDate),
              createdAt: at(r.order.createdAt),
            },
          }
        : {
            invoice: {
              ...r.invoice,
              issueDate: at(r.invoice.issueDate),
              createdAt: at(r.invoice.createdAt),
            },
          }),
    }));
  };
}

const history = (
  orders: OrderLine[],
  invoices: InvoiceLine[],
  opts: { customerId?: string; zone?: string | null } = {},
) =>
  loadCustomerPriceHistory(
    {
      orderItem: { findMany: fakeFindMany(orders, "order") },
      invoiceItem: { findMany: fakeFindMany(invoices, "invoice") },
      customer: { findFirst: async () => ({ tenantId: "t1" }) },
      tenantConfig: { findUnique: async () => ({ timezone: opts.zone ?? null }) },
    } as any,
    opts.customerId ?? "c1",
  );

let seq = 0;
const base = (): Line => ({
  id: `l${String(++seq).padStart(4, "0")}`,
  productId: "p1",
  unitPrice: 50,
  originalPrice: 42,
  priceType: PriceType.MANUAL,
  unitLabel: null,
  updatedAt: 1,
});
const orderLine = (over: Partial<OrderLine> = {}): OrderLine => ({
  ...base(),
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
const invoiceLine = (over: Partial<InvoiceLine> = {}): InvoiceLine => {
  const issueDate = over.invoice?.issueDate ?? 1;
  return {
    ...base(),
    ...over,
    invoice: {
      customerId: "c1",
      orderId: null,
      status: InvoiceStatus.SENT,
      isWalkIn: null,
      issueDate,
      createdAt: issueDate, // entered the day it is dated, unless a case says otherwise
      ...over.invoice,
    },
  };
};
const price = async (...args: Parameters<typeof history>) => (await history(...args)).p1?.lastPrice;

describe("last price paid reads plain-invoice lines (n3 owner ruling)", () => {
  it("a price set on a plain invoice is the customer's last price", async () => {
    expect(
      await history([], [invoiceLine({ unitPrice: 39, priceType: PriceType.DISCOUNTED })]),
    ).toEqual({
      p1: {
        lastPrice: 39,
        stickyPrice: null,
        listPriceAtTime: 42,
        lastDay: "2026-11-01",
        lastUnitsPerBox: null,
      },
    });
  });

  it("a staff-set (MANUAL) price on a plain invoice is remembered like one on an order", async () => {
    expect(await history([], [invoiceLine({ unitPrice: 55 })])).toEqual({
      p1: {
        lastPrice: 55,
        stickyPrice: 55,
        listPriceAtTime: 42,
        lastDay: "2026-11-01",
        lastUnitsPerBox: null,
      },
    });
  });

  it("the newest SALE wins, not the newest touch: billing an older order does not beat a newer plain invoice", async () => {
    // Mon: order, $55. Tue: a plain invoice, $50. Wed: the order is billed, which bumps its line's updatedAt.
    const mon = orderLine({ unitPrice: 55, updatedAt: 3, order: { createdAt: 1 } as any });
    const tue = invoiceLine({ unitPrice: 50, updatedAt: 2, invoice: { issueDate: 2 } as any });
    expect(await price([mon], [tue])).toBe(50);
    // and the other way round: a notes edit on an old plain-invoice line never makes its price the newest
    const oldInvoice = invoiceLine({
      unitPrice: 39,
      updatedAt: 9,
      invoice: { issueDate: 1 } as any,
    });
    const thu = orderLine({ unitPrice: 55, updatedAt: 4, order: { createdAt: 4 } as any });
    expect(await price([thu], [oldInvoice])).toBe(55);
  });

  it("an order's business date (orderDate) is its sale day when set, not its entry time", async () => {
    const backDated = orderLine({ unitPrice: 55, order: { orderDate: 1, createdAt: 5 } as any });
    const tue = invoiceLine({ unitPrice: 50, invoice: { issueDate: 2, createdAt: 2 } as any });
    expect(await price([backDated], [tue])).toBe(50);
  });

  it("among plain invoices the newest issue date wins, whatever was saved last", async () => {
    const tue = invoiceLine({ unitPrice: 50, invoice: { issueDate: 2, createdAt: 2 } as any });
    const monEditedLater = invoiceLine({
      unitPrice: 39,
      updatedAt: 9,
      invoice: { issueDate: 1, createdAt: 1 } as any,
    });
    expect(await price([], [monEditedLater, tue])).toBe(50);
  });

  it("on the same sale day the one entered later wins, either way round", async () => {
    const early = orderLine({ unitPrice: 10, order: { createdAt: 2 + hours(9) } as any });
    const late = invoiceLine({
      unitPrice: 12,
      invoice: { issueDate: 2, createdAt: 2 + hours(15) } as any,
    });
    expect(await price([early], [late])).toBe(12);
    const lateOrder = orderLine({ unitPrice: 10, order: { createdAt: 2 + hours(15) } as any });
    const earlyInvoice = invoiceLine({
      unitPrice: 12,
      invoice: { issueDate: 2, createdAt: 2 + hours(9) } as any,
    });
    expect(await price([lateOrder], [earlyInvoice])).toBe(10);
  });

  it("same day, same instant: the higher line id wins, never the touch", async () => {
    const a = orderLine({ id: "a", unitPrice: 10, updatedAt: 9, order: { createdAt: 2 } as any });
    const b = orderLine({ id: "b", unitPrice: 11, updatedAt: 1, order: { createdAt: 2 } as any });
    expect(await price([a, b], [])).toBe(11);
  });

  it("an order at 09:00 UTC for $10 then a plain invoice later the same day for $12 gives $12", async () => {
    const order = orderLine({ unitPrice: 10, order: { createdAt: 5 + hours(9) } as any });
    const invoice = invoiceLine({
      unitPrice: 12,
      invoice: { issueDate: 5, createdAt: 5 + hours(14) } as any,
    });
    expect(await price([order], [invoice])).toBe(12);
  });

  it("a tenant in New York: an order at 23:00 local the day before, then an invoice entered the next day, gives the invoice", async () => {
    // 23:00 EST on Nov 4 is 04:00 UTC on Nov 5. The invoice is entered at 09:00 EST on Nov 5 (14:00 UTC).
    const order = orderLine({ unitPrice: 10, order: { createdAt: 5 + hours(4) } as any });
    const invoice = invoiceLine({
      unitPrice: 12,
      invoice: { issueDate: 5, createdAt: 5 + hours(14) } as any,
    });
    expect(await price([order], [invoice], { zone: "America/New_York" })).toBe(12);
  });

  it("N1c: a converted invoice at 19:30 New York time is on the tenant's Nov 4, level with an invoice dated Nov 4 and entered later", async () => {
    // 00:30 UTC on Nov 5 is Nov 4 in New York: the same day as the backdated invoice, which was entered later and wins the
    // tie. Read as the UTC date it would be Nov 5 and win.
    const converted = invoiceLine({
      unitPrice: 12,
      invoice: { issueDate: 5 + hours(0.5), createdAt: 5 + hours(0.5) } as any,
    });
    const backdated = invoiceLine({
      unitPrice: 10,
      invoice: { issueDate: 4, createdAt: 8 } as any,
    });
    expect(await price([], [converted, backdated], { zone: "America/New_York" })).toBe(10);
    expect(await price([], [converted, backdated], { zone: null })).toBe(12);
  });

  it("same day, same instant, one on an order and one on a plain invoice: the higher line id wins", async () => {
    const order = orderLine({ id: "z1", unitPrice: 10, order: { createdAt: 3 } as any });
    const invoice = invoiceLine({
      id: "a1",
      unitPrice: 12,
      invoice: { issueDate: 3, createdAt: 3 } as any,
    });
    expect(await price([order], [invoice])).toBe(10);
    const order2 = orderLine({ id: "a2", unitPrice: 10, order: { createdAt: 3 } as any });
    const invoice2 = invoiceLine({
      id: "z2",
      unitPrice: 12,
      invoice: { issueDate: 3, createdAt: 3 } as any,
    });
    expect(await price([order2], [invoice2])).toBe(12);
  });

  it("N1a: a New York tenant: an invoice converted from an estimate (an instant) at 19:30 local, an order at 20:00 local the same evening, gives the order", async () => {
    // 19:30 EST on Nov 4 is 00:30 UTC on Nov 5; the UTC date of that instant is Nov 5, the tenant's day is Nov 4.
    const converted = invoiceLine({
      unitPrice: 12,
      invoice: { issueDate: 5 + hours(0.5), createdAt: 5 + hours(0.5) } as any,
    });
    const order = orderLine({ unitPrice: 10, order: { createdAt: 5 + hours(1) } as any });
    expect(await price([order], [converted], { zone: "America/New_York" })).toBe(10);
  });

  it("N1b: an invoice at the instant 10:00Z and a stamped invoice entered at 15:00 the same day: the later entry wins", async () => {
    const converted = invoiceLine({
      unitPrice: 10,
      invoice: { issueDate: 5 + hours(10), createdAt: 5 + hours(10) } as any,
    });
    const stamped = invoiceLine({
      unitPrice: 12,
      invoice: { issueDate: 5, createdAt: 5 + hours(15) } as any,
    });
    expect(await price([], [converted, stamped])).toBe(12);
  });

  it("three same-day instants and a later stamped invoice: the stamped one wins", async () => {
    const instants = [8, 9, 10].map((h, i) =>
      invoiceLine({
        unitPrice: i + 1,
        invoice: { issueDate: 5 + hours(h), createdAt: 5 + hours(h) } as any,
      }),
    );
    const stamped = invoiceLine({
      unitPrice: 12,
      invoice: { issueDate: 5, createdAt: 5 + hours(16) } as any,
    });
    expect(await price([], [...instants, stamped])).toBe(12);
  });

  it("N2: an order dated 30 days ahead ranks on the day it was entered: it does not pin the price over today's invoice", async () => {
    const ahead = orderLine({
      unitPrice: 10,
      order: { orderDate: 35, createdAt: 5 + hours(9) } as any,
    });
    const today = invoiceLine({
      unitPrice: 12,
      invoice: { issueDate: 5, createdAt: 5 + hours(15) } as any,
    });
    expect(await price([ahead], [today])).toBe(12);
    // and among orders: a later order entered tomorrow beats it, an earlier-entered one does not
    const earlier = orderLine({ unitPrice: 9, order: { createdAt: 4 } as any });
    expect(await price([ahead, earlier], [])).toBe(10);
  });

  it("among ORDER lines the newest sale wins: an older order's line, touched later, never beats a newer order", async () => {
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
    expect(await price([a, b], [])).toBe(60);
    const tue = invoiceLine({ unitPrice: 50, invoice: { issueDate: 2, createdAt: 2 } as any });
    expect(await price([a, b], [tue])).toBe(60);
  });

  it("an order with no orderDate sells on the day it was entered", async () => {
    const a = orderLine({ unitPrice: 55, order: { orderDate: 1, createdAt: 1 } as any });
    const undated = orderLine({ unitPrice: 62, order: { orderDate: null, createdAt: 4 } as any });
    expect(await price([a, undated], [])).toBe(62);
  });

  it("counted once: a line billed from an order is never read from its invoice (the order line counts)", async () => {
    const billedCopy = invoiceLine({
      unitPrice: 1,
      updatedAt: 9,
      invoice: { orderId: "o1", issueDate: 9, createdAt: 9 } as any,
    });
    expect(await price([orderLine({ unitPrice: 50 })], [billedCopy])).toBe(50);
    expect(await history([], [billedCopy])).toEqual({});
  });

  it.each([InvoiceStatus.VOID, InvoiceStatus.DRAFT, InvoiceStatus.WRITTEN_OFF])(
    "a %s plain invoice does not set the price (not a real sale)",
    async (status) => {
      expect(await history([], [invoiceLine({ invoice: { status } as any })])).toEqual({});
      expect(
        await price(
          [orderLine({ unitPrice: 50 })],
          [invoiceLine({ unitPrice: 9, invoice: { status, issueDate: 9, createdAt: 9 } as any })],
        ),
      ).toBe(50);
    },
  );

  it.each([InvoiceStatus.SENT, InvoiceStatus.PAID, InvoiceStatus.OVERDUE])(
    "a %s plain invoice sets the price",
    async (status) => {
      expect(await price([], [invoiceLine({ invoice: { status } as any })])).toBe(50);
    },
  );

  it("a walk-in customer's plain invoice does not set the price", async () => {
    expect(await history([], [invoiceLine({ invoice: { isWalkIn: true } as any })])).toEqual({});
  });

  it("another customer's plain invoice does not set the price", async () => {
    expect(await history([], [invoiceLine({ invoice: { customerId: "c2" } as any })])).toEqual({});
  });

  it("keeps the order-side line exclusions on invoice lines: PROMO, a unit line, no original price", async () => {
    const rows = [
      invoiceLine({ priceType: PriceType.PROMO }),
      invoiceLine({ unitLabel: "Case" }),
      invoiceLine({ originalPrice: null }),
    ];
    expect(await history([], rows)).toEqual({});
  });

  it("the fake refuses a where key it does not model", async () => {
    await expect(fakeFindMany([], "invoice")({ where: { somethingNew: 1 } })).rejects.toThrow(
      /does not model/,
    );
  });
});
