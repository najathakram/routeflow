/**
 * B1595 (NEW-C) + B1536, real Postgres, with a REAL OrdersService over a REAL InvoicesService (B1593 decision
 * 2026-12-02, R2 + its sequencing addendum): an edit may not cut an invoice line below what a live credit note or return
 * already took from it. The order door (C1, C3) and the DRAFT invoice door (REG-B1536) refuse the same way; an increase
 * always passes.
 *
 * Independent of B1594 (line identity): C1 asserts the refusal leaves the stored invoice line and the credit-note item
 * citing it untouched, which holds whether or not a later restatement would re-create the line.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-b1595-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
// The driver's run/stop gate (SA-429) is not under test: a driver principal reaches the edit as on their own run.
jest.mock("./driver-edit-access", () => ({
  ...jest.requireActual("./driver-edit-access"),
  assertDriverMayEditOrder: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { followingPlan } from "../invoices/split-draft-reconcile";
import { Logger } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { MovementType } from "@prisma/client";
import { randomUUID } from "crypto";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { afterCommit, PrismaService } from "../prisma/prisma.service";
import { stockSaves } from "./line-stock-record";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { InlineReturnsQuoteService } from "../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { ReturnsService } from "../returns/returns.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { IdempotencyService } from "../common/idempotency.service";
import { UpdateFromOrderService } from "../invoices/update-from-order";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { _resetLockPoolForTests } from "../common/db-locks";
import { applyStockMovements } from "../inventory/stock-movements";
import { assertNoCutBelowCredit } from "./edit-overpay-judge";
import { OrdersController } from "./orders.controller";
import { OrdersService } from "./orders.service";
import { captureProductsReturn } from "./testing/capture-products-return";
import { orderStockReference } from "./order-stock";
import { OFFICE_MARKED_NOTE } from "./office-evidence-completion";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;
let taxSetting: string | null = null; // the tenant's "settings.taxRate" the order door reads
let invoiceSwitch = "unset"; // the invoice-first switch the order door reads

/** The 409 a refused call threw, or `resolved` when the call went through (the bug's own wrong value). */
async function outcome(p: Promise<unknown>): Promise<{ status: number; body: any } | "resolved"> {
  try {
    await p;
    return "resolved";
  } catch (e: any) {
    if (typeof e?.getStatus !== "function") throw e;
    return { status: e.getStatus(), body: e.getResponse() };
  }
}

describeDb(
  "B1595 + B1536: the credit floor of the order door and the draft door, real Postgres",
  () => {
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let invoicesService: InvoicesService;
    let orders: any;
    const createdTenantIds: string[] = [];

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      const anyMethod = new Proxy(
        {},
        {
          get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()),
        },
      );
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          InvoicesService,
          ReturnsService,
          {
            provide: SellingRestrictionsService,
            useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
          },
          EstimatesService,
          NumberingService,
          { provide: PrismaService, useValue: prisma },
          { provide: RouteFlowGateway, useValue: anyMethod },
          {
            provide: EmailService,
            useValue: {
              sendInvoice: jest.fn().mockResolvedValue({ delivered: true, transport: "resend" }),
              isEmailConfigured: jest.fn().mockResolvedValue(true),
            },
          },
          { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
          {
            provide: SystemConfigService,
            useValue: {
              get: jest.fn().mockResolvedValue(null),
              getAll: jest.fn().mockResolvedValue({}),
              set: jest.fn().mockResolvedValue(undefined),
            },
          },
          RegulatedLedgerService,
          {
            provide: AuthorizationGuardService,
            useValue: {
              assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
              checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
            },
          },
          {
            provide: CreditNotesService,
            useValue: {
              autoApplyOldestCreditsInTx: jest
                .fn()
                .mockResolvedValue({ applied: 0, invoiceStatus: null }),
              settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
              releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
              previewOrderCreditRelease: jest.fn().mockResolvedValue([]),
              releaseOrderCreditsInTx: jest.fn().mockResolvedValue(undefined),
              create: jest.fn().mockImplementation(async () => ({ id: randomUUID() })),
            },
          },
          {
            provide: MessagingService,
            useValue: {
              notify: jest.fn().mockResolvedValue([]),
              notifyEvent: jest.fn().mockResolvedValue(undefined),
            },
          },
          {
            provide: StorageService,
            useValue: {
              upload: jest.fn().mockResolvedValue("stored"),
              presignedUrl: jest.fn().mockResolvedValue("https://signed/url"),
              delete: jest.fn().mockResolvedValue(undefined),
            },
          },
          {
            provide: EntitlementAuthority,
            useValue: { can: jest.fn().mockResolvedValue(false) },
          },
          {
            provide: EntitlementsService,
            useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
          },
          {
            provide: CommissionEngineService,
            useValue: {
              syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
              syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
              removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
            },
          },
        ],
      }).compile();
      invoicesService = module.get(InvoicesService);
      orders = Object.assign(Object.create(OrdersService.prototype), {
        prisma,
        gateway: anyMethod,
        systemConfig: { get: async () => taxSetting, getAll: async () => ({}) },
        entitlements: { hasFlag: async () => true },
        sellingRestrictions: {
          getPolicy: async () => ({ enabled: false, addressPrecedence: "BILLING_FIRST" }),
          assertLinesSellable: async () => undefined,
        },
        authGuard: { assertAuthorizedOrThrow: async () => undefined },
        promotionsService: { activeForCatalog: async () => [] },
        tenantCtx,
        invoicesService,
        logger: new Logger("b1595-orders"),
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
        featureConfig: { getEffectiveMode: async () => invoiceSwitch },
      });
      (invoicesService as any).featureConfig = (orders as any).featureConfig; // one switch for both, as in the app
    }, 120_000);

    afterAll(async () => {
      // one after another, never masking a test's own result
      await [...createdTenantIds].reduce(
        (prev, tenantId) => prev.then(() => cleanupTenant(tenantId).catch(() => undefined)),
        Promise.resolve<unknown>(undefined),
      );
      await _resetLockPoolForTests();
      await prisma?.$disconnect();
    }, 120_000);

    async function cleanupTenant(tenantId: string): Promise<void> {
      const w = { where: { tenantId } };
      await prisma.buyerPaymentRequest.deleteMany(w);
      await prisma.creditNoteItem.deleteMany(w);
      await prisma.creditNote.deleteMany(w);
      await prisma.regulatedSalesLedger.deleteMany(w);
      await prisma.auditLog.deleteMany(w);
      await prisma.stockMovement.deleteMany(w);
      await prisma.returnItem.deleteMany(w);
      await prisma.return.deleteMany(w);
      await prisma.deliveryMutation.deleteMany(w);
      await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
      await prisma.invoiceItem.deleteMany(w);
      await prisma.invoice.deleteMany(w);
      await prisma.orderRevision.deleteMany(w);
      await prisma.orderItem.deleteMany(w);
      await prisma.order.deleteMany(w);
      await prisma.customer.deleteMany(w);
      await prisma.product.deleteMany(w);
      await prisma.user.deleteMany(w);
      await prisma.tenant.delete({ where: { id: tenantId } });
    }

    /** A `qa-b1595-*` tenant with an admin, an Acme buyer and two products at $10. */
    async function tenant() {
      taxSetting = null;
      invoiceSwitch = "unset";
      tenantSeq += 1;
      const slug = assertTestTenant(`qa-b1595-${RUN}-${tenantSeq}`, "edit-credit-floor.db.spec.ts");
      const tenantId = (await prisma.tenant.create({ data: { slug, name: `b1595 ${slug}` } })).id;
      createdTenantIds.push(tenantId);
      const user = async (tag: string, role: string) =>
        (
          await prisma.user.create({
            data: {
              email: `${tag}-${slug}@example.invalid`,
              username: `${tag}-${slug}`,
              role: role as any,
              tenantId,
            },
          })
        ).id;
      const buyer = await user("c", "CUSTOMER");
      const admin = await user("a", "TENANT_ADMIN");
      const customer = await prisma.customer.create({
        data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
      });
      const product = (tag: string) =>
        prisma.product.create({
          data: {
            name: `${tag} ${slug}`,
            unit: "ea",
            pricePerUnit: 10,
            currentStock: 100,
            tenantId,
          },
        });
      const [pA, pB] = [await product("A"), await product("B")];
      const principal = {
        sub: admin,
        username: `admin-${slug}`,
        role: "TENANT_ADMIN",
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      } as JwtPayload;
      return { tenantId, slug, customerId: customer.id, pA, pB, principal };
    }

    type Credit = "line" | "uncited" | "return" | "none";
    /**
     * The decision's C1 fixture by default: a DELIVERED office order, A 10 x $10 (delivered 3, so the delivered floor lets
     * a cut to 3 through) and B 10 x $10; its SENT invoice (total 200); CN1 ISSUED $40 citing invoice line A, qty 4.
     * `credit` swaps CN1 for a note citing no line, for an APPROVED return of 4 citing line A, or for nothing.
     */
    async function seed(
      o: {
        credit?: Credit;
        order?: "DELIVERED" | "CONFIRMED";
        invoice?: "SENT" | "DRAFT";
        bProduct?: "A" | "B"; // "A": two lines of one product
        bInvoiced?: number; // 0: B is not invoiced (a partly invoiced order: the re-sync skips)
        deposit?: number; // R-1781 T1: the invoice is the order's deposit mirror at this percent
        cn?: { qty: number; amount: number }; // the credit note item on line A (default 4 / $40)
      } = {},
    ) {
      const t = await tenant();
      const { tenantId } = t;
      const delivered = o.order !== "CONFIRMED";
      const order = await prisma.order.create({
        data: {
          customerId: t.customerId,
          status: o.order ?? "DELIVERED",
          subtotal: 200,
          total: 200,
          tenantId,
        },
      });
      const lines: { id: string; productId: string; name: string }[] = [];
      for (const [i, p] of [t.pA, o.bProduct === "A" ? t.pA : t.pB].entries()) {
        const li = await prisma.orderItem.create({
          data: {
            tenantId,
            orderId: order.id,
            productId: p.id,
            status: delivered ? "DELIVERED" : "PENDING",
            qty: 10,
            deliveredQty: delivered ? (i === 0 ? 3 : 10) : 0,
            invoicedQty: i === 0 ? 10 : (o.bInvoiced ?? 10),
            unitPrice: 10,
            subtotal: 100,
          },
        });
        lines.push({ id: li.id, productId: p.id, name: p.name });
        if (delivered)
          await prisma.deliveryMutation.create({
            data: {
              tenantId,
              orderId: order.id,
              orderItemId: li.id,
              productId: p.id,
              routeRunStopId: null,
              driverId: null,
              type: "DELIVERED",
              quantityDelivered: i === 0 ? 3 : 10,
              note: OFFICE_MARKED_NOTE,
            },
          });
      }
      await tenantCtx.run(tenantId, () =>
        prisma.$transaction((tx) =>
          applyStockMovements(
            tx,
            tenantId,
            lines.map((l) => ({
              productId: l.productId,
              type: MovementType.SALE,
              quantity: -10,
              reference: orderStockReference(order.id),
              notes: "CREATE",
            })),
          ),
        ),
      );
      const billed = o.bInvoiced === 0 ? lines.slice(0, 1) : lines;
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: t.customerId,
          orderId: order.id,
          invoiceNumber: `INV-B1595-${RUN}-${tenantSeq}`,
          status: o.invoice ?? "SENT",
          ...(o.deposit ? { depositPercent: o.deposit } : {}),
          subtotal: 100 * billed.length,
          total: 100 * billed.length,
          items: {
            create: billed.map((l) => ({
              tenantId,
              orderItemId: l.id,
              productId: l.productId,
              description: l.name,
              qty: 10,
              unitPrice: 10,
              subtotal: 100,
            })),
          } as any,
        },
      });
      const invLineA = await prisma.invoiceItem.findFirstOrThrow({
        where: { invoiceId: invoice.id, orderItemId: lines[0].id },
      });
      const credit = o.credit ?? "line";
      const cn1 =
        credit === "line" || credit === "uncited"
          ? await prisma.creditNote.create({
              data: {
                tenantId,
                customerId: t.customerId,
                invoiceId: invoice.id,
                creditNoteNumber: `CN-B1595-${RUN}-${tenantSeq}`,
                amount: 40,
                status: "ISSUED",
                items: {
                  create: [
                    {
                      tenantId,
                      invoiceItemId: credit === "line" ? invLineA.id : null,
                      qty: o.cn?.qty ?? 4,
                      amount: o.cn?.amount ?? 40,
                    },
                  ],
                },
              },
              include: { items: true },
            })
          : null;
      if (credit === "return")
        await prisma.return.create({
          data: {
            tenantId,
            orderId: order.id,
            customerId: t.customerId,
            reason: "DAMAGED",
            status: "APPROVED",
            returnNumber: `RTN-B1595-${RUN}-${tenantSeq}`,
            items: {
              create: [
                {
                  tenantId,
                  productId: t.pA.id,
                  qty: 4,
                  sourceOrderId: order.id,
                  sourceOrderItemId: lines[0].id,
                  sourceInvoiceItemId: invLineA.id,
                },
              ],
            },
          } as any,
        });
      return { ...t, order, lineA: lines[0], lineB: lines[1], invoice, invLineA, cn1 };
    }
    type Seeded = Awaited<ReturnType<typeof seed>>;

    /** A per-line edit through the real order door, by the tenant admin unless another principal is given. */
    const setLine = (s: Seeded, id: string, qty: number, principal: JwtPayload = s.principal) =>
      tenantCtx.run(s.tenantId, () =>
        orders.updateOrderItems(s.order.id, { replaceAll: false, items: [{ id, qty }] }, principal),
      );
    const setA = (s: Seeded, qty: number) => setLine(s, s.lineA.id, qty);
    const lineQty = async (id: string) =>
      Number((await prisma.orderItem.findUniqueOrThrow({ where: { id } })).qty);

    it("REG-B1595 C1: order door: a staff cut of a credited line below its credited qty is 409 ORDER_EDIT_BELOW_CREDIT, nothing written", async () => {
      const s = await seed();

      // Red (today, not run): the cut goes through: 200, total 130, CN1 citing a deleted invoice line.
      const settled: string[] = [];
      stockSaves.note = (one) => {
        settled.push("settled");
        afterCommit.getStore()!.push(() => void settled.push(one.order.id));
      };
      const got = await outcome(setA(s, 3)).finally(() => (stockSaves.note = undefined));
      await new Promise((r) => setTimeout(r, 0));
      expect(settled).toEqual(["settled"]); // W-3345: refused after the settle, so never looked at

      expect(got).toMatchObject({
        status: 409,
        body: {
          code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
          invoiceId: s.invoice.id,
          invoiceItemId: s.invLineA.id,
          orderItemId: s.lineA.id,
          creditNoteId: s.cn1!.id,
          by: "lowered",
          credited: { qty: 4, amount: 40 },
          next: { qty: 3, subtotal: 30 },
        },
      });
      // Nothing written: the order line, the invoice total, the invoice line and the credit's citation all stand.
      expect(await lineQty(s.lineA.id)).toBe(10);
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
      expect([Number(inv.total), inv.status]).toEqual([200, "SENT"]);
      const stored = await prisma.invoiceItem.findUnique({ where: { id: s.invLineA.id } });
      expect(Number(stored?.qty)).toBe(10);
      const cnItem = await prisma.creditNoteItem.findUniqueOrThrow({
        where: { id: s.cn1!.items[0].id },
      });
      expect(cnItem.invoiceItemId).toBe(s.invLineA.id);
    }, 120_000);

    it("REG-B1595 C3: an increase on a delivered order passes while the customer has an open CARD request on an older invoice (and a credit note on the line)", async () => {
      const s = await seed();
      const older = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceNumber: `INV-B1595-${RUN}-${tenantSeq}-OLD`,
          status: "SENT",
          subtotal: 50,
          total: 50,
          createdAt: new Date(Date.now() - 7 * 86_400_000),
        },
      });
      await prisma.buyerPaymentRequest.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: older.id,
          kind: "CARD",
          status: "PENDING",
          amount: 50,
        },
      });

      // Guard (passes today): an increase is never judged by the floor, and no open card request blocks an order edit.
      expect(await outcome(setA(s, 12))).toBe("resolved");
      expect(await lineQty(s.lineA.id)).toBe(12);
    }, 120_000);

    it("REG-B1595 driver: a driver's cut of a credited line on the order's DRAFT mirror, before delivery, is 409", async () => {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT" });
      const d = await prisma.user.create({
        data: {
          email: `d-${s.slug}@example.invalid`,
          username: `d-${s.slug}`,
          role: "DRIVER" as any,
          tenantId: s.tenantId,
        },
      });

      // Red (today, not run): 200; the reconcile then rewrites the draft's line A to 3 under a 4-unit credit note.
      const got = await outcome(
        setLine(s, s.lineA.id, 3, { ...s.principal, sub: d.id, role: "DRIVER" } as JwtPayload),
      );

      expect(got).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT, invoiceItemId: s.invLineA.id },
      });
      expect(await lineQty(s.lineA.id)).toBe(10);
    }, 120_000);

    it("REG-B1595 uncited: a credit note citing no line refuses a cut and lets an increase through", async () => {
      const s = await seed({ credit: "uncited" });

      // Red (today, not run): the cut is 200.
      expect(await outcome(setA(s, 3))).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT, uncited: true },
      });
      expect(await outcome(setA(s, 12))).toBe("resolved");
    }, 120_000);

    it("REG-W2601 fee: a memo tied to no line also refuses a lower delivery fee; a raised fee and a money-free save pass", async () => {
      const s = await seed({ credit: "uncited" });
      const fee = { shippingFee: 20, total: 220 };
      await prisma.order.update({ where: { id: s.order.id }, data: fee });
      await prisma.invoice.update({ where: { id: s.invoice.id }, data: fee });
      const save = (dto: object) =>
        outcome(
          tenantCtx.run(s.tenantId, () =>
            orders.updateOrderItems(
              s.order.id,
              { replaceAll: false, items: [{ id: s.lineB.id, qty: 10 }], ...dto },
              s.principal,
            ),
          ),
        );
      const total = async () =>
        Number((await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } })).total);

      // Red: 200, the invoice goes to 200.00 and the memo's 20.00 is given twice.
      expect(await save({ shippingFee: 0 })).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT, uncited: true },
      });
      expect(await total()).toBe(220);
      expect(await save({})).toBe("resolved"); // guard: nothing about money changes
      expect(await save({ shippingFee: 25 })).toBe("resolved");
      expect(await total()).toBe(225);
    }, 120_000);

    const saveOrder = (s: Seeded, dto: object = {}, line?: { id: string; qty: number }) =>
      outcome(
        tenantCtx.run(s.tenantId, () =>
          orders.updateOrderItems(
            s.order.id,
            { replaceAll: false, items: [line ?? { id: s.lineB.id, qty: 10 }], ...dto },
            s.principal,
          ),
        ),
      );
    const money = async (s: Seeded, data: object) => {
      await prisma.order.update({ where: { id: s.order.id }, data });
      await prisma.invoice.update({ where: { id: s.invoice.id }, data });
    };
    const invoiceRow = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id } });

    // W-3086: a sent one keeps its tax, a draft shares the order's again
    it.each([
      ["SENT", 50.09],
      ["DRAFT", 50.08],
    ] as const)(
      "REG-W2601 cent: a raise on a taxed sale of two invoices passes; the other one (%s, untied memo) is %d",
      async (status, total) => {
        const s = await seed({ credit: "none" });
        taxSetting = "6";
        for (const [line, qty, subtotal] of [
          [s.lineA.id, 24, 32.4],
          [s.lineB.id, 35, 47.25],
        ] as const) {
          const data = { qty, unitPrice: 1.35, subtotal };
          await prisma.orderItem.update({
            where: { id: line },
            data: { ...data, invoicedQty: qty },
          });
          await prisma.invoiceItem.updateMany({ where: { orderItemId: line }, data });
        }
        await prisma.order.update({
          where: { id: s.order.id },
          data: { subtotal: 79.65, tax: 4.78, total: 84.43 },
        });
        await prisma.invoice.update({
          where: { id: s.invoice.id },
          data: { subtotal: 32.4, taxAmount: 1.94, total: 34.34 },
        });
        const other = await prisma.invoice.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            orderId: s.order.id,
            invoiceNumber: `INV-W2601-${RUN}-${tenantSeq}`,
            status,
            subtotal: 47.25,
            taxAmount: 2.84,
            total: 50.09,
          },
        });
        await prisma.invoiceItem.updateMany({
          where: { orderItemId: s.lineB.id },
          data: { invoiceId: other.id },
        });
        await prisma.creditNote.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            invoiceId: other.id,
            creditNoteNumber: `CN-W2601-${RUN}-${tenantSeq}`,
            amount: 5,
            status: "ISSUED",
          },
        });

        expect(await saveOrder(s, {}, { id: s.lineA.id, qty: 25 })).toBe("resolved");
        expect(Number((await invoiceRow(other.id)).total)).toBe(total);
      },
      120_000,
    );

    it("REG-W2601 rate: a save that changes nothing passes after the tax rate went down", async () => {
      const s = await seed({ credit: "uncited" });
      await prisma.order.update({ where: { id: s.order.id }, data: { tax: 12, total: 212 } });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { taxAmount: 12, total: 212 },
      });

      expect(await saveOrder(s)).toBe("resolved"); // the restated total is 200.00 at today's rate
    }, 120_000);

    it.each(["DRAFT", "SENT"] as const)(
      "REG-W2601 fee before delivery (%s invoice): a memo tied to no line refuses the fee cut, nothing written",
      async (invoice) => {
        const s = await seed({ order: "CONFIRMED", invoice, credit: "uncited" });
        await money(s, { shippingFee: 20, total: 220 });

        expect(await saveOrder(s, { shippingFee: 0, ackSentRevert: true })).toMatchObject({
          status: 409,
          body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT, uncited: true },
        });
        const order = await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
        expect([Number(order.total), order.status]).toEqual([220, "CONFIRMED"]);
        expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(220);
        expect(await saveOrder(s, { shippingFee: 25, ackSentRevert: true })).toBe("resolved");
      },
      120_000,
    );

    it("REG-W2601 short draft: before delivery a lone draft is rebuilt at the order's fee, so a fee cut that raises it saves", async () => {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT", credit: "uncited" });
      await prisma.invoiceItem.updateMany({
        where: { invoiceId: s.invoice.id },
        data: { qty: 6, subtotal: 60 },
      });
      await prisma.order.update({
        where: { id: s.order.id },
        data: { total: 220, shippingFee: 20 },
      });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { subtotal: 120, total: 140, shippingFee: 20 },
      });

      expect(await saveOrder(s, { shippingFee: 0 })).toBe("resolved");
      expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(200);
    }, 120_000);

    it('REG-W2601 update from order: "Update from order" in the same save rewrites the draft, the fee cut is still refused', async () => {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT", credit: "uncited" });
      await money(s, { shippingFee: 20, total: 220 });
      const door = orders as any;
      door.fromOrder = new UpdateFromOrderService(door.prisma, door.invoicesService);

      const answer = await tenantCtx
        .run(s.tenantId, () =>
          orders.updateOrderItems(
            s.order.id,
            {
              replaceAll: false,
              items: [{ id: s.lineB.id, qty: 10 }],
              shippingFee: 0,
              invoiceUpdate: { invoiceId: s.invoice.id, choices: {}, dryRun: true },
            },
            s.principal,
          ),
        )
        .then(
          () => "saved",
          (e: any) => e.result?.wouldRefuse ?? e.response ?? e.message,
        );
      expect(answer).toBe(API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT);
    }, 120_000);

    /** A confirmed order of 10 + 10, its DRAFT billing both, then "Update from order" to 2 + 20: the total rises. */
    async function updateFromOrder(dryRun: boolean) {
      const s = await seed({
        order: "CONFIRMED",
        invoice: "DRAFT",
        credit: "uncited",
        cn: { qty: 9, amount: 90 },
      });
      const door = orders as any;
      door.fromOrder = new UpdateFromOrderService(door.prisma, door.invoicesService);
      invoiceSwitch = "on";
      const use = [s.lineA.id, s.lineB.id].map((id) => [`order:${id}`, "USE_ORDER"]);
      // a real save confirms what the preview showed
      const expected = {
        expectedUpdatedAt: (await invoiceRow(s.invoice.id)).updatedAt.toISOString(),
        expectedNewTotal: 220,
        expectedOrderTotal: 220,
      };
      const answer = await tenantCtx
        .run(s.tenantId, () =>
          orders.updateOrderItems(
            s.order.id,
            {
              replaceAll: false,
              items: [
                { id: s.lineA.id, qty: 2 },
                { id: s.lineB.id, qty: 20 },
              ],
              invoiceUpdate: {
                invoiceId: s.invoice.id,
                choices: Object.fromEntries(use),
                ...(dryRun ? { dryRun } : expected),
              },
            },
            s.principal,
          ),
        )
        .then(
          () => "saved",
          (e: any) => e.result?.wouldRefuse ?? e.response?.code ?? e.message,
        );
      return { answer, total: Number((await invoiceRow(s.invoice.id)).total) };
    }

    it("REG-W2628 update from order, invoice-led: a SENT sibling the save would cut below its memo stays as it is", async () => {
      const s = await seed({ bInvoiced: 0, cn: { qty: 4, amount: 90 } }); // INV-1: A 100.00, sent
      await prisma.orderItem.update({ where: { id: s.lineB.id }, data: { invoicedQty: 8 } });
      const draft = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.order.id,
          invoiceNumber: `INV-B1595-${RUN}-${tenantSeq}-R1`,
          status: "DRAFT",
          subtotal: 80,
          total: 80,
          items: {
            create: [
              {
                tenantId: s.tenantId,
                productId: s.lineB.productId,
                description: s.lineB.name,
                qty: 8,
                unitPrice: 10,
                subtotal: 80,
              },
            ],
          } as any,
        },
      });
      const door = orders as any;
      door.fromOrder = new UpdateFromOrderService(door.prisma, door.invoicesService);
      invoiceSwitch = "on";
      const save = (extra: object) =>
        tenantCtx.run(s.tenantId, () =>
          orders.updateOrderItems(
            s.order.id,
            {
              replaceAll: false,
              items: [{ id: s.lineA.id, qty: 10, unitPrice: 3 }],
              invoiceUpdate: {
                invoiceId: draft.id,
                choices: {
                  [`order:${s.lineA.id}`]: "USE_ORDER",
                  [`order:${s.lineB.id}`]: "KEEP_INVOICE",
                },
                ...extra,
              },
            },
            s.principal,
          ),
        );
      const dry: any = await save({ dryRun: true }).catch((e) => e);
      const preview = dry.result?.invoicePreview;
      const answer = await save({
        expectedUpdatedAt: draft.updatedAt.toISOString(),
        expectedNewTotal: preview?.newInvoiceTotal,
        expectedOrderTotal: preview?.orderTotalAfter,
      }).then(
        () => "saved",
        (e: any) => e.response?.code ?? e.message,
      );
      // Red: INV-1 at 30.00 beside the 90.00 memo. W-2783: INV-1 stays, and its line goes back onto the order at 10.00.
      const order = await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
      const inv1 = Number((await invoiceRow(s.invoice.id)).total);
      expect({ answer, inv1, order: Number(order.total) }).toEqual({
        answer: "saved",
        inv1: 100,
        order: 200,
      });
    }, 120_000);

    // The builder refuses a lowered TOTAL of the draft it rewrites; here the total rises, so only the floor can
    // refuse the line cut under a memo tied to no line.
    it.each([true, false])(
      "REG-W2628 update from order, invoice-led, dryRun %s: a line cut beside an untied memo is refused though the total rises",
      async (dryRun) => {
        expect(await updateFromOrder(dryRun)).toEqual({
          answer: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
          total: 200,
        });
      },
      120_000,
    );

    it("REG-B1595 return: a return citing the line, with no credit note, refuses the cut and names no credit note", async () => {
      const s = await seed({ credit: "return" });

      // Red (today, not run): 200.
      expect(await outcome(setA(s, 3))).toMatchObject({
        status: 409,
        body: {
          code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
          invoiceItemId: s.invLineA.id,
          creditNoteId: null,
          credited: { qty: 4 },
        },
      });
    }, 120_000);

    it("REG-B1595 same product: two lines of one product, credit on the first: cutting the uncredited second passes", async () => {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT", bProduct: "A" });

      // Red (round 1 by reading, not run): 409, the second line's cut taken off the credited first line by product.
      expect(await outcome(setLine(s, s.lineB.id, 2))).toBe("resolved");
      expect(await lineQty(s.lineB.id)).toBe(2);
    }, 120_000);

    it("REG-B1595 skipped re-sync: a partly invoiced delivered order's cut passes; its SENT invoice is not rewritten", async () => {
      const s = await seed({ bInvoiced: 0 });

      // Red (round 1 by reading, not run): 409, though nothing rewrites the credited invoice line.
      expect(await outcome(setA(s, 3))).toBe("resolved");
      const stored = await prisma.invoiceItem.findUniqueOrThrow({ where: { id: s.invLineA.id } });
      expect(Number(stored.qty)).toBe(10);
    }, 120_000);

    // R-1781 T1 (M1, the Mac's shape): the order is not delivered, so its SENT 50% deposit mirror is rewritten after commit.
    it("REG-B1595 T1: a SENT 50% deposit mirror, A 10 x $10 with a credit note on A of 2 / $20: an edit taking A to 1 is 409, nothing written", async () => {
      const s = await seed({ order: "CONFIRMED", deposit: 50, cn: { qty: 2, amount: 20 } });

      expect(await outcome(setA(s, 1))).toMatchObject({
        status: 409,
        body: {
          code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
          invoiceItemId: s.invLineA.id,
          by: "lowered",
          credited: { qty: 2 },
        },
      });
      expect(await lineQty(s.lineA.id)).toBe(10);
      const stored = await prisma.invoiceItem.findUniqueOrThrow({ where: { id: s.invLineA.id } });
      expect(Number(stored.qty)).toBe(10);
    }, 120_000);

    // R-1781 T2 (M2): the line sells in cases of 12 and 4 cases are credited. A unit or pack change refuses whatever the qty,
    // and a label-only rename with an equal factor does not. The judge runs on the real rows, with the planned lines handed in.
    it("REG-B1595 T2: a cited cases-of-12 line: a pack change is 409 by unit with nothing written; a label-only rename passes", async () => {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT" });
      await prisma.invoiceItem.update({
        where: { id: s.invLineA.id },
        data: { unitsPerBox: 12, unitLabel: "case", pieces: 10 },
      });
      const judge = (planned: Record<string, unknown>) =>
        tenantCtx.run(s.tenantId, () =>
          prisma.$transaction((tx) =>
            assertNoCutBelowCredit(tx, s.tenantId, s.order.id, {
              projected: [
                {
                  invoiceId: s.invoice.id,
                  projectedTotal: 200,
                  lines: [
                    {
                      orderItemId: s.lineA.id,
                      productId: s.lineA.productId,
                      qty: 10,
                      subtotal: 100,
                      ...planned,
                    },
                  ],
                },
              ],
              held: [],
              postDelivery: false,
              locked: false,
              staffEdit: true,
            }),
          ),
        );

      expect(await outcome(judge({ unitsPerBox: 6, unitLabel: "half-case" }))).toMatchObject({
        status: 409,
        body: {
          code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
          by: "unit",
          invoiceItemId: s.invLineA.id,
          creditNoteId: s.cn1!.id,
        },
      });
      expect(await outcome(judge({ unitsPerBox: 12, unitLabel: "cs" }))).toBe("resolved");
      const stored = await prisma.invoiceItem.findUniqueOrThrow({ where: { id: s.invLineA.id } });
      expect({ upb: stored.unitsPerBox, qty: Number(stored.qty) }).toEqual({ upb: 12, qty: 10 });
    }, 120_000);

    // R-1760 MF1: a plain "each" line (no own snapshot) with a credit note, edited to a Case x12 unit at a qty that fits
    // (3 cases >= the 2 credited, $360 >= $20). Wrong value on master: it resolves, and the 2 pieces read as 2 cases.
    it("REG-B1595 T6: a cited plain each line (no snapshot) edited to 3 Case x12 at $360 is 409 by unit, nothing written", async () => {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT" });
      const run = tenantCtx.run(s.tenantId, () =>
        prisma.$transaction((tx) =>
          assertNoCutBelowCredit(tx, s.tenantId, s.order.id, {
            projected: [
              {
                invoiceId: s.invoice.id,
                projectedTotal: 460,
                lines: [
                  {
                    orderItemId: s.lineA.id,
                    productId: s.lineA.productId,
                    qty: 3,
                    subtotal: 360,
                    unitsPerBox: 12,
                  },
                ],
              },
            ],
            held: [],
            postDelivery: false,
            locked: false,
            staffEdit: true,
          }),
        ),
      );
      expect(await outcome(run)).toMatchObject({
        status: 409,
        body: {
          code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
          by: "unit",
          invoiceItemId: s.invLineA.id,
        },
      });
      const stored = await prisma.invoiceItem.findUniqueOrThrow({ where: { id: s.invLineA.id } });
      expect({ upb: stored.unitsPerBox, qty: Number(stored.qty) }).toEqual({ upb: null, qty: 10 });
    }, 120_000);

    it("REG-B1536: turn an issued invoice back to draft, then remove a line that an unapplied credit note of 150.00 cites: 409 reason CREDIT, total unchanged", async () => {
      const t = await tenant();
      const invoice = await prisma.invoice.create({
        data: {
          tenantId: t.tenantId,
          customerId: t.customerId,
          invoiceNumber: `INV-B1536-${RUN}-${tenantSeq}`,
          status: "SENT",
          subtotal: 200,
          total: 200,
          items: {
            create: [
              [t.pA, 15],
              [t.pB, 5],
            ].map(([p, qty]: any) => ({
              tenantId: t.tenantId,
              productId: p.id,
              description: p.name,
              qty,
              unitPrice: 10,
              subtotal: qty * 10,
            })),
          } as any,
        },
        include: { items: true },
      });
      const l1 = invoice.items.find((i) => i.productId === t.pA.id)!;
      const l2 = invoice.items.find((i) => i.productId === t.pB.id)!;
      await prisma.creditNote.create({
        data: {
          tenantId: t.tenantId,
          customerId: t.customerId,
          invoiceId: invoice.id,
          creditNoteNumber: `CN-B1536-${RUN}-${tenantSeq}`,
          amount: 150,
          status: "ISSUED",
          items: { create: [{ tenantId: t.tenantId, invoiceItemId: l1.id, qty: 15, amount: 150 }] },
        },
      });
      const run = <T>(fn: () => Promise<T>) => tenantCtx.run(t.tenantId, fn);
      await run(() => invoicesService.revertInvoiceToDraft(invoice.id));

      // Red (today, not run): the save goes through: 200, the total drops to 50.00 and the note still stands.
      const got = await outcome(
        run(() =>
          invoicesService.update(
            invoice.id,
            {
              items: [
                { id: l2.id, productId: t.pB.id, description: t.pB.name, qty: 5, unitPrice: 10 },
              ],
            } as any,
            t.principal,
          ),
        ),
      );

      expect(got).not.toBe("resolved");
      expect(got).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.INVOICE_EDIT_REFUSED, reason: "CREDIT" },
      });
      const after = await prisma.invoice.findUniqueOrThrow({
        where: { id: invoice.id },
        include: { items: true },
      });
      expect(after.status).toBe("DRAFT");
      expect(Number(after.total)).toBe(200);
      expect(after.items.map((i) => i.id).sort()).toEqual([l1.id, l2.id].sort());
    }, 120_000);

    it.each(["header only", "with the lines"] as const)(
      "REG-W2635 draft (%s): beside a memo tied to no line, a lower fee or a bigger discount is refused; the rest saves",
      async (door) => {
        const t = await tenant();
        const invoice = await prisma.invoice.create({
          data: {
            tenantId: t.tenantId,
            customerId: t.customerId,
            invoiceNumber: `INV-W2635-${RUN}-${tenantSeq}`,
            status: "DRAFT",
            subtotal: 100,
            shippingFee: 5,
            total: 105,
            items: {
              create: {
                tenantId: t.tenantId,
                productId: t.pA.id,
                description: t.pA.name,
                qty: 10,
                unitPrice: 10,
                subtotal: 100,
              },
            } as any,
          },
          include: { items: true },
        });
        await prisma.creditNote.create({
          data: {
            tenantId: t.tenantId,
            customerId: t.customerId,
            invoiceId: invoice.id,
            creditNoteNumber: `CN-W2635-${RUN}-${tenantSeq}`,
            amount: 5,
            status: "ISSUED",
          },
        });
        const line = invoice.items[0];
        const lines = {
          id: line.id,
          productId: t.pA.id,
          description: line.description,
          qty: 10,
          unitPrice: 10,
        };
        const save = (dto: object) =>
          outcome(
            tenantCtx.run(t.tenantId, () =>
              invoicesService.update(
                invoice.id,
                { ...(door === "with the lines" ? { items: [lines] } : {}), ...dto } as any,
                t.principal,
              ),
            ),
          );
        const refused = {
          status: 409,
          body: { code: API_ERROR_CODES.INVOICE_EDIT_REFUSED, reason: "CREDIT" },
        };
        const total = async () => Number((await invoiceRow(invoice.id)).total);

        // Red: resolved, and the total drops to 100.00 (fee) or 104.00 (discount) beside the 5.00 memo.
        expect(await save({ shippingFee: 0 })).toMatchObject({
          ...refused,
          body: {
            ...refused.body,
            draft: true,
            message:
              "A credit memo or return already covers this draft invoice, so these amounts can't go lower. Void the credit memo or cancel the return first, or leave the amounts as they are.",
          },
        });
        expect(await save({ shippingFee: 5, discount: 1 })).toMatchObject(refused);
        expect(await total()).toBe(105);
        expect(await save({ notes: "acme" })).toBe("resolved");
        expect(await save({ shippingFee: 7 })).toBe("resolved");
        expect(await total()).toBe(107);
      },
      120_000,
    );

    it("REG-W2635 split fee: a lower order fee is refused only where it lowers the invoice holding the memo", async () => {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT", credit: "uncited" });
      const other = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.order.id,
          invoiceNumber: `INV-W2635-${RUN}-${tenantSeq}`,
          status: "DRAFT",
          subtotal: 100,
          shippingFee: 10,
          total: 110,
        },
      });
      await prisma.invoiceItem.updateMany({
        where: { orderItemId: s.lineB.id },
        data: { invoiceId: other.id },
      });
      await separateCategory(s);
      await prisma.order.update({
        where: { id: s.order.id },
        data: { shippingFee: 20, total: 220 },
      });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { subtotal: 100, shippingFee: 10, total: 110 },
      });

      // the first draft would take the whole 15.00 and rise: its memo doesn't hold the save back
      await prisma.creditNote.update({ where: { id: s.cn1!.id }, data: { invoiceId: other.id } });
      await prisma.creditNoteItem.updateMany({
        where: { creditNoteId: s.cn1!.id },
        data: { invoiceItemId: null },
      });
      // the second draft drops from 110.00 to 100.00 beside its memo
      expect(await saveOrder(s, { shippingFee: 15 })).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT, uncited: true },
      });
      expect(await saveOrder(s)).toBe("resolved");
      expect(await saveOrder(s, { shippingFee: 25 })).toBe("resolved");
    }, 120_000);

    it("REG-W2635 delivered, partly invoiced, switch on: a fee cut alone does not lower the invoice beside an untied memo", async () => {
      const s = await seed({ credit: "uncited", bInvoiced: 5 });
      invoiceSwitch = "on";
      await prisma.invoiceItem.updateMany({
        where: { orderItemId: s.lineB.id },
        data: { qty: 5, subtotal: 50 },
      });
      await prisma.order.update({
        where: { id: s.order.id },
        data: { shippingFee: 80, total: 280 },
      });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { subtotal: 150, shippingFee: 80, total: 230 },
      });

      // Red: resolved, the invoice is restated to 200.00 and the memo's money is given twice.
      expect(await saveOrder(s, { shippingFee: 0 })).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT, uncited: true },
      });
      expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(230);
      expect(await saveOrder(s)).toBe("resolved");
    }, 120_000);

    it.each(["unset", "on"] as const)(
      "REG-W2635 order edit, switch %s: a cut to another line may not take the total below what was credited",
      async (setting) => {
        // the switch locks delivered lines, so its sale is cut before delivery
        const order = setting === "on" ? "CONFIRMED" : "DELIVERED";
        const s = await seed({ order, cn: { qty: 0, amount: 90 } });
        invoiceSwitch = setting;
        await prisma.creditNote.update({ where: { id: s.cn1!.id }, data: { amount: 90 } });
        const invLineB = await prisma.invoiceItem.findFirstOrThrow({
          where: { invoiceId: s.invoice.id, orderItemId: s.lineB.id },
        });
        await prisma.creditNoteItem.updateMany({
          where: { creditNoteId: s.cn1!.id },
          data: { invoiceItemId: invLineB.id },
        });
        await prisma.order.update({
          where: { id: s.order.id },
          data: { discountAmount: 80, total: 120 },
        });
        await prisma.invoice.update({
          where: { id: s.invoice.id },
          data: { discount: 80, total: 120 },
        });

        // Red: resolved, the invoice is restated to 50.00 beside 90.00 credited on the other line.
        expect(
          await saveOrder(s, { ackSentRevert: true }, { id: s.lineA.id, qty: 3 }),
        ).toMatchObject({
          status: 409,
          body: {
            code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
            uncited: false,
            creditedTotal: 90,
            message: "This invoice can't go below the $90.00 already credited on it.",
          },
        });
        expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(120);
        expect(await lineQty(s.lineA.id)).toBe(10);
      },
      120_000,
    );

    it.each([
      ["quantity", "uncited"],
      ["quantity", "line"],
      ["price", "uncited"],
      ["price", "line"],
    ] as const)(
      "REG-W2635 delivered, partly invoiced, switch on: a lower %s meets the floor (%s memo)",
      async (what, credit) => {
        const s = await seed({ credit, bInvoiced: 5 });
        invoiceSwitch = "on";
        await prisma.invoiceItem.updateMany({
          where: { orderItemId: s.lineB.id },
          data: { qty: 5, subtotal: 50 },
        });
        await prisma.invoice.update({
          where: { id: s.invoice.id },
          data: { subtotal: 150, total: 150 },
        });
        const line =
          what === "quantity"
            ? { id: s.lineA.id, qty: 3 }
            : { id: s.lineA.id, qty: 10, unitPrice: 3 };

        // Red: resolved, the invoice is restated to 130.00 beside 40.00 of credit.
        expect(await saveOrder(s, {}, line)).toMatchObject({
          status: 409,
          body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT, uncited: credit === "uncited" },
        });
        expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(150);
        expect(await saveOrder(s)).toBe("resolved");
      },
      120_000,
    );

    it.each(["DRAFT", "SENT"] as const)(
      "REG-W2635 credited total (%s): beside a line memo, a discount may not take the total below what was credited",
      async (status) => {
        const t = await tenant();
        const invoice = await prisma.invoice.create({
          data: {
            tenantId: t.tenantId,
            customerId: t.customerId,
            invoiceNumber: `INV-W2635C-${RUN}-${tenantSeq}`,
            status,
            subtotal: 100,
            total: 100,
            items: {
              create: {
                tenantId: t.tenantId,
                productId: t.pA.id,
                description: t.pA.name,
                qty: 10,
                unitPrice: 10,
                subtotal: 100,
              },
            } as any,
          },
          include: { items: true },
        });
        const memo = (amount: number) =>
          prisma.creditNote.create({
            data: {
              tenantId: t.tenantId,
              customerId: t.customerId,
              invoiceId: invoice.id,
              creditNoteNumber: `CN-W2635C-${RUN}-${tenantSeq}-${amount}`,
              amount,
              status: "ISSUED",
              items: {
                create: [
                  { tenantId: t.tenantId, invoiceItemId: invoice.items[0].id, qty: 0, amount },
                ],
              },
            },
          });
        const save = async (discount: number) => {
          const row = await invoiceRow(invoice.id);
          return outcome(
            tenantCtx.run(t.tenantId, () =>
              invoicesService.update(
                invoice.id,
                { discount, expectedUpdatedAt: row.updatedAt.toISOString() } as any,
                t.principal,
              ),
            ),
          );
        };
        const total = async () => Number((await invoiceRow(invoice.id)).total);

        await memo(10);
        expect(await save(20)).toBe("resolved"); // 80.00 is above the 10.00 credited
        await memo(80);
        // Red: resolved, the total drops to 70.00 beside 90.00 of credit.
        expect(await save(30)).toMatchObject({
          status: 409,
          body: {
            code: API_ERROR_CODES.INVOICE_EDIT_REFUSED,
            reason: "CREDIT",
            creditedTotal: 90,
            message: "This invoice can't go below the $90.00 already credited on it.",
          },
        });
        expect(await total()).toBe(80);
        expect(await save(5)).toBe("resolved"); // a raise always passes
      },
      120_000,
    );

    it("REG-W2635 rounding: a fee taken off a line credited three cents over it (four memo items) saves", async () => {
      const t = await tenant();
      const invoice = await prisma.invoice.create({
        data: {
          tenantId: t.tenantId,
          customerId: t.customerId,
          invoiceNumber: `INV-W2635R-${RUN}-${tenantSeq}`,
          status: "DRAFT",
          subtotal: 33.33,
          shippingFee: 5,
          total: 38.33,
          items: {
            create: {
              tenantId: t.tenantId,
              productId: t.pA.id,
              description: t.pA.name,
              qty: 1,
              unitPrice: 33.33,
              subtotal: 33.33,
            },
          } as any,
        },
        include: { items: true },
      });
      const line = invoice.items[0];
      await prisma.creditNote.create({
        data: {
          tenantId: t.tenantId,
          customerId: t.customerId,
          invoiceId: invoice.id,
          creditNoteNumber: `CN-W2635R-${RUN}-${tenantSeq}`,
          amount: 33.36,
          status: "ISSUED",
          items: {
            create: [0, 1, 2, 3].map(() => ({
              tenantId: t.tenantId,
              invoiceItemId: line.id,
              qty: 0,
              amount: 8.34,
            })),
          },
        },
      });

      // Red: 409, though the same 3 cents pass the line check.
      expect(
        await outcome(
          tenantCtx.run(t.tenantId, () =>
            invoicesService.update(invoice.id, { shippingFee: 0 } as any, t.principal),
          ),
        ),
      ).toBe("resolved");
      expect(Number((await invoiceRow(invoice.id)).total)).toBe(33.33);
    }, 120_000);

    it.each(["line", "uncited"] as const)(
      "REG-W2635 two drafts, %s memo: a fee cut that lands on the other draft saves",
      async (credit) => {
        const s = await seed({
          order: "CONFIRMED",
          invoice: "DRAFT",
          credit,
          cn: { qty: 10, amount: 100 },
        });
        await prisma.creditNote.update({ where: { id: s.cn1!.id }, data: { amount: 100 } });
        const other = await prisma.invoice.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            orderId: s.order.id,
            invoiceNumber: `INV-W2635T-${RUN}-${tenantSeq}`,
            status: "DRAFT",
            subtotal: 200,
            shippingFee: 20,
            total: 220,
          },
        });
        await prisma.orderItem.update({
          where: { id: s.lineB.id },
          data: { qty: 20, invoicedQty: 20, subtotal: 200 },
        });
        await prisma.invoiceItem.updateMany({
          where: { orderItemId: s.lineB.id },
          data: { invoiceId: other.id, qty: 20, subtotal: 200 },
        });
        await prisma.invoice.update({
          where: { id: s.invoice.id },
          data: { subtotal: 100, total: 100 },
        });
        await prisma.order.update({
          where: { id: s.order.id },
          data: { subtotal: 300, shippingFee: 20, total: 320 },
        });

        // Red: 409 "can't go below the $100.00", though this invoice stays at 100.00.
        expect(await saveOrder(s, { shippingFee: 15 }, { id: s.lineB.id, qty: 20 })).toBe(
          "resolved",
        );
        expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(100);
      },
      120_000,
    );

    /** A draft of A and B at 100.00 each, 10.00 off, beside a 100.00 memo on line A; C is a third product at 10.00. */
    async function discounted(tax: 0 | 10) {
      const s = await seed({
        order: "CONFIRMED",
        invoice: "DRAFT",
        cn: { qty: 10, amount: 100 },
      });
      taxSetting = tax ? String(tax) : null;
      await prisma.creditNote.update({ where: { id: s.cn1!.id }, data: { amount: 100 } });
      const taxAmount = (190 * tax) / 100;
      const total = 190 + taxAmount;
      await prisma.order.update({
        where: { id: s.order.id },
        data: { discountAmount: 10, tax: taxAmount, total },
      });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { discount: 10, taxAmount, total },
      });
      const pC = await prisma.product.create({
        data: {
          name: `C ${s.slug}`,
          unit: "ea",
          pricePerUnit: 10,
          currentStock: 100,
          tenantId: s.tenantId,
        },
      });
      const save = (items: object[]) =>
        outcome(
          tenantCtx.run(s.tenantId, () =>
            orders.updateOrderItems(s.order.id, { replaceAll: false, items }, s.principal),
          ),
        );
      return { s, pC, save };
    }

    it("REG-W2635 draft swap: B for C at the same money saves", async () => {
      const { s, pC, save } = await discounted(0);

      // Red: 409, the estimate counts B off and C not on.
      expect(
        await save([
          { id: s.lineB.id, action: "CANCEL" },
          { productId: pC.id, qty: 10 },
        ]),
      ).toBe("resolved");
      expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(190);
    }, 120_000);

    it("REG-W2635 taxed draft: taking B off, which leaves 99.00 beside 100.00, is refused", async () => {
      const { s, save } = await discounted(10);

      // Red: resolved, the invoice drops to 99.00.
      expect(await save([{ id: s.lineB.id, action: "CANCEL" }])).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT, creditedTotal: 100 },
      });
      expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(209);
    }, 120_000);

    /** A draft of `count` lines of 100.00 at `rate` tax, on no order. */
    async function taxedDraft(
      t: { tenantId: string; customerId: string; pA: { id: string; name: string } },
      count: number,
      rate: number,
    ) {
      return prisma.invoice.create({
        data: {
          tenantId: t.tenantId,
          customerId: t.customerId,
          invoiceNumber: `INV-W2635X-${randomUUID().slice(0, 8)}`,
          status: "DRAFT",
          subtotal: 100 * count,
          taxAmount: Math.round(10000 * count * rate) / 100,
          total: Math.round(10000 * count * (1 + rate)) / 100,
          items: {
            create: Array.from({ length: count }, () => ({
              tenantId: t.tenantId,
              productId: t.pA.id,
              description: t.pA.name,
              qty: 10,
              unitPrice: 10,
              subtotal: 100,
              taxRate: rate,
            })),
          } as any,
        },
        include: { items: true },
      });
    }

    /** A live products memo: its note names no invoice, its return items name the lines. */
    async function productsMemo(
      t: { tenantId: string; customerId: string; pA: { id: string } },
      parts: Array<{ lineId: string; subtotal: number; taxAmount: number }>,
    ) {
      const amount = parts.reduce((n, p) => n + p.subtotal + p.taxAmount, 0);
      const note = await prisma.creditNote.create({
        data: {
          tenantId: t.tenantId,
          customerId: t.customerId,
          creditNoteNumber: `CN-W2635X-${randomUUID().slice(0, 8)}`,
          amount,
          status: "ISSUED",
        },
      });
      const carrying = await prisma.order.create({
        data: { tenantId: t.tenantId, customerId: t.customerId, subtotal: 0, total: 0 },
      });
      await prisma.return.create({
        data: {
          tenantId: t.tenantId,
          customerId: t.customerId,
          orderId: carrying.id,
          reason: "DAMAGED",
          status: "APPROVED",
          kind: "INLINE",
          creditNoteId: note.id,
          returnNumber: `RTN-W2635X-${randomUUID().slice(0, 8)}`,
          items: {
            create: parts.map((p) => ({
              tenantId: t.tenantId,
              productId: t.pA.id,
              qty: 1,
              sourceInvoiceItemId: p.lineId,
              subtotal: p.subtotal,
              taxAmount: p.taxAmount,
              categoryTax: 0,
            })),
          },
        } as any,
      });
    }

    const saveDraft = (t: { tenantId: string; principal: JwtPayload }, id: string, dto: object) =>
      outcome(tenantCtx.run(t.tenantId, () => invoicesService.update(id, dto as any, t.principal)));
    const belowSum = (creditedTotal: number) => ({
      status: 409,
      body: {
        code: API_ERROR_CODES.INVOICE_EDIT_REFUSED,
        creditedTotal,
        message: `This invoice can't go below the $${creditedTotal.toFixed(2)} already credited on it.`,
      },
    });

    it("REG-W2635 tax: a 2.00 discount under a 106.00 products memo is refused, naming 106.00", async () => {
      const t = await tenant();
      const inv = await taxedDraft(t, 1, 0.06);
      await productsMemo(t, [{ lineId: inv.items[0].id, subtotal: 100, taxAmount: 6 }]);

      // Red: resolved, the memo counted as 100.00.
      expect(await saveDraft(t, inv.id, { discount: 2 })).toMatchObject(belowSum(106));
      expect(Number((await invoiceRow(inv.id)).total)).toBe(106);
    }, 120_000);

    it("REG-W2635 tax: A returned (110.00), B off and 5.00 off is refused", async () => {
      const t = await tenant();
      const inv = await taxedDraft(t, 2, 0.1);
      const [a] = inv.items;
      await productsMemo(t, [{ lineId: a.id, subtotal: 100, taxAmount: 10 }]);
      const items = [
        {
          id: a.id,
          productId: t.pA.id,
          description: a.description,
          qty: 10,
          unitPrice: 10,
          taxRate: 0.1,
        },
      ];

      // Red: resolved at 104.50.
      expect(await saveDraft(t, inv.id, { items, discount: 5 })).toMatchObject(belowSum(110));
      expect(Number((await invoiceRow(inv.id)).total)).toBe(220);
    }, 120_000);

    it("REG-W2635 tax: a return over two invoices counts only its own part on each", async () => {
      const t = await tenant();
      const [one, two] = [await taxedDraft(t, 1, 0.1), await taxedDraft(t, 1, 0.1)];
      await productsMemo(
        t,
        [one, two].map((i) => ({ lineId: i.items[0].id, subtotal: 50, taxAmount: 5 })),
      );

      // Red: resolved, each counted as 50.00.
      for (const inv of [one, two])
        expect(await saveDraft(t, inv.id, { discount: 52 })).toMatchObject(belowSum(55));
    }, 120_000);

    /** W-2611: a products memo through the real capture (STORE_CREDIT): its note names no invoice, its return items name the line. */
    async function capture(
      s: { tenantId: string; customerId: string; principal: JwtPayload },
      orderId: string,
      productId: string,
      pieces: number,
    ) {
      await captureProductsReturn(prisma, tenantCtx, s, orderId, productId, pieces);
      const item = await prisma.returnItem.findFirstOrThrow({
        where: { tenantId: s.tenantId },
        include: { return: true },
      });
      const note = await prisma.creditNote.findUniqueOrThrow({
        where: { id: item.return.creditNoteId! },
      });
      expect(item.sourceInvoiceItemId).not.toBeNull();
      expect(note.invoiceId).toBeNull();
      return item;
    }

    /** Product B and its lines in a category billed on its own invoice. */
    async function separateCategory(s: Seeded) {
      const category = await prisma.trackedCategory.create({
        data: {
          tenantId: s.tenantId,
          name: `cat-${s.slug}`,
          invoiceTreatment: "SEPARATE_INVOICE",
        },
      });
      const data = { trackedCategoryId: category.id };
      await prisma.product.update({ where: { id: s.pB.id }, data });
      await prisma.orderItem.update({ where: { id: s.lineB.id }, data });
      await prisma.invoiceItem.updateMany({ where: { orderItemId: s.lineB.id }, data });
    }

    /** Line B moved to a second draft of its own, `qty` of it billed there. */
    async function secondDraft(s: Seeded, qty = 10, shippingFee = 0) {
      const subtotal = 10 * qty;
      const other = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.order.id,
          invoiceNumber: `INV-W2635P-${RUN}-${tenantSeq}`,
          status: "DRAFT",
          subtotal,
          shippingFee,
          total: subtotal + shippingFee,
        },
      });
      await prisma.invoiceItem.updateMany({
        where: { orderItemId: s.lineB.id },
        data: { invoiceId: other.id, qty, subtotal },
      });
      await prisma.orderItem.update({ where: { id: s.lineB.id }, data: { invoicedQty: qty } });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { subtotal: 100, total: 100 },
      });
    }

    async function as(s: Seeded, role: "CUSTOMER" | "DRIVER"): Promise<JwtPayload> {
      const c = await prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } });
      return { ...s.principal, role, sub: c.userId! };
    }
    /** A customer's or driver's whole list: the order's lines are written anew. */
    const wholeList = (s: Seeded, principal: JwtPayload, lines: Array<[string, number]>) =>
      outcome(
        tenantCtx.run(s.tenantId, () =>
          orders.updateOrderItems(
            s.order.id,
            { replaceAll: true, items: lines.map(([productId, qty]) => ({ productId, qty })) },
            principal,
          ),
        ),
      );
    const creditIs = (s: Seeded, amount: number) =>
      prisma.creditNote.update({ where: { id: s.cn1!.id }, data: { amount } });

    it("REG-W2635 pin: a customer takes B off a 190.00 draft beside a 100.00 memo on A: refused", async () => {
      const s = await seed({
        order: "CONFIRMED",
        invoice: "DRAFT",
        cn: { qty: 10, amount: 100 },
      });
      await creditIs(s, 100);
      await prisma.order.update({
        where: { id: s.order.id },
        data: { status: "PENDING", discountAmount: 10, total: 190 },
      });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { discount: 10, total: 190 },
      });

      // Red: resolved, the draft is rebuilt at 90.00.
      expect(await wholeList(s, await as(s, "CUSTOMER"), [[s.pA.id, 10]])).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT },
      });
      expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(190);
    }, 120_000);

    it("REG-W2635 pin: two drafts that are no split, a lower order fee beside an untied memo saves", async () => {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT", credit: "uncited" });
      await creditIs(s, 30);
      await secondDraft(s, 5);
      await prisma.order.update({
        where: { id: s.order.id },
        data: { shippingFee: 20, total: 220 },
      });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { shippingFee: 20, total: 120 },
      });

      // Red: 409, though nothing is rebuilt and this invoice keeps its fee.
      expect(await saveOrder(s, { shippingFee: 15 })).toBe("resolved");
      expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(120);
    }, 120_000);

    it("REG-W2635 pin: a hold of 110.00 approved at 50.00 counts 50.00", async () => {
      const t = await tenant();
      const inv = await taxedDraft(t, 2, 0.1);
      const [a] = inv.items;
      await productsMemo(t, [{ lineId: a.id, subtotal: 100, taxAmount: 10 }]);
      // SA-980: the approval re-freezes the return's split, its rows keep the held figures
      await prisma.return.updateMany({
        where: { tenantId: t.tenantId },
        data: { creditSubtotal: 45.45, creditTax: 4.55, creditCategoryTax: 0 },
      });
      await prisma.creditNote.updateMany({
        where: { tenantId: t.tenantId },
        data: { amount: 50 },
      });
      const items = [
        {
          id: a.id,
          productId: t.pA.id,
          description: a.description,
          qty: 10,
          unitPrice: 10,
          taxRate: 0.1,
        },
      ];

      // Red: 409 "$110.00 already credited".
      expect(await saveDraft(t, inv.id, { items, discount: 5 })).toBe("resolved");
      expect(Number((await invoiceRow(inv.id)).total)).toBe(104.5);
    }, 120_000);

    type Shape =
      | "sole draft"
      | "sole draft, customer"
      | "sole draft, driver"
      | "category split"
      | "two drafts, no split"
      | "two drafts, split by hand"
      | "deposit mirror"
      | "delivered sale, switch on";
    const SHAPES: Array<[Shape, "plain" | "taxed" | "fee"]> = (
      [
        "sole draft",
        "sole draft, customer",
        "sole draft, driver",
        "category split",
        "two drafts, no split",
        "two drafts, split by hand",
        "deposit mirror",
        "delivered sale, switch on",
      ] as Shape[]
    ).flatMap((shape) =>
      (["plain", "taxed", "fee"] as const)
        .filter((v) => v !== "fee" || !/customer|driver/.test(shape))
        .map((v): [Shape, "plain" | "taxed" | "fee"] => [shape, v]),
    );

    /** What the planner answers just before each writer runs is what that writer stores (W-2635). */
    it.each(SHAPES)(
      "W-2635 plan table: %s, %s: the planned total is the stored total",
      async (shape, variant) => {
        const delivered = shape === "delivered sale, switch on";
        const deposit = shape === "deposit mirror";
        const s = await seed({
          credit: "none",
          ...(delivered
            ? {}
            : { order: "CONFIRMED", ...(deposit ? { deposit: 50 } : { invoice: "DRAFT" }) }),
        });
        if (delivered) invoiceSwitch = "on";
        if (shape === "category split" || shape === "two drafts, split by hand")
          await secondDraft(s);
        if (shape === "two drafts, no split") await secondDraft(s, 5); // partly billed: no rebuild
        if (shape === "category split") await separateCategory(s);
        if (shape === "sole draft, customer")
          await prisma.order.update({ where: { id: s.order.id }, data: { status: "PENDING" } });
        const fee = 20;
        await prisma.order.update({
          where: { id: s.order.id },
          data: { shippingFee: fee, total: 220 },
        });
        const first = await invoiceRow(s.invoice.id);
        await prisma.invoice.update({
          where: { id: s.invoice.id },
          data: { shippingFee: fee, total: Number(first.total) + fee },
        });
        if (variant === "taxed") {
          taxSetting = "10";
          await prisma.order.update({
            where: { id: s.order.id },
            data: { discountAmount: 10, tax: 19, total: 229 },
          });
          const sub = Number(first.subtotal);
          const taxAmount = (sub - 10) / 10;
          await prisma.invoice.update({
            where: { id: s.invoice.id },
            data: { discount: 10, taxAmount, total: sub - 10 + taxAmount + fee },
          });
        }
        const stored = async () =>
          Object.fromEntries(
            (await prisma.invoice.findMany({ where: { orderId: s.order.id } })).map((i) => [
              i.id,
              Number(i.total),
            ]),
          );
        const before = await stored();
        const planned: Record<string, number> = {};
        const ask = async (db: any, scope: { resync: boolean; draft?: boolean }) => {
          for (const p of await invoicesService.projectEditedInvoiceTotals(db, s.order.id, {
            partials: false,
            ...scope,
          }))
            planned[p.invoiceId] = p.projectedTotal;
        };
        const svc = invoicesService as any;
        const [draftWriter, resyncWriter] = [
          svc.reconcileOrderDraftInvoice.bind(svc),
          svc.resyncOrderInvoicesForEdit.bind(svc),
        ];
        const spies = [
          jest.spyOn(svc, "reconcileOrderDraftInvoice").mockImplementation((async (...a: any[]) => {
            const db = a[1].tx ?? prisma.forTenant();
            // W-2667: hand-split drafts that follow are written with what the resync planner reads
            const follows =
              a[1].shortDraftIsPartial === false &&
              !!(await followingPlan(svc.splitDeps(), a[0], db));
            await ask(db, follows ? { resync: true } : { resync: false, draft: true });
            return draftWriter(...a);
          }) as any),
          jest.spyOn(svc, "resyncOrderInvoicesForEdit").mockImplementation((async (...a: any[]) => {
            await ask(a[2] ?? prisma.forTenant(), { resync: true });
            return resyncWriter(...a);
          }) as any),
        ];
        const feeDto = variant === "fee" ? { shippingFee: 30 } : {};
        const got =
          shape === "sole draft, customer" || shape === "sole draft, driver"
            ? await wholeList(s, await as(s, shape.endsWith("customer") ? "CUSTOMER" : "DRIVER"), [
                [s.pA.id, 10],
                [s.pB.id, 12],
              ])
            : // a delivered line can't change: the delivered sale takes one more product
              await saveOrder(
                s,
                feeDto,
                delivered
                  ? ({
                      productId: (
                        await prisma.product.create({
                          data: {
                            name: `C ${s.slug}`,
                            unit: "ea",
                            pricePerUnit: 10,
                            currentStock: 100,
                            tenantId: s.tenantId,
                          },
                        })
                      ).id,
                      qty: 2,
                    } as any)
                  : { id: s.lineB.id, qty: 12 },
              );
        spies.forEach((spy) => spy.mockRestore());

        expect(got).toBe("resolved");
        expect(Object.keys(planned).length > 0).toBe(shape !== "two drafts, no split");
        expect(await stored()).toEqual({ ...before, ...planned });
      },
      120_000,
    );

    // W-2667: the writer relinks equal rows only, so a lowered line is refused before anything is written
    it.each(["CUSTOMER", "DRIVER"] as const)(
      "W-2667 switch on before delivery: a %s list with a lowered line saves nothing",
      async (role) => {
        const s = await seed({ order: "CONFIRMED", invoice: "DRAFT", credit: "none" });
        invoiceSwitch = "on";
        if (role === "CUSTOMER")
          await prisma.order.update({ where: { id: s.order.id }, data: { status: "PENDING" } });
        const got = await wholeList(s, await as(s, role), [
          [s.pA.id, 10],
          [s.pB.id, 8],
        ]);
        expect(got).toMatchObject({ status: 409, body: { code: "ORDER_INVOICES_NEED_REVIEW" } });
        const lines = await prisma.orderItem.findMany({
          where: { orderId: s.order.id, status: { not: "CANCELLED" } },
        });
        expect(lines.map((l) => Number(l.qty))).toEqual([10, 10]);
        expect(Number((await invoiceRow(s.invoice.id)).total)).toBe(200);
      },
      120_000,
    );

    /** W-2667: switch on, before delivery, a whole list re-creates the lines: what the save then stores. */
    const newProduct = async (s: Seeded) =>
      (
        await prisma.product.create({
          data: {
            name: `C ${s.slug}`,
            unit: "ea",
            pricePerUnit: 10,
            currentStock: 100,
            tenantId: s.tenantId,
          },
        })
      ).id;
    const listOf = (s: Seeded, c?: { id: string; qty: number }) => [
      { productId: s.pA.id, qty: 10 },
      { productId: s.pB.id, qty: 10 },
      ...(c ? [{ productId: c.id, qty: c.qty }] : []),
    ];
    const switchedOn = async (credit: "line" | "uncited" | "return", memo?: number) => {
      const s = await seed({
        order: "CONFIRMED",
        invoice: "DRAFT",
        credit,
        ...(memo ? { cn: { qty: 4, amount: memo } } : {}),
      });
      if (memo) await creditIs(s, memo);
      invoiceSwitch = "on";
      return s;
    };
    const fullSave = (s: Seeded, items: object[], more: object = {}, opts?: object) =>
      outcome(
        tenantCtx.run(s.tenantId, () =>
          orders.updateOrderItems(
            s.order.id,
            { replaceAll: true, items, ...more },
            s.principal,
            opts,
          ),
        ),
      );
    const total = async (s: Seeded) => Number((await invoiceRow(s.invoice.id)).total);

    it.each([
      ["uncited", 30, 2],
      ["uncited", 30, 0],
      ["line", 40, 5],
      ["line", 40, 0],
      ["return", undefined, 5],
      ["return", undefined, 0],
    ] as const)(
      "W-2667 switch on, full list: a %s credit (%s) with nothing lowered and %s of a new product saves",
      async (credit, memo, qty) => {
        const s = await switchedOn(credit, memo);
        const c = qty ? { id: await newProduct(s), qty } : undefined;
        expect(await fullSave(s, listOf(s, c))).toBe("resolved");
        expect(await total(s)).toBe(200 + 10 * qty);
      },
      120_000,
    );

    it("W-2667 switch on, full list: a taxed order beside a line memo saves an added product", async () => {
      const s = await switchedOn("line");
      taxSetting = "10";
      await prisma.order.update({ where: { id: s.order.id }, data: { tax: 20, total: 220 } });
      await prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { taxAmount: 20, total: 220 },
      });
      const c = { id: await newProduct(s), qty: 5 };
      expect(await fullSave(s, listOf(s, c))).toBe("resolved");
      expect(await total(s)).toBe(275);
    }, 120_000);

    it.each(["CUSTOMER", "DRIVER", "staff new-order fold"] as const)(
      "W-2667 switch on, full list beside a line memo: %s adds a product",
      async (door) => {
        const s = await switchedOn("line");
        const c = { id: await newProduct(s), qty: 5 };
        if (door === "CUSTOMER")
          await prisma.order.update({ where: { id: s.order.id }, data: { status: "PENDING" } });
        const got =
          door === "staff new-order fold"
            ? await fullSave(s, listOf(s, c), {}, { isCreateMerge: true })
            : await wholeList(s, await as(s, door), [
                [s.pA.id, 10],
                [s.pB.id, 10],
                [c.id, 5],
              ]);
        expect(got).toBe("resolved");
        expect(await total(s)).toBe(250);
      },
      120_000,
    );

    // master saves all of these; the order and the invoice end where master leaves them
    it.each([
      [30, 5, 205],
      [30, 20, 220],
      [210, 5, 205],
      [210, 20, 220],
      [0, 5, 205],
    ])(
      "W-2667 switch on, full list beside an untied %s memo, fee 20 to %s: saved at %s",
      async (memo, fee, stored) => {
        const s = memo
          ? await switchedOn("uncited", memo)
          : await seed({ order: "CONFIRMED", invoice: "DRAFT", credit: "none" });
        invoiceSwitch = "on";
        await money(s, { shippingFee: 20, total: 220 });
        expect(await fullSave(s, listOf(s), { shippingFee: fee })).toBe("resolved");
        expect(await total(s)).toBe(stored);
      },
      120_000,
    );

    it("W-2667 switch on, full list on a deposit draft beside a line memo adds a product", async () => {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT", deposit: 50 });
      invoiceSwitch = "on";
      const c = { id: await newProduct(s), qty: 5 };
      expect(await fullSave(s, listOf(s, c))).toBe("resolved");
      expect(await total(s)).toBe(250);
    }, 120_000);

    it.each([
      ["line", 40],
      ["return", undefined],
      ["uncited", 30],
    ] as const)(
      "W-2667 switch on, full list raising B beside a %s credit: the untouched line A is not called cut",
      async (credit, memo) => {
        const s = await switchedOn(credit, memo);
        const got = await fullSave(s, [
          { productId: s.pA.id, qty: 10 },
          { productId: s.pB.id, qty: 12 },
        ]);
        expect(got).toMatchObject({
          status: 409,
          body: { code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW },
        });
        expect(await total(s)).toBe(200);
      },
      120_000,
    );

    it.each(["on", "off"] as const)(
      "W-2667 update from order, switch %s: a line cut beside an untied memo and a second hand-made draft is refused",
      async (mode) => {
        const s = await seed({
          order: "CONFIRMED",
          invoice: "DRAFT",
          credit: "uncited",
          cn: { qty: 9, amount: 90 },
        });
        // a second draft made by hand, billing a third line; the untied 90.00 memo stays on the first
        const c = await newProduct(s);
        const lineC = await prisma.orderItem.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.order.id,
            productId: c,
            qty: 5,
            invoicedQty: 5,
            unitPrice: 10,
            subtotal: 50,
          } as any,
        });
        await prisma.order.update({
          where: { id: s.order.id },
          data: { subtotal: 250, total: 250 },
        });
        await prisma.invoice.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            orderId: s.order.id,
            invoiceNumber: `INV-W2667U-${RUN}-${tenantSeq}`,
            status: "DRAFT",
            subtotal: 50,
            total: 50,
            items: {
              create: [
                {
                  tenantId: s.tenantId,
                  orderItemId: lineC.id,
                  productId: c,
                  description: "C",
                  qty: 5,
                  unitPrice: 10,
                  subtotal: 50,
                },
              ],
            },
          } as any,
        });
        await creditIs(s, 90);
        const door = orders as any;
        door.fromOrder = new UpdateFromOrderService(door.prisma, door.invoicesService);
        invoiceSwitch = mode;
        const draft = await invoiceRow(s.invoice.id);
        const save = (extra: object) =>
          tenantCtx.run(s.tenantId, () =>
            orders.updateOrderItems(
              s.order.id,
              {
                replaceAll: false,
                items: [
                  { id: s.lineA.id, qty: 2 },
                  { id: s.lineB.id, qty: 20 },
                ],
                invoiceUpdate: {
                  invoiceId: draft.id,
                  choices: Object.fromEntries(
                    [s.lineA.id, s.lineB.id].map((id) => [`order:${id}`, "USE_ORDER"]),
                  ),
                  ...extra,
                },
              },
              s.principal,
            ),
          );
        const dry: any = await save({ dryRun: true }).catch((e) => e);
        const preview = dry.result?.invoicePreview;
        const answer = await save({
          expectedUpdatedAt: draft.updatedAt.toISOString(),
          expectedNewTotal: preview?.newInvoiceTotal,
          expectedOrderTotal: preview?.orderTotalAfter,
        }).then(
          () => "saved",
          (e: any) => e.response?.code ?? e.message,
        );
        const drafts = await prisma.invoice.findMany({ where: { orderId: s.order.id } });
        expect({
          dry: dry.result?.wouldRefuse,
          answer,
          billed: drafts.reduce((n, i) => n + Number(i.total), 0),
        }).toEqual({
          dry: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
          answer: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT,
          billed: 250,
        });
      },
      120_000,
    );

    it("REG-W2611 draft: a products memo holds its line, a boxed line returned in part included", async () => {
      const t = await tenant();
      await prisma.product.update({ where: { id: t.pB.id }, data: { unitsPerBox: 12 } });
      const order = await prisma.order.create({
        data: {
          tenantId: t.tenantId,
          customerId: t.customerId,
          status: "DELIVERED",
          subtotal: 124,
          total: 124,
        },
      });
      const rows = [
        { productId: t.pA.id, qty: 10, unitPrice: 10, subtotal: 100 },
        {
          productId: t.pB.id,
          qty: 24,
          boxes: 2,
          pieces: 0,
          unitsPerBox: 12,
          unitPrice: 12,
          subtotal: 24,
        },
      ];
      const lines = await Promise.all(
        rows.map((r) =>
          prisma.orderItem.create({
            data: {
              ...r,
              tenantId: t.tenantId,
              orderId: order.id,
              status: "DELIVERED",
              deliveredQty: r.qty,
              invoicedQty: r.qty,
            },
          }),
        ),
      );
      const invoice = await prisma.invoice.create({
        data: {
          tenantId: t.tenantId,
          customerId: t.customerId,
          orderId: order.id,
          invoiceNumber: `INV-W2611-${RUN}-${tenantSeq}`,
          status: "SENT",
          subtotal: 124,
          total: 124,
          items: {
            create: rows.map((r, n) => ({
              ...r,
              tenantId: t.tenantId,
              orderItemId: lines[n].id,
              description: "acme line",
            })),
          } as any,
        },
        include: { items: true },
      });
      await capture(t, order.id, t.pB.id, 6);
      await prisma.invoice.update({ where: { id: invoice.id }, data: { status: "DRAFT" } });
      const [a, b] = [t.pA.id, t.pB.id].map((p) => invoice.items.find((i) => i.productId === p)!);

      const got = await outcome(
        tenantCtx.run(t.tenantId, () =>
          invoicesService.update(
            invoice.id,
            {
              items: [
                { id: a.id, productId: t.pA.id, description: "acme line", qty: 10, unitPrice: 10 },
                {
                  id: b.id,
                  productId: t.pB.id,
                  description: "acme line",
                  qty: 18,
                  boxes: 1,
                  pieces: 6,
                  unitPrice: 12,
                },
              ],
            } as any,
            t.principal,
          ),
        ),
      );
      expect(got).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.INVOICE_EDIT_REFUSED, reason: "CREDIT" },
      });
      expect(Number((await invoiceRow(invoice.id)).total)).toBe(124);
    }, 120_000);

    it("REG-W2611 delivered: the order edit may raise a returned line, not lower it; a cancelled return lets the cut through", async () => {
      const s = await seed({ credit: "none" });
      const item = await capture(s, s.order.id, s.pA.id, 4);

      expect(await outcome(setA(s, 3))).toMatchObject({
        status: 409,
        body: { code: API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT },
      });
      expect(await outcome(setA(s, 12))).toBe("resolved");
      await prisma.return.update({ where: { id: item.returnId }, data: { status: "CANCELLED" } });
      await prisma.creditNote.update({
        where: { id: item.return.creditNoteId! },
        data: { status: "VOID" },
      });
      expect(await outcome(setA(s, 3))).toBe("resolved");
    }, 120_000);

    it.each(["DRAFT", "SENT"] as const)(
      "W-3487: staff's Merge at a lower price, credit given on the %s invoice: the open prices stay, and the answer says so",
      async (invoice) => {
        const s = await seed({ order: "CONFIRMED", invoice });
        await prisma.order.update({ where: { id: s.order.id }, data: { status: "PENDING" } });
        const door = { prisma, ordersService: orders, logger: new Logger("w3487") };
        const merge = (items: object[], more = {}) =>
          tenantCtx.run(s.tenantId, () =>
            Object.assign(Object.create(OrdersController.prototype), door).create(
              { customerId: s.customerId, mergeChoice: "merge", items, ...more },
              s.principal,
            ),
          );
        const kept = async () => [
          Number((await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } })).total),
          Number((await invoiceRow(s.invoice.id)).total),
        ];

        const saved = await merge(
          [
            { productId: s.pA.id, qty: 1, unitPrice: 5 },
            { productId: s.pB.id, qty: 1, unitPrice: 10 },
          ],
          { shippingFee: 25, notes: "B" },
        );
        expect(saved).toMatchObject({ id: s.order.id, notes: "B" });
        expect(saved.pricesStayed).toEqual([{ name: s.pA.name, unitPrice: 10 }]);
        expect(await kept()).toEqual([245, 245]);

        const next = await merge([{ productId: s.pB.id, qty: 1, unitPrice: 12 }]);
        expect(next.pricesStayed).toBeUndefined();
        expect(await kept()).toEqual([279, 279]);
      },
      120_000,
    );

    it.each([
      ["a credit memo", "line", 0],
      ["a credit memo", "line", 1],
      ["a return", "return", 0],
      ["a return", "return", 1],
    ] as const)(
      "W-3487: one product on two lines, %s (%s) on line %i, 3 at 9.00 typed on the first: the other keeps its free units",
      async (_what, credit, creditedAt) => {
        const totals: number[][] = [];
        for (const door of ["page", "merge"]) {
          const s = await seed({ order: "CONFIRMED", invoice: "DRAFT", bProduct: "A", credit });
          const two = creditedAt ? [s.lineB, s.lineA] : [s.lineA, s.lineB];
          const free = { promoFreeUnits: 3, subtotal: 70 };
          for (const [position, { id }] of two.entries()) {
            const data = { position, ...(position === 1 && free) };
            await prisma.orderItem.update({ where: { id }, data });
          }
          await prisma.invoiceItem.updateMany({
            where: { orderItemId: two[1].id },
            data: { subtotal: 70 },
          });
          const sums = { subtotal: 170, total: 170 };
          await prisma.invoice.update({ where: { id: s.invoice.id }, data: sums });
          const data = { ...sums, status: "PENDING" as const };
          await prisma.order.update({ where: { id: s.order.id }, data });
          const save = (items: object[]) =>
            orders.updateOrderItems(s.order.id, { items }, s.principal);
          const parts = { prisma, ordersService: orders, logger: new Logger("w3487") };
          const lines = [{ productId: s.pA.id, qty: 3, unitPrice: 9 }];
          const dto = { customerId: s.customerId, mergeChoice: "merge", items: lines };
          await tenantCtx.run(s.tenantId, () =>
            door === "page"
              ? save([{ id: two[0].id, action: "UPDATE", qty: 13, unitPrice: 9 }])
              : Object.assign(Object.create(OrdersController.prototype), parts).create(
                  dto,
                  s.principal,
                ),
          );
          const both = async () => {
            const o = await prisma.order.findUniqueOrThrow({
              where: { id: s.order.id },
              include: { lineItems: true },
            });
            totals.push([Number(o.total), Number((await invoiceRow(s.invoice.id)).total)]);
            return o.lineItems.map((l) => ({ id: l.id, qty: Number(l.qty) }));
          };
          const plain = await both();
          await tenantCtx.run(s.tenantId, () => save(plain));
          await both();
        }
        expect(totals).toEqual([1, 2, 3, 4].map(() => [187, 187]));
      },
      120_000,
    );

    /** W-3487: an open order of two lines `[qty, price, free units]`, billed, credit given on its first line; list price 10.00. */
    async function openWithMemo(o: Parameters<typeof seed>[0], lines: [number, number, number?][]) {
      const s = await seed({ order: "CONFIRMED", invoice: "DRAFT", ...o });
      for (const [i, [qty, unitPrice, free = 0]] of lines.entries()) {
        const { id } = [s.lineA, s.lineB][i];
        const data = { qty, unitPrice, subtotal: (qty - free) * unitPrice };
        const priceType = unitPrice < 10 ? ("DISCOUNTED" as const) : ("MANUAL" as const);
        const agreed = unitPrice !== 10 && { priceType, originalPrice: 10 };
        await prisma.orderItem.update({
          where: { id },
          data: { ...data, ...agreed, promoFreeUnits: free || null, invoicedQty: qty, position: i },
        });
        await prisma.invoiceItem.updateMany({ where: { orderItemId: id }, data });
      }
      const total = lines.reduce((n, [qty, price, free = 0]) => n + (qty - free) * price, 0);
      const sums = { subtotal: total, total };
      await prisma.invoice.update({ where: { id: s.invoice.id }, data: sums });
      const data = { ...sums, status: "PENDING" as const };
      await prisma.order.update({ where: { id: s.order.id }, data });
      const merge = (
        items: object[],
        more = {},
        ordersService: object = orders,
        by = s.principal,
        key?: string,
      ) =>
        tenantCtx.run(s.tenantId, () =>
          Object.assign(Object.create(OrdersController.prototype), {
            prisma,
            ordersService,
            logger: new Logger("w3487"),
          }).create({ customerId: s.customerId, mergeChoice: "merge", items, ...more }, by, key),
        );
      const read = async () => {
        const order = await prisma.order.findUniqueOrThrow({
          where: { id: s.order.id },
          include: { lineItems: { orderBy: { position: "asc" } } },
        });
        return {
          totals: [Number(order.total), Number((await invoiceRow(s.invoice.id)).total)],
          lines: order.lineItems.map((l) => [Number(l.qty), Number(l.unitPrice)]),
        };
      };
      /** Order and invoice say this, and still do after one more save with nothing changed. */
      const expectKept = async (sum: number, lines?: number[][]) => {
        const saved = await read();
        expect(saved).toEqual({ totals: [sum, sum], lines: lines ?? saved.lines });
        const held = await prisma.orderItem.findMany({ where: { orderId: s.order.id } });
        const items = held.map((l) => ({ id: l.id, qty: Number(l.qty) }));
        await tenantCtx.run(s.tenantId, () =>
          orders.updateOrderItems(s.order.id, { items }, s.principal),
        );
        expect(await read()).toEqual(saved);
      };
      return { ...s, merge, expectKept };
    }

    async function noPricing({ slug, tenantId, principal }: Seeded) {
      const username = `n-${slug}`;
      const role = "OPERATOR" as const;
      const { id } = await prisma.user.create({
        data: {
          email: `${username}@example.invalid`,
          username,
          role,
          tenantId,
          deniedPermissionGroups: ["PRICING"],
        },
      });
      return { ...principal, sub: id, username, role } as JwtPayload;
    }

    describe.each(["DRAFT", "SENT"] as const)(
      "W-3487: Merge, credit on the %s invoice",
      (invoice) => {
        it.each([
          ["the list-price line", true],
          ["the agreed line", true],
          ["the list-price line", false],
          ["the agreed line", false],
        ] as const)(
          "the list price fell by a cent, credit on %s, may change prices %s: the open prices stay",
          async (credited, mayPrice) => {
            const lines: [number, number][] = [
              [1, 10],
              [4, 8.5],
            ];
            if (credited === "the agreed line") lines.reverse();
            const cn = { qty: 0.1, amount: 1 };
            const s = await openWithMemo({ invoice, bProduct: "A", cn }, lines);
            await prisma.product.update({ where: { id: s.pA.id }, data: { pricePerUnit: 9.99 } });
            const by = mayPrice ? s.principal : await noPricing(s);

            const saved = await s.merge([{ productId: s.pB.id, qty: 7 }], {}, orders, by);
            expect(saved.pricesStayed ?? []).toEqual([]);
            await s.expectKept(114, [...lines, [7, 10]]);
          },
          120_000,
        );

        it.each<[string, number, [number, number, number?][], number, number, object[]]>([
          // [what, the memo, the lines, today's list price, the total, the new order]
          [
            "one of Plum at 10.00, the list price fell by a cent",
            10,
            [
              [10, 10, 3],
              [4, 8.5],
            ],
            9.99,
            114,
            [{ of: "B", qty: 1 }],
          ],
          [
            "3.00 typed on the agreed line",
            40,
            [
              [10, 8],
              [10, 10, 3],
            ],
            10,
            158,
            [{ of: "A", qty: 1, unitPrice: 3 }],
          ],
          [
            "3.00 typed on the agreed line, and a Plum",
            40,
            [
              [10, 8],
              [10, 10, 3],
            ],
            10,
            168,
            [
              { of: "A", qty: 1, unitPrice: 3 },
              { of: "B", qty: 1 },
            ],
          ],
          [
            "3.00 typed on a line that staff set to 12.00",
            40,
            [
              [10, 12],
              [10, 10, 3],
            ],
            10,
            202,
            [{ of: "A", qty: 1, unitPrice: 3 }],
          ],
          [
            "3.00 typed on the line with free units",
            40,
            [
              [10, 10, 3],
              [10, 8],
            ],
            10,
            160,
            [{ of: "A", qty: 1, unitPrice: 3 }],
          ],
        ])(
          "free units beside a price of staff's stay, %s",
          async (_what, amount, lines, pricePerUnit, total, add) => {
            const cn = { qty: amount / 10, amount };
            const s = await openWithMemo({ invoice, bProduct: "A", cn }, lines);
            await prisma.product.update({ where: { id: s.pA.id }, data: { pricePerUnit } });
            await s.merge(
              add.map(({ of, ...l }: any) => ({ productId: of === "A" ? s.pA.id : s.pB.id, ...l })),
            );
            await s.expectKept(total);
          },
          120_000,
        );

        it("5.00 typed after the list price rose: the line stays at 10.00, and the answer says $10.00", async () => {
          const s = await openWithMemo({ invoice }, [
            [10, 10],
            [3, 10],
          ]);
          await prisma.product.update({ where: { id: s.pA.id }, data: { pricePerUnit: 14 } });

          const saved = await s.merge([{ productId: s.pA.id, qty: 1, unitPrice: 5 }]);
          expect(saved.pricesStayed).toEqual([{ name: s.pA.name, unitPrice: 10 }]);
          await s.expectKept(140, [
            [11, 10],
            [3, 10],
          ]);
        }, 120_000);
      },
    );

    // A colleague saves the order page while staff's Merge runs: `at` is how many of its saves are behind it by then.
    const COLLEAGUE = {
      "adds a box at 60.00": [225, { qty: 1 }],
      "changes the price to 12.00": [187, { unitPrice: 12, overrideReason: "x" }],
      "changes the quantity to 20": [265, { qty: 20 }],
      "writes an order note": [165, { orderNotes: "C" }],
    } as const;
    it.each(
      Object.entries(COLLEAGUE).flatMap(([what, [total, change]]) =>
        [0, 1].map((at) => [what, at, total, change] as const),
      ),
    )(
      "W-3487: a colleague %s before save %i of a Merge that credit refuses: both are kept",
      async (what, at, total, change) => {
        const s = await openWithMemo({}, [
          [10, 10],
          [3, 10],
        ]);
        const data = { name: `box ${s.slug}`, unit: "ea", pricePerUnit: 60, currentStock: 9 };
        const box = await prisma.product.create({ data: { ...data, tenantId: s.tenantId } });
        const line = what.startsWith("adds")
          ? { productId: box.id, ...change }
          : { id: s.lineA.id, qty: 10, ...change };
        const dto = "orderNotes" in change ? { items: [], ...change } : { items: [line] };
        let saves = 0;
        const updateOrderItems: typeof orders.updateOrderItems = async (...args) => {
          if (saves++ === at) await orders.updateOrderItems(s.order.id, dto, s.principal);
          return orders.updateOrderItems(...args);
        };
        const beside = Object.assign(Object.create(orders), { updateOrderItems });

        await s.merge(
          [{ productId: s.pA.id, qty: 1, unitPrice: 5 }],
          { shippingFee: 25, notes: "B" },
          beside,
        );
        const { notes } = await prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
        const said = notes!.split("\n").filter(Boolean);
        const typed = "orderNotes" in change ? ["B", "C"] : ["B"];
        expect(said).toEqual(expect.arrayContaining(typed));
        expect(new Set(said).size).toBe(said.length);
        await s.expectKept(total);
      },
      120_000,
    );

    it("W-3487: an invoice that bills more than its order: the Merge saves, and the invoice follows the order", async () => {
      const s = await openWithMemo({}, [
        [10, 10],
        [3, 10],
      ]);
      const agreed = { unitPrice: 8, priceType: "DISCOUNTED" as const, originalPrice: 10 };
      const data = { ...agreed, subtotal: 80 };
      await prisma.orderItem.update({ where: { id: s.lineA.id }, data });
      const sums = { subtotal: 110, total: 110 };
      await prisma.order.update({ where: { id: s.order.id }, data: sums });

      await s.merge([{ productId: s.pB.id, qty: 1 }]);
      await s.expectKept(120, [
        [10, 8],
        [4, 10],
      ]);
    }, 120_000);

    it("W-3487: a Merge with a return and a chosen credit, refused at first and sent twice: everything once", async () => {
      const s = await openWithMemo({}, [
        [10, 10],
        [3, 10],
      ]);
      const { systemConfig } = orders as any;
      const gateway = { emitCreditNoteCreated: jest.fn() };
      const ledger = new RegulatedLedgerService(prisma);
      const numbering = new NumberingService(prisma);
      const creditNotes = Object.assign(Object.create(CreditNotesService.prototype), {
        prisma,
        gateway,
        ledger,
        numbering,
        commissionEngine: {
          syncInvoiceCommissionSafe: async () => undefined,
          syncOrderInvoices: async () => undefined,
          removeInvoiceCommission: async () => undefined,
        },
        logger: new Logger("w3487"),
      });
      const inlineReturns = Object.assign(Object.create(InlineReturnsService.prototype), {
        prisma,
        gateway,
        ledger,
        creditNotes,
        numbering,
        addonService: { hasAddon: async () => true },
        quoteService: new InlineReturnsQuoteService(prisma, systemConfig),
        idempotency: new IdempotencyService(),
      });
      const real = Object.assign(Object.create(orders), { creditNotes, inlineReturns });
      const chosen = await prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          creditNoteNumber: `CN-W3487-${RUN}`,
          amount: 30,
          status: "ISSUED",
        },
      });
      const press = () =>
        s.merge(
          [{ productId: s.pA.id, qty: 1, unitPrice: 5 }],
          {
            shippingFee: 25,
            appliedCreditNotes: [{ creditNoteId: chosen.id, amount: 30 }],
            inlineReturn: { items: [{ productId: s.pB.id, qty: 2 }], returnKey: `r-${RUN}` },
          },
          real,
          s.principal,
          `w3487-${RUN}`,
        );
      await Promise.all([press(), press()]);

      const where = { tenantId: s.tenantId };
      const moved = await prisma.stockMovement.findMany({ where });
      const stock = (id: string) =>
        moved.filter((m) => m.productId === id).reduce((n, m) => n + Number(m.quantity), 0);
      const used = await prisma.orderCreditNote.findMany({ where: { creditNoteId: chosen.id } });
      expect({
        keys: await prisma.orderIdempotencyKey.count({ where }),
        returns: await prisma.return.count({ where }),
        memos: await prisma.creditNote.count({ where }),
        stock: [stock(s.pA.id), stock(s.pB.id)],
        used: used.map((u) => Number(u.amount)),
      }).toEqual({ keys: 1, returns: 1, memos: 3, stock: [-11, -10], used: [30] });
      await s.expectKept(165);
    }, 120_000);
  },
);
