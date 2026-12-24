import { randomUUID } from "crypto";
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { lockProductsForStock } from "../common/product-locks";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { OrdersController } from "./orders.controller";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("W-2949: a sale meeting another sale's stock lock keeps its invoice", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.tenantFeatureConfig.deleteMany(w);
    await h.prisma.tenantConfig.deleteMany(w);
    await h.prisma.returnItem.deleteMany(w);
    await h.prisma.return.deleteMany(w);
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.orderCreditNote.deleteMany({ where: { order: { tenantId } } });
    await h.prisma.creditNoteItem.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.routeRunStop.deleteMany(w);
    await h.prisma.routeRun.deleteMany(w);
    await h.prisma.routeStop.deleteMany(w);
    await h.prisma.route.deleteMany(w);
    await h.prisma.customer.deleteMany(w);
    await h.prisma.product.deleteMany(w);
    await h.prisma.trackedCategory.deleteMany(w);
    await h.prisma.user.deleteMany(w);
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const noop: any = new Proxy(
      {},
      { get: (_t, p) => (p === "then" ? undefined : async () => undefined) },
    );
    // The credit money is under test, so both services get the real one (the harness stubs it).
    const creditNotes = new CreditNotesService(h.prisma, noop, noop, noop, noop);
    const systemConfig = {
      get: async (key: string) => (key === "settings.taxRate" ? "10" : null),
      getAll: async () => ({}),
    };
    Object.assign(h.orders, {
      ledger: noop,
      commissionEngine: noop,
      creditNotes,
      systemConfig,
      policies: { resolve: async () => null },
    });
    Object.assign(h.invoicesService, { creditNotes, featureConfig: h.orders.featureConfig });
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  async function seed() {
    const { prisma } = h;
    const slug = assertTestTenant(`qa-w2949-${RUN}`, "sale-lock-order.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2949 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    const mk = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as never,
            tenantId,
          },
        })
      ).id;
    const user = {
      sub: await mk("a", "TENANT_ADMIN"),
      username: "admin",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const customer = await prisma.customer.create({
      data: {
        userId: await mk("c", "CUSTOMER"),
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
      },
    });
    // Both plain products, so the stock lock takes them in id order: "0…" first.
    const product = async (first: string) =>
      (
        await prisma.product.create({
          data: {
            id: `${first}${randomUUID().slice(1)}`,
            name: `${first} ${slug}`,
            unit: "ea",
            pricePerUnit: 5,
            currentStock: 100,
            tenantId,
          },
        })
      ).id;
    const low = await product("0");
    const high = await product("f");
    return { tenantId, user, customer, low, high };
  }

  it("the sale's invoice lines name the products in the reverse of the lock's order", async () => {
    const t = await seed();
    const { prisma, invoicesService } = h;
    const waiting = async () => {
      const [r]: any = await prisma.$queryRawUnsafe(
        "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
      );
      return r.n as number;
    };
    // The other sale: it holds the first product of the lock's order and asks for the second while
    // this sale's invoice step is waiting (or once it is done, when nothing made it wait).
    let other: Promise<unknown> = Promise.resolve();
    let invoiced = false;
    const real = invoicesService.createInvoiceFromOrder.bind(invoicesService);
    jest.spyOn(invoicesService, "createInvoiceFromOrder").mockImplementation(async (...args) => {
      let holding!: () => void;
      const held = new Promise<void>((r) => (holding = r));
      other = h.tenantCtx.run(t.tenantId, () =>
        prisma.tenantTransaction(async (tx: any) => {
          await lockProductsForStock(tx, t.tenantId, [t.low]);
          holding();
          for (let i = 0; i < 100 && !invoiced && (await waiting()) === 0; i++)
            await new Promise((r) => setTimeout(r, 20));
          await lockProductsForStock(tx, t.tenantId, [t.high]);
        }),
      );
      other.catch(() => undefined); // awaited below
      await held;
      return real(...args).finally(() => (invoiced = true));
    });
    const none = undefined as never;
    const sell = new OrdersController(h.orders, none, none, none, none);
    const dto = {
      customerId: t.customer.id,
      items: [
        { productId: t.high, qty: 2 },
        { productId: t.low, qty: 3 },
      ],
      deliveredNow: true,
    };
    const saved: any = await h.tenantCtx.run(t.tenantId, async () =>
      sell.sell(dto as never, t.user, `w2949-${randomUUID()}`),
    );
    await other; // the other sale got its second product too
    expect(await prisma.invoiceItem.count({ where: { invoiceId: saved.id } })).toBe(2);
    expect(await prisma.order.count({ where: { id: saved.orderId, invoices: { some: {} } } })).toBe(
      1,
    );
  }, 60_000);
});
