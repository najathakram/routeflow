/**
 * W-1900, real Postgres: where the money counts after a cut on a PAID invoice. An October 100.00 CASH receipt is cut to 80.00
 * in December (the real order correction, harness of excess-to-credit.db.spec.ts): the cash flow and the dashboard still
 * read October receipts as 100.00 (W-2567: the lowered row plus the credit made from it, on the payment's day), the cut adds
 * nothing to December, the 20.00 is customer credit held, and spending it adds nothing. Acme figures; one throwaway
 * `qa-w1900b-<run>` tenant.
 */
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { Logger } from "@nestjs/common";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { BookkeepingService } from "./bookkeeping.service";
import { readCustomerCreditHeld } from "./customer-credit-held";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { OrdersService } from "../orders/orders.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { InvoicesService } from "../invoices/invoices.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

interface Pay {
  method?: "CASH" | "CHECK";
  status: "PAID" | "PENDING";
  amount: number;
  paidAt?: Date;
}

describeDb("W-1900: receipts and credit held after a cut on a paid invoice", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-w1900b-${run}`, "cut-credit-receipts.db.spec.ts");
  let tenantId = "";
  let adminUserId = "";
  const userIds: string[] = [];
  const customerIds: string[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];
  const invoiceIds: string[] = [];
  const creditNoteIds: string[] = [];
  const PAID_AT = new Date("2026-10-05T10:00:00Z");
  let invoiceLedOn = false;
  const commissionSync = jest.fn().mockResolvedValue(undefined);

  const admin = (): JwtPayload =>
    ({
      sub: adminUserId,
      username: `admin-${run}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;
  const edit = (orderId: string, dto: any) =>
    tenantCtx.run(tenantId, () => orders.updateOrderItems(orderId, dto, admin()));
  const cutDto = (lineId: string, qty: number) => ({
    replaceAll: false,
    items: [{ id: lineId, qty, correctDelivered: true }],
  });

  /** One order, one delivered line (20, office-delivered), a PAID invoice billing 10 (100.00) and a VOID one billing the rest. */
  async function world(o: {
    payments: Pay[];
    walkIn?: boolean;
    counterSale?: boolean;
    invoiceTotalPaid?: boolean;
  }) {
    const n = customerIds.length;
    const u = await raw.user.create({
      data: {
        email: `c${n}-${run}@example.test`,
        username: `c${n}-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    userIds.push(u.id);
    const c = await raw.customer.create({
      data: {
        userId: u.id,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
        ...(o.walkIn ? { isWalkIn: true } : {}),
      } as any,
    });
    customerIds.push(c.id);
    const p = await raw.product.create({
      data: {
        name: `w1900 cola ${run} #${productIds.length + 1}`,
        unit: "ea",
        pricePerUnit: "10.00",
        currentStock: "90",
        tenantId,
      },
    });
    productIds.push(p.id);
    const ord = await raw.order.create({
      data: {
        customerId: c.id,
        tenantId,
        status: "PARTIALLY_DELIVERED",
        subtotal: "200.00",
        total: "200.00",
        ...(o.counterSale ? { counterSale: true } : {}),
        lineItems: {
          create: [
            {
              tenantId,
              productId: p.id,
              qty: 20,
              deliveredQty: 20,
              invoicedQty: 10,
              unitPrice: "10.00",
              subtotal: "200.00",
            },
          ],
        },
      } as any,
      include: { lineItems: true },
    });
    orderIds.push(ord.id);
    const li = ord.lineItems[0];
    await raw.deliveryMutation.create({
      data: {
        orderId: ord.id,
        orderItemId: li.id,
        productId: p.id,
        routeRunStopId: null,
        driverId: null,
        type: "DELIVERED",
        quantityDelivered: 20,
        note: "OFFICE_MARKED",
        tenantId,
      },
    });
    const invs: string[] = [];
    for (const [status, qty] of [
      ["PAID", 10],
      ["VOID", 10],
    ] as const) {
      const t = (qty * 10).toFixed(2);
      const inv = await raw.invoice.create({
        data: {
          tenantId,
          customerId: c.id,
          orderId: ord.id,
          invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
          status,
          subtotal: t,
          total: t,
          items: {
            create: [
              {
                tenantId,
                orderItemId: li.id,
                productId: p.id,
                description: "cola",
                qty,
                unitPrice: "10.00",
                subtotal: t,
              },
            ],
          } as any,
        },
      });
      invoiceIds.push(inv.id);
      invs.push(inv.id);
    }
    const rows: any[] = [];
    for (const [i, pay] of o.payments.entries())
      rows.push(
        await raw.invoicePayment.create({
          data: {
            tenantId,
            invoiceId: invs[0],
            amount: pay.amount.toFixed(2),
            method: pay.method ?? "CASH",
            status: pay.status,
            paidAt: pay.paidAt ?? new Date(PAID_AT.getTime() - i * 60_000),
            ...(pay.method === "CHECK" ? { reference: `${1000 + i}` } : {}),
          } as any,
        }),
      );
    return { o: ord, li, invoiceId: invs[0], customerId: c.id, productId: p.id, rows };
  }

  const snapshot = async (orderId: string) => ({
    order: await raw.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { subtotal: true, total: true, status: true },
    }),
    lines: await raw.orderItem.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    invoices: await raw.invoice.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    payments: await raw.invoicePayment.findMany({
      where: { invoice: { orderId } },
      orderBy: { id: "asc" },
    }),
    advances: await raw.advancePayment.count({ where: { tenantId } }),
    audits: await raw.auditLog.count({ where: { tenantId } }),
  });
  const advancesOf = (customerId: string) =>
    raw.advancePayment.findMany({ where: { customerId }, orderBy: { createdAt: "asc" } });
  const invoiceOf = (id: string) => raw.invoice.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const invoices: any = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes: { settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }) },
      authority: { can: async () => false },
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: { syncInvoiceCommissionSafe: commissionSync },
      logger: new Logger("w1900-invoices"),
    });
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: { emitOrderStatusChanged: jest.fn(), emitOrderCreated: jest.fn() },
      systemConfig,
      featureConfig: { getEffectiveMode: async () => (invoiceLedOn ? "on" : "off") },
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      tenantCtx,
      invoicesService: invoices,
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      creditNotes: {
        settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
        previewOrderCreditRelease: async () => [],
        releaseOrderCreditsInTx: async () => undefined,
      },
      notifications: {
        sendToCustomer: jest.fn().mockResolvedValue(undefined),
        sendToUser: jest.fn().mockResolvedValue(1),
      },
      messaging: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
      oversellReader: { read: async () => false },
    });
    tenantId = (await raw.tenant.create({ data: { slug, name: `w1900 ${slug}` } })).id;
    const a = await raw.user.create({
      data: {
        email: `a-${run}@example.test`,
        username: `a-${run}`,
        role: "TENANT_ADMIN",
        tenantId,
      },
    });
    userIds.push(a.id);
    adminUserId = a.id;
  }, 120_000);

  afterEach(() => {
    invoiceLedOn = false;
  });

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.advancePayment.deleteMany({ where: { customerId: { in: customerIds } } });
    await raw.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.creditNote.deleteMany({ where: { id: { in: creditNoteIds } } });
    await raw.invoicePayment.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
    await raw.invoiceItem.deleteMany({ where: { invoiceId: { in: invoiceIds } } });
    await raw.invoice.deleteMany({ where: { id: { in: invoiceIds } } });
    await raw.orderRevision.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await raw.product.deleteMany({ where: { id: { in: productIds } } });
    await raw.customer.deleteMany({ where: { id: { in: customerIds } } });
    await raw.user.deleteMany({ where: { id: { in: userIds } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  /** The bookkeeping reads only need the tenant-scoped client and the tenant id (the real queries, no collaborators). */
  const books = () =>
    Object.assign(Object.create(BookkeepingService.prototype), {
      prisma,
      requireTenantId: () => tenantId,
    }) as BookkeepingService;
  const inRange = (from: string, to: string) =>
    tenantCtx.run(tenantId, () => books().getCashFlow(from, to));

  const oct = async () => (await inRange("2026-10-01", "2026-10-31")).totalIn;
  const heldOf = async (customerId: string) =>
    (
      await tenantCtx.run(tenantId, () => readCustomerCreditHeld(prisma.forTenant() as never))
    ).rows.find((r) => r.customerId === customerId);

  it("an October 100.00 CASH receipt cut to 80.00 in December still reads 100.00 in October, credit held 20.00", async () => {
    // the dashboard reads "this year", so the day is fixed: the December of the October receipt
    jest.useFakeTimers({
      now: new Date("2026-12-15T12:00:00Z"),
      doNotFake: [
        "nextTick",
        "setImmediate",
        "clearImmediate",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "queueMicrotask",
        "hrtime",
        "performance",
      ],
    });
    const base = await oct(); // the tenant is shared by the tests: every figure is a delta
    const yearReceipts = async () =>
      Number(
        (await tenantCtx.run(tenantId, () => (books() as any).getFinanceDashboard())).monthlySales
          .totalReceipts,
      );
    const dashBase = await yearReceipts();
    const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
    expect((await oct()) - base).toBe(100); // before the cut
    const today = new Date().toISOString().slice(0, 10);
    const thisMonth = () => inRange(`${today.slice(0, 8)}01`, today).then((r) => r.totalIn);
    const monthBase = await thisMonth();
    await edit(w.o.id, cutDto(w.li.id, 8)); // wrong value on master: 409, October stays 100.00
    expect((await oct()) - base).toBe(100);
    expect(await heldOf(w.customerId)).toMatchObject({ advances: 20 });
    expect((await thisMonth()) - monthBase).toBe(0); // the cut adds nothing to the month it was made in
    expect((await yearReceipts()) - dashBase).toBe(100); // the dashboard reads the same rule
    jest.useRealTimers();
  }, 60_000);

  it("spending the 20.00 adds nothing: an advance applied in January reads 0.00 there", async () => {
    const jan = () => inRange("2027-01-01", "2027-01-31").then((r) => r.totalIn);
    const [octBase, janBase] = [await oct(), await jan()];
    const w = await world({ payments: [{ status: "PAID", amount: 100 }] });
    await edit(w.o.id, cutDto(w.li.id, 8));
    const [adv] = await raw.advancePayment.findMany({ where: { customerId: w.customerId } });
    const b = await raw.invoice.create({
      data: {
        tenantId,
        customerId: w.customerId,
        invoiceNumber: `INV-${randomUUID().slice(0, 8)}`,
        status: "SENT",
        subtotal: "20.00",
        total: "20.00",
      },
    });
    invoiceIds.push(b.id);
    await raw.invoicePayment.create({
      data: {
        tenantId,
        invoiceId: b.id,
        amount: "20.00",
        method: "ADVANCE",
        status: "PAID",
        advancePaymentId: adv.id,
        paidAt: new Date("2027-01-15T12:00:00Z"),
      } as any,
    });
    await raw.advancePayment.update({ where: { id: adv.id }, data: { balance: 0 } });
    expect((await jan()) - janBase).toBe(0);
    expect((await oct()) - octBase).toBe(100);
  }, 60_000);

  it("a receipt this week cut today still reads 100.00 in this week's receipts (getSummary)", async () => {
    const week = async () =>
      Number((await tenantCtx.run(tenantId, () => (books() as any).getSummary())).paymentsThisWeek);
    const base = await week();
    const w = await world({
      payments: [{ status: "PAID", amount: 100, paidAt: new Date(Date.now() - 2 * 86_400_000) }],
    });
    expect((await week()) - base).toBe(100); // wrong value on master: the cut is 409, the week keeps 100.00
    await edit(w.o.id, cutDto(w.li.id, 8));
    expect((await week()) - base).toBe(100);
  }, 60_000);

  it("an invoice already 120.00 paid on 100.00, cut to 80.00: October still reads 120.00, the 40.00 is credit", async () => {
    const base = await oct();
    const w = await world({ payments: [{ status: "PAID", amount: 120 }] });
    expect((await oct()) - base).toBe(120);
    await edit(w.o.id, cutDto(w.li.id, 8)); // was 409 heldBy ALREADY_OVERPAID, October kept 120.00
    expect((await oct()) - base).toBe(120);
    // the one payment gave all 40.00, as its own sourced credit; nothing over and nothing due
    const inv = await raw.invoice.findFirstOrThrow({
      where: { id: w.invoiceId },
      include: { payments: true },
    });
    expect([Number(inv.total), inv.status]).toEqual([80, "PAID"]);
    expect(inv.payments.map((p) => [p.status, Number(p.amount)])).toEqual([["PAID", 80]]);
    const credit = await raw.advancePayment.findMany({
      where: { sourcePaymentId: inv.payments[0].id },
    });
    expect(credit.map((c) => [Number(c.amount), Number(c.balance)])).toEqual([[40, 40]]);
  }, 60_000);
});
