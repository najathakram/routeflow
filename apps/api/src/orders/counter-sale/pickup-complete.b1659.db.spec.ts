/**
 * B1659 A-11 to A-14 (panel decision 2026-12-04, F3): a pickup hand-over never completes on an order whose invoices are
 * out of step (an unbilled remainder beside an unlinked order line). It refuses BEFORE the claim (a read-only
 * pre-flight) and again INSIDE the DELIVERED status transaction under the billing lock (a mismatch that commits in
 * between), and the service's catch never swallows its own refusal. Nothing is charged, sent or delivered.
 *
 * Collaborators other than Prisma / the advisory lock are stand-ins, as in pickup-complete.to-collect.db.spec.ts; for
 * A-12 the stand-in `changeStatus` first commits the racing edit, then runs the REAL `updateStatusWithShipMarker`
 * DELIVERED transaction with `requireInvoiceInStep`, so the in-transaction gate is the one under test.
 * SAFETY: one throwaway `qa-b1659p-<run>` tenant approved by `assertTestTenant`; `afterAll` deletes the rows this run
 * created. Dummy data only.
 */
jest.mock("../orders.service", () => ({ OrdersService: class OrdersService {} }));
jest.mock("../../invoices/invoices.service", () => ({ InvoicesService: class InvoicesService {} }));
jest.mock("../order-status-invoicing", () => ({
  settleOrderInvoice: jest.fn(),
  billsAtShipment: jest.fn().mockResolvedValue(false),
}));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { OUT_OF_STEP_PICKUP_MESSAGE } from "../../invoices/invoice-order-match";
import { updateStatusWithShipMarker } from "../order-ship-state";
import { PickupCompleteService } from "./pickup-complete.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

describeDb("B1659: a pickup hand-over never completes on an out-of-step invoice", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let service: PickupCompleteService;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-b1659p-${run}`, "pickup-complete.b1659.db.spec.ts");
  let tenantId = "";
  let operator!: JwtPayload;
  let customerId = "";
  const userIds: string[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];
  let seq = 0;
  const sent: string[] = [];
  const paid: string[] = [];
  let changeStatusCalls = 0;
  /** Runs inside the stand-in changeStatus before the real DELIVERED transaction (A-12's racing edit). */
  let beforeStatusTx: ((orderId: string) => Promise<void>) | null = null;

  /**
   * An OUT_FOR_DELIVERY PICKUP order: line 1 (6 x 10.00) billed and linked on a DRAFT; line 2 (4 x 10.00) billed on the
   * same DRAFT by a line that lost its link when `unlinked`, with invoicedQty `l2Invoiced` (0 = an unbilled remainder).
   */
  async function pickupOrder(opts: {
    unlinked: boolean;
    l2Invoiced: number;
    l1: { qty: number; invoiced: number; billed: number };
    status?: "OUT_FOR_DELIVERY" | "DELIVERED";
    invoiceStatus?: "DRAFT" | "SENT";
  }) {
    seq += 1;
    const p1 = (
      await raw.product.create({
        data: { tenantId, name: `b1659p a ${run}-${seq}`, unit: "ea", pricePerUnit: "10.00" },
      })
    ).id;
    const p2 = (
      await raw.product.create({
        data: { tenantId, name: `b1659p b ${run}-${seq}`, unit: "ea", pricePerUnit: "10.00" },
      })
    ).id;
    productIds.push(p1, p2);
    const total = (opts.l1.qty * 10 + 40).toFixed(2);
    const order = await raw.order.create({
      data: {
        customerId,
        tenantId,
        counterSale: false,
        fulfillPath: "PICKUP",
        status: opts.status ?? "OUT_FOR_DELIVERY",
        orderNumber: `B1659P${run}-${seq}`,
        subtotal: total,
        total,
      },
    });
    orderIds.push(order.id);
    const l1 = await raw.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: p1,
        qty: opts.l1.qty,
        invoicedQty: opts.l1.invoiced,
        unitPrice: "10.00",
        subtotal: (opts.l1.qty * 10).toFixed(2),
      },
    });
    const l2 = await raw.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: p2,
        qty: 4,
        invoicedQty: opts.l2Invoiced,
        unitPrice: "10.00",
        subtotal: "40.00",
      },
    });
    const items: any[] = [
      {
        tenantId,
        orderItemId: l1.id,
        productId: p1,
        description: "cola a",
        qty: opts.l1.billed,
        unitPrice: "10.00",
        subtotal: (opts.l1.billed * 10).toFixed(2),
      },
    ];
    if (opts.unlinked)
      items.push({
        tenantId,
        orderItemId: null,
        productId: p2,
        description: "cola b",
        qty: 4,
        unitPrice: "10.00",
        subtotal: "40.00",
      });
    const sum = items.reduce((s, it) => s + Number(it.subtotal), 0).toFixed(2);
    const inv = await raw.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: order.id,
        invoiceNumber: `B1659P-${run}-${seq}`,
        status: opts.invoiceStatus ?? "DRAFT",
        subtotal: sum,
        total: sum,
        items: { create: items },
      },
    });
    return { orderId: order.id, invoiceId: inv.id, l1: l1.id, l2: l2.id, p2 };
  }

  const handOver = (orderId: string, key = `key-${orderId}`) =>
    tenantCtx.run(tenantId, () =>
      service.complete(
        orderId,
        { payment: { method: "CASH", amount: 100 } } as never,
        operator,
        key,
      ),
    );
  const outcome = (p: Promise<unknown>) =>
    p.then(
      () => ({ refused: false, code: null, message: null }),
      (e: any) => ({
        refused: true,
        code: e?.response?.code ?? null,
        message: e?.response?.message ?? e?.message ?? null,
      }),
    );
  const state = async (o: { orderId: string; invoiceId: string }) => ({
    order: (await raw.order.findUniqueOrThrow({ where: { id: o.orderId } })).status,
    invoice: (await raw.invoice.findUniqueOrThrow({ where: { id: o.invoiceId } })).status,
    payments: await raw.invoicePayment.count({ where: { invoiceId: o.invoiceId } }),
    sent: sent.includes(o.invoiceId),
    paid: paid.includes(o.invoiceId),
  });
  const claims = (orderId: string) =>
    raw.auditLog.count({ where: { tenantId, entityId: orderId } });
  const refused = {
    refused: true,
    code: "ORDER_INVOICES_NEED_REVIEW",
    message: OUT_OF_STEP_PICKUP_MESSAGE,
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl(), max: 10 });
    raw = new PrismaClient({ adapter: new PrismaPg(pool) });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    tenantId = (await raw.tenant.create({ data: { slug, name: `B1659 ${slug}` } })).id;
    await raw.tenantConfig.create({ data: { tenantId, timezone: "America/New_York" } });
    const op = await raw.user.create({
      data: { email: `op-${run}@example.test`, username: `op-${run}`, role: "OPERATOR", tenantId },
    });
    userIds.push(op.id);
    operator = { sub: op.id, username: op.username, role: "OPERATOR", tenantId } as never;
    const cu = await raw.user.create({
      data: { email: `c-${run}@example.test`, username: `c-${run}`, role: "CUSTOMER", tenantId },
    });
    userIds.push(cu.id);
    customerId = (
      await raw.customer.create({
        data: { userId: cu.id, businessName: "Acme Test", contactName: "Tester", tenantId },
      })
    ).id;

    service = new PickupCompleteService(
      {
        // The real DELIVERED transaction (order-ship-state.ts) with the gate the service asks for.
        changeStatus: async (id: string, dto: any, user: JwtPayload, opts: any) => {
          changeStatusCalls += 1;
          if (beforeStatusTx) await beforeStatusTx(id);
          const order = await raw.order.findUniqueOrThrow({ where: { id } });
          return updateStatusWithShipMarker(
            { prisma },
            order as never,
            { status: dto.status },
            user,
            { status: dto.status, deliveredAt: new Date() } as never,
            { requireInvoiceInStep: opts?.requireInvoiceInStep },
          );
        },
      } as never,
      {
        send: async (id: string) => {
          sent.push(id);
          return raw.invoice.update({ where: { id }, data: { status: "SENT" } });
        },
        recordPayment: async (invoiceId: string) => {
          paid.push(invoiceId);
          return { id: `pay-${invoiceId}` };
        },
      } as never,
      prisma,
      { get: async () => ({ methods: ["ROUTE", "SHIP", "PICKUP"], counter: "off" }) } as never,
    );
  }, 120_000);

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.invoicePayment.deleteMany({ where: { tenantId } });
    await raw.invoiceItem.deleteMany({ where: { tenantId } });
    await raw.invoice.deleteMany({ where: { tenantId } });
    await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.product.deleteMany({ where: { id: { in: productIds } } });
    await raw.customer.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { id: { in: userIds } } });
    await raw.tenantConfig.deleteMany({ where: { tenantId } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  beforeEach(() => {
    beforeStatusTx = null;
    changeStatusCalls = 0;
  });

  it("A-11 prod shape: pickup-complete refuses before the claim", async () => {
    const o = await pickupOrder({
      unlinked: true,
      l2Invoiced: 0,
      l1: { qty: 6, invoiced: 6, billed: 6 },
    });
    const res = await outcome(handOver(o.orderId));
    // Wrong value on master: claim row written, DELIVERED, the throw swallowed, the short DRAFT SENT, the tender taken.
    expect({
      res,
      state: await state(o),
      claims: await claims(o.orderId),
      changeStatusCalls,
    }).toEqual({
      res: refused,
      state: { order: "OUT_FOR_DELIVERY", invoice: "DRAFT", payments: 0, sent: false, paid: false },
      claims: 0,
      changeStatusCalls: 0,
    });
  }, 60_000);

  it("A-12 (F3) a mismatch that commits between the pre-flight and the status write leaves the order OUT_FOR_DELIVERY", async () => {
    const o = await pickupOrder({
      unlinked: false,
      l2Invoiced: 0,
      l1: { qty: 6, invoiced: 6, billed: 6 },
    });
    // Strictly in step at the pre-flight (line 1 billed 6 of 6; line 2's 4 are an unbilled remainder on an order not yet
    // DELIVERED). The racing edit then adds a 7th unit to line 1 and an invoice line with no order link (BROKEN_LINK):
    // out of step at the status write.
    beforeStatusTx = async () => {
      await raw.orderItem.update({ where: { id: o.l1 }, data: { qty: 7 } });
      await raw.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: o.invoiceId,
          orderItemId: null,
          productId: o.p2,
          description: "cola b",
          qty: 4,
          unitPrice: "10.00",
          subtotal: "40.00",
        },
      });
    };
    const res = await outcome(handOver(o.orderId));
    expect({ res, state: await state(o), changeStatusCalls }).toEqual({
      res: refused,
      state: { order: "OUT_FOR_DELIVERY", invoice: "DRAFT", payments: 0, sent: false, paid: false },
      changeStatusCalls: 1,
    });
    // Brought in step (the unit billed on the invoice and counted), a retry completes.
    beforeStatusTx = null;
    await raw.orderItem.update({ where: { id: o.l1 }, data: { invoicedQty: 7 } });
    await raw.orderItem.update({ where: { id: o.l2 }, data: { invoicedQty: 4 } });
    // (strict, PR-F: the counter is not enough: the invoice must bill the 7th unit on its linked line and relink line 2)
    await raw.invoiceItem.updateMany({
      where: { invoiceId: o.invoiceId, orderItemId: o.l1 },
      data: { qty: 7, subtotal: "70.00" },
    });
    await raw.invoiceItem.updateMany({
      where: { invoiceId: o.invoiceId, orderItemId: null },
      data: { orderItemId: o.l2 },
    });
    const retry = await outcome(handOver(o.orderId, `retry-${o.orderId}`));
    expect({ retry, order: (await state(o)).order }).toEqual({
      retry: { refused: false, code: null, message: null },
      order: "DELIVERED",
    });
  }, 60_000);

  it("F-T3 strict at hand-over: a line on the invoice with no order link (BROKEN_LINK + COUNTER_DRIFT), no remainder, refuses before the claim", async () => {
    const o = await pickupOrder({
      unlinked: true,
      l2Invoiced: 4,
      l1: { qty: 6, invoiced: 6, billed: 6 },
    });
    const res = await outcome(handOver(o.orderId));
    // Wrong value at A (the narrow rule needs a remainder): DELIVERED, the DRAFT SENT and PAID. The staff hand-fix is
    // honoured only through Update from the order, which relinks the line.
    expect({ res, state: await state(o), claims: await claims(o.orderId) }).toEqual({
      res: refused,
      state: { order: "OUT_FOR_DELIVERY", invoice: "DRAFT", payments: 0, sent: false, paid: false },
      claims: 0,
    });
  }, 60_000);

  it("A-14 guard: a linked 6-of-10 partial (an unbilled remainder, nothing unlinked) completes", async () => {
    const o = await pickupOrder({
      unlinked: false,
      l2Invoiced: 0,
      l1: { qty: 10, invoiced: 6, billed: 6 },
    });
    const res = await outcome(handOver(o.orderId));
    expect({ res, order: (await state(o)).order }).toEqual({
      res: { refused: false, code: null, message: null },
      order: "DELIVERED",
    });
  }, 60_000);

  it("A-14 guard: an order already DELIVERED with a SENT invoice replays without the pre-flight", async () => {
    const o = await pickupOrder({
      unlinked: true,
      l2Invoiced: 0,
      l1: { qty: 6, invoiced: 6, billed: 6 },
      status: "DELIVERED",
      invoiceStatus: "SENT",
    });
    const res = await outcome(handOver(o.orderId));
    expect(res.code).not.toBe("ORDER_INVOICES_NEED_REVIEW");
  }, 60_000);
});
