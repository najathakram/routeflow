/**
 * SA-740 §1 (row 190) - real-Postgres proof of what the mocked unit suites cannot: the walk-in source-sale pin end to end, and
 * that a capture whose source sale is NOT its carrying order takes BOTH order locks (id-sorted, tenant-bound, the set and order
 * `refund()` takes), so a capture and a refund on the same source serialize and never deadlock (red test 8).
 *
 * Every case builds a throwaway `qa-sa740-<run>-<n>` tenant (approved by `assertTestTenant`): a walk-in customer and TWO
 * sales, each a DELIVERED order + invoice + one 10-piece, $10.00 line + a payment of $100.00. Sale A is the NEWEST, sale B
 * is older, so the pre-SA-740 customer-scoped matching would have allocated a return from B's receipt to A.
 *
 * Runs only under `npm run local:test:db` (jest.db.config.js). Written WITHOUT being run in the authoring environment (no DB
 * lane there): the first run must be on the compose Postgres.
 */
import { randomUUID } from "crypto";
import { Client } from "pg";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { waitUntilBlocked } from "../common/testing/blocked-wait";
import { IdempotencyService } from "../common/idempotency.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { InlineReturnsService } from "./inline-returns.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("SA-740 walk-in source sale + capture locks, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let inline: any;
  const tenantIds: string[] = [];
  let seq = 0;
  let numSeq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const numbering = {
      reserveNext: jest.fn().mockImplementation(async () => `N-SA740-${RUN}-${++numSeq}`),
    };
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        { provide: NumberingService, useValue: numbering },
      ],
    }).compile();
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway: anyMethod,
      ledger: mod.get(RegulatedLedgerService),
      creditNotes: mod.get(CreditNotesService),
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, systemConfig),
      idempotency: new IdempotencyService(),
      permissions: new OperatorPermissionsService(prisma),
    });
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.orderCreditNote.deleteMany(where).catch(swallow);
      await prisma.returnItem.deleteMany(where).catch(swallow);
      await prisma.return.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.deliveryMutation.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.stockMovement.deleteMany({ where: { product: { tenantId } } }).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A walk-in with two counter sales of the same product: A (newest) and B (older). W-2663 passes a NAMED customer. */
  async function seed(
    label: string,
    opts: { named?: boolean; priceB?: number; daysB?: number; paidB?: boolean } = {},
  ) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-sa740-${RUN}-${seq}-${label}`,
      "inline-returns-source-sale.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `sa740 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "CUSTOMER",
        tenantId,
        deniedPermissionGroups: ["FINANCE"], // read when it signs in as `staff`
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `walk-in ${label}`,
        contactName: `walk-in ${label}`,
        tenantId,
        isWalkIn: !opts.named,
      } as any,
    });
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: `Widget ${slug}`,
        unit: "each",
        pricePerUnit: 10,
        currentStock: 0,
      } as any,
    });
    // one clock reading, so two sales "on the same day" tie exactly on issueDate
    const now = Date.now();
    const sale = async (tag: "A" | "B", daysAgo: number, price = 10, paid = true) => {
      const issueDate = new Date(now - daysAgo * 86_400_000);
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderNumber: `ORD-SA740-${RUN}-${seq}-${tag}`,
          subtotal: price * 10,
          tax: 0,
          total: price * 10,
          status: "DELIVERED",
          counterSale: !opts.named,
        } as any,
      });
      await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: product.id,
          name: product.name,
          qty: 10,
          unitPrice: price,
          subtotal: price * 10,
        } as any,
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-SA740-${RUN}-${seq}-${tag}`,
          status: paid ? "PAID" : "SENT",
          subtotal: price * 10,
          taxAmount: 0,
          total: price * 10,
          issueDate,
        } as any,
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          productId: product.id,
          description: "Widget",
          qty: 10,
          unitPrice: price,
          subtotal: price * 10,
        },
      });
      if (paid)
        await prisma.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: invoice.id,
            amount: price * 10,
            method: "CASH",
            status: "PAID",
          } as any,
        });
      return order.id;
    };
    const orderA = await sale("A", 0);
    const orderB = await sale("B", opts.daysB ?? 3, opts.priceB, opts.paidB);
    return {
      tenantId,
      userId: user.id,
      customerId: customer.id,
      productId: product.id,
      orderA,
      orderB,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  const staff = (s: Seed) => ({
    sub: s.userId,
    username: "operator",
    role: "OPERATOR" as any,
    status: "ACTIVE" as any,
    forcePasswordChange: false,
    tenantId: s.tenantId,
    tenantSlug: "x",
  });
  const inTenant = (s: Seed, fn: () => Promise<any>): Promise<any> =>
    tenantCtx.run(s.tenantId, fn) as Promise<any>;
  let keySeq = 0;
  const capture = (
    s: Seed,
    pieces: number,
    over: {
      orderId: string;
      sourceOrderId?: string;
      preferOrderId?: string;
      resolution?: "STORE_CREDIT" | "REFUND";
    },
  ) =>
    inTenant(s, () =>
      inline.capture(
        {
          customerId: s.customerId,
          orderId: over.orderId,
          items: [{ productId: s.productId, qty: pieces, boxes: 0, pieces }],
          returnKey: `sa740-${RUN}-${++keySeq}`,
          ...(over.sourceOrderId ? { sourceOrderId: over.sourceOrderId } : {}),
          ...(over.preferOrderId ? { preferOrderId: over.preferOrderId } : {}),
          resolution: over.resolution ?? "REFUND", // W-913: a walk-in return is a refund at the till; these cases test the source sale, not the resolution
        },
        staff(s),
      ),
    );
  const codeOf = (e: any) => e?.getResponse?.()?.code;
  const fail = (p: Promise<unknown>) =>
    p.then(
      () => undefined,
      (e) => e,
    );
  const items = (returnId: string) => prisma.returnItem.findMany({ where: { returnId } });

  it("1. a walk-in return carried on B (no sourceOrderId) is sourced on B, never on the newest sale A", async () => {
    const s = await seed("default-source");
    const r = await capture(s, 2, { orderId: s.orderB });
    const rows = await items(r.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].sourceOrderId).toBe(s.orderB);
    expect(Number(r.creditSubtotal)).toBe(20);
  }, 60_000);

  it("2. an explicit sourceOrderId different from the carrying order is honoured: carried on A, sourced on B", async () => {
    const s = await seed("explicit-source");
    const r = await capture(s, 3, { orderId: s.orderA, sourceOrderId: s.orderB });
    const rows = await items(r.id);
    expect(rows.map((i) => i.sourceOrderId)).toEqual([s.orderB]);
    expect(r.orderId).toBe(s.orderA);
  }, 60_000);

  it("3. a walk-in return of more than the sale had is 409 RETURN_EXCEEDS_SALE and writes nothing", async () => {
    const s = await seed("exceeds");
    const err = await fail(capture(s, 11, { orderId: s.orderB }));
    expect(err?.getStatus?.()).toBe(409);
    expect(codeOf(err)).toBe("RETURN_EXCEEDS_SALE");
    expect(await prisma.return.count({ where: { tenantId: s.tenantId } })).toBe(0);
    expect(
      Number((await prisma.product.findUniqueOrThrow({ where: { id: s.productId } })).currentStock),
    ).toBe(0);
  }, 60_000);

  it("4. a source of another customer's / a missing order is a 400 SOURCE_SALE_INVALID", async () => {
    const s = await seed("invalid");
    const err = await fail(capture(s, 1, { orderId: s.orderA, sourceOrderId: "no-such-order" }));
    expect(err?.getStatus?.()).toBe(400);
    expect(codeOf(err)).toBe("SOURCE_SALE_INVALID");
  }, 60_000);

  // NOTE on proof strength: test 8 is the REAL red pin (it holds B's row lock on a raw session, shows the capture queued behind
  // it through Postgres, and fails on the old carrying-only lock). Test 8b is only a SMOKE race (two calls crossing the
  // same two orders, asserting no deadlock text): it can pass by timing luck, so do NOT count it as proof of the lock order.
  it("8. a capture sourced on B (carried on A) WAITS for another transaction holding B's row lock: it takes the source order lock too", async () => {
    const s = await seed("source-lock");
    const url = requireLocalDatabaseUrl();
    const holder = new Client({ connectionString: url });
    const poller = new Client({ connectionString: url });
    await holder.connect();
    await poller.connect();
    let settled: Promise<any> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM "Order" WHERE id = $1 FOR UPDATE`, [s.orderB]);
      const holderPid = Number((await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      settled = capture(s, 1, { orderId: s.orderA, sourceOrderId: s.orderB }).then(
        (v) => ({ ok: v }),
        (e) => ({ err: e }),
      );
      const blocked = (
        await waitUntilBlocked(poller, { holderPid, timeoutMs: 5_000, intervalMs: 50 })
      ).length;
      expect(blocked).toBeGreaterThan(0); // the capture is queued behind the SOURCE order's lock
      await holder.query("ROLLBACK");
      const outcome = await settled;
      expect(outcome.err).toBeUndefined();
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      if (settled) await settled;
      await holder.end().catch(() => undefined);
      await poller.end().catch(() => undefined);
    }
  }, 60_000);

  it("8b. a capture and a refund that cross the same two orders serialize: neither deadlocks (no 40P01)", async () => {
    const s = await seed("crossing");
    // R1: carried on B, sourced on A (a pending refund) - refund() locks [A, B]
    const pending = await capture(s, 2, {
      orderId: s.orderB,
      sourceOrderId: s.orderA,
      resolution: "REFUND",
    });
    // C: carried on A, sourced on B - captureInTx locks [A, B] the same sorted way
    const results = await Promise.allSettled([
      inTenant(s, () =>
        inline.refund(pending.id, { tender: "CASH", expectedAmount: 20 }, staff(s)),
      ),
      capture(s, 1, { orderId: s.orderA, sourceOrderId: s.orderB }),
    ]);
    for (const r of results) {
      if (r.status === "rejected") {
        const text = `${(r.reason as any)?.code ?? ""} ${(r.reason as any)?.message ?? ""}`;
        expect(text).not.toMatch(/40P01|deadlock/i);
      }
    }
    expect(results.filter((r) => r.status === "fulfilled").length).toBeGreaterThanOrEqual(1);
  }, 60_000);

  // W-2663: a return started on an order's page takes that order's goods first. A preference, never a pin: a named
  // customer, sale A today at $10, sale B three days older at $8 (10 pieces each), the return recorded on B.
  const named = (label: string, extra: Parameters<typeof seed>[1] = {}) =>
    seed(label, { named: true, priceB: 8, ...extra });
  const taken = async (returnId: string) =>
    (await items(returnId))
      .map((i) => [i.sourceOrderId, Number(i.qty), Number(i.subtotal)])
      .sort((a, b) => Number(b[1]) - Number(a[1]));

  it("W-2663 1. the older sale named: its goods, its price, and the quote says the same as the capture", async () => {
    const s = await named("prefer-older");
    const quote = await inTenant(s, () =>
      inline.quoteService.quote(
        {
          customerId: s.customerId,
          items: [{ productId: s.productId, qty: 1, boxes: 0, pieces: 2 }],
          preferOrderId: s.orderB,
        },
        staff(s),
      ),
    );
    expect(quote.subtotal).toBe(16);
    expect(quote.canRefund).toBe(true);
    const r = await capture(s, 2, { orderId: s.orderB, preferOrderId: s.orderB });
    expect(await taken(r.id)).toEqual([[s.orderB, 2, 16]]);
  }, 60_000);

  it("W-2663 2. more than that sale sold: the rest comes from the other sale", async () => {
    const s = await named("prefer-spill");
    const r = await capture(s, 12, { orderId: s.orderB, preferOrderId: s.orderB });
    expect(await taken(r.id)).toEqual([
      [s.orderB, 10, 80],
      [s.orderA, 2, 20],
    ]);
  }, 60_000);

  it("W-2663 3. that sale already fully returned: all from the other sale", async () => {
    const s = await named("prefer-used-up");
    await capture(s, 10, { orderId: s.orderB, preferOrderId: s.orderB });
    const r = await capture(s, 2, { orderId: s.orderB, preferOrderId: s.orderB });
    expect(await taken(r.id)).toEqual([[s.orderA, 2, 20]]);
  }, 60_000);

  it("W-2663 4. two sales on the same day, nothing named: the later created one", async () => {
    const s = await named("same-day", { daysB: 0 }); // same issueDate, B created after A
    // the rewrite moves B's row in the table, so an issueDate-only order no longer happens to return it first
    await prisma.invoice.updateMany({
      where: { orderId: s.orderB },
      data: { createdAt: new Date(Date.now() + 1_000) },
    });
    const r = await capture(s, 2, { orderId: s.orderA });
    expect(await taken(r.id)).toEqual([[s.orderB, 2, 16]]);
  }, 60_000);

  it("W-2663 5. an id that is none of this customer's sales changes nothing and is never refused", async () => {
    const s = await named("prefer-ignored");
    const other = await named("prefer-other");
    for (const preferOrderId of [other.orderB, "no-such-order"]) {
      const r = await capture(s, 1, { orderId: s.orderB, preferOrderId });
      expect(await taken(r.id)).toEqual([[s.orderA, 1, 10]]);
    }
  }, 60_000);

  it("W-2663 5b. a shipped order with a sent invoice goes first too", async () => {
    const s = await named("prefer-shipped", { paidB: false });
    await prisma.order.update({ where: { id: s.orderB }, data: { status: "OUT_FOR_DELIVERY" } });
    const r = await capture(s, 2, {
      orderId: s.orderB,
      preferOrderId: s.orderB,
      resolution: "STORE_CREDIT",
    });
    expect(await taken(r.id)).toEqual([[s.orderB, 2, 16]]);
  }, 60_000);

  /** The sale's bill names its order line, and `shipped` pieces left on that line: the rest was never billed. */
  const wentOut = async (orderId: string, shipped: number) => {
    const line = await prisma.orderItem.findFirstOrThrow({ where: { orderId } });
    await prisma.invoiceItem.updateMany({
      where: { invoice: { orderId } },
      data: { orderItemId: line.id },
    });
    await prisma.orderItem.update({
      where: { id: line.id },
      data: { deliveredQty: shipped, status: "DELIVERED" },
    });
    return line.id;
  };

  it("W-2663 7. the other sale's counted extras wait: the opened order's billed goods come first", async () => {
    const s = await named("prefer-extras");
    const orderItemId = await wentOut(s.orderA, 12);
    await prisma.deliveryMutation.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderA,
        orderItemId,
        productId: s.productId,
        type: "DELIVERED",
        quantityDelivered: 12,
      },
    });
    const r = await capture(s, 2, { orderId: s.orderB, preferOrderId: s.orderB });
    expect(await taken(r.id)).toEqual([[s.orderB, 2, 16]]);
  }, 60_000);

  it("W-2663 8. the opened order's never-billed pieces come before any other sale", async () => {
    const s = await named("prefer-unbilled");
    await wentOut(s.orderB, 12); // went out with 12, no delivery count, billed 10
    const r = await capture(s, 12, { orderId: s.orderB, preferOrderId: s.orderB });
    expect(await taken(r.id)).toEqual([
      [s.orderB, 10, 80],
      [s.orderB, 2, 0],
    ]);
  }, 60_000);

  /** The opened order: 12 ordered, the driver counted 8 delivered, 8 billed at $8. */
  const shortSale = async (label: string) => {
    const s = await named(label);
    const orderItemId = await wentOut(s.orderB, 8);
    await prisma.orderItem.update({ where: { id: orderItemId }, data: { qty: 12 } });
    await prisma.deliveryMutation.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderB,
        orderItemId,
        productId: s.productId,
        type: "DELIVERED",
        quantityDelivered: 8,
      },
    });
    const bill = { invoice: { orderId: s.orderB } };
    await prisma.invoiceItem.updateMany({ where: bill, data: { qty: 8, subtotal: 64 } });
    await prisma.invoice.updateMany({
      where: { orderId: s.orderB },
      data: { subtotal: 64, total: 64 },
    });
    await prisma.invoicePayment.updateMany({ where: bill, data: { amount: 64 } });
    return s;
  };
  const quoted = async (s: Awaited<ReturnType<typeof shortSale>>, pieces: number) =>
    inTenant(s, () =>
      inline.quoteService.quote(
        {
          customerId: s.customerId,
          items: [{ productId: s.productId, qty: 1, boxes: 0, pieces }],
          preferOrderId: s.orderB,
        },
        staff(s),
      ),
    );

  it("W-2663 9. pieces the driver counted as not handed over never come before another sale", async () => {
    const s = await shortSale("prefer-short");
    expect((await quoted(s, 10)).subtotal).toBe(84);
    const r = await capture(s, 10, { orderId: s.orderB, preferOrderId: s.orderB });
    expect(await taken(r.id)).toEqual([
      [s.orderB, 8, 64],
      [s.orderA, 2, 20],
    ]);
  }, 60_000);

  it("W-2663 10. past both bills, the pieces never handed over come last at $0.00", async () => {
    const s = await shortSale("prefer-short-20");
    expect((await quoted(s, 20)).subtotal).toBe(164);
    const r = await capture(s, 20, { orderId: s.orderB, preferOrderId: s.orderB });
    expect(await taken(r.id)).toEqual([
      [s.orderA, 10, 100],
      [s.orderB, 8, 64],
      [s.orderB, 2, 0],
    ]);
  }, 60_000);

  it("W-2663 6. that sale unpaid, a newer one paid: judged on the sale now tied (no cash)", async () => {
    const s = await named("prefer-unpaid", { paidB: false });
    const err = await fail(capture(s, 2, { orderId: s.orderB, preferOrderId: s.orderB }));
    expect(codeOf(err)).toBe("REFUND_NEEDS_PAID_INVOICE");
    const r = await capture(s, 2, {
      orderId: s.orderB,
      preferOrderId: s.orderB,
      resolution: "STORE_CREDIT",
    });
    expect(await taken(r.id)).toEqual([[s.orderB, 2, 16]]);
  }, 60_000);

  // W-3140: the invoice page's door names the sale, not the invoice. One sale, two open invoices, goods only on the newer.
  it("W-3140. goods billed only on the newer invoice: priced from it, the credit lands on the older one", async () => {
    const s = await named("two-invoices", { paidB: false });
    const older = await prisma.invoice.findFirstOrThrow({ where: { orderId: s.orderB } });
    const other = await prisma.product.create({
      data: {
        tenantId: s.tenantId,
        name: `Gadget ${s.tenantId}`,
        unit: "each",
        pricePerUnit: 9,
      } as any,
    });
    const line = { tenantId: s.tenantId, productId: other.id, qty: 10, unitPrice: 9, subtotal: 90 };
    await prisma.orderItem.create({
      data: { ...line, orderId: s.orderB, name: other.name } as any,
    });
    const newer = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId: s.orderB,
        invoiceNumber: `INV-W3140-${RUN}`,
        status: "SENT",
        subtotal: 90,
        taxAmount: 0,
        total: 90,
        issueDate: new Date(),
        items: { create: { ...line, description: "Gadget" } },
      } as any,
    });

    const r = await capture({ ...s, productId: other.id }, 2, {
      orderId: s.orderB,
      preferOrderId: s.orderB,
      resolution: "STORE_CREDIT",
    });

    expect(Number(r.creditSubtotal)).toBe(18);
    const paid = async (invoiceId: string) =>
      (await prisma.invoicePayment.findMany({ where: { invoiceId } })).map((p) => Number(p.amount));
    expect(await paid(older.id)).toEqual([18]);
    expect(await paid(newer.id)).toEqual([]);
  }, 60_000);

  // W-3184: the save's own answer says where the credit went. `staff` is an operator with no finance access here.
  const admin = (s: Seed) => ({ ...staff(s), role: "TENANT_ADMIN" as any });
  const storeCredit = (s: Seed, orderId: string, returnKey: string, user = admin(s), more = {}) =>
    inTenant(s, () =>
      inline.capture(
        {
          customerId: s.customerId,
          orderId,
          preferOrderId: orderId,
          items: [{ productId: s.productId, qty: 2, boxes: 0, pieces: 2 }],
          returnKey,
          resolution: "STORE_CREDIT",
          ...more,
        },
        user,
      ),
    );
  const invoiceOf = (orderId: string) => prisma.invoice.findFirstOrThrow({ where: { orderId } });

  it("W-3184 1. all of it comes off this invoice", async () => {
    const s = await named("line-all", { paidB: false });
    const r = await storeCredit(s, s.orderB, `w3184-${RUN}-1`);
    const { invoiceNumber } = await invoiceOf(s.orderB);
    expect(r.creditLine).toEqual({ used: 16, left: 0, on: [invoiceNumber] });
  }, 60_000);

  it("W-3184 2, 5. split over this and another invoice; without finance, no number", async () => {
    const s = await named("line-split", { paidB: false });
    const [mine, other] = [await invoiceOf(s.orderB), await invoiceOf(s.orderA)];
    const pay = { tenantId: s.tenantId, status: "PAID" };
    await prisma.invoicePayment.create({
      data: { ...pay, invoiceId: mine.id, amount: 74, method: "CASH" } as any,
    });
    const key = `w3184-${RUN}-2`;
    const first = await storeCredit(s, s.orderB, key);
    expect(first.creditLine).toEqual({ used: 6, left: 10, on: [mine.invoiceNumber] });
    // some of what is left is used on another sale's invoice, then the same save is sent again
    await prisma.invoicePayment.create({
      data: {
        ...pay,
        invoiceId: other.id,
        amount: 4,
        method: "CREDIT_NOTE",
        creditNoteId: first.creditNoteId,
      } as any,
    });
    await prisma.creditNote.update({
      where: { id: first.creditNoteId },
      data: { amountUsed: 10 },
    });
    expect((await storeCredit(s, s.orderB, key)).creditLine).toEqual({
      used: 10,
      left: 6,
      on: [mine.invoiceNumber, other.invoiceNumber],
    });
    // without finance: the total, but neither invoice
    expect((await storeCredit(s, s.orderB, key, staff(s))).creditLine).toEqual({
      used: 10,
      left: 6,
      on: [],
    });
  }, 60_000);

  it("W-3184 5b. without finance, two invoices on the order: neither is called 'the' one", async () => {
    const s = await named("line-two", { paidB: false });
    const first = await invoiceOf(s.orderB);
    await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId: s.orderB,
        invoiceNumber: `INV-W3184-${RUN}`,
        status: "SENT",
        subtotal: 0,
        taxAmount: 0,
        total: 0,
        issueDate: new Date(),
      } as any,
    });
    const r = await storeCredit(s, s.orderB, `w3184-${RUN}-5`, staff(s));
    expect(first.orderId).toBe(s.orderB);
    expect(r.creditLine).toEqual({ used: 16, left: 0, on: ["an invoice of this order"] });
  }, 60_000);

  it("W-3184 6. money paid out of the memo is never said to have come off an invoice", async () => {
    const s = await named("line-payout");
    const key = `w3184-${RUN}-6`;
    const first = await storeCredit(s, s.orderA, key);
    // cash paid out raises amountUsed with no invoice use
    await prisma.creditNote.update({ where: { id: first.creditNoteId }, data: { amountUsed: 10 } });
    expect((await storeCredit(s, s.orderA, key)).creditLine).toBeUndefined();
  }, 60_000);

  it("W-3184 7. store credit instead of a refund says the same, and again", async () => {
    const s = await named("line-instead");
    const saved = await capture(s, 2, { orderId: s.orderA, preferOrderId: s.orderA });
    const convert = () => inTenant(s, () => inline.storeCreditInstead(saved.id, admin(s)));
    expect((await convert()).creditLine).toEqual({ used: 0, left: 20, on: [] });
    expect((await convert()).creditLine).toEqual({ used: 0, left: 20, on: [] });
  }, 60_000);

  it("W-3184 3, 4. all of it stays as credit, and the same request again says the same", async () => {
    const s = await named("line-credit");
    const key = `w3184-${RUN}-3`;
    const first = await storeCredit(s, s.orderA, key);
    expect(first.creditLine).toEqual({ used: 0, left: 20, on: [] });
    const again = await storeCredit(s, s.orderA, key);
    expect(again.id).toBe(first.id);
    expect(again.creditLine).toEqual(first.creditLine);
  }, 60_000);

  it("W-3184 8. goods sold on another order: neither order is named without finance", async () => {
    const s = await named("line-sold-elsewhere", { paidB: false });
    const [mine, other] = [await invoiceOf(s.orderB), await invoiceOf(s.orderA)];
    const pay = { tenantId: s.tenantId, status: "PAID" };
    await prisma.invoicePayment.create({
      data: { ...pay, invoiceId: mine.id, amount: 74, method: "CASH" } as any,
    });
    const send = () =>
      storeCredit(s, s.orderB, `w3184-${RUN}-8`, staff(s), { sourceOrderId: s.orderA });
    const first = await send();
    expect(first.creditLine).toEqual({ used: 6, left: 14, on: ["this order's invoice"] });
    await prisma.invoicePayment.create({
      data: {
        ...pay,
        invoiceId: other.id,
        amount: 4,
        method: "CREDIT_NOTE",
        creditNoteId: first.creditNoteId,
      } as any,
    });
    await prisma.creditNote.update({
      where: { id: first.creditNoteId },
      data: { amountUsed: 10 },
    });
    expect((await send()).creditLine).toEqual({ used: 10, left: 10, on: [] });
  }, 60_000);
});
