/**
 * B1549 pin: a PO cancelled while its email is going out. On master the cancel committed between the status read and the
 * flip to SENT, so the supplier got the email and the sender then saw a 400. Now the whole send runs under the `po-send`
 * advisory lock, and the cancel (and a draft edit) wait for it, on REAL separate connections.
 *
 *  (a) cancel fired while the email is in flight waits, then lands AFTER the flip: send ends SENT, cancel ends CANCELLED
 *      with `supplierEmailed: true`, and the supplier was emailed exactly once.
 *  (b) a second send fired while the first is in flight is refused with the coded 409 PO_SEND_IN_PROGRESS, no second email.
 *  (c) a draft edit fired while the email is in flight waits too, and then sees a SENT PO.
 *
 * Collected only by `jest.db.config.js` (`.db.spec.ts$`), run via `npm run local:test:db`.
 * `requireLocalDatabaseUrl()` refuses any non-local host. The tenant is a throwaway `qa-po-send-*` slug (assertTestTenant).
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { sendPurchaseOrderEmail, type PoSendEmailDeps } from "./purchase-order-send-email";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settled = (p: Promise<unknown>) => {
  const state = { done: false };
  p.then(
    () => (state.done = true),
    () => (state.done = true),
  );
  return state;
};

describeDb("B1549: PO email send vs cancel and edit: real Postgres", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let inventory: InventoryService;
  let tenantId = "";
  let userId = "";
  let supplierId = "";
  let productId = "";

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();
    inventory = module.get(InventoryService);
    const slug = assertTestTenant(`qa-po-send-${RUN_SUFFIX}`, "purchase-order-send-cancel.race");
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1549 ${slug}` } });
    tenantId = tenant.id;
    userId = (
      await prisma.user.create({
        data: {
          email: `${slug}@example.invalid`,
          username: slug,
          role: "OPERATOR",
          tenantId,
        },
      })
    ).id;
    supplierId = (
      await prisma.supplier.create({
        data: { name: "Acme Supply Co", email: "orders@acme.test", tenantId },
      })
    ).id;
    productId = (
      await prisma.product.create({
        data: { name: "Acme Widget", unit: "ea", pricePerUnit: 10, tenantId },
      })
    ).id;
  });

  afterAll(async () => {
    try {
      const pos = await prisma.purchaseOrder.findMany({
        where: { tenantId },
        select: { id: true },
      });
      await prisma.purchaseOrderItem.deleteMany({ where: { poId: { in: pos.map((p) => p.id) } } });
      await prisma.purchaseOrder.deleteMany({ where: { tenantId } });
      await prisma.product.deleteMany({ where: { tenantId } });
      await prisma.supplier.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error("B1549 spec cleanup failed:", e);
    }
    await _resetLockPoolForTests();
    await prisma.$disconnect();
  });

  const inTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);

  /** A draft PO, and send deps whose email blocks until `release()`; `entered` resolves once the email is in flight. */
  async function draftWithHeldEmail() {
    const po = await inTenant(() =>
      inventory.createPurchaseOrder(
        { supplierId, items: [{ productId, qty: 2, unitCost: 3 }] },
        userId,
      ),
    );
    let release!: () => void;
    let markEntered!: () => void;
    const entered = new Promise<void>((r) => (markEntered = r));
    const send = jest.fn(
      () =>
        new Promise((resolve) => {
          markEntered();
          release = () => resolve({ delivered: true, transport: "smtp" });
        }),
    );
    const deps = {
      prisma,
      inventory,
      emailService: { isEmailConfigured: async () => true, send },
      pdf: {
        loadTenant: async () => ({ businessName: "Acme Foods" }),
        render: async () => Buffer.from("%PDF"),
      },
    } as unknown as PoSendEmailDeps;
    return { po, deps, send, entered, release: () => release() };
  }

  it("(a) a cancel fired while the email is in flight waits, then lands after the flip", async () => {
    const { po, deps, send, entered, release } = await draftWithHeldEmail();
    const sending = inTenant(() => sendPurchaseOrderEmail(deps, po.id));
    await entered;
    const cancelling = inTenant(() => inventory.cancelPurchaseOrder(po.id));
    const cancelState = settled(cancelling);
    await sleep(500);
    expect(cancelState.done).toBe(false);
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: po.id } })).status).toBe(
      "DRAFT",
    );
    release();
    const sent = await sending;
    const cancelled = await cancelling;
    expect(sent.status).toBe("SENT");
    expect(cancelled.status).toBe("CANCELLED");
    expect(cancelled.supplierEmailed).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("(b) a second send while the first is in flight is a coded 409 and emails once", async () => {
    const { po, deps, send, entered, release } = await draftWithHeldEmail();
    const first = inTenant(() => sendPurchaseOrderEmail(deps, po.id));
    await entered;
    const second = await inTenant(() => sendPurchaseOrderEmail(deps, po.id)).catch((e) => e);
    expect(second.getStatus()).toBe(409);
    expect(second.getResponse().code).toBe(API_ERROR_CODES.PO_SEND_IN_PROGRESS);
    release();
    expect((await first).status).toBe("SENT");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("(c) a draft edit fired while the email is in flight waits, then sees a SENT PO", async () => {
    const { po, deps, entered, release } = await draftWithHeldEmail();
    const sending = inTenant(() => sendPurchaseOrderEmail(deps, po.id));
    await entered;
    const editing = inTenant(() =>
      inventory.updatePurchaseOrder(po.id, { notes: "Dock 3" } as never, userId),
    );
    const editState = settled(editing);
    await sleep(500);
    expect(editState.done).toBe(false);
    release();
    await sending;
    const edited = await editing;
    expect(edited.status).toBe("SENT");
  });
});
