/**
 * B1659 A-16 / A-17 (panel decision 2026-12-04, R9): an add-on approved at the door (`approveChangeRequestAtStop`)
 * asks the same reach rule as an edit, under the Order lock in the approve transaction:
 *  - A-16: the order's sole DRAFT belongs to a delivery batch (a drop's invoice the door rebuild would restate): 409
 *    ORDER_INVOICES_NEED_REVIEW, nothing written, the request still PENDING.
 *  - A-17: a lone 6-of-10 partial DRAFT (all linked): the add-on saves, the DRAFT stays the 6-unit partial
 *    (`shortDraftIsPartial`), and the add-on stays an un-invoiced remainder; never a DRAFT rebuilt to 10 plus the add-on.
 *
 * Real Postgres, a REAL OrdersService AND a REAL InvoicesService (the b1607 harness, with the at-stop wiring of
 * a2-at-stop-change-qty-stored-pack.db.spec.ts). Collected only by jest.db.config.js.
 * SAFETY: one throwaway `qa-b1659d-<run>` tenant approved by `assertTestTenant`; `afterAll` deletes the rows this run
 * created. Dummy data only.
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
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { OrdersService } from "./orders.service";
import { PolicyService } from "../policy/policy.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { InvoicesService } from "../invoices/invoices.service";
import { captureProductsReturn } from "./testing/capture-products-return";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("B1659: a door add-on asks the reach rule before it writes", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-b1659d-${run}`, "change-request-door.b1659.db.spec.ts");
  let tenantId = "";
  let customerId = "";
  let driverUserId = "";
  let driverId = "";
  let n = 0;
  const userIds: string[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];
  const routeIds: string[] = [];
  const runIds: string[] = [];

  const driver = (): JwtPayload =>
    ({
      sub: driverUserId,
      username: `d-${run}`,
      role: "DRIVER",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    }) as JwtPayload;

  async function product(): Promise<string> {
    n += 1;
    const p = await raw.product.create({
      data: {
        tenantId,
        name: `b1659d cola ${run}-${n}`,
        unit: "ea",
        pricePerUnit: 10,
        currentStock: 1000,
      } as any,
    });
    productIds.push(p.id);
    return p.id;
  }

  /** An OUT_FOR_DELIVERY order on an IN_PROGRESS run: one 10 x 10.00 line, 6 billed on a DRAFT (in a batch if asked), or all 10 on a mirror DRAFT. */
  async function seed(opts: { batch: boolean; mirror?: boolean; customer?: string }) {
    const cust = opts.customer ?? customerId;
    const pid = await product();
    const order = await raw.order.create({
      data: {
        tenantId,
        customerId: cust,
        status: "OUT_FOR_DELIVERY",
        orderNumber: `ORD-B1659D-${run}-${n}`,
        subtotal: 100,
        tax: 0,
        total: 100,
      } as any,
    });
    orderIds.push(order.id);
    const line = await raw.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: pid,
        qty: 10,
        invoicedQty: opts.mirror ? 0 : 6, // a mirror bills the whole line and counts nothing as invoiced
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    const route = await raw.route.create({ data: { name: `r-${run}-${n}`, tenantId } as any });
    routeIds.push(route.id);
    const routeStop = await raw.routeStop.create({
      data: { tenantId, routeId: route.id, stopNumber: 1, customerId: cust } as any,
    });
    const rr = await raw.routeRun.create({
      data: {
        tenantId,
        routeId: route.id,
        scheduledDate: new Date("2026-12-04T00:00:00.000Z"),
        status: "IN_PROGRESS" as any,
        driverId,
      },
    });
    runIds.push(rr.id);
    const stop = await raw.routeRunStop.create({
      data: {
        tenantId,
        routeRunId: rr.id,
        routeStopId: routeStop.id,
        stopNumber: 1,
        status: "PENDING" as any,
      } as any,
    });
    await raw.order.update({
      where: { id: order.id },
      data: { routeRunId: rr.id, routeRunStopId: stop.id },
    });
    const batch = opts.batch
      ? await raw.deliveryBatch.create({
          data: { tenantId, customerId: cust, routeRunStopId: stop.id, driverId },
        })
      : null;
    const inv = await raw.invoice.create({
      data: {
        tenantId,
        customerId: cust,
        orderId: order.id,
        deliveryBatchId: batch?.id ?? null,
        invoiceNumber: `INV-B1659D-${run}-${n}`,
        status: "DRAFT",
        subtotal: opts.mirror ? 100 : 60,
        total: opts.mirror ? 100 : 60,
        items: {
          create: [
            {
              tenantId,
              orderItemId: line.id,
              productId: pid,
              description: "cola",
              qty: opts.mirror ? 10 : 6,
              unitPrice: 10,
              subtotal: opts.mirror ? 100 : 60,
            },
          ],
        } as any,
      },
    });
    const addOn = await product();
    const cr = await raw.changeRequest.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: addOn,
        routeRunStopId: stop.id,
        type: "ADD_ITEM" as any,
        requestedByRole: "DRIVER",
        payload: { productId: addOn, qty: 2, boxes: null, pieces: null, productName: "Add-on" },
      } as any,
    });
    return { orderId: order.id, invoiceId: inv.id, crId: cr.id, addOn, batchId: batch?.id ?? null };
  }

  const approve = (crId: string) =>
    tenantCtx.run(tenantId, () => orders.approveChangeRequestAtStop(crId, driver()));
  const snapshot = async (orderId: string) => ({
    order: await raw.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { subtotal: true, total: true },
    }),
    lines: await raw.orderItem.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    invoices: await raw.invoice.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    items: await raw.invoiceItem.findMany({
      where: { invoice: { orderId } },
      orderBy: { id: "asc" },
    }),
  });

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
      commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
      logger: new Logger("b1659d-invoices"),
    });
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: {
        emitOrderCreated: jest.fn(),
        emitUrgentOrder: jest.fn(),
        emitOrderStatusChanged: jest.fn(),
        emitLowStock: jest.fn(),
      },
      notifications: {
        sendToCustomer: jest.fn().mockResolvedValue(undefined),
        sendToUser: jest.fn().mockResolvedValue(1),
      },
      messaging: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
      systemConfig,
      entitlements: { hasFlag: async () => true },
      sellingRestrictions: {
        getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
        assertLinesSellable: async () => undefined,
      },
      authGuard: { assertAuthorizedOrThrow: async () => undefined },
      promotionsService: { activeForCatalog: async () => [] },
      tenantCtx,
      invoicesService: invoices,
      creditNotes: {
        settleOrderCreditsInTx: async () => ({ applied: 0, unapplied: 0 }),
        previewOrderCreditRelease: async () => [],
        releaseOrderCreditsInTx: async () => undefined,
      },
      logger: new Logger(OrdersService.name),
      inlineReturns: {},
      oversellReader: { read: async () => false },
      policies: new PolicyService(prisma), // W-1963 C3: credit.limitMode (block below; only a customer WITH a limit is judged)
    });
    tenantId = (await raw.tenant.create({ data: { slug, name: `B1659D ${slug}` } })).id;
    const buyer = await raw.user.create({
      data: { email: `b-${run}@example.test`, username: `b-${run}`, role: "CUSTOMER", tenantId },
    });
    userIds.push(buyer.id);
    customerId = (
      await raw.customer.create({
        data: { userId: buyer.id, businessName: "Acme Test", contactName: "Tester", tenantId },
      })
    ).id;
    const du = await raw.user.create({
      data: { email: `d-${run}@example.test`, username: `d-${run}`, role: "DRIVER", tenantId },
    });
    userIds.push(du.id);
    driverUserId = du.id;
    driverId = (await raw.driver.create({ data: { userId: du.id, tenantId } as any })).id;
    const au = await raw.user.create({
      data: {
        email: `a-${run}@example.test`,
        username: `a-${run}`,
        role: "TENANT_ADMIN",
        tenantId,
      },
    });
    userIds.push(au.id);
    adminUserId = au.id;
    // `block` is not writable through the API by design: stored the way the C3 race specs store it.
    await raw.policyValue.create({
      data: {
        tenantId,
        key: "credit.limitMode",
        scopeType: "TENANT",
        value: "block",
        reason: "door spec",
      },
    });
    orders.policies.invalidate(tenantId);
  }, 120_000);

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.changeRequest.deleteMany({ where: { tenantId } });
    await raw.orderCreditNote.deleteMany({ where: { tenantId } });
    await raw.creditNoteItem.deleteMany({ where: { tenantId } });
    await raw.creditNote.deleteMany({ where: { tenantId } });
    await raw.returnItem.deleteMany({ where: { tenantId } });
    await raw.return.deleteMany({ where: { tenantId } });
    await raw.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
    await raw.invoiceItem.deleteMany({ where: { tenantId } });
    await raw.invoice.deleteMany({ where: { tenantId } });
    await raw.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.deliveryBatch.deleteMany({ where: { tenantId } });
    await raw.orderRevision.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.trackedCategory.deleteMany({ where: { tenantId } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.routeRunStop.deleteMany({ where: { routeRunId: { in: runIds } } });
    await raw.routeRun.deleteMany({ where: { id: { in: runIds } } });
    await raw.routeStop.deleteMany({ where: { routeId: { in: routeIds } } });
    await raw.route.deleteMany({ where: { id: { in: routeIds } } });
    await raw.driver.deleteMany({ where: { tenantId } });
    await raw.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await raw.product.deleteMany({ where: { id: { in: productIds } } });
    await raw.customer.deleteMany({ where: { tenantId } });
    await raw.policyValue.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { id: { in: userIds } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  it("A-16 a door add-on on a sole DRAFT that belongs to a delivery batch: 409, nothing written", async () => {
    const s = await seed({ batch: true });
    const before = await snapshot(s.orderId);
    const err: any = await approve(s.crId).catch((e) => e);
    // Wrong value on master: approved (200), the batch DRAFT left unchanged while the order grew.
    expect(err?.response?.code).toBe("ORDER_INVOICES_NEED_REVIEW");
    expect(await snapshot(s.orderId)).toEqual(before);
    expect((await raw.changeRequest.findUniqueOrThrow({ where: { id: s.crId } })).status).toBe(
      "PENDING",
    );
  }, 60_000);

  it("N-5 (lens-1636): the refusal on a batch DRAFT names CHANGE_INVOICE, in the invoice-editor words", async () => {
    const s = await seed({ batch: true });
    const err: any = await approve(s.crId).catch((e) => e);
    // Wrong value on master: no nextStep, and the "update it from the order" sentence the sheet refuses (BATCH).
    expect({ nextStep: err?.response?.nextStep, message: err?.response?.message }).toEqual({
      nextStep: "CHANGE_INVOICE",
      message:
        "Not saved. Changes to this order can't reach its invoices. Make the change on the invoice itself.",
    });
  }, 60_000);

  it("A-17 a door add-on on a lone 6-of-10 partial DRAFT: saved, the DRAFT stays the partial, the add-on un-invoiced", async () => {
    const s = await seed({ batch: false });
    await approve(s.crId);
    const draft = await raw.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    const added = await raw.orderItem.findFirstOrThrow({
      where: { orderId: s.orderId, productId: s.addOn },
    });
    // Wrong value on master: the DRAFT rebuilt to 10 plus the add-on (120.00), 4 units over-billed.
    expect({
      draft: Number(draft.total).toFixed(2),
      addedInvoiced: Number(added.invoicedQty),
    }).toEqual({
      draft: "60.00",
      addedInvoiced: 0,
    });
  }, 60_000);

  it("A-17b (lens-0840) a door add-on on a pre-delivery MIRROR draft: the mirror is rebuilt to the order total, not kept short", async () => {
    const s = await seed({ batch: false, mirror: true });
    await approve(s.crId);
    const draft = await raw.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    // Wrong value with an unconditional shortDraftIsPartial: the mirror (10 x 10.00) read as short beside the order the door
    // had just grown, so it stayed 100.00 while the order became 120.00.
    expect({
      order: Number(
        (await raw.order.findUniqueOrThrow({ where: { id: s.orderId } })).total,
      ).toFixed(2),
      draft: Number(draft.total).toFixed(2),
    }).toEqual({ order: "120.00", draft: "120.00" });
  }, 60_000);

  it("W-1963 C3: a busy customer-credit lock answers the coded 503 at the door; the order, stop and request are unchanged", async () => {
    const buyer = await raw.user.create({
      data: {
        email: `lim-${run}@example.test`,
        username: `lim-${run}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    userIds.push(buyer.id);
    const limited = (
      await raw.customer.create({
        data: {
          userId: buyer.id,
          businessName: "Acme Limited",
          contactName: "Tester",
          tenantId,
          creditLimit: "1000.00",
        },
      })
    ).id;
    const s = await seed({ batch: false, customer: limited });
    const state = async () => ({
      ...(await snapshot(s.orderId)),
      stop: await raw.routeRunStop.findMany({
        where: { routeRunId: { in: runIds } },
        orderBy: { id: "asc" },
      }),
      cr: await raw.changeRequest.findUniqueOrThrow({ where: { id: s.crId } }),
    });
    const before = await state();
    const holder = await pool.connect();
    let err: any;
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('customer-credit'), hashtext($1))", [
        `${tenantId}:${limited}`,
      ]);
      err = await approve(s.crId).catch((e) => e);
    } finally {
      await holder
        .query("SELECT pg_advisory_unlock(hashtext('customer-credit'), hashtext($1))", [
          `${tenantId}:${limited}`,
        ])
        .catch(() => undefined);
      holder.release();
    }
    expect(err?.getStatus?.()).toBe(503);
    expect(err?.getResponse?.()).toMatchObject({ code: "LOCK_UNAVAILABLE" });
    expect(await state()).toEqual(before);
    expect(before.cr.status).toBe("PENDING");
  }, 60_000);

  // --- W-2610: the credit floor at the stop ------------------------------------------------------------------------------

  let adminUserId = "";
  const admin = (): JwtPayload => ({ ...driver(), sub: adminUserId, role: "TENANT_ADMIN" });

  /**
   * A SENT mirror of the 10 x 10.00 line, a credit memo (issued, not applied) of 2 naming its invoice line, and a pending
   * CHANGE_QTY to `newQty`. `free`: the line was sold with 1 unit free (90.00 on the order, the invoice and the line).
   */
  async function seedCredited(
    newQty: number,
    opts: { free?: boolean; memo?: number; uncited?: boolean; remove?: boolean } = {},
  ) {
    const s = await seed({ batch: false, mirror: true });
    const line = await raw.orderItem.findFirstOrThrow({ where: { orderId: s.orderId } });
    const total = opts.free ? 90 : 100;
    if (opts.free) {
      await raw.orderItem.update({
        where: { id: line.id },
        data: { promoFreeUnits: 1, subtotal: total },
      });
      await raw.order.update({ where: { id: s.orderId }, data: { subtotal: total, total } });
      await raw.invoiceItem.updateMany({
        where: { invoiceId: s.invoiceId },
        data: { subtotal: total },
      });
    }
    await raw.invoice.update({
      where: { id: s.invoiceId },
      data: { status: "SENT", subtotal: total, total },
    });
    const item = await raw.invoiceItem.findFirstOrThrow({ where: { invoiceId: s.invoiceId } });
    await raw.creditNote.create({
      data: {
        tenantId,
        customerId,
        invoiceId: s.invoiceId,
        creditNoteNumber: `CN-W2610-${run}-${n}`,
        amount: opts.memo ?? 20,
        status: "ISSUED",
        items: {
          create: [
            {
              tenantId,
              invoiceItemId: opts.uncited ? null : item.id,
              qty: 2,
              amount: opts.memo ?? 20,
            },
          ],
        },
      },
    });
    const cr = await raw.changeRequest.create({
      data: {
        tenantId,
        orderId: s.orderId,
        type: (opts.remove ? "REMOVE_ITEM" : "CHANGE_QTY") as any,
        requestedByRole: "DRIVER",
        orderItemId: line.id,
        payload: { orderItemId: line.id, newQty },
      } as any,
    });
    return { ...s, crId: cr.id, lineId: line.id };
  }
  const approveAs = (crId: string, who: JwtPayload) =>
    tenantCtx.run(tenantId, () => orders.approveChangeRequestAtStop(crId, who));
  const crStatus = async (id: string) =>
    (await raw.changeRequest.findUniqueOrThrow({ where: { id } })).status;
  async function expectFloorRefusal(
    s: { orderId: string; crId: string },
    who: JwtPayload,
    by: string,
  ) {
    const before = await snapshot(s.orderId);
    const err: any = await approveAs(s.crId, who).catch((e) => e);
    // Wrong value before W-2610: approved (200) and the invoice line cut below the credit memo.
    expect({ code: err?.response?.code, by: err?.response?.by }).toEqual({
      code: "ORDER_EDIT_BELOW_CREDIT",
      by,
    });
    expect(await snapshot(s.orderId)).toEqual(before);
    expect(await crStatus(s.crId)).toBe("PENDING");
    expect(before.invoices.map((i) => [i.status, Number(i.total)])).toEqual([["SENT", 100]]);
  }

  it("W-2610 a driver's cut below the credited quantity is refused: request PENDING, invoice still SENT", async () => {
    await expectFloorRefusal(await seedCredited(1), driver(), "qty");
  }, 60_000);

  it("W-2610 an admin's cut of a credited line is refused (staff: any cut)", async () => {
    await expectFloorRefusal(await seedCredited(8), admin(), "lowered");
  }, 60_000);

  it("W-2610 a memo naming no line refuses a driver's cut", async () => {
    await expectFloorRefusal(await seedCredited(8, { uncited: true }), driver(), undefined as any);
  }, 60_000);

  it("W-2610 a memo made with products (no invoice on it), on a taxed sale, is refused at the stop", async () => {
    const s = await seed({ batch: false, mirror: true });
    const line = await raw.orderItem.findFirstOrThrow({ where: { orderId: s.orderId } });
    await raw.order.update({ where: { id: s.orderId }, data: { tax: 10, total: 110 } });
    await raw.invoice.update({
      where: { id: s.invoiceId },
      data: { status: "SENT", taxAmount: 10, total: 110 },
    });
    await raw.invoiceItem.updateMany({
      where: { invoiceId: s.invoiceId },
      data: { taxRate: 0.1 },
    });
    // a SECOND sale of the same product to the same buyer: the return may tie to either
    const other = await raw.order.create({
      data: {
        tenantId,
        customerId,
        status: "DELIVERED",
        orderNumber: `ORD-B1659D-${run}-${n}-2`,
        subtotal: 100,
        total: 100,
      } as any,
    });
    orderIds.push(other.id);
    const otherLine = { orderItemId: null, productId: line.productId, description: "acme line" };
    await raw.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: other.id,
        invoiceNumber: `INV-B1659D-${run}-${n}-2`,
        status: "SENT",
        subtotal: 100,
        total: 100,
        items: { create: [{ ...otherLine, tenantId, qty: 10, unitPrice: 10, subtotal: 100 }] },
      } as any,
    });
    const admin = { ...driver(), role: "TENANT_ADMIN" } as JwtPayload;
    // 19 of the 20 sold: at least 9 of them are this order's
    await captureProductsReturn(
      prisma,
      tenantCtx,
      { tenantId, customerId, principal: admin },
      other.id, // saved with the OTHER sale, so the store credit settles there, not on this order's invoice
      line.productId!,
      19,
    );
    const cr = await raw.changeRequest.create({
      data: {
        tenantId,
        orderId: s.orderId,
        type: "CHANGE_QTY" as any,
        requestedByRole: "DRIVER",
        orderItemId: line.id,
        payload: { orderItemId: line.id, newQty: 1 },
      } as any,
    });
    const before = await snapshot(s.orderId);
    const err: any = await approveAs(cr.id, driver()).catch((e) => e);
    expect(err?.response?.code ?? "approved").toBe("ORDER_EDIT_BELOW_CREDIT");
    expect(await snapshot(s.orderId)).toEqual(before);
  }, 60_000);

  /** A second line on a mirror sale, on the order and its SENT invoice; the sale's new figures; a memo on one line. */
  async function creditedSale(
    second: Record<string, unknown>,
    money: { subtotal: number; discount?: number; tax?: number; total: number },
    memo: { on: "first" | "second"; qty: number; amount: number },
  ) {
    const s = await seed({ batch: false, mirror: true });
    const first = await raw.orderItem.findFirstOrThrow({ where: { orderId: s.orderId } });
    const b = await raw.orderItem.create({
      data: { tenantId, orderId: s.orderId, invoicedQty: 0, ...second } as any,
    });
    await raw.order.update({
      where: { id: s.orderId },
      data: {
        subtotal: money.subtotal,
        discountAmount: money.discount ?? 0,
        tax: money.tax ?? 0,
        total: money.total,
      },
    });
    await raw.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: s.invoiceId,
        orderItemId: b.id,
        productId: b.productId,
        description: b.name ?? "B",
        qty: b.qty,
        unitPrice: b.unitPrice,
        subtotal: b.subtotal,
      } as any,
    });
    await raw.invoice.update({
      where: { id: s.invoiceId },
      data: {
        status: "SENT",
        subtotal: money.subtotal,
        discount: money.discount ?? 0,
        taxAmount: money.tax ?? 0,
        total: money.total,
      },
    });
    const cited = await raw.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoiceId, orderItemId: memo.on === "first" ? first.id : b.id },
    });
    await raw.creditNote.create({
      data: {
        tenantId,
        customerId,
        invoiceId: s.invoiceId,
        creditNoteNumber: `CN-W2610-${run}-${n}`,
        amount: memo.amount,
        status: "ISSUED",
        items: {
          create: [{ tenantId, invoiceItemId: cited.id, qty: memo.qty, amount: memo.amount }],
        },
      },
    });
    /** The driver asks for a change of the second line, and it is approved at the stop. */
    const driverChanges = async (type: "CHANGE_QTY" | "REMOVE_ITEM", newQty?: number) => {
      const cr = await raw.changeRequest.create({
        data: {
          tenantId,
          orderId: s.orderId,
          type: type as any,
          requestedByRole: "DRIVER",
          orderItemId: b.id,
          payload: { orderItemId: b.id, newQty },
        } as any,
      });
      const before = await snapshot(s.orderId);
      const answer = await approveAs(cr.id, driver()).then(
        () => "approved",
        (e: any) => e?.response?.code ?? e.message,
      );
      const order = await raw.order.findUniqueOrThrow({ where: { id: s.orderId } });
      return { answer, total: Number(order.total), before, after: await snapshot(s.orderId) };
    };
    return { ...s, driverChanges };
  }

  /** The stop's sales tax rate for one case; the rest of the file sells with none. */
  async function atTaxRate<T>(rate: number, run: () => Promise<T>): Promise<T> {
    orders.getTaxRate = async () => rate;
    try {
      return await run();
    } finally {
      delete orders.getTaxRate;
    }
  }
  /** A 10 x 10.00 (credited) and B 10 x 10.00, under an order discount; `salesTax` / `categoryTax` = the sale's rates. */
  async function twoLines(o: {
    salesTax: number;
    categoryTax: number;
    off: number;
    credited: number;
    pieces: number;
  }) {
    const line: Record<string, unknown> = {
      productId: await product(),
      qty: 10,
      unitPrice: 10,
      subtotal: 100,
    };
    if (o.categoryTax) {
      const rate = o.categoryTax;
      const category = await raw.trackedCategory.create({
        data: { tenantId, name: `Excise ${run}-${n}`, taxType: "PERCENT_OF_SALE", rate },
      });
      Object.assign(line, {
        trackedCategoryId: category.id,
        categoryTaxType: "PERCENT_OF_SALE",
        categoryTaxRate: rate,
        categoryTaxAmount: rate * 100,
      });
    }
    const tax = o.salesTax * (200 - o.off);
    const total = 200 - o.off + tax + o.categoryTax * 100;
    const sale = await creditedSale(
      line,
      { subtotal: 200, discount: o.off, tax, total },
      { on: "first", qty: o.pieces, amount: o.credited },
    );
    return { ...sale, total };
  }

  // The driver cuts B to 1. Red: approved, the sale ends at `ends` beside the memo (the floor read an old figure).
  it.each([
    { tax: "category", salesTax: 0, categoryTax: 0.2, off: 100, credited: 30, pieces: 3, ends: 12 },
    { tax: "category", salesTax: 0, categoryTax: 0.4, off: 50, credited: 90, pieces: 9, ends: 64 },
    { tax: "sales", salesTax: 0.2, categoryTax: 0, off: 100, credited: 20, pieces: 2, ends: 12 },
  ])(
    "W-2610 the total floor reads the NEW $tax tax: a sale may not end at $ends beside $credited credited",
    async (o) => {
      const s = await twoLines(o);
      await atTaxRate(o.salesTax, async () => {
        const got = await s.driverChanges("CHANGE_QTY", 1);
        expect({ answer: got.answer, total: got.total }).toEqual({
          answer: "ORDER_EDIT_BELOW_CREDIT",
          total: s.total,
        });
        expect(got.after).toEqual(got.before);
        // the figure the refusal kept out: with the memo gone the same request saves at it
        await raw.creditNote.updateMany({
          where: { invoiceId: s.invoiceId },
          data: { status: "VOID" },
        });
        const freed = await s.driverChanges("CHANGE_QTY", 1);
        expect({ answer: freed.answer, total: freed.total }).toEqual({
          answer: "approved",
          total: o.ends,
        });
      });
    },
    60_000,
  );

  it("W-2610 a tax rate raised since the sale: the stop saves the cut the order page saves", async () => {
    const o = { salesTax: 0, categoryTax: 0, off: 50, credited: 63, pieces: 7 };
    const s = await twoLines(o);
    const got = await atTaxRate(0.1, () => s.driverChanges("CHANGE_QTY", 1));
    // Red: refused, the floor still taxed the sale at none (60.00 beside 63.00).
    expect({ answer: got.answer, total: got.total }).toEqual({ answer: "approved", total: 66 });
  }, 60_000);

  it("W-2610 a charge line under a memo cannot be taken off at the stop", async () => {
    const s = await creditedSale(
      { name: "Fuel", qty: 1, unitPrice: 10, subtotal: 10 },
      { subtotal: 110, total: 110 },
      { on: "second", qty: 1, amount: 10 },
    );
    const got = await s.driverChanges("REMOVE_ITEM");
    expect(got.answer).toBe("ORDER_EDIT_BELOW_CREDIT");
    expect(got.after).toEqual(got.before);
  }, 60_000);

  it("W-2610 the total floor at the stop: a discounted sale may not end below what was credited", async () => {
    const s = await seed({ batch: false, mirror: true });
    const a = await raw.orderItem.findFirstOrThrow({ where: { orderId: s.orderId } });
    const pid = await product();
    const b = await raw.orderItem.create({
      data: {
        tenantId,
        orderId: s.orderId,
        productId: pid,
        qty: 10,
        invoicedQty: 0,
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    await raw.order.update({
      where: { id: s.orderId },
      data: { subtotal: 200, discountAmount: 100, total: 100 },
    });
    await raw.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: s.invoiceId,
        orderItemId: b.id,
        productId: pid,
        description: "B",
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    await raw.invoice.update({
      where: { id: s.invoiceId },
      data: { status: "SENT", subtotal: 200, discount: 100, total: 100 },
    });
    const item = await raw.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoiceId, orderItemId: a.id },
    });
    await raw.creditNote.create({
      data: {
        tenantId,
        customerId,
        invoiceId: s.invoiceId,
        creditNoteNumber: `CN-W2610-${run}-${n}`,
        amount: 90,
        status: "ISSUED",
        items: { create: [{ tenantId, invoiceItemId: item.id, qty: 9, amount: 90 }] },
      },
    });
    const cr = await raw.changeRequest.create({
      data: {
        tenantId,
        orderId: s.orderId,
        type: "REMOVE_ITEM" as any,
        requestedByRole: "DRIVER",
        orderItemId: b.id,
        payload: { orderItemId: b.id, newQty: 0 },
      } as any,
    });
    const before = await snapshot(s.orderId);
    const err: any = await approveAs(cr.id, driver()).catch((e) => e);
    // Red without the plan: approved, the sale ends at 0.00 beside a 90.00 memo.
    expect(err?.response?.code ?? "approved").toBe("ORDER_EDIT_BELOW_CREDIT");
    expect(await snapshot(s.orderId)).toEqual(before);
  }, 60_000);

  it("W-2610 removing a covered line at the stop is refused", async () => {
    await expectFloorRefusal(await seedCredited(0, { remove: true }), driver(), "product");
  }, 60_000);

  it("W-2610 guard: a driver's 10 to 8 saves, an admin's raise saves", async () => {
    const cut = await seedCredited(8);
    await approveAs(cut.crId, driver());
    const raise = await seedCredited(12);
    await approveAs(raise.crId, admin());
    expect([await crStatus(cut.crId), await crStatus(raise.crId)]).toEqual([
      "APPROVED",
      "APPROVED",
    ]);
    expect(
      (await raw.orderItem.findMany({ where: { id: { in: [cut.lineId, raise.lineId] } } }))
        .map((l) => Number(l.qty))
        .sort((a, b) => a - b),
    ).toEqual([8, 12]);
  }, 60_000);

  it("W-2610 a money-only cut is seen: a raise whose free units take the line below the credited amount", async () => {
    orders.promotionsService = {
      activeForCatalog: async () => [
        { id: "p", type: "BUY_N_GET_M", value: 1, minQty: 1, scope: "ALL" },
      ],
    };
    try {
      // 10 (1 free, 90.00) to 11 under buy-1-get-1: 5 free, 60.00; the memo took 70.00.
      const s = await seedCredited(11, { free: true, memo: 70 });
      // a 20.00 delivery fee keeps the total (80.00) above the memo: the LINE's money floor is what answers
      const fee = { shippingFee: 20, total: 110 };
      await raw.order.update({ where: { id: s.orderId }, data: fee });
      await raw.invoice.update({ where: { id: s.invoiceId }, data: fee });
      const err: any = await approveAs(s.crId, driver()).catch((e) => e);
      expect({ code: err?.response?.code, by: err?.response?.by }).toEqual({
        code: "ORDER_EDIT_BELOW_CREDIT",
        by: "money",
      });
      expect(await crStatus(s.crId)).toBe("PENDING");
    } finally {
      orders.promotionsService = { activeForCatalog: async () => [] };
    }
  }, 60_000);
});
