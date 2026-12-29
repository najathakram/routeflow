/**
 * W-3620, real Postgres: "can the person finish the job?" One row is one state of a sale whose customer was wrong; the real
 * services create it, move it, deliver, bill, cancel and undo it. `finish` says whether the job can be done: "yes", or the
 * PR of W-3620 that opens it (then the row proves the refusal wrote nothing). 5 pieces at 20.00, total 100.00.
 * The licence check, the state rules and the PDF are the real ones; only the network (mail, storage) is a stand-in.
 * Collected only by jest.db.config.js. Throwaway `qa-w3620-<run>-<n>` tenants (`assertTestTenant`), acme data.
 */
jest.mock("@react-pdf/renderer", () => ({
  renderToBuffer: async (el: { props: { invoice: object } }) => mockRealPdf(el.props.invoice),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { join } from "path";
import { inflateSync } from "zlib";
import { AuditService } from "../audit/audit.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { AuthorizationOverridesService } from "../authorizations/authorization-overrides.service";
import { describeDb, waitForBlockedSession } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import { ProductLabelsService } from "../product-labels/product-labels.service";
import { RoutesService } from "../routes/routes.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import {
  buildInvoiceLedHarness,
  deleteTestTenants,
} from "./correction/testing/invoice-led-db-harness";
import { emailedByInvoice } from "./invoice-send-state";
import { CUSTOMER_MOVE_LINKS } from "./customer-move-links";
import { InvoiceCustomerMove } from "./invoice-customer-move";
import { InvoicePdfService } from "./invoice-pdf.service";
import { recorderOf } from "./payment-row-writer";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const KINDS = ["orders-first", "invoice-first"] as const;
type Kind = (typeof KINDS)[number];

/** The real template and the real renderer, in a child process: the renderer can't load under Jest. */
function mockRealPdf(invoice: object): Buffer {
  const child = `
    const { renderToBuffer } = require("@react-pdf/renderer");
    const { InvoicePdfTemplate } = require("./src/invoices/invoice-pdf-template.tsx");
    const invoice = JSON.parse(require("fs").readFileSync(0, "utf8"));
    renderToBuffer(require("react").createElement(InvoicePdfTemplate, { invoice })).then((b) => process.stdout.write(b));`;
  const run = spawnSync(process.execPath, ["-r", "ts-node/register", "-e", child], {
    cwd: join(__dirname, "../.."),
    env: { ...process.env, TS_NODE_TRANSPILE_ONLY: "1" },
    input: JSON.stringify(invoice),
    timeout: 30_000,
    maxBuffer: 50_000_000,
  });
  if (run.status !== 0) throw new Error(`pdf child: ${String(run.stderr).slice(0, 800)}`);
  return run.stdout;
}

/** The words printed on a PDF: its streams unpacked, each text run put back together. */
const pdfText = (pdf: Buffer): string =>
  [...pdf.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)]
    .map(([, body]) => {
      try {
        return inflateSync(Buffer.from(body, "latin1")).toString("latin1");
      } catch {
        return ""; // an image
      }
    })
    .join("\n")
    .replace(/\[([^\]]*)\] TJ/g, (_all, run: string) =>
      [...run.matchAll(/<([0-9a-f]*)>/g)]
        .map(([, hex]) => Buffer.from(hex, "hex").toString("latin1"))
        .join(""),
    );

describeDb("W-3620: the customer was wrong, and the person can still finish the sale", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let mover: InvoiceCustomerMove;
  let routes: RoutesService;
  const tenants: string[] = [];
  const deposit = new Set<string>();
  /** How a business hands goods over, where the row needs it (`fulfilment_model`). */
  const fulfilment = new Map<string, string>();
  let overrides: AuthorizationOverridesService;
  let pdfs: InvoicePdfService;
  let printed: Buffer = Buffer.alloc(0);

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    const noop: any = new Proxy(
      {},
      { get: (_t, p) => (p === "then" ? undefined : async () => undefined) },
    );
    const systemConfig = {
      get: async (key: string) =>
        key === "invoice.depositCollectAtOrder" && deposit.has(h.prisma.getTenantId() ?? "")
          ? "true"
          : null,
      getAll: async () => ({}),
    };
    const led = h.orders.featureConfig.getEffectiveMode;
    h.orders.featureConfig.getEffectiveMode = async (t: string, key: string) =>
      (key === "fulfilment_model" && fulfilment.get(t)) || led(t, key);
    const { prisma } = h;
    const sellingRestrictions = new SellingRestrictionsService(
      prisma,
      new ProductLabelsService(prisma),
    );
    overrides = new AuthorizationOverridesService(prisma, new AuditService(prisma));
    const authGuard = new AuthorizationGuardService(prisma, overrides);
    const storage = {
      upload: async (_key: string, pdf: Buffer) => void (printed = pdf),
      presignedUrl: async (key: string) => `https://files.example.invalid/${key}`,
      download: async () => printed,
    };
    pdfs = new InvoicePdfService(
      prisma,
      storage as never,
      systemConfig as never,
      h.orders.featureConfig,
    );
    Object.assign(h.orders, {
      ledger: noop,
      commissionEngine: noop,
      systemConfig,
      policies: { resolve: async () => null },
      sellingRestrictions,
      authGuard,
    });
    Object.assign(h.invoicesService, {
      systemConfig,
      sellingRestrictions,
      authGuard,
      pdfService: pdfs,
      storage,
    });
    mover = new InvoiceCustomerMove(
      h.prisma,
      { syncInvoiceCommissionSafe: async () => undefined } as never,
      sellingRestrictions,
      { can: async () => false } as never,
      authGuard,
    );
    routes = Object.assign(Object.create(RoutesService.prototype), {
      prisma: h.prisma,
      gateway: noop,
      notifications: noop,
      messaging: noop,
      invoicesService: h.invoicesService,
      featureConfig: h.orders.featureConfig,
      logger: { log() {}, warn() {}, error() {} },
    });
    await warmLockPool("order-merge", 2);
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenants) {
      const w = { where: { tenantId } };
      await h.prisma.commissionAccrual.deleteMany(w);
      await h.prisma.salesAgent.deleteMany(w);
      await h.prisma.customerPrice.deleteMany(w);
      await h.prisma.invoice.updateMany({ ...w, data: { deliveryBatchId: null } });
      await h.prisma.deliveryBatch.deleteMany(w);
      await h.prisma.authorizationOverride.deleteMany(w);
      await h.prisma.customerAuthorization.deleteMany(w);
      await h.prisma.sellingRestriction.deleteMany(w);
      await h.prisma.productCategoryLabel.deleteMany(w);
      await h.prisma.customerAddress.deleteMany(w);
      await h.prisma.tenantConfig.deleteMany(w);
    }
    await deleteTestTenants(h.prisma, tenants);
    await h.prisma.$disconnect();
  }, 120_000);

  async function business(kind: Kind) {
    const { prisma } = h;
    const slug = assertTestTenant(
      `qa-w3620-${RUN}-${tenants.length + 1}`,
      "customer-move.jobs.db.spec.ts",
    );
    const tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
    tenants.push(tenantId);
    if (kind === "invoice-first") {
      h.switchOn.add(tenantId);
      await prisma.tenantFeatureConfig.create({
        data: { tenantId, featureKey: "invoice_edit_moves_stock", mode: "on", reason: "test" },
      } as never);
    }
    const mkUser = async (tag: string, role: string) =>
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
    const mkCustomer = async (tag: string) =>
      (
        await prisma.customer.create({
          data: {
            userId: await mkUser(tag, "CUSTOMER"),
            businessName: `acme-${tag}`,
            contactName: "Tester",
            email: `${tag}@acme.invalid`,
            tenantId,
          },
        })
      ).id;
    const user = {
      sub: await mkUser("admin", "TENANT_ADMIN"),
      username: "admin",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const [a, b, c] = [await mkCustomer("a"), await mkCustomer("b"), await mkCustomer("c")];
    const product = (
      await prisma.product.create({
        data: {
          name: `Widget ${slug}`,
          unit: "ea",
          pricePerUnit: 20,
          priceTier2: 15,
          currentStock: 100,
          tenantId,
        },
      })
    ).id;
    const run = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);

    /** A new sale of 5 to `customerId`, by the business's own door, with its invoice made before delivery. */
    async function sell(customerId: string, more: { fulfillPath?: string } = {}) {
      const dto = { customerId, items: [{ productId: product, qty: 5 }], ...more };
      const orderId: string =
        kind === "invoice-first"
          ? (
              (await run(() =>
                h.orders.createSale({ ...dto, deliveredNow: false }, user, {
                  idempotencyKey: `w3620-${randomUUID()}`,
                }),
              )) as any
            ).orderId
          : ((await run(() => h.orders.create(dto, user))) as any).id;
      if (kind === "orders-first")
        await run(() => h.invoicesService.createInvoiceFromOrder(orderId));
      // The sale page has no way to pick the path: it is switched on the order, by its own door.
      const { fulfillPath } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
      if (more.fulfillPath && more.fulfillPath !== fulfillPath)
        await run(() => h.orders.updateFulfillPath(orderId, more, user));
      const made = await prisma.invoice.findFirstOrThrow({ where: { orderId } });
      return { orderId, invoiceId: made.id };
    }
    type Sale = Awaited<ReturnType<typeof sell>>;
    const status = async (s: Sale, ...steps: string[]) => {
      for (const to of steps)
        await run(() => h.orders.changeStatus(s.orderId, { status: to, reason: "test" }, user));
    };
    const force = (s: Sale, to: string) =>
      prisma.order.update({ where: { id: s.orderId }, data: { status: to as never } });
    const invoice = (s: Sale) =>
      prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId }, include: { items: true } });
    const move = async (s: Sale, customerId: string, more = {}, by = user): Promise<any> => {
      const expectedUpdatedAt = (await invoice(s)).updatedAt.toISOString();
      const dto = { customerId, expectedUpdatedAt, reason: "wrong customer", ...more };
      return run(() => mover.move(s.invoiceId, dto as never, by));
    };
    /** Whose it is and what it bills: the order, the invoice, every live invoice of the order. */
    const book = async (s: Sale) => {
      const order = await prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
      const inv = await invoice(s);
      const live = await prisma.invoice.findMany({
        where: { orderId: s.orderId, status: { not: "VOID" } },
      });
      return {
        customers: [...new Set([order.customerId, inv.customerId])],
        order: order.status as string,
        invoice: inv.status as string,
        live: live.length,
        total: Number(inv.total),
      };
    };
    const stockRows = () => prisma.stockMovement.count({ where: { tenantId } });
    const onShelf = async () =>
      Number((await prisma.product.findUniqueOrThrow({ where: { id: product } })).currentStock);
    const moves = (s: Sale) =>
      prisma.auditLog.count({
        where: { tenantId, entityId: s.invoiceId, action: "invoice.customer-changed" },
      });
    /** Every customer sent a message since the last call. */
    const told = () => {
      const [event, push] = [h.orders.messaging.notifyEvent, h.orders.notifications.sendToCustomer];
      const who = [
        ...event.mock.calls.map((c: any[]) => c[1].customerId),
        ...push.mock.calls.map((c: any[]) => c[0]),
      ];
      event.mockClear();
      push.mockClear();
      return [...new Set(who)];
    };
    /** Issue the invoice if delivery left it a draft, then pay it all. Returns what is still owed by each customer. */
    const billAndPay = async (s: Sale) => {
      if ((await invoice(s)).status === "DRAFT")
        await run(() => h.invoicesService.send(s.invoiceId));
      await run(() =>
        h.invoicesService.recordPayment(s.invoiceId, { amount: 100, method: "CASH" } as never, {
          by: recorderOf(user, "STAFF"),
        }),
      );
    };
    const owed = async (customerId: string) => {
      const rows = await prisma.invoice.findMany({
        where: { customerId, status: { notIn: ["DRAFT", "VOID"] } },
        include: { payments: { where: { status: "PAID" } } },
      });
      return rows.reduce(
        (sum, i) => sum + Number(i.total) - i.payments.reduce((p, x) => p + Number(x.amount), 0),
        0,
      );
    };
    const page = (s: Sale): Promise<any> => run(() => h.invoicesService.findOne(s.invoiceId, user));
    /** The stage on the last PDF made (badge and watermark), and whose name is on it. */
    const paper = () => {
      const text = pdfText(printed);
      return {
        stage: [...new Set(text.match(/DRAFT|FINAL/g))].join(),
        to: text.match(/acme-[abc]/)?.[0],
      };
    };
    const email = async (s: Sale, variant?: "draft" | "final") => {
      const mail = (h.invoicesService as any).emailService.sendInvoice as jest.Mock;
      mail.mockClear();
      await run(() => h.invoicesService.sendEmail(s.invoiceId, undefined, variant));
      return mail.mock.calls.length;
    };
    /** Print, Download PDF and the portal's PDF: one door, with no stage asked for. */
    const print = async (s: Sale) => {
      await run(() => pdfs.getOrGenerate(s.invoiceId));
      return paper();
    };
    /** A run whose stops are these customers, with `s` on the first one when given. */
    const plan = async (customerIds: string[]) => {
      const route = await prisma.route.create({ data: { name: slug, tenantId } });
      for (const [i, customerId] of customerIds.entries())
        await prisma.routeStop.create({
          data: { routeId: route.id, stopNumber: i + 1, customerId, tenantId },
        });
      return route.id;
    };
    return {
      tenantId, user, a, b, c, product, run, sell, status, force, invoice, move, book, stockRows,
      onShelf, moves, told, billAndPay, owed, page, email, plan, paper, print,
    }; // prettier-ignore
  }
  type Biz = Awaited<ReturnType<typeof business>>;
  type Sale = Awaited<ReturnType<Biz["sell"]>>;

  /** The states of a sale whose invoice is a draft (void once the order is off). */
  const STATES: Array<
    [string, "yes" | { pr: number; detail: string }, object, (t: Biz, s: Sale) => Promise<unknown>]
  > = [
    ["a draft order", "yes", {}, (t, s) => t.status(s, "DRAFT")],
    ["pending", "yes", {}, async () => undefined],
    ["confirmed", "yes", {}, (t, s) => t.status(s, "CONFIRMED")],
    [
      "out with a carrier",
      "yes",
      { fulfillPath: "SHIP" },
      (t, s) => t.status(s, "CONFIRMED", "OUT_FOR_DELIVERY"),
    ],
    [
      "out for pickup",
      "yes",
      { fulfillPath: "PICKUP" },
      (t, s) => t.status(s, "CONFIRMED", "OUT_FOR_DELIVERY"),
    ],
    ["cancelled", "yes", {}, (t, s) => t.status(s, "CANCELLED")],
    [
      "refused",
      "yes",
      {},
      async (t, s) => {
        await t.status(s, "CANCELLED");
        await t.force(s, "REFUSED");
      },
    ],
    [
      "part-delivered",
      { pr: 4, detail: "ORDER_STATUS" },
      {},
      (t, s) => t.force(s, "PARTIALLY_DELIVERED"),
    ],
    [
      "on a run",
      { pr: 2, detail: "ORDER_STATUS" },
      {},
      async (t, s) => {
        const routeId = await t.plan([t.a]);
        await t.run(() =>
          routes.createRun({ routeId, scheduledDate: new Date().toISOString() } as never),
        );
        const o = await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
        expect(o.routeRunStopId).not.toBeNull();
      },
    ],
  ];

  describe.each(KINDS)("a business that works %s", (kind) => {
    it.each(STATES)(
      "J1, J2 %s: %p",
      async (state, finish, more, reach) => {
        const t = await business(kind);
        const s = await t.sell(t.a, more);
        await reach(t, s);
        const before = { ...(await t.book(s)), rows: await t.stockRows() };
        expect(before.customers).toEqual([t.a]);
        if (finish !== "yes") {
          await expect(t.move(s, t.b)).rejects.toMatchObject({
            response: { reason: "ORDER_LINKED", detail: finish.detail },
          });
          expect({ ...(await t.book(s)), rows: await t.stockRows() }).toEqual(before);
          expect(await t.moves(s)).toBe(0);
          return;
        }
        await t.move(s, t.b);
        expect({ ...(await t.book(s)), rows: await t.stockRows() }).toEqual({
          ...before,
          customers: [t.b],
          total: 100,
        });
        expect(await t.moves(s)).toBe(1);
        if (["cancelled", "refused"].includes(state)) return;

        if (state === "a draft order") await t.status(s, "PENDING");
        if (["a draft order", "pending"].includes(state)) await t.status(s, "CONFIRMED");
        t.told();
        await t.status(s, "DELIVERED");
        expect(t.told()).toEqual([t.b]);
        await t.billAndPay(s);
        expect(await t.book(s)).toMatchObject({ customers: [t.b], invoice: "PAID", live: 1 });
        expect([await t.owed(t.a), await t.owed(t.b)]).toEqual([0, 0]);
        expect(await t.onShelf()).toBe(95);
      },
      60_000,
    );

    /** J3: every road by which the invoice of an undelivered order is already out when the wrong customer is noticed. */
    const ROADS: Array<[string, (t: Biz) => Promise<Sale>]> = [
      [
        "issued at the order for its deposit",
        async (t) => {
          deposit.add(t.tenantId);
          await h.prisma.customer.update({
            where: { id: t.a },
            data: { defaultDepositPercent: 25 },
          });
          await h.prisma.systemConfig.create({
            data: { tenantId: t.tenantId, key: "invoice.depositCollectAtOrder", value: "true" },
          });
          const s = await t.sell(t.a);
          await t.status(s, "CONFIRMED");
          return s;
        },
      ],
      [
        "delivered, issued, then the order reopened",
        async (t) => {
          const s = await t.sell(t.a);
          await t.status(s, "CONFIRMED", "DELIVERED");
          await t.run(() => h.invoicesService.send(s.invoiceId));
          await t.status(s, "CONFIRMED");
          return s;
        },
      ],
      [
        "issued when a shipping business shipped it",
        async (t) => {
          fulfilment.set(t.tenantId, "ship");
          const s = await t.sell(t.a, { fulfillPath: "SHIP" });
          await t.status(s, "CONFIRMED", "OUT_FOR_DELIVERY");
          await t.run(() => h.invoicesService.send(s.invoiceId));
          return s;
        },
      ],
      [
        "marked sent by an import or an older version",
        async (t) => {
          const s = await t.sell(t.a);
          await t.status(s, "CONFIRMED");
          await h.prisma.invoice.update({
            where: { id: s.invoiceId },
            data: { status: "SENT", sentAt: new Date() },
          });
          return s;
        },
      ],
    ];

    it.each(ROADS)(
      "J3 %s: moved, emailed again at once, then delivered and paid",
      async (_r, reach) => {
        const t = await business(kind);
        const s = await reach(t);
        const sent = await t.book(s);
        expect(sent).toMatchObject({ customers: [t.a], invoice: "SENT", live: 1, total: 100 });
        expect(sent.order).not.toBe("DELIVERED");

        await expect(t.move(s, t.b, { reason: undefined })).rejects.toMatchObject({
          response: { code: "AUDIT_REASON_REQUIRED" },
        });
        await t.move(s, t.b);
        expect(await t.book(s)).toEqual({ ...sent, customers: [t.b], invoice: "DRAFT" });

        const final = { stage: "FINAL", to: "acme-b" };
        expect(await t.page(s)).toMatchObject({ sendLocked: null, pdfVariant: "final" });
        expect(await t.print(s)).toEqual(final);
        expect(await t.email(s)).toBe(1);
        expect(t.paper()).toEqual(final);
        expect(await t.book(s)).toEqual({ ...sent, customers: [t.b] });
        expect((await t.page(s)).sendState.state).toBe("unchanged");
        expect(await t.print(s)).toEqual(final); // the portal's copy

        await t.status(s, "DELIVERED");
        expect(await t.book(s)).toEqual({ ...sent, customers: [t.b], order: "DELIVERED" });
        await t.billAndPay(s);
        expect(await t.book(s)).toMatchObject({ invoice: "PAID", live: 1 });
        expect([await t.owed(t.a), await t.owed(t.b)]).toEqual([0, 0]);
      },
      120_000,
    );

    it("J3 moved, emailed as the page asks, moved back and emailed again: final each time, one invoice", async () => {
      const t = await business(kind);
      const s = await ROADS[3][1](t);
      const { customerMoveId } = await t.move(s, t.b);
      await t.email(s, (await t.page(s)).pdfVariant);
      expect(t.paper()).toEqual({ stage: "FINAL", to: "acme-b" });
      await t.move(s, t.a, { undoOf: customerMoveId, reason: "back" });
      await t.email(s, (await t.page(s)).pdfVariant);
      expect(t.paper()).toEqual({ stage: "FINAL", to: "acme-a" });
      expect((await t.page(s)).sendState.state).toBe("unchanged");
      expect(await t.book(s)).toMatchObject({ customers: [t.a], invoice: "SENT", live: 1 });
    }, 120_000);

    it("J3 issued without an email after the move: b was sent nothing; moved back, a's own email counts again", async () => {
      const t = await business(kind);
      const s = await ROADS[3][1](t);
      const said = async () => {
        const { sendState } = await t.page(s);
        const map = await emailedByInvoice(h.prisma as never, t.tenantId, [s.invoiceId]);
        return [sendState.state, sendState.lastSentTo, map.get(s.invoiceId)];
      };
      await t.email(s);
      await h.prisma.emailDelivery.create({
        data: {
          tenantId: t.tenantId,
          kind: "INVOICE_REMINDER",
          toAddress: "a@acme.invalid",
          entityType: "Invoice",
          entityId: s.invoiceId,
          status: "SENT",
        },
      });
      const toA = ["unchanged", "a@acme.invalid", true];
      expect(await said()).toEqual(toA);

      const { customerMoveId } = await t.move(s, t.b);
      expect(await said()).toEqual(["never", null, false]);
      await t.run(() => h.invoicesService.send(s.invoiceId));
      expect(await said()).toEqual(["markedSentNotEmailed", null, false]);

      await t.move(s, t.a, { undoOf: customerMoveId, reason: "back" });
      await t.run(() => h.invoicesService.send(s.invoiceId));
      expect(await said()).toEqual(toA);
      await t.move(s, t.b);
      await t.email(s);
      expect(await said()).toEqual(["unchanged", "b@acme.invalid", true]);
    }, 120_000);

    it("J3 left as a draft: delivery still ends in one invoice of 100.00", async () => {
      const t = await business(kind);
      const s = await ROADS[3][1](t);
      await t.move(s, t.b);
      await t.status(s, "DELIVERED");
      await t.billAndPay(s);
      expect(await t.book(s)).toMatchObject({
        customers: [t.b],
        invoice: "PAID",
        live: 1,
        total: 100,
      });
    }, 60_000);

    it("a draft that was never issued stays locked until delivery, also after a move", async () => {
      const t = await business(kind);
      const s = await t.sell(t.a);
      await t.move(s, t.b);
      expect(await t.page(s)).toMatchObject({
        sendLocked: { reason: "SENDS_AFTER_DELIVERY" },
        pdfVariant: "draft",
      });
      expect(await t.print(s)).toEqual({ stage: "DRAFT", to: "acme-b" });
      await expect(t.run(() => h.invoicesService.send(s.invoiceId))).rejects.toMatchObject({
        response: { code: "INVOICE_SENDS_AFTER_DELIVERY" },
      });
    }, 60_000);

    it("J4 moved to b, then to c, then Undo: the order and the invoice always agree", async () => {
      const t = await business(kind);
      const s = await t.sell(t.a);
      await t.move(s, t.b);
      const second = await t.move(s, t.c);
      expect((await t.book(s)).customers).toEqual([t.c]);
      await t.move(s, t.b, { undoOf: second.customerMoveId, reason: undefined });
      expect((await t.book(s)).customers).toEqual([t.b]);
      expect(await t.moves(s)).toBe(3);
    }, 60_000);

    it("J5 the count changed to 6 after the move: 120.00, at the agreed 20.00, not b's 15.00", async () => {
      const t = await business(kind);
      const s = await t.sell(t.a);
      await h.prisma.customerPrice.create({
        data: { tenantId: t.tenantId, customerId: t.b, productId: t.product, pricingTier: 2 },
      });
      await t.move(s, t.b);
      const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: s.orderId } });
      await t.run(() =>
        h.orders.updateOrderItems(s.orderId, { items: [{ id: line.id, qty: 6 }] }, t.user),
      );
      expect(await t.book(s)).toMatchObject({ customers: [t.b], total: 120, live: 1 });
      expect((await t.invoice(s)).items.map((i) => Number(i.unitPrice))).toEqual([20]);
    }, 60_000);

    it("J6 b already has a pending order: what b orders next is added to that one, never to the moved one", async () => {
      const t = await business(kind);
      const own = await t.sell(t.b);
      const s = await t.sell(t.a);
      for (const x of [own, s])
        await h.prisma.order.update({ where: { id: x.orderId }, data: { skipAutoMerge: false } });
      await t.move(s, t.b);
      const target: any = await t.run(() => h.orders.findActiveOrder(t.b, { forMerge: true }));
      expect(target.id).toBe(own.orderId);
      await t.run(() => h.orders.mergeAllPendingForCustomer(t.b));
      for (const x of [own, s])
        expect(await t.book(x)).toMatchObject({ customers: [t.b], live: 1, total: 100 });
    }, 60_000);

    it("J7 the next run: on b's stop and packing list and in b's portal, gone from a's", async () => {
      const t = await business(kind);
      const s = await t.sell(t.a);
      await t.move(s, t.b);
      const routeId = await t.plan([t.a, t.b]);
      const made: any = await t.run(() =>
        routes.createRun({ routeId, scheduledDate: new Date().toISOString() } as never),
      );
      const list: any = await t.run(() => routes.getRunPackingList(made.id));
      const o = await h.prisma.order.findUniqueOrThrow({
        where: { id: s.orderId },
        include: { routeRunStop: true },
      });
      expect(o.routeRunStop?.customerId).toBe(t.b);
      expect(JSON.stringify(list)).toContain("acme-b");
      const portal = async (customerId: string) =>
        ((await t.run(() => h.orders.findAll({ customerId } as never, t.user))) as any).data.map(
          (x: any) => x.id,
        );
      expect([await portal(t.a), await portal(t.b)]).toEqual([[], [s.orderId]]);
    }, 60_000);

    it("J8 cancelled after the move: the goods come back once, and only b is told", async () => {
      const t = await business(kind);
      const s = await t.sell(t.a);
      await t.move(s, t.b);
      expect(await t.onShelf()).toBe(95);
      t.told();
      await t.status(s, "CANCELLED");
      expect(t.told()).toEqual([t.b]);
      expect(await t.onShelf()).toBe(100);
      expect(await t.book(s)).toMatchObject({ customers: [t.b], order: "CANCELLED", live: 0 });
    }, 60_000);

    // The two rules below stop a move because the LAW asks: the same question, with the same answers, as a new order for b.
    const RESTRICTED = { response: { code: "RESTRICTION_WARNING" } };
    /** The store is in TX, b's address in CA, and the product is banned in CA. */
    const banInCa = async (t: Biz, mode: string) => {
      const { prisma } = h;
      const { tenantId } = t;
      fulfilment.set(tenantId, mode);
      await prisma.tenantFeatureConfig.create({
        data: { tenantId, featureKey: "fulfilment_model", mode, reason: "test" },
      } as never);
      await prisma.systemConfig.create({
        data: { tenantId, key: "selling_restrictions.enabled", value: "true" },
      });
      await prisma.tenantConfig.create({ data: { tenantId, state: "TX" } });
      for (const [customerId, state] of [
        [t.a, "TX"],
        [t.b, "CA"],
        [t.c, "TX"],
      ])
        await prisma.customerAddress.create({
          data: {
            tenantId, customerId, state, stateCode: state, line1: "1 Test St", city: "Testville", zip: "00000",
            isDefault: true, addressType: "BILLING",
          }, // prettier-ignore
        });
      const { id: categoryId } = await prisma.productCategory.create({
        data: { tenantId, name: "Restricted" },
      });
      await prisma.productCategoryLabel.create({
        data: { tenantId, productId: t.product, categoryId, mode: "INCLUDE" },
      });
      await prisma.sellingRestriction.create({
        data: {
          tenantId, categoryId, jurisdiction: "STATE", states: ["CA"], reason: "test ban",
          effectiveFrom: new Date("2026-01-01T00:00:00Z"),
        }, // prettier-ignore
      });
    };
    const stamps = async (t: Biz, s: Sale) => [
      ...(await h.prisma.orderItem.findMany({ where: { orderId: s.orderId } })),
      ...(await t.invoice(s)).items,
    ].map((l) => l.restrictionOverrideReason); // prettier-ignore

    it("law, state: an order that ships is judged where it ships, though b's own default is pickup", async () => {
      const t = await business(kind);
      await banInCa(t, "pickup_ship");
      const s = await t.sell(t.a, { fulfillPath: "SHIP" });
      await t.status(s, "CONFIRMED");
      await expect(t.sell(t.b, { fulfillPath: "SHIP" })).rejects.toMatchObject(RESTRICTED);
      const asked = await t.move(s, t.b).catch((e: unknown) => e);
      expect(asked).toMatchObject(RESTRICTED);
      expect((await t.book(s)).customers).toEqual([t.a]);
      const { warningHash, lines } = asked.getResponse();
      const reason = "b holds a permit";
      const restrictionOverrides = lines.map((l: any) => ({ lineKey: l.lineKey, reason }));
      await t.move(s, t.b, { warningHash, restrictionOverrides });
      expect(await stamps(t, s)).toEqual([reason, reason]);
      await t.status(s, "OUT_FOR_DELIVERY", "DELIVERED");
      await t.billAndPay(s);
      expect(await t.book(s)).toMatchObject({ customers: [t.b], invoice: "PAID", live: 1 });
      expect(await stamps(t, s)).toEqual([reason, reason]);
    }, 60_000);

    /** Where the customer is, in a business that also has a store (TX): banned there, or nobody can tell. */
    const PLACES: Array<[string, Array<{ state: string; isDefault: boolean }>]> = [
      ["in a state that bans it", [{ state: "CA", isDefault: true }]],
      ["with no state on file", []],
      ["with two addresses and no default", ["CA", "TX"].map((state) => ({ state, isDefault: false }))],
    ]; // prettier-ignore
    it.each(
      PLACES.flatMap(([w, p]) => [["moved to", w, p] as const, ["Undo back to", w, p] as const]),
    )(
      "law, state: DELIVERED, %s a pickup customer %s, by staff without Orders: saved, as on master",
      async (job, _where, places) => {
        const t = await business(kind);
        const { prisma } = h;
        const { tenantId } = t;
        await banInCa(t, "pickup_ship");
        const s = await t.sell(t.a, { fulfillPath: "SHIP" });
        await t.status(s, "CONFIRMED", "OUT_FOR_DELIVERY", "DELIVERED");
        const { id: sub } = await prisma.user.create({
          data: {
            email: `op-${tenantId}@example.invalid`, username: `op-${tenantId}`, role: "OPERATOR", tenantId,
            deniedPermissionGroups: ["ORDERS"],
          }, // prettier-ignore
        });
        const staff = { ...t.user, sub, username: "op", role: "OPERATOR" } as JwtPayload;
        const undo = job !== "moved to";
        const to = undo ? t.a : t.b;
        const more = undo
          ? { undoOf: (await t.move(s, t.c, {}, staff)).customerMoveId, reason: "back" }
          : {};
        await prisma.customerAddress.deleteMany({ where: { customerId: to } });
        for (const { state, isDefault } of places)
          await prisma.customerAddress.create({
            data: {
              tenantId, customerId: to, state, stateCode: state, isDefault, line1: "1 Test St", city: "Testville",
              zip: "00000", addressType: "BILLING",
            }, // prettier-ignore
          });
        await t.move(s, to, more, staff);
        expect(await t.book(s)).toMatchObject({ customers: [to], order: "DELIVERED", total: 100 });
      },
      60_000,
    );

    it("law, state: a pickup order is sold in the store, so b's own address asks nothing", async () => {
      const t = await business(kind);
      await banInCa(t, "both");
      const s = await t.sell(t.a, { fulfillPath: "PICKUP" });
      await t.status(s, "CONFIRMED");
      const items = [{ productId: t.product, qty: 5 }];
      const own = { customerId: t.b, items, fulfillPath: "PICKUP" };
      await t.run(() => h.orders.create(own, t.user)); // a new pickup order for b isn't asked
      const old = { restrictionOverrideReason: "for a", restrictionOverrideAt: new Date() };
      await h.prisma.orderItem.updateMany({ where: { orderId: s.orderId }, data: old });
      await t.move(s, t.b);
      expect((await t.book(s)).customers).toEqual([t.b]);
      expect(await stamps(t, s)).toEqual([null, null]); // what was said for a isn't said for b
    }, 60_000);

    /** The product needs a licence; a holds one, b doesn't. */
    const licensed = async (t: Biz) => {
      const { tenantId } = t;
      const { id } = await h.prisma.trackedCategory.create({
        data: { tenantId, name: "Licensed goods", requiresLicense: true },
      });
      await h.prisma.product.update({ where: { id: t.product }, data: { trackedCategoryId: id } });
      await hold(t, t.a, id);
      return id;
    };
    const hold = (t: Biz, customerId: string, trackedCategoryId: string) =>
      h.prisma.customerAuthorization.create({
        data: { tenantId: t.tenantId, customerId, trackedCategoryId, status: "VERIFIED" },
      });
    const noLicence = (trackedCategoryId: string) => ({
      response: {
        code: "REGULATED_AUTH_REQUIRED",
        blockedCategories: [{ trackedCategoryId, categoryName: "Licensed goods", reason: "NO_AUTH" }],
      },
    }); // prettier-ignore

    it.each([
      ["b's licence is added", (t: Biz, _s: Sale, cat: string) => hold(t, t.b, cat)],
      [
        "the seller takes responsibility for this order",
        (t: Biz, s: Sale, trackedCategoryId: string) =>
          t.run(() =>
            overrides.createOverride(
              t.b,
              { trackedCategoryId, reason: "ok", scope: `ORDER:${s.orderId}`, acknowledgedTenant: "acme" },
              t.user,
            ),
          ), // prettier-ignore
      ],
    ])("law, licence: asked as for a new order, twice, then %s and the sale is finished", async (_a, answer) => {
      const t = await business(kind);
      const cat = await licensed(t);
      const s = await t.sell(t.a);
      await t.status(s, "CONFIRMED");
      const before = await t.book(s);
      await expect(t.sell(t.b)).rejects.toMatchObject(noLicence(cat));
      for (const _press of [1, 2]) await expect(t.move(s, t.b)).rejects.toMatchObject(noLicence(cat));
      expect([await t.book(s), await t.moves(s)]).toEqual([before, 0]);

      await answer(t, s, cat);
      await t.move(s, t.b);
      const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: s.orderId } });
      for (const qty of [6, 5])
        await t.run(() =>
          h.orders.updateOrderItems(s.orderId, { items: [{ id: line.id, qty }] }, t.user),
        );
      await t.status(s, "CONFIRMED", "DELIVERED"); // an edit sends the order back to pending
      await t.billAndPay(s);
      expect(await t.book(s)).toMatchObject({ customers: [t.b], invoice: "PAID", total: 100 });
      expect(await t.onShelf()).toBe(95);
    }, 60_000); // prettier-ignore

    it("law, licence: an exact Undo isn't asked; the same move back without naming it is", async () => {
      const t = await business(kind);
      const cat = await licensed(t);
      const s = await t.sell(t.a);
      await hold(t, t.b, cat);
      const { customerMoveId } = await t.move(s, t.b);
      await h.prisma.customerAuthorization.deleteMany({ where: { customerId: t.a } });
      await expect(t.move(s, t.a)).rejects.toMatchObject(noLicence(cat));
      await t.move(s, t.a, { undoOf: customerMoveId, reason: undefined });
      expect((await t.book(s)).customers).toEqual([t.a]);
    }, 60_000);

    it.each([["DELIVERED"], ["CANCELLED"], ["DRAFT"]])(
      "law, licence: %s, no goods to hand over, so the move doesn't ask",
      async (to) => {
        const t = await business(kind);
        const cat = await licensed(t);
        const s = await t.sell(t.a);
        if (to === "DELIVERED") await t.status(s, "CONFIRMED");
        await t.status(s, to);
        await t.move(s, t.b);
        expect((await t.book(s)).customers).toEqual([t.b]);
        if (to === "DRAFT") await expect(t.status(s, "PENDING")).rejects.toMatchObject(noLicence(cat));
      },
      60_000,
    ); // prettier-ignore

    it("law, licence: the draft order became a sale while it was being moved: ask, don't move", async () => {
      const t = await business(kind);
      const cat = await licensed(t);
      const s = await t.sell(t.a);
      await t.status(s, "DRAFT");
      expect(await raced(t, s, { status: "PENDING" })).toMatchObject({
        response: { code: "INVOICE_CHANGED_CONCURRENTLY" },
      });
      await expect(t.move(s, t.b)).rejects.toMatchObject(noLicence(cat));
      expect((await t.book(s)).customers).toEqual([t.a]);
    }, 60_000);
  });

  /** Someone else changes the order after the move's first check and before its lock: what the move answers. */
  async function raced(t: Biz, s: Sale, data: object): Promise<unknown> {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const held = new Promise<void>((r) => (locked = r));
    const holder = h.prisma.$transaction(async (tx: any) => {
      await tx.order.update({ where: { id: s.orderId }, data });
      locked();
      await gate;
    });
    await held;
    const racing = t.move(s, t.b).catch((e: unknown) => e);
    await waitForBlockedSession(h.prisma as never);
    release();
    await holder;
    return racing;
  }

  it("J9 put on a run after the first check: refused under the lock, nothing written", async () => {
    const t = await business("orders-first");
    const s = await t.sell(t.a);
    const routeId = await t.plan([t.a]);
    const run = await h.prisma.routeRun.create({
      data: { routeId, scheduledDate: new Date(), tenantId: t.tenantId },
    });
    expect(await raced(t, s, { routeRunId: run.id })).toMatchObject({
      response: { reason: "ORDER_LINKED", detail: "ORDER_STATUS" },
    });
    expect((await t.book(s)).customers).toEqual([t.a]);
    expect(await t.moves(s)).toBe(0);
  }, 60_000);

  it("L2 every table the list says moves has no row left on a: an open order, then a delivered route order", async () => {
    const { prisma } = h;
    for (const routed of [false, true]) {
      const t = await business("orders-first");
      const s = await t.sell(t.a);
      const { tenantId } = t;
      let stopId: string | null = null;
      if (routed) {
        const routeId = await t.plan([t.a]);
        const run = await prisma.routeRun.create({
          data: { routeId, scheduledDate: new Date(), status: "COMPLETED", tenantId },
        });
        const { id: routeStopId } = await prisma.routeStop.findFirstOrThrow({ where: { routeId } });
        const stop = await prisma.routeRunStop.create({
          data: {
            routeStopId,
            routeRunId: run.id,
            stopNumber: 1,
            customerId: t.a,
            status: "COMPLETED",
            tenantId,
          },
        });
        stopId = stop.id;
        await prisma.order.update({
          where: { id: s.orderId },
          data: { status: "DELIVERED", routeRunId: run.id, routeRunStopId: stop.id },
        });
      }
      const batch = await prisma.deliveryBatch.create({
        data: { tenantId, customerId: t.a, routeRunStopId: stopId },
      });
      await prisma.invoice.update({
        where: { id: s.invoiceId },
        data: { deliveryBatchId: batch.id },
      });
      const agent = await prisma.salesAgent.create({
        data: { tenantId, name: "acme agent" } as never,
      });
      await prisma.commissionAccrual.create({
        data: {
          tenantId,
          invoiceId: s.invoiceId,
          customerId: t.a,
          agentId: agent.id,
          basisDate: new Date(),
          baseAmount: 100,
          ratePct: 5,
          rateSource: "AGENT_DEFAULT",
          accruedAmount: 5,
          payableAmount: 5,
        },
      } as never);
      await t.move(s, t.b);
      const moved = Object.keys(CUSTOMER_MOVE_LINKS)
        .filter((m) => CUSTOMER_MOVE_LINKS[m] === "MOVES")
        .filter((m) => routed || m !== "RouteRunStop");
      const on = async (customerId: string) =>
        Object.fromEntries(
          await Promise.all(
            moved.map(async (m) => [
              m,
              await (prisma as any)[m[0].toLowerCase() + m.slice(1)].count({
                where: { tenantId, customerId },
              }),
            ]),
          ),
        );
      expect(await on(t.a)).toEqual(Object.fromEntries(moved.map((m) => [m, 0])));
      expect(await on(t.b)).toEqual(Object.fromEntries(moved.map((m) => [m, 1])));
    }
  }, 60_000);
});
