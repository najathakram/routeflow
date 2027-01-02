/**
 * W-3620, real Postgres: "can the person finish the job?" One row is one state of a sale whose customer was wrong; the real
 * services create it, move it, deliver, bill, cancel and undo it. `finish` says whether the job can be done: "yes", or the
 * PR of W-3620 that opens it (then the row proves the refusal wrote nothing). 5 pieces at 20.00, total 100.00.
 * The licence check, the state rules and the PDF are the real ones; only the network (mail, storage) is a stand-in.
 * Collected only by jest.db.config.js. Throwaway `qa-w3620-<run>-<n>` tenants (`assertTestTenant`), acme data.
 */
jest.mock("@react-pdf/renderer", () => ({
  renderToBuffer: async ({ props }: { props: { invoice?: object; pages?: object[] } }) =>
    props.invoice ? mockRealPdf(props.invoice) : Buffer.from(JSON.stringify(props.pages)), // a packing slip: its data
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { spawnSync } from "child_process";
import { randomUUID } from "crypto";
import { join } from "path";
import { inflateSync } from "zlib";
import type { AuditEntityType } from "@routeflow/types";
import { readAuditHistory } from "../audit/audit-history-query";
import { AuditService } from "../audit/audit.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { AuthorizationOverridesService } from "../authorizations/authorization-overrides.service";
import { describeDb, waitForBlockedSession } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import { EstimatesService } from "../estimates/estimates.service";
import { CustomersService } from "../customers/customers.service";
import { ReceiptService } from "../documents/receipt.service";
import { ChangeRequestsService } from "../orders/change-requests.service";
import { OrdersController } from "../orders/orders.controller";
import { PackingSlipService } from "../orders/packing-slip.service";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { OrderTemplatesService } from "../order-templates/order-templates.service";
import { ProductLabelsService } from "../product-labels/product-labels.service";
import { RecurringInvoicesService } from "../recurring-invoices/recurring-invoices.service";
import { BuyerController } from "../buyer/buyer.controller";
import { RegulatedVisibilityService } from "../buyer/regulated-visibility.service";
import { RoutesService } from "../routes/routes.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { CommissionStatementsService } from "../sales-agents/commission-statements.service";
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
  [...pdf.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)\nendstream/g)]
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
  let engine: CommissionEngineService;
  const paysAgents = new Set<string>();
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
    engine = new CommissionEngineService(
      prisma,
      { hasFlag: async (tenantId: string) => paysAgents.has(tenantId) } as never,
      new AuditService(prisma),
    );
    mover = new InvoiceCustomerMove(
      h.prisma,
      engine, // the real one; a business pays agents only once `agents` names it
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
      for (const model of [
        "commissionPayout",
        "commissionStatementLine",
        "commissionAdjustment",
        "commissionStatement",
        "agentAssignment",
        "salesAgentRate",
        "expense",
        "expenseCategory",
        "orderReviewFlag",
        "estimate",
      ])
        // prettier-ignore
        await (h.prisma as any)[model]?.deleteMany(w);
      await h.prisma.commissionAccrual.deleteMany(w);
      await h.prisma.salesAgent.deleteMany(w);
      await h.prisma.customerPrice.deleteMany(w);
      await h.prisma.invoice.updateMany({
        ...w,
        data: { deliveryBatchId: null, recurringInvoiceId: null },
      });
      await h.prisma.order.updateMany({ ...w, data: { templateId: null } });
      await h.prisma.orderTemplate.deleteMany(w);
      await h.prisma.recurringInvoice.deleteMany(w);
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
    ["part-delivered", "yes", {}, (t, s) => t.force(s, "PARTIALLY_DELIVERED")],
    [
      "on a run",
      "yes",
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
        if (["a draft order", "pending", "on a run"].includes(state))
          await t.status(s, "CONFIRMED");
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

        await t.move(s, t.b, { reason: undefined }); // W-3911: no reason needed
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

    describe("W-3910: every invoice of the sale goes with it", () => {
      type Press = { siblings?: object[]; [more: string]: unknown };
      const CHANGED = { response: { code: "INVOICE_CHANGED_CONCURRENTLY" } };
      const PAID_BY_B = { paidBy: "NEW_CUSTOMER" };
      const invoicesOf = (orderId: string) =>
        h.prisma.invoice.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
      const itemOf = async (orderId: string, productId: string) =>
        (await h.prisma.orderItem.findFirstOrThrow({ where: { orderId, productId } })).id;
      const bill = async (t: Biz, orderId: string, qty: number, productId = t.product) => {
        const items = [{ orderItemId: await itemOf(orderId, productId), qty }];
        await t.run(() => h.invoicesService.createPartialFromOrder(orderId, { items } as never));
        return { orderId, invoiceId: (await invoicesOf(orderId)).at(-1)!.id };
      };
      const order = async (t: Biz, qty = 5, more = {}) => {
        const dto = { customerId: t.a, items: [{ productId: t.product, qty }], ...more };
        const { id } = (await t.run(() => h.orders.create(dto as never, t.user))) as any;
        await t.status({ orderId: id, invoiceId: "" }, "CONFIRMED");
        return id as string;
      };
      /** One order to a, one draft invoice per count of pieces. */
      const parts = async (t: Biz, pieces = [3, 2]) => {
        const orderId = await order(
          t,
          pieces.reduce((x, y) => x + y),
        );
        const made: Sale[] = [];
        for (const qty of pieces) made.push(await bill(t, orderId, qty));
        return made;
      };
      /** What the window sends: the other live invoices of the sale, as it read them. */
      const seen = async (s: Sale) =>
        (await invoicesOf(s.orderId))
          .filter((i) => i.id !== s.invoiceId && i.status !== "VOID")
          .map((i) => ({ invoiceId: i.id, expectedUpdatedAt: i.updatedAt.toISOString() }));
      const press = async (t: Biz, s: Sale, to: string, more: Press = {}) =>
        t.move(s, to, { siblings: await seen(s), ...more });
      const name = (t: Biz, id: string) => (id === t.a ? "a" : id === t.b ? "b" : "c");
      /** The order's customer, then each invoice as [customer, status, total]. */
      const sale = async (t: Biz, orderId: string) => {
        const o = await h.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
        const rows = await invoicesOf(orderId);
        return [name(t, o.customerId), ...rows.map((i) => [name(t, i.customerId), i.status, Number(i.total)])];
      }; // prettier-ignore
      const issue = async (t: Biz, orderId: string) => {
        for (const i of await invoicesOf(orderId))
          if (i.status === "DRAFT") await t.run(() => h.invoicesService.send(i.id));
      };
      const pay = (t: Biz, invoiceId: string, amount: number) =>
        t.run(() =>
          h.invoicesService.recordPayment(invoiceId, { amount, method: "CASH" } as never, {
            by: recorderOf(t.user, "STAFF"),
          }),
        );
      const owed = async (t: Biz) => [await t.owed(t.a), await t.owed(t.b)];
      /** Deliver what is left, issue, and pay: b ends with the whole 100.00 billed and nothing owed. */
      const finish = async (t: Biz, orderId: string, owes: number) => {
        await t.status({ orderId, invoiceId: "" }, "DELIVERED");
        await issue(t, orderId);
        expect(await owed(t)).toEqual([0, owes]);
        for (const i of await h.prisma.invoice.findMany({ where: { orderId, status: "SENT" } }))
          await pay(t, i.id, Number(i.total));
        expect(await owed(t)).toEqual([0, 0]);
        expect(await t.onShelf()).toBe(95);
      };
      const lastMove = async (s: Sale) =>
        (
          await h.prisma.auditLog.findFirstOrThrow({
            where: { entityId: s.invoiceId, action: "invoice.customer-changed" },
            orderBy: { createdAt: "desc" },
          })
        ).id;
      const regulated = async (t: Biz, s: Sale, periodBucket: string) => {
        const { tenantId } = t;
        const cat = { tenantId, name: `tobacco ${periodBucket}` };
        const { id: trackedCategoryId } =
          (await h.prisma.trackedCategory.findFirst({ where: cat })) ??
          (await h.prisma.trackedCategory.create({ data: cat }));
        const { items } = await t.invoice(s);
        await h.prisma.regulatedSalesLedger.create({
          data: {
            tenantId, trackedCategoryId, entryType: "SALE", invoiceId: s.invoiceId, invoiceItemId: items[0].id,
            qty: 2, netSales: 40, soldAt: new Date(`${periodBucket}-10T12:00:00Z`), periodBucket,
          }, // prettier-ignore
        });
        return trackedCategoryId;
      };

      afterEach(async () => {
        const rows = await h.prisma.invoice.findMany({
          where: { tenantId: tenants.at(-1), status: { not: "VOID" }, orderId: { not: null } },
          include: { order: true },
        });
        expect(rows.filter((i) => i.customerId !== i.order!.customerId)).toEqual([]);
      });

      it("T1, T8 two drafts of 60.00 and 40.00: both move, Undo from the other one brings both back, then b again", async () => {
        const t = await business(kind);
        const [one, two] = await parts(t);
        const at = (line1: string) => ({ billTo: { line1 }, shipTo: { line1 } });
        for (const [s, line1] of [[one, "1 First St"], [two, "2 Second St"]] as const)
          await h.prisma.invoice.update({ where: { id: s.invoiceId }, data: at(line1) }); // prettier-ignore
        await press(t, one, t.b);
        expect(await sale(t, one.orderId)).toEqual(["b", ["b", "DRAFT", 60], ["b", "DRAFT", 40]]);
        expect([await t.moves(one), await t.moves(two)]).toEqual([1, 1]);
        expect((await t.invoice(two)).billTo).toBeNull();

        await t.move(two, t.a, { undoOf: await lastMove(two) });
        expect(await sale(t, one.orderId)).toEqual(["a", ["a", "DRAFT", 60], ["a", "DRAFT", 40]]);
        expect(await t.invoice(one)).toMatchObject(at("1 First St"));
        expect(await t.invoice(two)).toMatchObject(at("2 Second St"));

        await press(t, two, t.b);
        await finish(t, one.orderId, 100);
      }, 60_000);

      it.each([0, 1])("T2 60.00 paid in cash and 40.00 draft, pressed on number %i: who paid is asked, b owes 40.00", async (n) => {
        const t = await business(kind);
        const both = await parts(t);
        await t.status(both[0], "DELIVERED");
        await t.run(() => h.invoicesService.send(both[0].invoiceId));
        await pay(t, both[0].invoiceId, 60);
        const money = () => h.prisma.invoicePayment.findMany({ where: { tenantId: t.tenantId } });
        const before = await money();
        const was = await sale(t, both[0].orderId);

        const asked: any = await press(t, both[n], t.b).catch((e: unknown) => e);
        expect(asked).toMatchObject({ response: { reason: "NOT_DRAFT" } }); // no answer given: the screen asks it
        expect(asked.getResponse().otherInvoice?.id).toBe(n ? both[0].invoiceId : undefined);
        expect(await sale(t, both[0].orderId)).toEqual(was);

        const { customerMoveId } = await press(t, both[n], t.b, PAID_BY_B);
        expect(await sale(t, both[0].orderId)).toEqual(["b", ["b", "PAID", 60], ["b", "DRAFT", 40]]);
        expect(await money()).toEqual(before);
        await t.move(both[n], t.a, { undoOf: customerMoveId });
        expect(await sale(t, both[0].orderId)).toEqual(was);
        await press(t, both[n], t.b, PAID_BY_B);
        await t.run(() => h.invoicesService.send(both[1].invoiceId));
        expect(await owed(t)).toEqual([0, 40]);
      }, 60_000); // prettier-ignore

      it("T3 3 of 5 delivered and 60.00 cash at the door, stop finished: the run still expects 60.00, and the rest bills 40.00 to b", async () => {
        const t = await business(kind);
        const s = await t.sell(t.a);
        await t.status(s, "CONFIRMED");
        const routeId = await t.plan([t.a]);
        const scheduledDate = new Date().toISOString();
        const run: any = await t.run(() => routes.createRun({ routeId, scheduledDate } as never));
        const going = { status: "IN_PROGRESS", startedAt: new Date() } as const;
        await h.prisma.routeRun.update({ where: { id: run.id }, data: going });
        const place = async () => {
          const o = await h.prisma.order.findUniqueOrThrow({
            where: { id: s.orderId },
            include: { routeRunStop: true },
          });
          const { collectedPayments }: any = await t.run(() => routes.findOneRun(run.id, t.user));
          return [o.routeRunId, o.routeRunStopId, o.routeRunStop?.status, collectedPayments];
        };
        const stopId = (await place())[1];
        const orderItemId = await itemOf(s.orderId, t.product);
        const deliveries = [{ orderItemId, type: "PARTIAL", quantityDelivered: 3 }];
        const payment = { amount: 60, method: "CASH" };
        await t.run(() =>
          routes.completeWithPayment(run.id, stopId, { deliveries, payment } as never, t.user),
        );
        await t.force(s, "PARTIALLY_DELIVERED"); // old rows only: today a finished stop makes the order DELIVERED
        const door = await place();
        expect(door).toEqual([run.id, stopId, "COMPLETED", expect.objectContaining({ cashTotal: 60 })]);

        await press(t, s, t.b, PAID_BY_B);
        expect(await place()).toEqual(door);
        await t.status(s, "OUT_FOR_DELIVERY");
        const rest = { deliveries: [{ orderItemId, quantityDelivered: 2 }], reason: "the rest" };
        await t.run(() =>
          h.orders.changeStatus(s.orderId, { status: "PARTIALLY_DELIVERED", ...rest } as never, t.user),
        );
        await t.status(s, "DELIVERED");
        expect(await sale(t, s.orderId)).toEqual(["b", ["b", "PAID", 60], ["b", "DRAFT", 40]]);

        await press(t, s, t.a, PAID_BY_B); // delivered on a finished stop, two invoices: back to a, then b for good
        await press(t, s, t.b, PAID_BY_B);
        expect(await place()).toEqual(door);
        await issue(t, s.orderId);
        expect(await owed(t)).toEqual([0, 40]);
      }, 90_000); // prettier-ignore

      it.each(["no stop", "the rest on a's waiting stop, b has one too"])(
        "T4 3 of 5 delivered by the office, %s: it moves and the rest is billed to b",
        async (where) => {
          const t = await business(kind);
          const orderId = await order(t);
          const s = { orderId, invoiceId: "" };
          await t.status(s, "OUT_FOR_DELIVERY");
          const deliveries = [{ orderItemId: await itemOf(orderId, t.product), quantityDelivered: 3 }];
          await t.run(() =>
            h.orders.changeStatus(orderId, { status: "PARTIALLY_DELIVERED", deliveries } as never, t.user),
          );
          await t.run(() => h.invoicesService.createInvoiceFromOrder(orderId));
          s.invoiceId = (await invoicesOf(orderId))[0].id;
          const stops = new Map<string, string>();
          if (where !== "no stop") {
            const routeId = await t.plan([t.a, t.b]);
            const data = { routeId, scheduledDate: new Date(), tenantId: t.tenantId };
            const run = await h.prisma.routeRun.create({ data });
            for (const r of await h.prisma.routeStop.findMany({ where: { routeId } })) {
              const { stopNumber, customerId, tenantId } = r;
              const stop = { routeStopId: r.id, routeRunId: run.id, stopNumber, customerId, tenantId };
              stops.set(customerId!, (await h.prisma.routeRunStop.create({ data: stop })).id);
            }
            const on = { routeRunId: run.id, routeRunStopId: stops.get(t.a) };
            await h.prisma.order.update({ where: { id: orderId }, data: on });
          }
          const stopOf = async () =>
            (await h.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).routeRunStopId;
          const { customerMoveId } = await press(t, s, t.b);
          expect(await sale(t, orderId)).toEqual(["b", ["b", "DRAFT", 60]]);
          expect(await stopOf()).toBe(stops.get(t.b) ?? null);
          await t.move(s, t.a, { undoOf: customerMoveId });
          expect([await sale(t, orderId), await stopOf()]).toEqual([["a", ["a", "DRAFT", 60]], stops.get(t.a) ?? null]);
          await press(t, s, t.b);
          if (stops.size) return;
          await finish(t, orderId, 100);
        },
        60_000,
      ); // prettier-ignore

      it("T5 three invoices of 10.00 at 8.25%, their cents shared out: all move, still 32.48; 3 cents off still refuses", async () => {
        const t = await business(kind);
        await h.prisma.product.update({ where: { id: t.product }, data: { pricePerUnit: 10 } });
        const all = await parts(t, [1, 1, 1]);
        const tax = async (s: Sale, taxAmount: number) => {
          await h.prisma.invoiceItem.updateMany({ where: { invoiceId: s.invoiceId }, data: { taxRate: 0.0825 } });
          await h.prisma.invoice.update({ where: { id: s.invoiceId }, data: { taxAmount, total: 10 + taxAmount } });
        };
        for (const [i, cents] of [0.83, 0.83, 0.86].entries()) await tax(all[i], cents);
        const { invoiceNumber } = await t.invoice(all[2]);
        await expect(press(t, all[0], t.b)).rejects.toMatchObject({
          response: { reason: "TOTALS_WOULD_CHANGE", otherInvoice: { invoiceNumber } },
        });
        await tax(all[2], 0.82);
        await press(t, all[0], t.b);
        const after = await invoicesOf(all[0].orderId);
        expect(after.map((i) => [name(t, i.customerId), Number(i.total)])).toEqual([["b", 10.83], ["b", 10.83], ["b", 10.82]]);
      }, 60_000); // prettier-ignore

      it.each([false, true])("T6 one check of 100.00 over both (it pays another sale too: %p)", async (third) => {
        const t = await business(kind);
        const both = await parts(t);
        const paid: Array<[Sale, number]> = [[both[0], 60], [both[1], 40]];
        if (third) paid.push([(await parts(t, [1]))[0], 20]);
        for (const { orderId } of new Map(paid.map(([s]) => [s.orderId, s])).values()) {
          await t.status({ orderId, invoiceId: "" }, "DELIVERED");
          await issue(t, orderId);
        }
        const allocations = paid.map(([s, amount]) => ({ invoiceId: s.invoiceId, amount }));
        const check = { customerId: t.a, totalAmount: third ? 120 : 100, method: "CHECK", referenceNumber: "1001", allocations };
        await t.run(() =>
          h.invoicesService.recordStandalonePayment(check as never, { by: recorderOf(t.user, "STAFF") } as never),
        );
        const money = () => h.prisma.invoicePayment.findMany({ where: { tenantId: t.tenantId } });
        const before = await money();
        const was = await sale(t, both[0].orderId);
        const moved: any = await press(t, both[0], t.b, PAID_BY_B).catch((e: unknown) => e);
        if (third) expect(moved).toMatchObject({ response: { reason: "PAYMENT_GROUP" } });
        expect(await sale(t, both[0].orderId)).toEqual(third ? was : ["b", ["b", "PAID", 60], ["b", "PAID", 40]]);
        expect(await money()).toEqual(before);
      }, 60_000); // prettier-ignore

      it("T7 a regulated split, two invoices in one group: both move, the ledger is not touched", async () => {
        const t = await business(kind);
        const both = await parts(t);
        await h.prisma.invoice.updateMany({
          where: { orderId: both[0].orderId },
          data: { invoiceGroupId: randomUUID() },
        });
        await regulated(t, both[1], "2031-02");
        const ledger = () =>
          h.prisma.regulatedSalesLedger.findMany({ where: { tenantId: t.tenantId } });
        const before = await ledger();
        await press(t, both[0], t.b);
        expect(await sale(t, both[0].orderId)).toEqual(["b", ["b", "DRAFT", 60], ["b", "DRAFT", 40]]);
        expect(await ledger()).toEqual(before);
      }, 60_000); // prettier-ignore

      it.each([false, true])("T8 billed again after the move (paid: %p): Undo takes the new invoice back too, or names it", async (paid) => {
        const t = await business(kind);
        const orderId = await order(t);
        const one = await bill(t, orderId, 3);
        const { customerMoveId } = await press(t, one, t.b);
        const two = await bill(t, orderId, 2);
        if (paid) {
          await t.status(one, "DELIVERED");
          await t.run(() => h.invoicesService.send(two.invoiceId));
          await pay(t, two.invoiceId, 40);
        }
        const undo = t.move(one, t.a, { undoOf: customerMoveId });
        if (paid) {
          const otherInvoice = { id: two.invoiceId };
          await expect(undo).rejects.toMatchObject({ response: { reason: "NOT_DRAFT", otherInvoice } });
        } else await undo;
        const who = paid ? "b" : "a";
        expect(await sale(t, orderId)).toEqual([who, [who, "DRAFT", 60], [who, paid ? "PAID" : "DRAFT", 40]]);
      }, 60_000); // prettier-ignore

      it("T9 the 40.00 is paid, or the rest is billed, between opening and pressing: 409, a still has the sale", async () => {
        const t = await business(kind);
        const [one, two] = await parts(t, [2, 2, 1]);
        await t.status(one, "DELIVERED");
        const siblings = await seen(one);
        await t.run(() => h.invoicesService.send(two.invoiceId));
        await pay(t, two.invoiceId, 40);
        const was = await sale(t, one.orderId);
        for (const old of [siblings, siblings.slice(1), []])
          await expect(press(t, one, t.b, { siblings: old, ...PAID_BY_B })).rejects.toMatchObject(CHANGED);
        expect([await sale(t, one.orderId), await t.moves(one)]).toEqual([was, 0]);
      }, 60_000); // prettier-ignore

      it("T9 another invoice changes after the first check: 409 under the lock, nothing moved", async () => {
        const t = await business(kind);
        const [one, two] = await parts(t);
        const data = {
          invoices: { update: { where: { id: two.invoiceId }, data: { notes: "x" } } },
        };
        expect(await raced(t, one, data, { siblings: await seen(one) })).toMatchObject(CHANGED);
        expect(await sale(t, one.orderId)).toEqual(["a", ["a", "DRAFT", 60], ["a", "DRAFT", 40]]);
      }, 60_000);

      it.each(["the rest", "everything left"])("T10 %s is billed while the sale moves: never an invoice for a on b's order", async (what) => {
        const t = await business(kind);
        const orderId = await order(t);
        const one = await bill(t, orderId, 3);
        const moving = {
          customerId: t.b,
          invoices: { update: { where: { id: one.invoiceId }, data: { customerId: t.b } } },
        };
        const billing = () =>
          what === "the rest"
            ? bill(t, orderId, 2)
            : t.run(() => h.invoicesService.createInvoiceFromOrder(orderId));
        expect(await raced(t, one, moving, {}, billing)).toMatchObject({
          response: { code: "ORDER_CHANGED_DURING_EDIT" },
        });
        await billing();
        expect(await sale(t, orderId)).toEqual(["b", ["b", "DRAFT", 60], ["b", "DRAFT", 40]]);
      }, 60_000); // prettier-ignore

      it("T11 one of two is in a filed month: refused by its number, nothing moved", async () => {
        const t = await business(kind);
        const [one, two] = await parts(t);
        const trackedCategoryId = await regulated(t, two, "2031-02");
        await h.prisma.regulatedFiling.create({
          data: {
            tenantId: t.tenantId,
            trackedCategoryId,
            reportTemplate: "GENERIC",
            periodKey: "2031-02",
            periodStart: new Date("2031-02-01T00:00:00Z"),
            periodEnd: new Date("2031-03-01T00:00:00Z"),
            status: "GENERATED",
            rows: [],
          },
        });
        const { invoiceNumber } = await t.invoice(two);
        const refused: any = await press(t, one, t.b).catch((e: unknown) => e);
        expect(refused.getResponse()).toMatchObject({
          reason: "FILED_PERIOD",
          nextStep: "OPEN_INVOICE",
          otherInvoice: { id: two.invoiceId, invoiceNumber },
          message: expect.stringContaining(`${invoiceNumber} can't move yet, so nothing moved.`),
        });
        expect(await sale(t, one.orderId)).toEqual(["a", ["a", "DRAFT", 60], ["a", "DRAFT", 40]]);
        expect([await t.moves(one), await t.moves(two)]).toEqual([0, 0]);
      }, 60_000);

      it("T12 a live one and a void one: the live one moves, the void stays; the void then follows alone, and its Undo leaves the order", async () => {
        const t = await business(kind);
        const [gone, live] = await parts(t);
        await t.run(() => h.invoicesService.voidInvoice(gone.invoiceId, t.user as never));
        await press(t, live, t.b);
        expect(await sale(t, live.orderId)).toEqual(["b", ["a", "VOID", 60], ["b", "DRAFT", 40]]);
        const { customerMoveId } = await press(t, gone, t.b);
        expect(await sale(t, live.orderId)).toEqual(["b", ["b", "VOID", 60], ["b", "DRAFT", 40]]);
        await t.move(gone, t.a, { undoOf: customerMoveId });
        expect(await sale(t, live.orderId)).toEqual(["b", ["a", "VOID", 60], ["b", "DRAFT", 40]]);
      }, 60_000);

      it("T13 the banned product is only in what is still to go: the usual warning names it, and the answer is kept", async () => {
        const t = await business(kind);
        await banInCa(t, "pickup_ship");
        const { tenantId } = t;
        const fine = { name: "Fine widget", unit: "ea", pricePerUnit: 20, currentStock: 100, tenantId };
        const { id: productId } = await h.prisma.product.create({ data: fine });
        const items = [{ productId, qty: 3 }, { productId: t.product, qty: 2 }];
        const orderId = await order(t, 5, { items, fulfillPath: "SHIP" });
        const s = await bill(t, orderId, 3, productId);
        const asked: any = await press(t, s, t.b).catch((e: unknown) => e);
        expect(asked).toMatchObject(RESTRICTED);
        const { warningHash, lines } = asked.getResponse();
        expect(lines.map((l: any) => l.productId)).toEqual([t.product]);
        expect(await sale(t, orderId)).toEqual(["a", ["a", "DRAFT", 60]]);
        const reason = "b holds a permit";
        const restrictionOverrides = lines.map((l: any) => ({ lineKey: l.lineKey, reason }));
        await press(t, s, t.b, { warningHash, restrictionOverrides });
        const line = await itemOf(orderId, t.product);
        const kept = await h.prisma.orderItem.findUniqueOrThrow({ where: { id: line } });
        expect(kept.restrictionOverrideReason).toBe(reason);
        expect(await sale(t, orderId)).toEqual(["b", ["b", "DRAFT", 60]]);
      }, 60_000); // prettier-ignore

      it("T14 an old tab sends no list: refused as before, naming the other invoice", async () => {
        const t = await business(kind);
        const [one, two] = await parts(t);
        await expect(t.move(one, t.b)).rejects.toMatchObject({
          response: { reason: "ORDER_LINKED", detail: "OTHER_INVOICE", otherInvoice: { id: two.invoiceId } },
        });
        expect(await sale(t, one.orderId)).toEqual(["a", ["a", "DRAFT", 60], ["a", "DRAFT", 40]]);
      }, 60_000); // prettier-ignore
    });
  });

  /** Someone else changes the order after the move's first check and before its lock: what the move answers. */
  async function raced(
    t: Biz,
    s: Sale,
    data: object,
    more = {},
    job: () => Promise<unknown> = () => t.move(s, t.b, more),
  ): Promise<unknown> {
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
    const racing = job().catch((e: unknown) => e);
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
      response: { code: "INVOICE_CHANGED_CONCURRENTLY" },
    });
    expect((await t.book(s)).customers).toEqual([t.a]);
    expect(await t.moves(s)).toBe(0);
  }, 60_000);

  describe("change requests follow the customer the order had when they were made", () => {
    const BY = ["own login", "staff", "driver"] as const;
    async function asking() {
      const { prisma } = h;
      const t = await business("orders-first");
      const s = await t.sell(t.a);
      await t.status(s, "CONFIRMED", "DELIVERED");
      const login = async (customerId: string) =>
        ({
          ...t.user,
          sub: (await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })).userId,
          role: "CUSTOMER",
        }) as JwtPayload;
      const driverUser = await prisma.user.create({
        data: { email: `d-${t.tenantId}@example.invalid`, username: `d-${t.tenantId}`, role: "DRIVER", tenantId: t.tenantId },
      }); // prettier-ignore
      const driver = { ...t.user, sub: driverUser.id, role: "DRIVER" } as JwtPayload;
      /** One answered request by each of the three, while the order is `customerId`'s. */
      const ask = async (customerId: string, tag: string) => {
        const by = { "own login": await login(customerId), staff: t.user, driver };
        for (const who of BY)
          await prisma.changeRequest.create({
            data: {
              tenantId: t.tenantId, orderId: s.orderId, type: "NOTE", status: "APPROVED", note: `${tag} ${who}`,
              payload: { text: tag }, requestedById: by[who].sub, requestedByRole: by[who].role,
            } as never,
          }); // prettier-ignore
        return BY.map((who) => `${tag} ${who}`);
      };
      const requests: ChangeRequestsService = Object.assign(
        Object.create(ChangeRequestsService.prototype),
        { prisma },
      );
      const notes = (rows: any[]) => rows.map((r) => r.note).sort();
      const list = async (who: JwtPayload): Promise<any[]> =>
        t.run(() => requests.listForOrder(s.orderId, who));
      const listed = async (who: JwtPayload) => notes(await list(who));
      const onOrder = async (who: JwtPayload) =>
        notes(((await t.run(() => h.orders.findOne(s.orderId, who))) as any).changeRequests);
      /** What a customer reads, in the list and on the order: the two must agree. */
      const sees = async (customerId: string) => {
        const who = await login(customerId);
        const rows = await listed(who);
        expect(await onOrder(who)).toEqual(rows);
        return rows;
      };
      return { t, s, driver, login, ask, sees, list, listed, onOrder };
    }

    it("never moved: all of them, as before", async () => {
      const { t, ask, sees } = await asking();
      const a = await ask(t.a, "a");
      expect(await sees(t.a)).toEqual([...a].sort());
    }, 60_000);

    it("the change request list carries the same fields as the order; staff get the row as it is", async () => {
      const { t, s, login, ask, list } = await asking();
      await ask(t.a, "a");
      const who = await login(t.a);
      const fields = (rows: any[]) => Object.keys(rows[0]).sort();
      const order: any = await t.run(() => h.orders.findOne(s.orderId, who));
      expect(fields(await list(who))).toEqual(fields(order.changeRequests));
      expect(fields(await list(t.user))).toEqual(expect.arrayContaining(["requestedById", "resolvedById"]));
    }, 60_000); // prettier-ignore

    it.each(["as today", "before orders had a row of their own"])("the moved draft deleted later, moved %s: as before the delete", async (when) => {
      const { t, s, ask, sees, listed } = await asking();
      const a = await ask(t.a, "a");
      await t.move(s, t.b);
      const b = await ask(t.b, "b");
      if (when !== "as today")
        await h.prisma.auditLog.deleteMany({ where: { tenantId: t.tenantId, action: "order.customer-moved" } });
      expect((await t.invoice(s)).status).toBe("DRAFT");
      await t.run(() => h.invoicesService.deleteInvoice(s.invoiceId, t.user));
      expect(await sees(t.b)).toEqual([...b].sort());
      expect(await listed(t.user)).toEqual([...a, ...b].sort());
      await t.run(() => h.invoicesService.createInvoiceFromOrder(s.orderId));
      const { id } = await h.prisma.invoice.findFirstOrThrow({ where: { orderId: s.orderId } });
      await t.move({ ...s, invoiceId: id }, t.a);
      expect(await sees(t.a)).toEqual([...a].sort());
    }, 60_000); // prettier-ignore

    it("moved to b, back by Undo, then to b and on to c; staff and the driver read them all", async () => {
      const { t, s, driver, ask, sees, listed, onOrder } = await asking();
      const a1 = await ask(t.a, "a1");
      const { customerMoveId } = await t.move(s, t.b);
      expect(await sees(t.b)).toEqual([]);
      const b1 = await ask(t.b, "b1");
      expect(await sees(t.b)).toEqual([...b1].sort());
      await t.move(s, t.a, { undoOf: customerMoveId });
      expect(await sees(t.a)).toEqual([...a1].sort());
      const a2 = await ask(t.a, "a2");
      expect(await sees(t.a)).toEqual([...a1, ...a2].sort());
      await t.move(s, t.b);
      expect(await sees(t.b)).toEqual([...b1].sort());
      await t.move(s, t.c);
      const c1 = await ask(t.c, "c1");
      expect(await sees(t.c)).toEqual([...c1].sort());

      const all = [...a1, ...b1, ...a2, ...c1].sort();
      expect([await listed(t.user), await onOrder(t.user), await listed(driver)]).toEqual([all, all, all]);
      const { id: driverId } = await h.prisma.driver.create({
        data: { userId: driver.sub, tenantId: t.tenantId } as never,
      });
      const routeId = await t.plan([t.a]);
      const { id: routeRunId } = await h.prisma.routeRun.create({
        data: { routeId, driverId, scheduledDate: new Date(), tenantId: t.tenantId },
      });
      await h.prisma.order.update({ where: { id: s.orderId }, data: { routeRunId } });
      expect(await onOrder(driver)).toEqual(all);
    }, 60_000); // prettier-ignore

    it.each([false, true])("the moved draft is deleted afterwards (moved, back and moved again first: %p)", async (undo) => {
      const { t, s, ask, sees } = await asking();
      await ask(t.a, "a1");
      const { customerMoveId } = await t.move(s, t.b);
      if (undo) {
        await t.move(s, t.a, { undoOf: customerMoveId });
        await t.move(s, t.b);
      }
      const b1 = await ask(t.b, "b1");
      await t.run(() => h.invoicesService.deleteInvoice(s.invoiceId, t.user));
      expect(await h.prisma.invoice.count({ where: { orderId: s.orderId } })).toBe(0);
      expect(await sees(t.b)).toEqual([...b1].sort());
    }, 60_000); // prettier-ignore

    it("moved, its draft deleted and made again, moved on to c and back: b reads b's own", async () => {
      const { t, s, ask, sees } = await asking();
      await ask(t.a, "a1");
      await t.move(s, t.b);
      await t.run(() => h.invoicesService.deleteInvoice(s.invoiceId, t.user));
      const b1 = await ask(t.b, "b1");
      await t.run(() => h.invoicesService.createInvoiceFromOrder(s.orderId));
      const { id: invoiceId } = await h.prisma.invoice.findFirstOrThrow({
        where: { orderId: s.orderId },
      });
      const again = { ...s, invoiceId };
      const { customerMoveId } = await t.move(again, t.c);
      expect(await sees(t.c)).toEqual([]);
      await t.move(again, t.b, { undoOf: customerMoveId });
      expect(await sees(t.b)).toEqual([...b1].sort());
    }, 60_000);

    it("moved, back by Undo, then the draft is deleted: a reads a's own, not b's", async () => {
      const { t, s, ask, sees } = await asking();
      const a1 = await ask(t.a, "a1");
      const { customerMoveId } = await t.move(s, t.b);
      await ask(t.b, "b1");
      await t.move(s, t.a, { undoOf: customerMoveId });
      await t.run(() => h.invoicesService.deleteInvoice(s.invoiceId, t.user));
      expect(await sees(t.a)).toEqual([...a1].sort());
    }, 60_000);

    it("an earlier move with only its invoice's row, then a new move and its Undo", async () => {
      const { t, s, ask, sees } = await asking();
      const a1 = await ask(t.a, "a1");
      await t.move(s, t.b);
      const own = { tenantId: t.tenantId, action: "order.customer-moved" };
      expect((await h.prisma.auditLog.deleteMany({ where: own })).count).toBe(1); // as moves were written before
      const b1 = await ask(t.b, "b1");
      const { customerMoveId } = await t.move(s, t.c);
      expect(await sees(t.c)).toEqual([]);
      await t.move(s, t.b, { undoOf: customerMoveId });
      expect(await sees(t.b)).toEqual([...b1].sort());
      const b2 = await ask(t.b, "b2");
      await t.move(s, t.a);
      expect(await sees(t.a)).toEqual([...a1].sort());
      await t.move(s, t.b);
      expect(await sees(t.b)).toEqual([...b1, ...b2].sort());
    }, 60_000);

    it("one line per move in Activity and in each record's History, the Undo too", async () => {
      const { t, s } = await asking();
      const { customerMoveId } = await t.move(s, t.b);
      await t.move(s, t.a, { undoOf: customerMoveId });
      const moves = async (entity?: { type: AuditEntityType; id: string }) =>
        (
          await readAuditHistory(h.prisma, {
            tenantId: t.tenantId, tenantContext: null, entity, limit: 50, costVisible: true,
          } as never)
        ).entries.map((e) => e.label).filter((l) => /moved/i.test(l)); // prettier-ignore
      expect({
        activity: await moves(),
        invoice: await moves({ type: "invoice", id: s.invoiceId }),
        order: await moves({ type: "Order", id: s.orderId }),
        a: await moves({ type: "Customer", id: t.a }),
        b: await moves({ type: "Customer", id: t.b }),
      }).toEqual({
        activity: Array(2).fill("Invoice moved to another customer"),
        invoice: Array(2).fill("Invoice moved to another customer"),
        order: Array(2).fill("Order moved to another customer"),
        a: [],
        b: [],
      });
    }, 60_000);

    it("a void invoice that follows the order later is no move of the order", async () => {
      const { t, s, ask, sees } = await asking();
      await t.run(() => h.invoicesService.voidInvoice(s.invoiceId, t.user as never));
      await t.run(() => h.invoicesService.createInvoiceFromOrder(s.orderId));
      const live = await h.prisma.invoice.findFirstOrThrow({
        where: { orderId: s.orderId, status: { not: "VOID" } },
      });
      await ask(t.a, "a1");
      await t.move({ ...s, invoiceId: live.id }, t.b);
      const b1 = await ask(t.b, "b1");
      const { updatedAt } = await h.prisma.invoice.findUniqueOrThrow({ where: { id: live.id } });
      const siblings = [{ invoiceId: live.id, expectedUpdatedAt: updatedAt.toISOString() }];
      await t.move(s, t.b, { siblings });
      expect(await sees(t.b)).toEqual([...b1].sort());
      // The order has a row of its own only for the move it took part in.
      const rows = await h.prisma.auditLog.findMany({
        where: { tenantId: t.tenantId, action: "order.customer-moved" },
      });
      expect(rows.map((r) => [r.entityType, r.entityId, (r.meta as any).before, (r.meta as any).after])).toEqual([
        ["Order", s.orderId, { customerId: t.a }, { customerId: t.b }],
      ]); // prettier-ignore
    }, 60_000);
  });

  describe("W-3910: the sale came from somewhere else, and the customer can still change", () => {
    const DAY = 86_400_000;
    const ago = (days: number) => new Date(Date.now() - days * DAY);

    /** An issued invoice moves to b and is issued to b. Every live invoice of an order ends with its order. */
    const toB = async (t: Biz, s: Sale, more = {}) => {
      const issue = async () => {
        if ((await t.invoice(s)).status === "DRAFT")
          await t.run(() => h.invoicesService.send(s.invoiceId));
      };
      await issue();
      const answer = await t.move(s, t.b, more);
      await together(t);
      await issue();
      return answer;
    };
    const together = async (t: Biz) => {
      const live = await h.prisma.invoice.findMany({
        where: { tenantId: t.tenantId, orderId: { not: null }, status: { not: "VOID" } },
        include: { order: { select: { customerId: true } } },
      });
      expect(live.filter((i) => i.customerId !== i.order!.customerId)).toEqual([]);
    };
    const both = async (t: Biz) => ({ a: await t.owed(t.a), b: await t.owed(t.b) });
    const buyer = async (t: Biz) =>
      ({
        ...t.user,
        sub: (await h.prisma.customer.findUniqueOrThrow({ where: { id: t.a } })).userId,
        role: "CUSTOMER",
      }) as JwtPayload;
    const invoiceOf = async (t: Biz, orderId: string): Promise<Sale> => {
      await t.run(() => h.invoicesService.createInvoiceFromOrder(orderId));
      const { id } = await h.prisma.invoice.findFirstOrThrow({ where: { orderId } });
      return { orderId, invoiceId: id };
    };

    /** a's own order from the portal, delivered. */
    async function portal(t: Biz, own: { notes?: string; line?: string; lines?: number; open?: boolean } = {}): Promise<Sale> {
      const items = [{ productId: t.product, qty: 5, notes: own.line }];
      if (own.lines === 2) {
        const second = { name: "Gadget", unit: "ea", pricePerUnit: 10, currentStock: 100, tenantId: t.tenantId };
        const { id } = await h.prisma.product.create({ data: second });
        items.push({ productId: id, qty: 1, notes: own.line });
      }
      const dto = { customerId: t.a, notes: own.notes, items };
      const who = await buyer(t);
      const order: any = await t.run(() => h.orders.create(dto, who));
      const row = await h.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      expect([row.source, row.sourceRecorded]).toEqual(["APP", true]);
      const s = await invoiceOf(t, order.id);
      if (!own.open) await t.status(s, "CONFIRMED", "DELIVERED");
      return s;
    } // prettier-ignore

    /** a's standing order of 5 for every day, made 30 days ago. */
    async function standing(t: Biz, by: "TENANT_ADMIN" | null = "TENANT_ADMIN") {
      const { prisma } = h;
      // The daily run is for active businesses only.
      await prisma.tenant.update({ where: { id: t.tenantId }, data: { status: "ACTIVE" } });
      const { id } = await prisma.orderTemplate.create({
        data: {
          tenantId: t.tenantId, customerId: t.a, name: "acme every day", daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
          createdAt: ago(30), createdByRole: by, itemsEditedByRole: by,
          items: { create: [{ tenantId: t.tenantId, productId: t.product, qty: 5 }] },
        },
      }); // prettier-ignore
      const templates = new OrderTemplatesService(
        prisma,
        h.tenantCtx,
        h.orders,
        { checkAuthorized: async () => ({ blocked: [] }) } as never,
        { sendToCustomer: async () => undefined, sendToTenantOperators: async () => undefined } as never,
        { get: async () => "0" } as never,
        h.orders.sellingRestrictions,
        { read: async () => "off" } as never,
        new RegulatedVisibilityService(prisma),
      ); // prettier-ignore
      const orders = () =>
        prisma.order.findMany({ where: { templateId: id }, orderBy: { createdAt: "asc" } });
      /** The daily run: today's, or the one of another day (its last run, 12:00 UTC). */
      const daily = async (day = 0) => {
        const at = new Date(Date.now() + day * DAY);
        at.setUTCHours(12, 0, 0, 0);
        await templates.generateDailyOrders(day ? at : undefined);
        return orders();
      };
      const [first] = await daily();
      const s = await invoiceOf(t, first.id);
      await t.status(s, "CONFIRMED", "DELIVERED");
      return { s, daily, id, templates, orders };
    }

    /** a's recurring invoice of 100.00, made 30 days ago, and its first run. */
    async function recurring(t: Biz) {
      const { prisma } = h;
      const { id } = await prisma.recurringInvoice.create({
        data: {
          tenantId: t.tenantId, customerId: t.a, frequency: "WEEKLY", dayOfWeek: 1, nextRunAt: ago(0), createdAt: ago(30),
          items: { create: [{ tenantId: t.tenantId, productId: t.product, description: "Widget", qty: 5, unitPrice: 20 }] },
        },
      }); // prettier-ignore
      const schedules = new RecurringInvoicesService(
        prisma,
        h.tenantCtx,
        h.invoicesService,
        h.orders.sellingRestrictions,
        { sendToTenantOperators: async () => undefined } as never,
        { hasFlag: async () => true } as never,
      );
      const run = async (): Promise<Sale> => {
        const made: any = await t.run(() => schedules.runNow(id, t.user));
        return { orderId: "", invoiceId: made.id };
      };
      return { s: await run(), run, id };
    }

    it("R1 a portal order: a owes 0.00, b 100.00; it is in b's list, gone from a's, and nobody is told", async () => {
      const t = await business("orders-first");
      const s = await portal(t);
      await t.run(() => h.invoicesService.send(s.invoiceId));
      t.told();
      await t.move(s, t.b);
      expect(t.told()).toEqual([]);
      await together(t);
      await t.run(() => h.invoicesService.send(s.invoiceId));
      expect(await both(t)).toEqual({ a: 0, b: 100 });
      const listed = async (customerId: string) =>
        ((await t.run(() => h.orders.findAll({ customerId } as never, t.user))) as any).data.map(
          (x: any) => x.id,
        );
      expect([await listed(t.a), await listed(t.b)]).toEqual([[], [s.orderId]]);
    }, 60_000);

    it("R2 today's standing order: b owes 100.00, the daily run makes no second one today, and the next day's is a's", async () => {
      const t = await business("orders-first");
      const { s, daily } = await standing(t);
      await toB(t, s);
      expect(await both(t)).toEqual({ a: 0, b: 100 });
      expect((await daily()).map((o) => o.customerId)).toEqual([t.b]);
      expect((await daily(1)).map((o) => o.customerId)).toEqual([t.b, t.a]);
    }, 60_000);

    it.each(["the store's Reorder", "Generate now"])("%s, pressed after the order moved: a new order for a, once", async (door) => {
      const t = await business("orders-first");
      const { s, daily, id, templates, orders } = await standing(t);
      const store = Object.assign(Object.create(BuyerController.prototype), {
        prisma: h.prisma, templatesService: templates, oversellReader: (templates as any).oversellReader,
      });
      const press = async (): Promise<string> => {
        const made: any = await t.run(() =>
          door === "Generate now"
            ? templates.generateOrderForUser(id, t.user)
            : store.reorderFromTemplate(id, { tenantId: t.tenantId, customerId: t.a }),
        );
        return made.id;
      };
      /** The moved order is as new as a press that came just before this one. */
      const justMade = () => h.prisma.order.update({ where: { id: s.orderId }, data: { createdAt: new Date() } });
      const book = async () => (await orders()).map((o) => [o.id, o.customerId]).sort();
      const { customerMoveId } = await t.move(s, t.b);
      await justMade();
      const made = await press();
      expect(made).not.toBe(s.orderId);
      const two = [[s.orderId, t.b], [made, t.a]].sort();
      expect([await press(), await book()]).toEqual([made, two]);
      await daily();
      expect(await book()).toEqual(two);
      await t.move(s, t.a, { undoOf: customerMoveId });
      expect(await book()).toEqual([[s.orderId, t.a], [made, t.a]].sort());
    }, 60_000); // prettier-ignore

    it("two presses at once after the order moved: one new order for a, and both get it", async () => {
      const t = await business("orders-first");
      const { s, id, templates, orders } = await standing(t);
      await t.move(s, t.b);
      await h.prisma.order.update({ where: { id: s.orderId }, data: { createdAt: new Date() } });
      const press = () => t.run(() => templates.generateOrderForUser(id, t.user)) as Promise<any>;
      const made = await Promise.all([press(), press()]);
      const own = (await orders()).filter((o) => o.customerId === t.a).map((o) => o.id);
      expect(made.map((o) => o.id)).toEqual([own[0], own[0]]);
      expect(own).toHaveLength(1);
    }, 60_000);

    it("a standing order's order moved to b and back to a answers the next press again", async () => {
      const t = await business("orders-first");
      const { s, id, templates, orders } = await standing(t);
      await t.move(s, t.b);
      await t.move(s, t.a);
      await h.prisma.order.update({ where: { id: s.orderId }, data: { createdAt: new Date() } });
      const again: any = await t.run(() => templates.generateOrderForUser(id, t.user));
      expect([again.id, (await orders()).length]).toEqual([s.orderId, 1]);
    }, 60_000);

    it("the daily order of a standing order nobody is recorded for: known by its standing order", async () => {
      const t = await business("orders-first");
      const { s, id } = await standing(t, null);
      const order: any = await t.run(() => h.orders.findOne(s.orderId, t.user));
      expect(order).toMatchObject({ source: "APP", sourceRecorded: true, templateId: id });
      await t.move(s, t.b);
      const { meta } = await h.prisma.auditLog.findFirstOrThrow({
        where: { entityId: s.orderId, action: "order.customer-moved" },
      });
      expect((meta as any).extra).toEqual({ notes: "[]" });
    }, 60_000);

    it.each(["an office sale", "a portal order"])("%s with a void invoice that stayed: a customer's order lists their own invoices, staff all", async (what) => {
      const t = await business("orders-first");
      const s = what === "a portal order" ? await portal(t) : await t.sell(t.a);
      if (what !== "a portal order") await t.status(s, "CONFIRMED", "DELIVERED");
      await t.run(() => h.invoicesService.send(s.invoiceId));
      await t.run(() => h.invoicesService.voidInvoice(s.invoiceId, t.user as never));
      await t.run(() => h.invoicesService.createInvoiceFromOrder(s.orderId));
      const { id: live } = await h.prisma.invoice.findFirstOrThrow({ where: { orderId: s.orderId, status: { not: "VOID" } } });
      const sale = { ...s, invoiceId: live };
      const page = async (customerId: string) => {
        if ((await t.invoice(sale)).status === "DRAFT") await t.run(() => h.invoicesService.send(live));
        const { userId } = await h.prisma.customer.findUniqueOrThrow({ where: { id: customerId } });
        const read = async (who: JwtPayload) =>
          ((await t.run(() => h.orders.findOne(s.orderId, who))) as any).invoices.map((i: any) => i.id).sort();
        return [await read({ ...t.user, sub: userId, role: "CUSTOMER" } as JwtPayload), await read(t.user)];
      };
      const all = [s.invoiceId, live].sort();
      expect(await page(t.a)).toEqual([all, all]);
      await t.move(sale, t.b);
      expect((await t.invoice(s)).customerId).toBe(t.a);
      expect(await page(t.b)).toEqual([[live], all]);
      await t.move(sale, t.a);
      expect(await page(t.a)).toEqual([all, all]);
    }, 60_000); // prettier-ignore

    it("R3 an invoice of a recurring schedule: b owes 100.00, the next one is a's", async () => {
      const t = await business("orders-first");
      const { s, run } = await recurring(t);
      await toB(t, s);
      expect(await both(t)).toEqual({ a: 0, b: 100 });
      const next = await t.invoice(await run());
      expect([next.customerId, Number(next.total)]).toEqual([t.a, 100]);
    }, 60_000);

    it("R4 an invoice made from an estimate: b owes 100.00, the estimate stays a's and keeps its invoice", async () => {
      const t = await business("orders-first");
      const { id } = await h.prisma.estimate.create({
        data: {
          tenantId: t.tenantId, estimateNumber: "EST-1", customerId: t.a, status: "ACCEPTED", subtotal: 100, total: 100,
          items: { create: [{ tenantId: t.tenantId, productId: t.product, description: "Widget", qty: 5, unitPrice: 20, subtotal: 100 }] },
        },
      }); // prettier-ignore
      await t.run(() => h.module.get(EstimatesService).convertToInvoice(id, t.user));
      const estimate = () => h.prisma.estimate.findUniqueOrThrow({ where: { id } });
      const invoiceId = (await estimate()).invoiceId!;
      await toB(t, { orderId: "", invoiceId });
      expect(await both(t)).toEqual({ a: 0, b: 100 });
      expect(await estimate()).toMatchObject({ customerId: t.a, invoiceId, status: "CONVERTED" });
    }, 60_000);

    it("R5 an open review flag goes along and stays open", async () => {
      const t = await business("orders-first");
      const s = await t.sell(t.a);
      await t.status(s, "CONFIRMED", "DELIVERED");
      await t.run(() => h.invoicesService.send(s.invoiceId));
      const flag = { tenantId: t.tenantId, orderId: s.orderId, kind: "PRICE_CHANGED_OFFLINE" as const };
      await h.prisma.orderReviewFlag.create({ data: { ...flag, detail: {} } });
      await t.move(s, t.b);
      await together(t);
      expect(await t.book(s)).toMatchObject({ customers: [t.b], live: 1, total: 100 });
      expect(await h.prisma.orderReviewFlag.count({ where: { ...flag, resolvedAt: null } })).toBe(1);
    }, 60_000); // prettier-ignore

    it("R5b an open change request still stops it", async () => {
      const t = await business("orders-first");
      const s = await t.sell(t.a);
      await t.status(s, "CONFIRMED", "DELIVERED");
      await h.prisma.changeRequest.create({
        data: {
          tenantId: t.tenantId, orderId: s.orderId, type: "NOTE", status: "PENDING", payload: {},
          requestedById: t.user.sub, requestedByRole: "TENANT_ADMIN",
        } as never,
      }); // prettier-ignore
      await expect(toB(t, s)).rejects.toMatchObject({
        response: { reason: "ORDER_LINKED", detail: "OPEN_REVIEW" },
      });
      expect(await both(t)).toEqual({ a: 100, b: 0 });
    }, 60_000);

    it.each(["an office sale", "a portal order"])("%s, moved and then saved twice as it is: still b's 100.00", async (what) => {
      const t = await business("orders-first");
      const s = what === "an office sale" ? await t.sell(t.a) : await portal(t);
      await t.move(s, t.b);
      const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: s.orderId } });
      for (const _save of [1, 2])
        await t.run(() => h.orders.updateOrderItems(s.orderId, { items: [{ id: line.id, qty: 5 }] }, t.user));
      await together(t);
      expect(await t.book(s)).toMatchObject({ customers: [t.b], live: 1, total: 100 });
      expect(await t.onShelf()).toBe(95);
    }, 60_000); // prettier-ignore

    /** Which of the note lines each door gives: to `reader` (a customer), and on every paper, which goes to the customer. */
    async function doorsOf(t: Biz, s: Sale, reader: string) {
      const { prisma } = h;
      const { userId } = await prisma.customer.findUniqueOrThrow({ where: { id: reader } });
      const login = { ...t.user, sub: userId, role: "CUSTOMER" } as JwtPayload;
      const ctx = { tenantId: t.tenantId, tenantSlug: t.user.tenantSlug, customerId: reader, userId };
      const store = Object.assign(Object.create(BuyerController.prototype), {
        prisma, invoicesService: h.invoicesService, invoicePdfService: pdfs, ordersService: h.orders,
      }); // prettier-ignore
      const staffRoute = Object.assign(Object.create(OrdersController.prototype), { ordersService: h.orders });
      const customers = Object.assign(Object.create(CustomersService.prototype), { prisma });
      const sheets = { upload: async (_key: string, pdf: Buffer) => void (slip = pdf), presignedUrl: async () => "slip" };
      const all = { resolve: async (_t: string, key: string) => (key.endsWith("Notes") ? "show" : "all_paths") };
      const slips = new PackingSlipService(prisma, sheets as never, all as never);
      let slip: Buffer = Buffer.alloc(0);
      let mail = "";
      const send = async (m: { html: string; text: string }) => ((mail = m.html + m.text), { delivered: true });
      const receipts = new ReceiptService(prisma, { send, tenantLook: async () => ({ kind: "neutral" }) } as never);
      const doors: Record<string, () => Promise<unknown>> = {
        "order page": () => store.getOrder(s.orderId, ctx),
        "order list": () => store.getOrders(ctx, {}),
        "order list, own login": () => h.orders.findAll({} as never, login),
        "customer's orders": () => customers.findOrders(reader, login),
        "order answer": async () => staffRoute.forCaller(login, await prisma.order.findUniqueOrThrow({ where: { id: s.orderId }, include: { lineItems: true } })),
        "invoice page": () => store.getInvoice(s.invoiceId, ctx),
        "invoice page, own login": () => h.invoicesService.findOne(s.invoiceId, login),
        "invoice list": () => store.getInvoices(ctx, {}),
        "invoice list, own login": () => h.invoicesService.findAll({} as never, login),
        "invoice PDF": async () => (await pdfs.getOrGenerate(s.invoiceId), pdfText(printed)),
        "slip of the order": async () => (await slips.generate([s.orderId]), slip.toString()),
        "slip of the invoice": async () => (await slips.generate([], [s.invoiceId]), slip.toString()),
        receipt: async () => (await receipts.send(s.orderId, { channel: "email", to: "x@example.invalid" } as never), mail),
        "staff's order page": () => h.orders.findOne(s.orderId, t.user),
        "staff's invoice page": () => h.invoicesService.findOne(s.invoiceId, t.user),
      };
      const out: Record<string, string> = {};
      for (const [door, read] of Object.entries(doors)) {
        const text = JSON.stringify(await t.run(read));
        out[door] = ["a-order", "a-line", "office", "our-own"].filter((w) => text.includes(w)).join(" ");
      }
      return out;
    } // prettier-ignore

    /** The doors with each line kept or left out; the business's own words on the invoice always stay. */
    const give = (order: string, line: string, staff = `${order} ${line}`) => {
      const both = `${order} ${line}`.trim();
      const bill = `${line} our-own`.trim();
      return {
        "order page": both,
        "order list": both,
        "order list, own login": both,
        "customer's orders": order,
        "order answer": both,
        "invoice page": bill,
        "invoice page, own login": bill,
        "invoice list": "our-own",
        "invoice list, own login": "our-own",
        "invoice PDF": bill,
        "slip of the order": order,
        "slip of the invoice": order,
        receipt: line,
        "staff's order page": staff,
        "staff's invoice page": "a-line our-own",
      };
    };

    /** a's delivered online order with a note on it and the same note on two lines, and the business's words on its invoice. */
    async function noted(t: Biz) {
      const s = await portal(t, { notes: "a-order", line: "a-line", lines: 2 });
      await h.prisma.invoice.update({ where: { id: s.invoiceId }, data: { notes: "our-own" } });
      const issue = () => t.run(() => h.invoicesService.send(s.invoiceId));
      await issue();
      const to = async (customer: string, more = {}) => {
        const answer = await t.move(s, customer, more);
        await issue();
        return answer;
      };
      return { s, to };
    }

    it("the notes follow the customer they were written for, at every door, and come back with Undo", async () => {
      const t = await business("orders-first");
      const { s, to } = await noted(t);
      const stored = () =>
        h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId }, include: { lineItems: { select: { notes: true } } } }); // prettier-ignore
      const before = await stored();
      expect(await doorsOf(t, s, t.a)).toEqual(give("a-order", "a-line"));
      const { customerMoveId } = await to(t.b);
      expect(await doorsOf(t, s, t.b)).toEqual(give("", "", "a-order a-line"));
      // The office adds a line for the new customer.
      await t.run(() => h.orders.updateOrderItems(s.orderId, { items: [], orderNotes: "office" }, t.user));
      if ((await t.invoice(s)).status === "DRAFT") await t.run(() => h.invoicesService.send(s.invoiceId));
      expect(await doorsOf(t, s, t.b)).toEqual(give("office", "", "a-order a-line office"));
      expect([(await stored()).notes, (await stored()).lineItems]).toEqual([
        `${before.notes}\noffice`,
        before.lineItems,
      ]);
      await to(t.a, { undoOf: customerMoveId });
      expect(await doorsOf(t, s, t.a)).toEqual(give("a-order", "a-line", "a-order a-line office"));
    }, 240_000); // prettier-ignore

    it("moved on to a third customer, and moved back: each reads their own lines", async () => {
      const t = await business("orders-first");
      const { s, to } = await noted(t);
      await to(t.b);
      const { notes } = await h.prisma.order.findUniqueOrThrow({ where: { id: s.orderId } });
      await h.prisma.order.update({
        where: { id: s.orderId },
        data: { notes: `${notes}\noffice` },
      });
      const staff = "a-order a-line office";
      expect(await doorsOf(t, s, t.b)).toEqual(give("office", "", staff));
      await to(t.c);
      expect(await doorsOf(t, s, t.c)).toEqual(give("", "", staff));
      await to(t.b);
      expect(await doorsOf(t, s, t.b)).toEqual(give("office", "", staff));
      await to(t.a);
      expect(await doorsOf(t, s, t.a)).toEqual(give("a-order", "a-line", staff));
    }, 240_000);

    it("an invoice made after the move takes the lines' notes along, and the rule with them", async () => {
      const t = await business("orders-first");
      const { s, to } = await noted(t);
      await to(t.b);
      await t.run(() => h.invoicesService.voidInvoice(s.invoiceId, t.user as never));
      await t.run(() => h.invoicesService.createInvoiceFromOrder(s.orderId));
      const made = await h.prisma.invoice.findFirstOrThrow({
        where: { orderId: s.orderId, status: { not: "VOID" } },
        include: { items: true },
      });
      expect(made.items.map((i) => i.notes)).toEqual(["a-line", "a-line"]);
      await h.prisma.invoice.update({ where: { id: made.id }, data: { notes: "our-own" } });
      await t.run(() => h.invoicesService.send(made.id));
      expect(await doorsOf(t, { ...s, invoiceId: made.id }, t.b)).toEqual(
        give("", "", "a-order a-line"),
      );
    }, 120_000);

    it("an order's invoice has no duplicate, moved or not: the line notes stay with the order", async () => {
      const t = await business("orders-first");
      const { s, to } = await noted(t);
      const copy = () => t.run(() => h.invoicesService.duplicate(s.invoiceId, t.user));
      await expect(copy()).rejects.toThrow("Cannot duplicate an order-linked invoice");
      await to(t.b);
      await expect(copy()).rejects.toThrow("Cannot duplicate an order-linked invoice");
      expect(await h.prisma.invoice.count({ where: { tenantId: t.tenantId } })).toBe(1);
    }, 60_000);

    it("an open order: the cart's read, the saved edit and the running-low button follow it too", async () => {
      const t = await business("orders-first");
      const s = await portal(t, { notes: "a-order", line: "a-line", open: true });
      const read = async (reader: string) => {
        const { userId } = await h.prisma.customer.findUniqueOrThrow({ where: { id: reader } });
        const ctx = { tenantId: t.tenantId, tenantSlug: t.user.tenantSlug, customerId: reader, userId };
        const store = Object.assign(Object.create(BuyerController.prototype), {
          prisma: h.prisma, ordersService: h.orders, shelfService: { lowItems: async () => [] },
        });
        const { id } = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: s.orderId } });
        // A moved open order joins no cart; one that was moved delivered and opened again does.
        await h.prisma.order.update({ where: { id: s.orderId }, data: { skipAutoMerge: false } });
        const answers = [
          await t.run(() => store.getActiveOrder(ctx)),
          await t.run(() => store.addAllLow(ctx)),
          await t.run(() => store.updateOrderItems(s.orderId, { items: [{ orderItemId: id, productId: t.product, qty: 5 }] }, ctx)),
        ];
        return answers.map((o: any) => [o.id === s.orderId, o.notes ?? null, o.lineItems[0].notes]);
      }; // prettier-ignore
      expect(await read(t.a)).toEqual(Array(3).fill([true, "a-order", "a-line"]));
      await t.move(s, t.b);
      expect(await read(t.b)).toEqual(Array(3).fill([true, null, null]));
      await t.move(s, t.a);
      expect(await read(t.a)).toEqual(Array(3).fill([true, "a-order", "a-line"]));
    }, 120_000);

    it("a moved order isn't joined by itself", async () => {
      const t = await business("orders-first");
      const s = await portal(t, { notes: "a-order", line: "a-line" });
      await t.move(s, t.b);
      await t.status(s, "CONFIRMED", "PENDING");
      await t.run(() => h.invoicesService.deleteInvoice(s.invoiceId, t.user));
      // An order with delivered counts is never joined: this one has none, as one delivered before they were kept.
      await h.prisma.orderItem.updateMany({ where: { orderId: s.orderId }, data: { deliveredQty: 0 } });
      const dto = { customerId: t.b, items: [{ productId: t.product, qty: 2 }] };
      const made: any = await t.run(() => h.orders.create(dto, t.user));
      await t.run(() => h.orders.mergeAllPendingForCustomer(t.b));
      const orders = await h.prisma.order.findMany({
        where: { tenantId: t.tenantId },
        include: { lineItems: true },
        orderBy: { createdAt: "asc" },
      });
      expect(orders.map((o) => [o.id, o.lineItems.map((l) => [Number(l.qty), l.notes])])).toEqual([
        [s.orderId, [[5, "a-line"]]],
        [made.id, [[2, null]]],
      ]);
    }, 60_000); // prettier-ignore

    it.each([true, false])("the answer to a submit reads as the order page does (a new order asked for: %p)", async (forceNew) => {
      const t = await business("orders-first");
      const { userId } = await h.prisma.customer.findUniqueOrThrow({ where: { id: t.a } });
      const ctx = { tenantId: t.tenantId, tenantSlug: t.user.tenantSlug, customerId: t.a, userId };
      const store = Object.assign(Object.create(BuyerController.prototype), {
        prisma: h.prisma, ordersService: h.orders,
      });
      const cart = { items: [{ productId: t.product, qty: 5, notes: "a-line" }], notes: "a-order", forceNew };
      const key = randomUUID();
      const submit = (): Promise<any> => t.run(() => store.createOrder(cart, ctx, key));
      const { id } = await submit();
      const s = await invoiceOf(t, id);
      await t.status(s, "CONFIRMED", "DELIVERED");
      await t.move(s, t.b);
      const { notes } = await h.prisma.order.findUniqueOrThrow({ where: { id } });
      await h.prisma.order.update({ where: { id }, data: { notes: `${notes}\noffice` } });
      await t.move(s, t.a);
      const again = await submit();
      const page: any = await t.run(() => store.getOrder(id, ctx));
      expect([again.id, again.replayed]).toEqual([id, true]);
      expect(again.notes).toBe(page.notes);
      expect(again.lineItems.map((l: any) => l.notes)).toEqual(["a-line"]);
      expect(page.notes).toBe("a-order");
    }, 60_000); // prettier-ignore

    describe("a merged order keeps its own notes", () => {
      /** The customer's newest order, 2 Widgets, and the one the merge leaves. */
      const newer = async (t: Biz, customerId: string) => {
        const dto = { customerId, items: [{ productId: t.product, qty: 2 }] };
        return ((await t.run(() => h.orders.create(dto, t.user))) as any).id as string;
      };
      const left = async (t: Biz) => {
        const orders = await h.prisma.order.findMany({
          where: { tenantId: t.tenantId },
          include: { lineItems: { orderBy: { position: "asc" } } },
        });
        return orders.map((o) => ({
          id: o.id,
          money: [Number(o.subtotal), Number(o.total)],
          lines: o.lineItems.map((l) => [Number(l.qty), Number(l.unitPrice), Number(l.subtotal)]),
          notes: o.lineItems.map((l) => l.notes),
        }));
      };
      const NOTE = " a-line \n\n two  words ";

      it.each([
        ["by hand", "never moved", NOTE],
        ["by hand", "moved", null],
        ["by itself", "never moved", NOTE],
        ["by itself", "moved", null],
      ])("%s, %s: the same lines, counts and prices", async (road, past, note) => {
        const t = await business("orders-first");
        const s = await portal(t, { notes: "a-order", line: "a-line", lines: 2, open: true });
        await h.prisma.orderItem.updateMany({ where: { orderId: s.orderId }, data: { notes: NOTE } });
        const owner = past === "moved" ? t.b : t.a;
        if (past === "moved") await t.move(s, t.b);
        if (road === "by itself") {
          await t.run(() => h.invoicesService.deleteInvoice(s.invoiceId, t.user));
          await h.prisma.order.update({ where: { id: s.orderId }, data: { skipAutoMerge: false } });
        }
        const id = await newer(t, owner);
        await t.run(() =>
          road === "by hand" ? h.orders.forceConsolidateCustomer(owner) : h.orders.mergeAllPendingForCustomer(owner),
        );
        expect(await left(t)).toEqual([
          { id, money: [150, 150], lines: [[7, 20, 140], [1, 10, 10]], notes: [null, note] },
        ]);
      }, 60_000);

      it("moved and back by Undo: a line the office added in between stays out", async () => {
        const t = await business("orders-first");
        const s = await portal(t, { line: "a-line", lines: 2, open: true });
        const { customerMoveId } = await t.move(s, t.b);
        await h.prisma.orderItem.updateMany({ where: { orderId: s.orderId }, data: { notes: "a-line\noffice" } });
        await t.move(s, t.a, { undoOf: customerMoveId });
        const id = await newer(t, t.a);
        await t.run(() => h.orders.forceConsolidateCustomer(t.a));
        expect(await left(t)).toMatchObject([{ id, notes: [null, "a-line"] }]);
      }, 60_000);
    }); // prettier-ignore

    it("an office order reads as before the move, and its audit row holds no notes", async () => {
      const t = await business("orders-first");
      const { s, to } = await noted(t);
      await h.prisma.order.update({ where: { id: s.orderId }, data: { source: "PHONE" } });
      await to(t.b);
      expect(await doorsOf(t, s, t.b)).toEqual(give("a-order", "a-line"));
      const { meta } = await h.prisma.auditLog.findFirstOrThrow({
        where: { entityId: s.orderId, action: "order.customer-moved" },
      });
      expect((meta as any).extra).toEqual({ notes: "[]" });
    }, 120_000);

    it("the notes kept with a move are in no feed, no History and no platform log", async () => {
      const t = await business("orders-first");
      const { s, to } = await noted(t);
      await to(t.b);
      const kept = await h.prisma.auditLog.findFirstOrThrow({
        where: { entityId: s.orderId, action: "order.customer-moved" },
      });
      expect((kept.meta as any).extra.notes).toBe(JSON.stringify(["a-order", ...Array(4).fill("a-line")]));
      const feed = async (entity?: { type: AuditEntityType; id: string }) =>
        readAuditHistory(h.prisma, {
          tenantId: t.tenantId, tenantContext: null, entity, limit: 50, costVisible: true,
        } as never);
      const platform = Object.assign(Object.create(PlatformAdminService.prototype), { prisma: h.prisma });
      const log = await platform.getAuditLogs({ tenantId: t.tenantId });
      expect(log.data.some((l: any) => l.id === kept.id)).toBe(true);
      const sent = [
        await feed(),
        await feed({ type: "Order", id: s.orderId }),
        await feed({ type: "invoice", id: s.invoiceId }),
        log,
      ];
      expect(JSON.stringify(sent)).not.toMatch(/a-order|a-line/);
    }, 120_000); // prettier-ignore

    /** Agents at 5% from 60 days ago: `of` names each customer's. Returns what each agent has on the sale. */
    async function agents(t: Biz, of: { a: string; b: string }, stoppedAt?: Date) {
      const { prisma } = h;
      const { tenantId } = t;
      paysAgents.add(tenantId);
      const ids = new Map<string, string>();
      for (const name of new Set([of.a, of.b])) {
        const stop = name === "two" && stoppedAt;
        const { id: agentId } = await prisma.salesAgent.create({
          data: { tenantId, name, ...(stop && { status: "STOPPED_FOR_NEW", stopNewBusinessAt: stop }) },
        }); // prettier-ignore
        ids.set(name, agentId);
        await prisma.salesAgentRate.create({
          data: { tenantId, agentId, ratePct: 5, effectiveFrom: ago(60) },
        });
      }
      for (const who of ["a", "b"] as const)
        await prisma.agentAssignment.create({
          data: {
            tenantId,
            customerId: t[who],
            agentId: ids.get(of[who])!,
            effectiveFrom: ago(60),
          },
        });
      const statements = new CommissionStatementsService(prisma);
      return {
        /** The commission of a paid sale is paid out to agent one: 5.00. */
        payOut: async (s: Sale, amount = 5) => {
          await t.run(async () => {
            await engine.syncInvoiceCommission(s.invoiceId);
            const made: any = await statements.generate({ agentId: ids.get("one")! });
            await statements.approve(made.id);
            await statements.recordPayout(made.id, { amount, method: "CASH" as never });
          });
        },
        /** `[payable, paid out, corrections]` of an agent on this sale, or null without a row. */
        has: async (name: string, s: Sale) => {
          const row = await prisma.commissionAccrual.findFirst({
            where: { tenantId, invoiceId: s.invoiceId, agentId: ids.get(name)! },
            include: { adjustments: true },
          });
          return (
            row && [
              Number(row.payableAmount),
              Number(row.claimedAmount),
              row.adjustments.map((x) => `${x.kind} ${Number(x.amount).toFixed(2)}`),
            ]
          );
        },
      };
    }
    const PAID = { paidBy: "NEW_CUSTOMER" };

    async function paidOut(of: { a: string; b: string }) {
      const t = await business("orders-first");
      const own = await agents(t, of);
      const s = await t.sell(t.a);
      await t.status(s, "CONFIRMED", "DELIVERED");
      await t.billAndPay(s);
      await own.payOut(s);
      expect(await own.has("one", s)).toEqual([5, 5, []]);
      return { t, s, own };
    }

    it("R6, R7 a paid-out commission: taken back from one and owed to two; Undo puts it back", async () => {
      const { t, s, own } = await paidOut({ a: "one", b: "two" });
      const { customerMoveId } = await toB(t, s, PAID);
      expect(await own.has("one", s)).toEqual([0, 5, ["REASSIGNMENT -5.00"]]);
      expect(await own.has("two", s)).toEqual([5, 0, []]);
      expect(await both(t)).toEqual({ a: 0, b: 0 });
      await t.move(s, t.a, { undoOf: customerMoveId });
      await together(t);
      // one: 5.00 paid out, 5.00 taken back, 5.00 to pay again
      expect(await own.has("one", s)).toEqual([5, 5, ["REASSIGNMENT -5.00"]]);
      expect(await own.has("two", s)).toBeNull();
    }, 60_000);

    it("R6c two invoices, 60.00 with its commission paid out and 40.00: move, Undo, move", async () => {
      const t = await business("orders-first");
      const own = await agents(t, { a: "one", b: "two" });
      const order: any = await t.run(async () =>
        h.orders.create({ customerId: t.a, items: [{ productId: t.product, qty: 5 }] }, await buyer(t)),
      );
      const orderId: string = order.id;
      await t.status({ orderId, invoiceId: "" }, "CONFIRMED");
      const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId } });
      const bill = async (qty: number): Promise<Sale> => {
        const items = [{ orderItemId: line.id, qty }];
        await t.run(() => h.invoicesService.createPartialFromOrder(orderId, { items } as never));
        const { id } = await h.prisma.invoice.findFirstOrThrow({ where: { orderId }, orderBy: { createdAt: "desc" } });
        return { orderId, invoiceId: id };
      };
      const [paid, open] = [await bill(3), await bill(2)];
      await t.status(paid, "DELIVERED");
      for (const s of [paid, open]) await t.run(() => h.invoicesService.send(s.invoiceId));
      const payment = { amount: 60, method: "CASH" } as never;
      await t.run(() => h.invoicesService.recordPayment(paid.invoiceId, payment, { by: recorderOf(t.user, "STAFF") }));
      await own.payOut(paid, 3);
      const facts = async () => {
        await together(t);
        if ((await t.invoice(open)).status === "DRAFT") await t.run(() => h.invoicesService.send(open.invoiceId));
        const of = async (s: Sale) => [(await t.invoice(s)).customerId === t.a ? "a" : "b", Number((await t.invoice(s)).total)];
        return { bills: [await of(paid), await of(open)], owed: await both(t), one: await own.has("one", paid), two: await own.has("two", paid) };
      };
      const go = async (from: Sale, rest: Sale, to: string, more = {}) => {
        const sibling = { invoiceId: rest.invoiceId, expectedUpdatedAt: (await t.invoice(rest)).updatedAt.toISOString() };
        return t.move(from, to, { siblings: [sibling], ...more });
      };
      const ofA = { bills: [["a", 60], ["a", 40]], owed: { a: 40, b: 0 } };
      const ofB = { bills: [["b", 60], ["b", 40]], owed: { a: 0, b: 40 } };
      const seen = [await facts()];
      const { customerMoveId } = await go(open, paid, t.b, PAID);
      seen.push(await facts());
      await t.move(open, t.a, { undoOf: customerMoveId });
      seen.push(await facts());
      await go(paid, open, t.b, PAID);
      seen.push(await facts());
      expect(seen).toEqual([
        { ...ofA, one: [3, 3, []], two: null },
        { ...ofB, one: [0, 3, ["REASSIGNMENT -3.00"]], two: [3, 0, []] },
        { ...ofA, one: [3, 3, ["REASSIGNMENT -3.00"]], two: null },
        { ...ofB, one: [0, 3, ["REASSIGNMENT -3.00"]], two: [3, 0, []] },
      ]);
    }, 120_000); // prettier-ignore

    it("R6b the same agent for both: nothing changes", async () => {
      const { t, s, own } = await paidOut({ a: "one", b: "one" });
      await toB(t, s, PAID);
      expect(await own.has("one", s)).toEqual([5, 5, []]);
      expect(await h.prisma.commissionAccrual.count({ where: { tenantId: t.tenantId } })).toBe(1);
    }, 60_000);

    it.each([
      ["R8 a's standing order", standing],
      ["R8b a's recurring invoice", recurring],
    ])("%s is older than two's stop on new business: two gets no row", async (_what, from) => {
      const t = await business("orders-first");
      const own = await agents(t, { a: "one", b: "two" }, ago(10));
      const { s } = await from(t);
      await t.billAndPay(s);
      await own.payOut(s);
      await toB(t, s, PAID);
      expect(await own.has("one", s)).toEqual([0, 5, ["REASSIGNMENT -5.00"]]);
      expect(await own.has("two", s)).toBeNull();
    }, 60_000); // prettier-ignore
  });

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
