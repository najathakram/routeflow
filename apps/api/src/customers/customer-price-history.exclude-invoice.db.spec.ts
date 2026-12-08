/**
 * W-1870 PR-1 (A2) on real Postgres: the invoice being edited is not its own price history. A Prisma
 * select is proven only by executing it (SA check 10), so every case here runs the service against rows.
 *
 *  (b) an order-less SENT invoice: its line is in the history and the summary until it is excluded;
 *  (c) an order-linked issued sale invoice: it, its order and its sibling invoice of the same order go;
 *  (d) a reverted DRAFT whose order is DELIVERED: the order's open line (the same price) goes with it.
 * Another tenant's invoice id, and an unknown one, leave the body byte-identical to sending no parameter.
 *
 * Collected only by jest.db.config.js (npm run local:test:db). Throwaway `qa-ph-<run>` tenants approved by
 * `assertTestTenant`; afterAll deletes exactly what it made.
 */
import { randomUUID } from "crypto";
import { UserRole } from "@prisma/client";
import { describeDb } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CustomerPriceHistoryService } from "./customer-price-history.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-1870 an edited invoice is not its own history — real Postgres", () => {
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(
    `qa-ph-${run}`,
    "customer-price-history.exclude-invoice.db.spec.ts",
  );
  const slugB = assertTestTenant(
    `qa-ph-${run}b`,
    "customer-price-history.exclude-invoice.db.spec.ts",
  );
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let service: CustomerPriceHistoryService;
  let tenantId = "";
  let tenantIdB = "";
  let customerId = "";
  let customerIdB = "";
  const userIds: string[] = [];
  const product: Record<"b" | "c" | "d", string> = { b: "", c: "", d: "" };
  const inv: Record<string, string> = {};
  const ord: Record<string, string> = {};
  let seq = 0;

  const day = (d: string) => new Date(`${d}T00:00:00.000Z`);

  async function customerOf(tid: string, key: string) {
    const user = await prisma.user.create({
      data: {
        email: `${key}-${run}@example.invalid`,
        username: `${key}-${run}`,
        role: "CUSTOMER",
        tenantId: tid,
      },
    });
    userIds.push(user.id);
    return (
      await prisma.customer.create({
        data: { userId: user.id, businessName: `Acme ${key}`, contactName: key, tenantId: tid },
      })
    ).id;
  }

  async function order(
    tid: string,
    cid: string,
    status: "DELIVERED" | "PENDING",
    lines: unknown[] = [],
  ) {
    seq += 1;
    return (
      await prisma.order.create({
        data: {
          tenantId: tid,
          customerId: cid,
          status,
          total: 0,
          orderNumber: `ORD-W1870-${run}-${seq}`,
          orderDate: day("2026-06-10"),
          ...(lines.length ? { lineItems: { create: lines } } : {}),
        } as never,
      })
    ).id;
  }

  async function invoice(opts: {
    tid?: string;
    cid?: string;
    productId: string;
    price: number;
    issued: string;
    status?: "SENT" | "DRAFT";
    orderId?: string;
  }) {
    seq += 1;
    const tid = opts.tid ?? tenantId;
    return (
      await prisma.invoice.create({
        data: {
          tenantId: tid,
          customerId: opts.cid ?? customerId,
          orderId: opts.orderId,
          invoiceNumber: `W1870-${run}-${seq}`,
          status: opts.status ?? "SENT",
          issueDate: day(opts.issued),
          subtotal: opts.price,
          total: opts.price,
          items: {
            create: [
              {
                tenantId: tid,
                productId: opts.productId,
                description: "Cola",
                qty: 1,
                unitPrice: opts.price,
                subtotal: opts.price,
              } as never,
            ],
          },
        },
      })
    ).id;
  }

  beforeAll(async () => {
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    service = new CustomerPriceHistoryService(prisma);
    tenantId = (await prisma.tenant.create({ data: { slug, name: `PH ${slug}` } })).id;
    tenantIdB = (await prisma.tenant.create({ data: { slug: slugB, name: `PH ${slugB}` } })).id;
    for (const k of ["b", "c", "d"] as const) {
      product[k] = (
        await prisma.product.create({
          data: { tenantId, name: `Acme cola ${k} ${run}`, unit: "pc", pricePerUnit: 4 },
        })
      ).id;
    }
    customerId = await customerOf(tenantId, "c1");
    customerIdB = await customerOf(tenantIdB, "b1");
    // older history at 4.00 on every product: what stays when the edited invoice goes
    for (const k of ["b", "c", "d"] as const) {
      await invoice({ productId: product[k], price: 4, issued: "2026-06-01" });
    }
    // (b) order-less SENT invoice at 5.00
    inv.b = await invoice({ productId: product.b, price: 5, issued: "2026-06-10" });
    // (c) an order and two invoices of it (the edited one and a sibling)
    ord.c = await order(tenantId, customerId, "DELIVERED");
    inv.c = await invoice({
      productId: product.c,
      price: 6,
      issued: "2026-06-10",
      orderId: ord.c,
    });
    inv.cSibling = await invoice({
      productId: product.c,
      price: 6.5,
      issued: "2026-06-11",
      orderId: ord.c,
    });
    // (d) a DELIVERED order with an open line at 7.00, and a reverted DRAFT invoice of it
    ord.d = await order(tenantId, customerId, "DELIVERED", [
      {
        tenantId,
        productId: product.d,
        qty: 3,
        unitPrice: "7",
        subtotal: "21",
        originalPrice: "7",
      } as never,
    ]);
    inv.d = await invoice({
      productId: product.d,
      price: 7,
      issued: "2026-06-10",
      status: "DRAFT",
      orderId: ord.d,
    });
    // another tenant's invoice (its id is sent to this tenant's reads)
    const productB = (
      await prisma.product.create({
        data: { tenantId: tenantIdB, name: `Acme cola other ${run}`, unit: "pc", pricePerUnit: 4 },
      })
    ).id;
    inv.other = await invoice({
      tid: tenantIdB,
      cid: customerIdB,
      productId: productB,
      price: 99,
      issued: "2026-06-12",
    });
  }, 120_000);

  afterAll(async () => {
    const both = { in: [tenantId, tenantIdB].filter(Boolean) };
    await prisma?.invoiceItem.deleteMany({ where: { tenantId: both } });
    await prisma?.invoice.deleteMany({ where: { tenantId: both } });
    await prisma?.orderItem.deleteMany({ where: { tenantId: both } });
    await prisma?.order.deleteMany({ where: { tenantId: both } });
    await prisma?.customer.deleteMany({ where: { tenantId: both } });
    await prisma?.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma?.product.deleteMany({ where: { tenantId: both } });
    await prisma?.tenant.deleteMany({ where: { id: both } });
    await prisma?.$disconnect();
  }, 120_000);

  const history = (k: "b" | "c" | "d", ex: Record<string, string> = {}) =>
    tenantCtx.run(tenantId, () =>
      service.getHistory(customerId, product[k], { role: UserRole.OPERATOR, ...ex }),
    );
  const summary = (k: "b" | "c" | "d", ex: Record<string, string> = {}) =>
    tenantCtx.run(tenantId, () =>
      service.getPriceSummary(customerId, product[k], { role: UserRole.OPERATOR, ...ex }),
    );
  const prices = (r: Awaited<ReturnType<typeof history>>) => r.rows.map((x) => x.unitPrice);
  const lastPrices = (r: Awaited<ReturnType<typeof summary>>, k: "b" | "c" | "d") =>
    r[product[k]]!.last3.map((x) => x.unitPrice);

  it("an edited invoice is not its own history: (b) an order-less SENT invoice", async () => {
    expect(prices(await history("b"))).toEqual([5, 4]);
    expect(lastPrices(await summary("b"), "b")).toEqual([5, 4]);
    const ex = { excludeInvoiceId: inv.b! };
    expect(prices(await history("b", ex))).toEqual([4]);
    expect(lastPrices(await summary("b", ex), "b")).toEqual([4]);
  });

  it("an edited invoice is not its own history: (c) an order-linked sale invoice, its order and its sibling", async () => {
    expect(prices(await history("c"))).toEqual([6.5, 6, 4]);
    expect(lastPrices(await summary("c"), "c")).toEqual([6.5, 6, 4]);
    const ex = { excludeInvoiceId: inv.c! };
    // the sibling invoice of the same order goes too: the same sale, over-excluded on purpose
    expect(prices(await history("c", ex))).toEqual([4]);
    expect(lastPrices(await summary("c", ex), "c")).toEqual([4]);
  });

  it("an edited invoice is not its own history: (d) a reverted DRAFT whose order is DELIVERED", async () => {
    const before = await history("d");
    expect(before.rows.map((r) => [r.source, r.unitPrice])).toContainEqual(["OPEN_ORDER", 7]);
    const after = await history("d", { excludeInvoiceId: inv.d! });
    expect(prices(after)).toEqual([4]);
    expect(after.rows.some((r) => r.source === "OPEN_ORDER")).toBe(false);
  });

  it("another tenant's invoice id, and an unknown one, change nothing (byte-identical body)", async () => {
    const plain = JSON.stringify(await history("b"));
    const plainSummary = JSON.stringify(await summary("b"));
    for (const id of [inv.other!, randomUUID()]) {
      expect(JSON.stringify(await history("b", { excludeInvoiceId: id }))).toBe(plain);
      expect(JSON.stringify(await summary("b", { excludeInvoiceId: id }))).toBe(plainSummary);
    }
  });

  it("both parameters given: both are excluded", async () => {
    const r = await history("c", { excludeOrderId: ord.d!, excludeInvoiceId: inv.c! });
    expect(prices(r)).toEqual([4]);
  });
});
