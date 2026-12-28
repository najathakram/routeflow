/**
 * B1659 A-19 (panel decision 2026-12-04, INV-1): after any write that touches an order's lines, the order's invoices are
 * in step (every invoice line that is an order line points at one live line; the linked billed quantity equals each
 * line's invoicedQty), or the write was refused with the order and its invoices unchanged. One row per write path.
 *
 * Each row starts from the poisoned shape: a DRAFT billing a line by a line that lost its link. Post-delivery rows must
 * refuse (409, nothing written) or leave INV-1 holding; PENDING rows (the merges) are guards: the pre-delivery rebuild
 * already reaches the sole DRAFT.
 *
 * Rows driven here (real OrdersService + InvoicesService, the b1607 harness): staff edit, driver edit, buyer edit, buyer
 * merge, staff create-merge, replay. Rows proved by their own DB spec (named below, checked to exist with that title)
 * and pinned here by the gate in their source: door request, pickup-complete, counter completion. The spec fails if a
 * path name is missing from the table.
 *
 * R-1649 P3 (G-b): the rows named W<n> start from a HEALTHY order (every line billed and linked) and drive the real
 * writer; each must succeed and `findOutOfStepOrders` must then find no BROKEN_LINK, COUNTER_DRIFT or OVER_BILLED for
 * the order. The row list lives in `testing/inv1-paths.ts`, which `orders/unit-line-writers.ast.spec.ts` (G-a) reads:
 * every writer of a link or counter there must name one of these rows.
 * SAFETY: one throwaway `qa-b1659i-<run>` tenant approved by `assertTestTenant`. Dummy data only.
 */
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { readFileSync } from "fs";
import { join } from "path";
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
import { OrdersService } from "../orders/orders.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { InvoicesService } from "./invoices.service";
import { judgeOrderInvoiceReach } from "./invoice-order-match";
import { replayMergeReconcile } from "../orders/replay-merge-reconcile";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { UpdateFromOrderService } from "./update-from-order";
import { findOutOfStepOrders } from "./out-of-step-finder";
import { PATHS, type Path } from "./testing/inv1-paths";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

/** Rows proved by their own DB spec: the file, a test title it must hold, and the gate its entry point must call. */
const ELSEWHERE: Partial<Record<Path, { spec: string; title: string; src: string; gate: string }>> =
  {
    "door request": {
      spec: "../orders/change-request-door.b1659.db.spec.ts",
      title: "A-16 a door add-on on a sole DRAFT that belongs to a delivery batch",
      src: "../orders/orders.service.ts",
      gate: "assertDoorReachesInvoices(tx",
    },
    "pickup-complete": {
      spec: "../orders/counter-sale/pickup-complete.b1659.db.spec.ts",
      title: "A-11 prod shape: pickup-complete refuses before the claim",
      src: "../orders/counter-sale/pickup-complete.service.ts",
      gate: "requireInvoiceInStep: true",
    },
    // Counter completion is the same service in complete mode (no other changeStatus(DELIVERED) caller).
    "counter completion": {
      spec: "../orders/counter-sale/pickup-complete.b1659.db.spec.ts",
      title: "A-12 (F3) a mismatch that commits between the pre-flight and the status write",
      src: "../orders/counter-sale/pickup-complete.service.ts",
      gate: "assertInvoicesInStep(this.prisma.forTenant(), id, {",
    },
  };

describeDb("B1659 A-19: INV-1 holds or the write is refused, for each path", () => {
  let pool: Pool;
  let raw: PrismaClient;
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let orders: any;
  let invoicesFull: any;
  let fromOrder: UpdateFromOrderService;
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-b1659i-${run}`, "order-invoice-invariant.db.spec.ts");
  let tenantId = "";
  let customerId = "";
  let buyerUserId = "";
  let operatorUserId = "";
  let driverUserId = "";
  let driverId = "";
  let n = 0;
  const userIds: string[] = [];
  const productIds: string[] = [];
  const orderIds: string[] = [];
  const routeIds: string[] = [];
  const runIds: string[] = [];
  const regulatedCats: string[] = [];

  const who = (role: string, sub: string): JwtPayload =>
    ({
      sub,
      username: `${role}-${run}`,
      role,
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
        name: `b1659i cola ${run}-${n}`,
        unit: "ea",
        pricePerUnit: "10.00",
        currentStock: "90",
      },
    });
    productIds.push(p.id);
    return p.id;
  }

  async function onRun() {
    const route = await raw.route.create({ data: { name: `b1659i ${run}-${n}`, tenantId } as any });
    routeIds.push(route.id);
    const rs = await raw.routeStop.create({
      data: { tenantId, routeId: route.id, stopNumber: 1, customerId } as any,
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
        routeStopId: rs.id,
        stopNumber: 1,
        status: "PENDING" as any,
      } as any,
    });
    return { routeRunId: rr.id, routeRunStopId: stop.id };
  }

  /** The poisoned shape: line 1 (6) billed and linked, line 2 (4) billed on the DRAFT by a line that lost its link. */
  async function poisoned(status: string, opts: { run?: boolean; partial?: boolean } = {}) {
    const [p1, p2] = [await product(), await product()];
    const l2Invoiced = opts.partial ? 0 : 4;
    const o = await raw.order.create({
      data: {
        customerId,
        tenantId,
        status: status as any,
        subtotal: "100.00",
        total: "100.00",
        ...(opts.run ? await onRun() : {}),
        lineItems: {
          create: [
            {
              tenantId,
              productId: p1,
              qty: 6,
              invoicedQty: 6,
              unitPrice: "10.00",
              subtotal: "60.00",
            },
            {
              tenantId,
              productId: p2,
              qty: 4,
              invoicedQty: l2Invoiced,
              unitPrice: "10.00",
              subtotal: "40.00",
            },
          ],
        },
      },
      include: { lineItems: true },
    });
    orderIds.push(o.id);
    const l1 = o.lineItems.find((l) => l.productId === p1)!;
    await raw.invoice.create({
      data: {
        tenantId,
        customerId,
        orderId: o.id,
        invoiceNumber: `INV-B1659I-${randomUUID().slice(0, 8)}`,
        status: "DRAFT",
        subtotal: "100.00",
        total: "100.00",
        items: {
          create: [
            {
              tenantId,
              orderItemId: l1.id,
              productId: p1,
              description: "cola",
              qty: 6,
              unitPrice: "10.00",
              subtotal: "60.00",
            },
            {
              tenantId,
              orderItemId: null,
              productId: p2,
              description: "cola",
              qty: 4,
              unitPrice: "10.00",
              subtotal: "40.00",
            },
          ],
        } as any,
      },
    });
    return { o, p1, p2, extra: await product() };
  }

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

  /** INV-1 (a)+(b) over the stored rows: no unlinked order line, no shared line, linked billed qty = invoicedQty. */
  async function inv1Holds(orderId: string): Promise<boolean> {
    const invoices = await raw.invoice.findMany({
      where: { orderId, status: { not: "VOID" } },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        items: {
          select: {
            orderItemId: true,
            productId: true,
            systemKind: true,
            description: true,
            qty: true,
          },
        },
      },
    });
    const lines = await raw.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
      select: { id: true, name: true, qty: true, invoicedQty: true },
    });
    // Judged as "part invoiced" so every count is checked (the PART_IN_STEP branch is INV-1 (a)+(b)).
    const held = [...lines, { id: undefined, qty: 1, invoicedQty: 0 }];
    const r = judgeOrderInvoiceReach(invoices as never, lines, held);
    // REACHES only when nothing is invoiced yet (a clean partition with no counts to check).
    return r.reach !== "OUT_OF_STEP";
  }

  /** Runs one write: refused with nothing written, or INV-1 holds after it. Returns which. */
  async function row(orderId: string, write: () => Promise<unknown>) {
    const before = await snapshot(orderId);
    const err: any = await tenantCtx.run(tenantId, write).then(
      () => null,
      (e) => e,
    );
    if (err) {
      expect(await snapshot(orderId)).toEqual(before);
      return { refused: true, code: err?.response?.code ?? err?.message ?? null };
    }
    return { refused: false, inv1: await inv1Holds(orderId) };
  }

  /**
   * A HEALTHY start for the G-b rows: every line billed and linked, counters equal to what the live invoices bill.
   * `one`: one invoice (`invStatus`) bills both lines. `split`: A (SENT) bills line 1, B (`invStatus`) bills line 2.
   */
  async function healthy(
    status: string,
    opts: { invStatus?: string; split?: boolean; delivered?: boolean | "first" } = {},
  ) {
    const [p1, p2] = [await product(), await product()];
    const dq = opts.delivered ? { deliveredQty: 0 } : {};
    const o = await raw.order.create({
      data: {
        customerId,
        tenantId,
        status: status as any,
        subtotal: "100.00",
        total: "100.00",
        lineItems: {
          create: [
            {
              tenantId,
              productId: p1,
              qty: 6,
              invoicedQty: 6,
              unitPrice: "10.00",
              subtotal: "60.00",
              ...dq,
            },
            {
              tenantId,
              productId: p2,
              qty: 4,
              invoicedQty: 4,
              unitPrice: "10.00",
              subtotal: "40.00",
              ...dq,
            },
          ],
        },
      },
      include: { lineItems: true },
    });
    orderIds.push(o.id);
    if (opts.delivered)
      for (const l of o.lineItems.filter((x) => opts.delivered !== "first" || x.productId === p1))
        await raw.orderItem.update({ where: { id: l.id }, data: { deliveredQty: l.qty } });
    const l1 = o.lineItems.find((l) => l.productId === p1)!;
    const l2 = o.lineItems.find((l) => l.productId === p2)!;
    const mk = async (invStatus: string, lines: Array<[typeof l1, number]>, tag: string) =>
      raw.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId: o.id,
          invoiceNumber: `INV-B1659I-${tag}-${randomUUID().slice(0, 8)}`,
          status: invStatus as any,
          subtotal: String(lines.reduce((t, [, q]) => t + q * 10, 0)),
          total: String(lines.reduce((t, [, q]) => t + q * 10, 0)),
          items: {
            create: lines.map(([l, q]) => ({
              tenantId,
              orderItemId: l.id,
              productId: l.productId,
              description: "cola",
              qty: q,
              unitPrice: "10.00",
              subtotal: String(q * 10),
            })),
          } as any,
        },
      });
    const invStatus = opts.invStatus ?? "DRAFT";
    const invs = opts.split
      ? [await mk("SENT", [[l1, 6]], "A"), await mk(invStatus, [[l2, 4]], "B")]
      : [
          await mk(
            invStatus,
            [
              [l1, 6],
              [l2, 4],
            ],
            "A",
          ),
        ];
    return { o, p1, p2, l1, l2, invs, extra: await product() };
  }

  /** G-b: the finder's verdict for ONE order (the tenant also holds the poisoned rows above): the three guarded codes. */
  async function guardedCodes(orderId: string): Promise<string[]> {
    const { found } = await findOutOfStepOrders(raw as never, tenantId, {
      orderId,
      onlyHigh: false,
    });
    const bad = new Set(["BROKEN_LINK", "COUNTER_DRIFT", "OVER_BILLED"]);
    return found.flatMap((f) => f.reasons).filter((r) => bad.has(r));
  }

  /**
   * One G-b write from a healthy start. It must SUCCEED (a throw is a real failure to read, never swallowed), and the
   * finder then finds none of BROKEN_LINK, COUNTER_DRIFT, OVER_BILLED for the order.
   */
  async function rowF(orderId: string, write: () => Promise<unknown>) {
    const err: any = await tenantCtx.run(tenantId, write).then(
      () => null,
      (e) => e,
    );
    if (err) throw err; // a refusal here is a bug to report, never a pass (and never an it.todo)
    const codes = await guardedCodes(orderId);
    expect({ orderId, codes }).toEqual({ orderId, codes: [] });
    return { refused: Boolean(err), code: err?.response?.code, inv1: codes.length === 0 };
  }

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
      logger: new Logger("b1659i-invoices"),
    });
    // G-b: the void / delete / unvoid / hand-edit / Update-from-order rows need the real credit-note and ledger calls
    // (the F2 harness): the rest of the collaborators answer any method with a no-op.
    invoicesFull = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes: new CreditNotesService(
        prisma,
        anyMethod as any,
        anyMethod as any,
        { syncInvoiceCommissionSafe: async () => undefined } as any,
        anyMethod as any,
      ),
      authority: { can: async () => false },
      ledger: {
        reverseInvoiceEntries: jest.fn().mockResolvedValue(undefined),
        writeSaleEntries: jest.fn().mockResolvedValue(undefined),
        settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
        resyncInvoiceLedger: jest.fn().mockResolvedValue(undefined),
      },
      gateway: anyMethod,
      commissionEngine: anyMethod,
      sellingRestrictions: anyMethod,
      logger: new Logger("b1659i-invoices-full"),
    });
    fromOrder = new UpdateFromOrderService(prisma, invoicesFull);
    orders = Object.assign(Object.create(OrdersService.prototype), {
      prisma,
      gateway: { emitOrderStatusChanged: jest.fn(), emitOrderCreated: jest.fn() },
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
    tenantId = (await raw.tenant.create({ data: { slug, name: `b1659i ${slug}` } })).id;
    const user = async (role: string, tag: string) => {
      const u = await raw.user.create({
        data: {
          email: `${tag}-${run}@example.test`,
          username: `${tag}-${run}`,
          role,
          tenantId,
        } as any,
      });
      userIds.push(u.id);
      return u.id;
    };
    operatorUserId = await user("OPERATOR", "o");
    buyerUserId = await user("CUSTOMER", "c");
    driverUserId = await user("DRIVER", "d");
    driverId = (await raw.driver.create({ data: { userId: driverUserId, tenantId } as any })).id;
    customerId = (
      await raw.customer.create({
        data: { userId: buyerUserId, businessName: "Acme Retail", contactName: "Tester", tenantId },
      })
    ).id;
  }, 120_000);

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { tenantId } });
    await raw.invoiceItem.deleteMany({ where: { tenantId } });
    await raw.invoice.deleteMany({ where: { tenantId } });
    await raw.deliveryMutation.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.orderRevision.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await raw.order.deleteMany({ where: { id: { in: orderIds } } });
    await raw.routeRunStop.deleteMany({ where: { routeRunId: { in: runIds } } });
    await raw.routeRun.deleteMany({ where: { id: { in: runIds } } });
    await raw.routeStop.deleteMany({ where: { routeId: { in: routeIds } } });
    await raw.route.deleteMany({ where: { id: { in: routeIds } } });
    await raw.driver.deleteMany({ where: { tenantId } });
    await raw.stockMovement.deleteMany({ where: { productId: { in: productIds } } });
    await raw.product.deleteMany({ where: { id: { in: productIds } } });
    await raw.trackedCategory
      .deleteMany({ where: { id: { in: regulatedCats } } })
      .catch(() => undefined);
    await raw.creditNote.deleteMany({ where: { tenantId } });
    await raw.customer.deleteMany({ where: { tenantId } });
    await raw.user.deleteMany({ where: { id: { in: userIds } } });
    await raw.tenant.deleteMany({ where: { id: tenantId } });
    await prisma?.$disconnect();
    await raw?.$disconnect();
    await pool?.end();
  }, 120_000);

  const DRIVEN: Partial<
    Record<Path, () => Promise<{ refused: boolean; code?: unknown; inv1?: boolean }>>
  > = {
    "staff edit": async () => {
      const s = await poisoned("DELIVERED");
      return row(s.o.id, () =>
        orders.updateOrderItems(
          s.o.id,
          { replaceAll: false, items: [{ productId: s.extra, qty: 1 }] },
          who("OPERATOR", operatorUserId),
        ),
      );
    },
    "driver edit": async () => {
      const s = await poisoned("OUT_FOR_DELIVERY", { run: true, partial: true });
      return row(s.o.id, () =>
        orders.updateOrderItems(
          s.o.id,
          { replaceAll: false, items: [{ productId: s.extra, qty: 1 }] },
          who("DRIVER", driverUserId),
        ),
      );
    },
    "buyer edit": async () => {
      const s = await poisoned("OUT_FOR_DELIVERY", { partial: true });
      return row(s.o.id, () =>
        orders.updateOrderItems(
          s.o.id,
          { replaceAll: false, items: [{ productId: s.extra, qty: 1 }] },
          who("CUSTOMER", buyerUserId),
        ),
      );
    },
    "buyer merge": async () => {
      const s = await poisoned("PENDING");
      return row(s.o.id, () =>
        orders.updateOrderItems(
          s.o.id,
          {
            replaceAll: true,
            items: [
              { productId: s.p1, qty: 6 },
              { productId: s.p2, qty: 4 },
              { productId: s.extra, qty: 1 },
            ],
          },
          who("CUSTOMER", buyerUserId),
        ),
      );
    },
    "staff create-merge": async () => {
      const s = await poisoned("PENDING");
      return row(s.o.id, () =>
        orders.updateOrderItems(
          s.o.id,
          {
            replaceAll: true,
            items: [
              { productId: s.p1, qty: 6 },
              { productId: s.p2, qty: 4 },
              { productId: s.extra, qty: 1 },
            ],
          },
          who("OPERATOR", operatorUserId),
          { isCreateMerge: true },
        ),
      );
    },
    "switch-on credited edit": async () => {
      const s = await healthy("PENDING");
      const invoice = await raw.invoice.findFirstOrThrow({ where: { orderId: s.o.id } });
      await raw.creditNote.create({
        data: {
          tenantId,
          customerId,
          invoiceId: invoice.id,
          creditNoteNumber: `CN-B1659I-${randomUUID().slice(0, 8)}`,
          amount: 10,
          status: "ISSUED",
        },
      });
      const was = orders.featureConfig;
      orders.featureConfig = { getEffectiveMode: async () => "on" };
      try {
        return await rowF(s.o.id, () =>
          orders.updateOrderItems(
            s.o.id,
            {
              replaceAll: true,
              items: [
                { productId: s.p1, qty: 6 },
                { productId: s.p2, qty: 4 },
              ],
            },
            who("OPERATOR", operatorUserId),
          ),
        );
      } finally {
        orders.featureConfig = was;
      }
    },
    replay: async () => {
      const s = await poisoned("DELIVERED", { partial: true });
      const reconcile = jest.fn();
      const r = await row(s.o.id, () =>
        replayMergeReconcile(
          { prisma, featureConfig: undefined, logger: new Logger("x"), reconcile },
          s.o.id,
          customerId,
          undefined,
        ),
      );
      if (r.refused) expect(reconcile).not.toHaveBeenCalled();
      return r;
    },
    // ── G-b (R-1649 P3): the writer rows of the link-guard map. Each starts healthy and asserts the finder is clean. ──
    "W8 sole draft replace-all": async () => {
      const s = await healthy("PENDING");
      return rowF(s.o.id, () =>
        orders.updateOrderItems(
          s.o.id,
          {
            replaceAll: true,
            items: [
              { productId: s.p1, qty: 6 },
              { productId: s.p2, qty: 4 },
            ],
          },
          who("OPERATOR", operatorUserId),
        ),
      );
    },
    "W9 regulated sibling drafts": async () => {
      const s = await healthy("OUT_FOR_DELIVERY", {
        split: true,
        invStatus: "DRAFT",
        delivered: "first",
      });
      const cat = await raw.trackedCategory.create({
        data: { tenantId, name: `b1659i reg ${run}`, invoiceTreatment: "SEPARATE_INVOICE" } as any,
      });
      await raw.product.update({ where: { id: s.p2 }, data: { trackedCategoryId: cat.id } });
      await raw.orderItem.update({ where: { id: s.l2.id }, data: { trackedCategoryId: cat.id } });
      const group = randomUUID();
      await raw.invoice.updateMany({
        where: { orderId: s.o.id },
        data: { invoiceGroupId: group, status: "DRAFT" as any },
      });
      const [base, r1] = s.invs; // the regulated sibling carries the -R1 suffix
      await raw.invoice.update({
        where: { id: r1.id },
        data: { invoiceNumber: `${base.invoiceNumber}-R1` },
      });
      regulatedCats.push(cat.id);
      return rowF(s.o.id, () =>
        orders.updateOrderItems(
          s.o.id,
          { replaceAll: false, items: [{ id: s.l2.id, qty: 3 }] },
          who("OPERATOR", operatorUserId),
        ),
      );
    },
    "W10 resync after edit": async () => {
      const s = await healthy("OUT_FOR_DELIVERY", { invStatus: "DRAFT", delivered: "first" });
      return rowF(s.o.id, () =>
        orders.updateOrderItems(
          s.o.id,
          { replaceAll: false, items: [{ id: s.l2.id, qty: 3 }] },
          who("OPERATOR", operatorUserId),
        ),
      );
    },
    "W11 update from order": async () => {
      // The unlinked exact pair: line 2 billed by a line that lost its link and a counter that reads 0 (the poisoned shape).
      const s = await healthy("PENDING");
      await raw.invoiceItem.updateMany({
        where: { invoiceId: s.invs[0].id, orderItemId: s.l2.id },
        data: { orderItemId: null },
      });
      await raw.orderItem.update({ where: { id: s.l2.id }, data: { invoicedQty: 0 } });
      const id = s.invs[0].id;
      const p: any = await tenantCtx.run(tenantId, () => fromOrder.preview(id, {}));
      return rowF(s.o.id, () =>
        fromOrder.apply(
          id,
          {
            choices: {},
            expectedUpdatedAt: p.updatedAt,
            expectedNewTotal: p.newInvoiceTotal,
            expectedOrderTotal: p.orderTotalAfter,
          } as any,
          null,
        ),
      );
    },
    "W13 hand-added product line": async () => {
      const s = await healthy("DELIVERED", { invStatus: "DRAFT", delivered: true });
      const rows = await raw.invoiceItem.findMany({ where: { invoiceId: s.invs[0].id } });
      const items = [
        ...rows.map((r) => ({
          id: r.id,
          productId: r.productId ?? undefined,
          orderItemId: r.orderItemId ?? undefined,
          description: r.description,
          qty: Number(r.qty),
          unitPrice: Number(r.unitPrice),
          taxRate: Number(r.taxRate),
        })),
        { productId: s.extra, description: "extra", qty: 2, unitPrice: 10, taxRate: 0 },
      ];
      const at = (await raw.invoice.findUniqueOrThrow({ where: { id: s.invs[0].id } })).updatedAt;
      return rowF(s.o.id, () =>
        invoicesFull.update(s.invs[0].id, { items, expectedUpdatedAt: at.toISOString() } as any),
      );
    },
    "W14 void": async () => {
      const s = await healthy("DELIVERED", { split: true, invStatus: "SENT", delivered: true });
      return rowF(s.o.id, () =>
        invoicesFull.voidInvoice(s.invs[1].id, who("TENANT_ADMIN", operatorUserId), {} as any),
      );
    },
    "W15 delete": async () => {
      const s = await healthy("DELIVERED", { split: true, invStatus: "DRAFT", delivered: true });
      return rowF(s.o.id, () =>
        invoicesFull.deleteInvoice(s.invs[1].id, who("TENANT_ADMIN", operatorUserId)),
      );
    },
    "W17 unvoid": async () => {
      const s = await healthy("DELIVERED", { split: true, invStatus: "SENT", delivered: true });
      const jwt = who("TENANT_ADMIN", operatorUserId);
      await tenantCtx.run(tenantId, () => invoicesFull.voidInvoice(s.invs[1].id, jwt, {} as any));
      return rowF(s.o.id, () => invoicesFull.unvoidInvoice(s.invs[1].id, jwt));
    },
    "W22 strike-off": async () => {
      // A SENT invoice bills both lines: the billed line is struck off, never deleted; the invoice follows and keeps no unlinked line.
      const s = await healthy("OUT_FOR_DELIVERY", { invStatus: "SENT" });
      const r = await rowF(s.o.id, () =>
        orders.updateOrderItems(
          s.o.id,
          { replaceAll: false, items: [{ id: s.l2.id, action: "DELETE" }] },
          who("OPERATOR", operatorUserId),
        ),
      );
      const line = await raw.orderItem.findUnique({ where: { id: s.l2.id } });
      expect(line).not.toBeNull(); // never a hard delete of a billed line
      {
        // struck off (qty 0), and no invoice line for the product is left without its link (a hard delete would null it)
        expect(line?.status).toBe("CANCELLED");
        expect(
          await raw.invoiceItem.count({
            where: { invoice: { orderId: s.o.id }, productId: s.p2, orderItemId: null },
          }),
        ).toBe(0);
      }
      return r;
    },
    "W25 merge leaves a draft partial": async () => {
      // A pending order that already bills a DRAFT partial (4 of 10) beside a plain pending order of the same customer.
      const s = await healthy("PENDING");
      await raw.orderItem.update({ where: { id: s.l2.id }, data: { qty: 10, invoicedQty: 4 } });
      const other = await raw.order.create({
        data: {
          customerId,
          tenantId,
          status: "PENDING" as any,
          subtotal: "10.00",
          total: "10.00",
          lineItems: {
            create: [
              { tenantId, productId: s.extra, qty: 1, unitPrice: "10.00", subtotal: "10.00" },
            ],
          },
        },
      });
      orderIds.push(other.id);
      const before = await snapshot(s.o.id);
      const r = await rowF(s.o.id, () => orders.mergeAllPendingForCustomer(customerId, {}));
      // the order that bills a DRAFT is left out of the fold: nothing of it moved
      expect(await snapshot(s.o.id)).toEqual(before);
      return r;
    },
  };

  it("the table names every path, each exactly once, driven here or proved elsewhere", () => {
    for (const p of PATHS)
      expect([p, Boolean(DRIVEN[p]) !== Boolean(ELSEWHERE[p])]).toEqual([p, true]);
  });

  it.each(PATHS.filter((p) => ELSEWHERE[p]))(
    "%s: proved by its own spec, gate present at the entry point",
    (p) => {
      const e = ELSEWHERE[p]!;
      expect(readFileSync(join(__dirname, e.spec), "utf8")).toContain(e.title);
      expect(readFileSync(join(__dirname, e.src), "utf8")).toContain(e.gate);
    },
  );

  it.each(PATHS.filter((p) => DRIVEN[p]))(
    "%s: refused with nothing written, or INV-1 holds",
    async (p) => {
      const r = await DRIVEN[p]!();
      // Wrong value on master (post-delivery rows): saved with INV-1 broken ({ refused: false, inv1: false }).
      expect(r.refused ? true : r.inv1).toBe(true);
    },
    180_000,
  );
});
