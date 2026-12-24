import { randomUUID } from "crypto";
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { MovementType } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { applyStockMovements } from "../inventory/stock-movements";
import { applyProductDelete, lockProductsForDelete } from "../products/product-delete-classify";
import { OrdersController } from "../orders/orders.controller";
import { describeDb } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

/** A promise and the call that resolves it. */
function gate() {
  let open!: () => void;
  const passed = new Promise<void>((r) => (open = r));
  return { open, passed };
}

describeDb("W-2949: the stock lock's strength", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let tenantId: string;
  let customerId: string;
  let user: JwtPayload;

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const noop: any = new Proxy(
      {},
      { get: (_t, p) => (p === "then" ? undefined : async () => undefined) },
    );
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
    const slug = assertTestTenant(`qa-w2949-lock-${RUN}`, "product-lock-strength.db.spec.ts");
    tenantId = (await h.prisma.tenant.create({ data: { slug, name: slug } })).id;
    const userId = (
      await h.prisma.user.create({
        data: {
          email: `c-${slug}@example.invalid`,
          username: `c-${slug}`,
          role: "CUSTOMER" as never,
          tenantId,
        },
      })
    ).id;
    const adminId = (
      await h.prisma.user.create({
        data: {
          email: `a-${slug}@example.invalid`,
          username: `a-${slug}`,
          role: "TENANT_ADMIN" as never,
          tenantId,
        },
      })
    ).id;
    user = {
      sub: adminId,
      username: "admin",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    customerId = (
      await h.prisma.customer.create({
        data: { userId, businessName: "Acme Retail", contactName: "Tester", tenantId },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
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
    await h.prisma.$disconnect();
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  const product = async () =>
    (
      await h.prisma.product.create({
        data: {
          name: `P ${randomUUID()}`,
          unit: "ea",
          pricePerUnit: 5,
          currentStock: 100,
          tenantId,
        },
      })
    ).id;

  const tx = <T>(fn: (t: any) => Promise<T>): Promise<T> =>
    h.tenantCtx.run(tenantId, () => h.prisma.tenantTransaction(fn, { timeout: 30_000 }));

  /** A sale's line pointing at the product: what takes the foreign key's KEY SHARE. */
  const saveLine = (productId: string) =>
    h.prisma.order.create({
      data: {
        customerId,
        tenantId,
        status: "DELIVERED",
        subtotal: "5.00",
        total: "5.00",
        lineItems: {
          create: [{ tenantId, productId, qty: 1, unitPrice: "5.00", subtotal: "5.00" }],
        },
      },
    });

  /** True once another backend of this database waits on a lock; false if `done` settles first. */
  async function blocked(done: Promise<unknown>): Promise<boolean> {
    let settled = false;
    done.then(
      () => (settled = true),
      () => (settled = true),
    );
    for (let i = 0; i < 150 && !settled; i++) {
      const [r]: any = await h.prisma.$queryRawUnsafe(
        "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
      );
      if (r.n > 0) return true;
      await new Promise((res) => setTimeout(res, 20));
    }
    return false;
  }

  it("two stock writers of one product wait for each other, a sale's line does not, and stock ends exact", async () => {
    const id = await product();
    const out = (t: any, quantity: number) =>
      applyStockMovements(t, tenantId, [
        { productId: id, type: MovementType.ADJUSTMENT, quantity },
      ]);
    const held = gate();
    const release = gate();
    const first = tx(async (t) => {
      await out(t, -3);
      held.open();
      await release.passed;
    });
    await held.passed;
    const line = saveLine(id);
    expect(await blocked(line)).toBe(false);
    await line;
    const second = tx((t) => out(t, -2));
    const waited = await blocked(second);
    release.open();
    await Promise.all([first, second]);
    expect(waited).toBe(true);
    const row = await h.prisma.product.findUniqueOrThrow({ where: { id } });
    expect(Number(row.currentStock)).toBe(95);
  }, 30_000);

  const remove = (t: any, id: string) =>
    applyProductDelete(t, { tenantId, ids: [id], nameById: new Map([[id, "P"]]), preSoftIds: [] });

  /** A real counter sale of one of the product, delivered at once. */
  const sell = (productId: string): Promise<any> => {
    const none = undefined as never;
    const controller = new OrdersController(h.orders, none, none, none, none);
    const dto = { customerId, items: [{ productId, qty: 1 }], deliveredNow: true };
    return h.tenantCtx.run(tenantId, async () =>
      controller.sell(dto as never, user, `w2949-${randomUUID()}`),
    );
  };

  const lines = async (productId: string) => [
    await h.prisma.orderItem.count({ where: { tenantId, productId } }),
    await h.prisma.invoiceItem.count({ where: { tenantId, productId } }),
  ];

  it("a sale started during a product delete waits for it, is refused, and leaves no line", async () => {
    const id = await product();
    const held = gate();
    const release = gate();
    const del = tx(async (t) => {
      await lockProductsForDelete(t, tenantId, [id]);
      held.open();
      await release.passed;
      return remove(t, id);
    });
    await held.passed;
    const sale = sell(id);
    const outcome = sale.then(
      () => "saved",
      () => "refused",
    );
    const waited = await blocked(sale);
    release.open();
    expect((await del).deleted).toBe(1);
    expect(waited).toBe(true);
    expect(await outcome).toBe("refused");
    expect(await lines(id)).toEqual([0, 0]);
  }, 30_000);

  it("a product delete started while a sale is being saved waits for it and keeps the product", async () => {
    const id = await product();
    const held = gate();
    const release = gate();
    const real = h.prisma.tenantTransaction.bind(h.prisma);
    let paused = false;
    // Holds the sale's own transaction open once it has written its line, just before it commits.
    jest.spyOn(h.prisma, "tenantTransaction").mockImplementation((fn: any, opts?: any) =>
      real(
        async (t: any) => {
          const result = await fn(t);
          if (!paused && (await t.orderItem.count({ where: { productId: id } })) > 0) {
            paused = true;
            held.open();
            await release.passed;
          }
          return result;
        },
        { ...opts, timeout: 30_000 },
      ),
    );
    const sale = sell(id);
    await held.passed;
    const del = tx((t) => remove(t, id));
    const waited = await blocked(del);
    release.open();
    await sale;
    const outcome = await del;
    process.stdout.write(`delete behind a sale: ${JSON.stringify(outcome)}\n`);
    expect(waited).toBe(true);
    expect(outcome.deleted).toBe(0);
    expect(await h.prisma.product.count({ where: { id } })).toBe(1);
    expect(await lines(id)).toEqual([1, 1]);
  }, 30_000);
});
