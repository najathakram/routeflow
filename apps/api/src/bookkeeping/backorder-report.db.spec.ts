/**
 * W-2476: the Backorder report against real Postgres. The unit spec pins the query's shape; this proves the real read
 * (the tenant-scoped client, the order-side window, the nested line filter) hands back the right lines: live orders by
 * default, delivered ones on `all`, never a cancelled order or line, and another business's backordered line never shown.
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`), run via `npm run local:test:db`; `requireLocalDatabaseUrl()`
 * refuses any non-local host. SAFETY: every tenant is a throwaway `qa-w2476-<run>-<n>-<label>` slug approved by
 * `assertTestTenant`; `afterAll` deletes exactly the rows this run created, in FK order. Acme names only.
 */
import { randomUUID } from "crypto";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { tenantPeriod } from "../common/calendar-date";
import { readBackorderReport } from "./backorder-report";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const FROM = new Date("2026-06-01T00:00:00.000Z");
const TO = new Date("2026-06-30T23:59:59.999Z");
const INSTANTS = { gte: FROM, lt: new Date("2026-07-01T00:00:00.000Z") };
let seq = 0;

describeDb("W-2476: backorder report, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
  });

  afterAll(async () => {
    for (const tenantId of [...tenantIds].reverse()) {
      // eslint-disable-next-line no-await-in-loop
      await cleanup(tenantId).catch((e) => {
        console.warn(`backorder-report.db.spec: cleanup of tenant ${tenantId} failed: ${e}`);
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    await prisma.order.deleteMany({ where: { tenantId } }); // lines go with their order (cascade)
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function seedTenant(label: string) {
    seq += 1;
    const slug = assertTestTenant(`qa-w2476-${RUN}-${seq}-${label}`, "backorder-report.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `W2476 ${slug}` } });
    tenantIds.push(tenant.id);
    return tenant.id;
  }

  async function seedCustomer(tenantId: string, label: string) {
    const slug = `qa-w2476-${RUN}-${label}-${randomUUID()}`;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `Acme ${label}`,
        contactName: label,
        email: `ap-${slug}@example.invalid`,
        tenantId,
      },
    });
    return customer.id;
  }

  const seedProduct = (tenantId: string, name: string) =>
    prisma.product
      .create({ data: { name, unit: "ea", pricePerUnit: "10.00", currentStock: "0", tenantId } })
      .then((p) => p.id);

  type Line = {
    productId?: string | null;
    name?: string;
    qty?: number;
    pieces: number;
    status?: "PENDING" | "CANCELLED";
    lineTenantId?: string | null;
    unitLabel?: string;
    boxes?: number;
    unitPieces?: number;
  };
  async function seedOrder(
    tenantId: string,
    customerId: string,
    o: { status: string; orderDate?: Date | null; createdAt?: Date; lines: Line[] },
  ) {
    seq += 1;
    return prisma.order.create({
      data: {
        customerId,
        tenantId,
        orderNumber: `ORD-W2476-${RUN}-${seq}`,
        status: o.status as never,
        subtotal: "0.00",
        total: "0.00",
        orderDate: o.orderDate === undefined ? new Date("2026-06-10T00:00:00.000Z") : o.orderDate,
        ...(o.createdAt ? { createdAt: o.createdAt } : {}),
        lineItems: {
          create: o.lines.map((l) => ({
            tenantId: l.lineTenantId === undefined ? tenantId : l.lineTenantId,
            productId: l.productId ?? null,
            name: l.name ?? null,
            qty: l.qty ?? 2,
            unitPrice: "10.00",
            subtotal: "20.00",
            status: l.status ?? "PENDING",
            backorderedPieces: l.pieces,
            unitLabel: l.unitLabel ?? null,
            ...(l.boxes === undefined ? {} : { boxes: l.boxes, pieces: l.unitPieces ?? 0 }),
          })),
        },
      } as never,
    });
  }

  const report = (tenantId: string, q: Record<string, unknown> = {}) =>
    tenantCtx.run(tenantId, () =>
      readBackorderReport(prisma.forTenant() as never, {
        fromDate: FROM,
        toDate: TO,
        instants: INSTANTS,
        ...q,
      }),
    );

  it("lists live orders' backordered lines by default; delivered ones only on all; never cancelled orders, drafts or cancelled lines or zero markers", async () => {
    const t = await seedTenant("main");
    const c = await seedCustomer(t, "main");
    const p = await seedProduct(t, "Acme Rice");
    await seedOrder(t, c, {
      status: "CONFIRMED",
      lines: [{ productId: p, pieces: 6, unitLabel: "Case", qty: 576, boxes: 2 }],
    });
    await seedOrder(t, c, { status: "DELIVERED", lines: [{ productId: p, pieces: 4 }] });
    await seedOrder(t, c, { status: "CANCELLED", lines: [{ productId: p, pieces: 9 }] });
    await seedOrder(t, c, { status: "DRAFT", lines: [{ productId: p, pieces: 8 }] });
    await seedOrder(t, c, {
      status: "PENDING",
      lines: [
        { productId: p, pieces: 0 },
        { productId: p, pieces: 5, status: "CANCELLED" },
      ],
    });

    const live = await report(t);
    expect(live.rows.map((r) => r.backorderedPieces)).toEqual([6]);
    expect(live.rows[0]).toMatchObject({
      customerName: "Acme main",
      productName: "Acme Rice",
      qty: 576,
      boxes: 2,
      pieces: 0,
      unitLabel: "Case",
      orderStatus: "CONFIRMED",
    });
    expect(live.truncated).toBe(false);

    const all = await report(t, { status: "all" });
    expect(all.rows.map((r) => r.backorderedPieces).sort()).toEqual([4, 6]);
  });

  it("keeps fractional pieces and shows a free-text line by name", async () => {
    const t = await seedTenant("fraction");
    const c = await seedCustomer(t, "nt");
    await seedOrder(t, c, {
      status: "PENDING",
      lines: [{ name: "Acme custom tray", pieces: 2.5 }],
    });
    const r = await report(t);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toMatchObject({
      productId: null,
      productName: "Acme custom tray",
      backorderedPieces: 2.5,
    });
  });

  it("windows on the order date, and on createdAt when the order has none", async () => {
    const t = await seedTenant("window");
    const c = await seedCustomer(t, "w");
    await seedOrder(t, c, {
      status: "PENDING",
      orderDate: new Date("2026-05-01T00:00:00.000Z"),
      lines: [{ name: "Acme May", pieces: 1 }],
    });
    await seedOrder(t, c, {
      status: "PENDING",
      orderDate: null,
      createdAt: new Date("2026-06-15T12:00:00.000Z"),
      lines: [{ name: "Acme June by createdAt", pieces: 1 }],
    });
    const r = await report(t);
    expect(r.rows.map((x) => x.productName)).toEqual(["Acme June by createdAt"]);
  });

  it("lists an order with no picked date on the tenant's local day, not the UTC day (Chicago, 7:30 PM)", async () => {
    const t = await seedTenant("tz");
    const c = await seedCustomer(t, "tz");
    // Jun 20 7:30 PM Chicago (CDT, UTC-5) = Jun 21 00:30Z: a UTC-day filter on Jun 20 would miss it.
    await seedOrder(t, c, {
      status: "PENDING",
      orderDate: null,
      createdAt: new Date("2026-06-21T00:30:00.000Z"),
      lines: [{ name: "Acme evening", pieces: 1 }],
    });
    const day = tenantPeriod({ fromDay: "2026-06-20", toDay: "2026-06-20" }, "America/Chicago");
    const r = await tenantCtx.run(t, () =>
      readBackorderReport(prisma.forTenant() as never, {
        fromDate: day.days.gte,
        toDate: new Date(day.days.lt.getTime() - 1),
        instants: day.instants,
      }),
    );
    expect(r.rows.map((x) => x.productName)).toEqual(["Acme evening"]);
    const next = tenantPeriod({ fromDay: "2026-06-21", toDay: "2026-06-21" }, "America/Chicago");
    const other = await tenantCtx.run(t, () =>
      readBackorderReport(prisma.forTenant() as never, {
        fromDate: next.days.gte,
        toDate: new Date(next.days.lt.getTime() - 1),
        instants: next.instants,
      }),
    );
    expect(other.rows).toEqual([]);
  });

  it("another business's backordered line never enters the report, even asked for with status all", async () => {
    const mine = await seedTenant("mine");
    const theirs = await seedTenant("theirs");
    const cm = await seedCustomer(mine, "holder");
    const ct = await seedCustomer(theirs, "other");
    const pt = await seedProduct(theirs, "Acme Theirs");
    await seedOrder(mine, cm, { status: "PENDING", lines: [{ name: "Acme Mine", pieces: 7 }] });
    await seedOrder(theirs, ct, { status: "PENDING", lines: [{ productId: pt, pieces: 999 }] });

    const r = await report(mine);
    expect(r.rows.map((x) => x.productName)).toEqual(["Acme Mine"]);
    expect((await report(mine, { status: "all" })).rows.map((x) => x.productName)).toEqual([
      "Acme Mine",
    ]);
    expect((await report(theirs)).rows.map((x) => x.backorderedPieces)).toEqual([999]);
  });
});
