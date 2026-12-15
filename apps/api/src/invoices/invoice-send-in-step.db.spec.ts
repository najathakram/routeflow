/**
 * B1659 A-15 (panel decision 2026-12-04, F3 / Finding 2): Send of an order-linked DRAFT refuses (409
 * ORDER_INVOICES_NEED_REVIEW, still DRAFT) while the order has an unbilled remainder beside an unlinked order line on its
 * invoices: the settle's own rule (`invoicesNeedReview`, onlyWhenRemainder). Guards: a linked partial DRAFT sends; an
 * order-less invoice sends.
 *
 * A-15b..f (chair Lens 07:00Z, r2-a beta O-18): the same refusal on the EMAIL path (`deliverEmail` issues through markSent
 * too), the pickup "Email again", the race after the dry run, and the guards that must keep sending.
 *
 * Real PrismaService + InvoicesService (the order-review-gate.db.spec.ts module). Runs only under jest.db.config.js.
 * SAFETY: throwaway `qa-b1659s-<run>-<n>` tenants approved by `assertTestTenant`, deleted in FK order in afterAll.
 * Dummy data only.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { Test } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
import { AfterCommit } from "../common/after-commit";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { isOrderInStep } from "./invoice-order-match";
import { findOutOfStepOrders } from "./out-of-step-finder";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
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
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { FeatureConfigStore } from "../billing/feature-config.store";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb(
  "B1659 A-15: Send never issues an order-linked DRAFT that is out of step with its order",
  () => {
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let invoices: InvoicesService;
    const emailMock = {
      sendInvoice: jest.fn(),
      isEmailConfigured: jest.fn().mockResolvedValue(true),
    };
    const tenantIds: string[] = [];
    let seq = 0;

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      tenantCtx = new TenantContextService();
      prisma = new PrismaService(tenantCtx);
      await prisma.$connect();
      const mod = await Test.createTestingModule({
        providers: [
          InvoicesService,
          {
            provide: SellingRestrictionsService,
            useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
          },
          EstimatesService,
          FeatureConfigStore,
          {
            provide: FeatureConfigService,
            useFactory: (p: PrismaService, store: FeatureConfigStore) =>
              new FeatureConfigService(p, store, {} as any, {} as any, {} as any, {} as any),
            inject: [PrismaService, FeatureConfigStore],
          },
          NumberingService,
          { provide: PrismaService, useValue: prisma },
          {
            provide: RouteFlowGateway,
            useValue: {
              emitInvoiceUpdated: jest.fn(),
              emitOrderCreated: jest.fn(),
              emitOrderStatusChanged: jest.fn(),
              emitLowStock: jest.fn(),
              emitStopCompleted: jest.fn(),
              emitUrgentOrder: jest.fn(),
            },
          },
          { provide: EmailService, useValue: emailMock },
          { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
          {
            provide: SystemConfigService,
            useValue: {
              // deposit-at-order is ON (G4); every other key reads as unset
              get: jest.fn(async (key: string) =>
                key === "invoice.depositCollectAtOrder" ? "true" : null,
              ),
              getAll: jest.fn().mockResolvedValue({}),
              set: jest.fn(),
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
            useValue: { upload: jest.fn(), presignedUrl: jest.fn(), delete: jest.fn() },
          },
          {
            provide: EntitlementsService,
            useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
          },
          entitlementAuthorityFromEntitlements, // #2241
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
      invoices = mod.get(InvoicesService);
    });

    afterAll(async () => {
      const swallow = () => undefined; // a failed cleanup must never mask a test's result
      for (const tenantId of tenantIds) {
        const where = { where: { tenantId } };
        await prisma.regulatedSalesLedger.deleteMany(where).catch(swallow);
        await prisma.orderReviewFlag.deleteMany(where).catch(swallow);
        await prisma.systemConfig.deleteMany(where).catch(swallow);
        await prisma.advancePayment.deleteMany(where).catch(swallow);
        await prisma.invoicePayment.deleteMany(where).catch(swallow);
        await prisma.paymentCounter.deleteMany(where).catch(swallow);
        await prisma.invoiceItem.deleteMany(where).catch(swallow);
        await prisma.invoice.deleteMany(where).catch(swallow);
        await prisma.deliveryMutation.deleteMany(where).catch(swallow);
        await prisma.orderItem.deleteMany(where).catch(swallow);
        await prisma.order.deleteMany(where).catch(swallow);
        await prisma.product.deleteMany(where).catch(swallow);
        await prisma.customer.deleteMany(where).catch(swallow);
        await prisma.user.deleteMany(where).catch(swallow);
        await prisma.tenantFeatureConfig.deleteMany(where).catch(swallow);
        await prisma.auditLog.deleteMany(where).catch(swallow);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
      await prisma?.$disconnect();
    });

    /**
     * One throwaway tenant: an order (DELIVERED) with a 10 x $10 line part billed 6 and a 4 x $10 line not yet billed,
     * and its DRAFT invoice billing line 1's 6 (linked) plus, when `unlinked`, line 2's 4 on a line that lost its link.
     * `orderless` seeds a plain invoice with no order instead.
     */
    async function seedInStep(
      label: string,
      opts: {
        unlinked?: boolean;
        orderless?: boolean;
        /** F: DELIVERED_UNBILLED reads only on a DELIVERED order, so a route partial is mid-route by default. */
        orderStatus?: "OUT_FOR_DELIVERY" | "DELIVERED";
        /** Line 1's invoicedQty and what the DRAFT bills on it (default 6 and 6: a linked 6-of-10 partial). */
        l1Invoiced?: number;
        l1Billed?: number;
        /** Line 2's invoicedQty (default 0: 4 still to bill) and what the DRAFT bills on it, linked (default nothing). */
        l2Invoiced?: number;
        l2Billed?: number;
        /** W-2142: line 1's qty and deliveredQty (default 10 and 10); a draft cut below what was handed over. */
        l1Qty?: number;
        l1Delivered?: number;
      },
    ) {
      seq += 1;
      const slug = assertTestTenant(
        `qa-b1659s-${RUN}-${seq}-${label}`,
        "invoice-send-in-step.db.spec.ts",
      );
      const tenant = await prisma.tenant.create({ data: { slug, name: `B1659 ${slug}` } });
      tenantIds.push(tenant.id);
      const tenantId = tenant.id;
      const user = await prisma.user.create({
        data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
      });
      const customer = await prisma.customer.create({
        data: {
          userId: user.id,
          businessName: `c ${label}`,
          contactName: `c ${label}`,
          email: `${slug}@example.invalid`,
          tenantId,
        },
      });
      const p1 = await prisma.product.create({
        data: { tenantId, name: `p1 ${label}`, unit: "each", pricePerUnit: 10 },
      });
      const p2 = await prisma.product.create({
        data: { tenantId, name: `p2 ${label}`, unit: "each", pricePerUnit: 10 },
      });
      let orderId: string | null = null;
      let l1: string | null = null;
      let l2: string | null = null;
      if (!opts.orderless) {
        const order = await prisma.order.create({
          data: {
            tenantId,
            customerId: customer.id,
            fulfillPath: "ROUTE",
            status: opts.orderStatus ?? "OUT_FOR_DELIVERY",
            subtotal: 140,
            total: 140,
          },
        });
        orderId = order.id;
        l1 = (
          await prisma.orderItem.create({
            data: {
              tenantId,
              orderId,
              productId: p1.id,
              qty: opts.l1Qty ?? 10,
              deliveredQty: opts.l1Delivered ?? 10,
              invoicedQty: opts.l1Invoiced ?? 6,
              unitPrice: 10,
              subtotal: 100,
            },
          })
        ).id;
        l2 = (
          await prisma.orderItem.create({
            data: {
              tenantId,
              orderId,
              productId: p2.id,
              qty: 4,
              deliveredQty: 4,
              invoicedQty: opts.l2Invoiced ?? 0,
              unitPrice: 10,
              subtotal: 40,
            },
          })
        ).id;
      }
      const total = opts.unlinked ? 100 : 60;
      const inv = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId,
          invoiceNumber: `INV-B1659S-${RUN}-${seq}`,
          status: "DRAFT",
          subtotal: total,
          total,
        },
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId,
          invoiceId: inv.id,
          orderItemId: l1,
          productId: p1.id,
          description: `p1 ${label}`,
          qty: opts.l1Billed ?? 6,
          unitPrice: 10,
          subtotal: (opts.l1Billed ?? 6) * 10,
        },
      });
      if (opts.l2Billed)
        await prisma.invoiceItem.create({
          data: {
            tenantId,
            invoiceId: inv.id,
            orderItemId: l2,
            productId: p2.id,
            description: `p2 ${label}`,
            qty: opts.l2Billed,
            unitPrice: 10,
            subtotal: opts.l2Billed * 10,
          },
        });
      if (opts.unlinked)
        await prisma.invoiceItem.create({
          data: {
            tenantId,
            invoiceId: inv.id,
            orderItemId: null, // lost its link
            productId: p2.id,
            description: `p2 ${label}`,
            qty: 4,
            unitPrice: 10,
            subtotal: 40,
          },
        });
      return {
        tenantId,
        invoiceId: inv.id,
        orderId,
        customerId: customer.id,
        p1Id: p1.id,
        p2Id: p2.id,
      };
    }
    const asTenant = <T>(tenantId: string, fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
    const statusOf = async (id: string) =>
      (await prisma.invoice.findUniqueOrThrow({ where: { id } })).status;

    it("refuses an order-linked DRAFT with a remainder beside an unlinked order line: 409, still DRAFT", async () => {
      const s = await seedInStep("out", { unlinked: true });
      const err: any = await asTenant(s.tenantId, () =>
        invoices.send(s.invoiceId, { allowPreDelivery: true }),
      ).catch((e) => e);
      // Wrong value on master: SENT (and emailed) while the order still owes 4 un-invoiced units.
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({
        code: "ORDER_INVOICES_NEED_REVIEW",
        invoiceId: s.invoiceId,
      });
      expect(await statusOf(s.invoiceId)).toBe("DRAFT");
    });

    it("guard: a linked partial DRAFT sends", async () => {
      const s = await seedInStep("linked", {});
      const sent: any = await asTenant(s.tenantId, () =>
        invoices.send(s.invoiceId, { allowPreDelivery: true }),
      );
      expect(sent.status).toBe("SENT");
    });

    it("guard: an order-less invoice sends", async () => {
      const s = await seedInStep("orderless", { orderless: true });
      const sent: any = await asTenant(s.tenantId, () =>
        invoices.send(s.invoiceId, { allowPreDelivery: true }),
      );
      expect(sent.status).toBe("SENT");
    });
    // ---- the EMAIL path (r2-a beta O-18): deliverEmail issues through markSent as well --------------------------------
    /** A DELIVERED order whose every line is billed on the DRAFT and counted: in step, and email-able. */
    const FULLY_BILLED = {
      orderStatus: "DELIVERED",
      l1Invoiced: 10,
      l1Billed: 10,
      l2Invoiced: 4,
      l2Billed: 4,
    } as const;
    const emailArgs = (id: string) => [id, "buyer@example.invalid", "final", null] as const;
    const sentCalls = () => emailMock.sendInvoice.mock.calls.length;
    const lineStates = async (orderId: string) =>
      (await prisma.orderItem.findMany({ where: { orderId }, orderBy: { qty: "desc" } })).map((l) =>
        Number(l.invoicedQty),
      );
    beforeEach(() => {
      emailMock.sendInvoice.mockReset();
      emailMock.sendInvoice.mockResolvedValue({ delivered: true, transport: "resend" });
    });

    it("A-15b Email refuses the prod shape: 409, still DRAFT, no email, no SENT, no line billed", async () => {
      const s = await seedInStep("emailout", { unlinked: true, orderStatus: "DELIVERED" });
      const before = await lineStates(s.orderId!);
      const err: any = await asTenant(s.tenantId, () =>
        invoices.sendEmail(...emailArgs(s.invoiceId)),
      ).catch((e) => e);
      // Wrong values on master: the email went out, the invoice is SENT, one line sits on it with invoicedQty 0.
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({
        code: "ORDER_INVOICES_NEED_REVIEW",
        invoiceId: s.invoiceId,
      });
      expect(sentCalls()).toBe(0);
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
      expect(inv.status).toBe("DRAFT");
      expect(inv.sentAt).toBeNull();
      expect(await lineStates(s.orderId!)).toEqual(before);
    });

    it("A-15c Email again from the pickup cannot issue the shape either", async () => {
      const s = await seedInStep("completion", { unlinked: true, orderStatus: "DELIVERED" });
      const err: any = await asTenant(s.tenantId, () =>
        invoices.sendCompletionEmail(s.orderId!, [s.invoiceId], null),
      ).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: "ORDER_INVOICES_NEED_REVIEW" });
      expect(sentCalls()).toBe(0);
      expect(await statusOf(s.invoiceId)).toBe("DRAFT");
    });

    it("A-15f the race: the order goes out of step after the dry run and before the SENT write", async () => {
      const s = await seedInStep("race", FULLY_BILLED); // in step: every line billed and counted
      const p2 = await prisma.product.findFirstOrThrow({ where: { tenantId: s.tenantId } });
      emailMock.sendInvoice.mockImplementationOnce(async () => {
        // an edit commits while the email is in flight: an invoice line loses its order link
        await prisma.invoiceItem.create({
          data: {
            tenantId: s.tenantId,
            invoiceId: s.invoiceId,
            orderItemId: null,
            productId: p2.id,
            description: "late",
            qty: 4,
            unitPrice: 10,
            subtotal: 40,
          },
        });
        return { delivered: true, transport: "resend" };
      });
      const err: any = await asTenant(s.tenantId, () =>
        invoices.sendEmail(...emailArgs(s.invoiceId)),
      ).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: "ORDER_INVOICES_NEED_REVIEW" });
      expect(String(err.getResponse().message)).toMatch(/customer received the email/);
      expect(sentCalls()).toBe(1);
      expect(await statusOf(s.invoiceId)).toBe("DRAFT");
    });

    it("A-15g markSent itself is the choke point: any caller that reaches it is refused on the locked row", async () => {
      const s = await seedInStep("choke", { unlinked: true });
      const err: any = await asTenant(s.tenantId, () =>
        (invoices as any).markSent(s.invoiceId, s.orderId),
      ).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(await statusOf(s.invoiceId)).toBe("DRAFT");
    });

    it("guard: a fully billed, linked DRAFT emails and is SENT (once)", async () => {
      const s = await seedInStep("emaillinked", FULLY_BILLED);
      await asTenant(s.tenantId, () => invoices.sendEmail(...emailArgs(s.invoiceId)));
      expect(sentCalls()).toBe(1);
      expect(await statusOf(s.invoiceId)).toBe("SENT");
    });

    it("guard: an order-less invoice emails (the recurring path)", async () => {
      const s = await seedInStep("emailorderless", { orderless: true });
      await asTenant(s.tenantId, () => invoices.sendEmail(s.invoiceId));
      expect(sentCalls()).toBe(1);
      expect(await statusOf(s.invoiceId)).toBe("SENT");
    });

    it("guard: a re-send of an already SENT invoice on an out-of-step order still emails (a copy is not gated here)", async () => {
      const s = await seedInStep("resend", { unlinked: true });
      await prisma.invoice.update({
        where: { id: s.invoiceId },
        data: { status: "SENT", sentAt: new Date() },
      });
      await asTenant(s.tenantId, () => invoices.sendEmail(...emailArgs(s.invoiceId)));
      expect(sentCalls()).toBe(1);
      expect(await statusOf(s.invoiceId)).toBe("SENT");
    });
    /** A second live invoice on the seeded order, created after the first; it bills line 2's 4 with no link (`clean`: it holds no line at all). */
    async function addInvoice(
      s: Awaited<ReturnType<typeof seedInStep>>,
      label: string,
      status: "DRAFT" | "SENT",
      clean = false,
    ) {
      seq += 1;
      const inv = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.orderId,
          invoiceNumber: `INV-B1659S-${RUN}-${seq}`,
          status,
          sentAt: status === "SENT" ? new Date() : null,
          subtotal: 40,
          total: 40,
          createdAt: new Date(Date.now() + 60_000 * seq),
        },
      });
      if (clean) return inv.id;
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: inv.id,
          orderItemId: null,
          productId: s.p2Id,
          description: `p2 ${label}`,
          qty: 4,
          unitPrice: 10,
          subtotal: 40,
        },
      });
      return inv.id;
    }
    const inStep409 = async (s: { tenantId: string }, invoiceId: string) =>
      (await asTenant(s.tenantId, () => invoices.send(invoiceId, { allowPreDelivery: true })).catch(
        (e: unknown) => e,
      )) as any;

    it("409 names the offending invoice: two DRAFTs, the NEWER holds the unlinked line (the older one is clean)", async () => {
      const s = await seedInStep("two", {});
      const newer = await addInvoice(s, "two", "DRAFT");
      const err = await inStep409(s, s.invoiceId);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({
        code: "ORDER_INVOICES_NEED_REVIEW",
        invoiceId: newer, // before the ruling: the older, clean DRAFT
        reason: "BROKEN_LINK",
      });
      expect(await statusOf(s.invoiceId)).toBe("DRAFT");
    });

    it("409 names the issued invoice at fault, not the clean DRAFT beside it", async () => {
      const s = await seedInStep("issued", {});
      const sent = await addInvoice(s, "issued", "SENT");
      const err = await inStep409(s, s.invoiceId);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ invoiceId: sent, reason: "BROKEN_LINK" }); // before: the clean DRAFT
      expect(await statusOf(s.invoiceId)).toBe("DRAFT");
    });

    it("an OVER_BILLED order with a remainder is refused and names the open DRAFT, with OVER_BILLED as the reason (PR-F: master gave no reason)", async () => {
      // line 1 over-invoiced (12 of 10) and billed 12 on a linked line: every count agrees but the line bills more than it
      // holds, an OVER_BILLED high finding that the strict rule refuses; line 2 still owes 4.
      const s = await seedInStep("remainder", {});
      await prisma.orderItem.updateMany({
        where: { orderId: s.orderId!, qty: 10 },
        data: { invoicedQty: 12 },
      });
      await prisma.invoiceItem.updateMany({
        where: { invoiceId: s.invoiceId },
        data: { qty: 12 },
      });
      const err = await inStep409(s, s.invoiceId);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ invoiceId: s.invoiceId });
      expect(err.getResponse().reason).toBe("OVER_BILLED");
    });

    it("A-15e the deposit flip's condition is the same judge: an out-of-step order is not in step, a linked one is", async () => {
      // createInvoiceFromOrder bills the whole remainder onto the mirror it creates, so no route reaches the flip with an
      // out-of-step order today; the flip asks `isOrderInStep` (the boolean of the Send judge) so that stays true.
      const out = await seedInStep("depout", { unlinked: true });
      const inn = await seedInStep("depin", {});
      expect(
        await asTenant(out.tenantId, () =>
          isOrderInStep(prisma.forTenant(), out.tenantId, out.orderId!),
        ),
      ).toBe(false);
      expect(
        await asTenant(inn.tenantId, () =>
          isOrderInStep(prisma.forTenant(), inn.tenantId, inn.orderId!),
        ),
      ).toBe(true);
    });

    // ---- PR-F (lens-0710 F-2, the strict rule): ANY high finding refuses an issue, remainder or not ---------------------
    const bodyOf = (err: any) => {
      expect(err).toBeInstanceOf(ConflictException);
      return err.getResponse() as { code: string; invoiceId?: string; reason?: string };
    };
    const refusedWith = async (fn: () => Promise<unknown>) =>
      bodyOf(await fn().catch((e: unknown) => e));

    it("F-T1 strict: Send refuses a DRAFT whose order has a COUNTER_DRIFT and no remainder", async () => {
      // line 1: qty 10, counter 10 (nothing left to bill), but the DRAFT's linked line bills 6. Master: SENT (the narrow rule
      // looks at drift only when a remainder exists).
      const s = await seedInStep("t1", { l1Invoiced: 10, l1Billed: 6, l2Invoiced: 4 });
      const body = await bodyOf(await inStep409(s, s.invoiceId));
      expect(body).toMatchObject({
        code: "ORDER_INVOICES_NEED_REVIEW",
        invoiceId: s.invoiceId,
        reason: "COUNTER_DRIFT",
      });
      expect(await statusOf(s.invoiceId)).toBe("DRAFT");
    });

    it("F-T2 strict: Email refuses an OVER_BILLED order: 409, no email, still DRAFT", async () => {
      // line 1 qty 10 counted 10 and billed 12 on a linked line; line 2 fully counted but unbilled (4 of 4 counted).
      const s = await seedInStep("t2", { ...FULLY_BILLED, l1Billed: 12 });
      const body = await refusedWith(() =>
        asTenant(s.tenantId, () => invoices.sendEmail(...emailArgs(s.invoiceId))),
      );
      expect(body.code).toBe("ORDER_INVOICES_NEED_REVIEW");
      expect(sentCalls()).toBe(0);
      expect(await statusOf(s.invoiceId)).toBe("DRAFT");
    });

    const sendOk = async (s: { tenantId: string; invoiceId: string }) =>
      (
        (await asTenant(s.tenantId, () =>
          invoices.send(s.invoiceId, { allowPreDelivery: true }),
        )) as any
      ).status;

    it("F-T6 guards: a 6-of-10 partial (PART_OPEN only) sends, plain and with a hand-added fee line (no link, no product, no systemKind)", async () => {
      expect(await sendOk(await seedInStep("g1", {}))).toBe("SENT");
      // The real fee shape: orderLineTest must not read it as an order line (it matches no custom line of the order).
      const fee = await seedInStep("g2", {});
      await prisma.invoiceItem.create({
        data: {
          tenantId: fee.tenantId,
          invoiceId: fee.invoiceId,
          orderItemId: null,
          productId: null,
          systemKind: null,
          description: "Delivery fee",
          qty: 1,
          unitPrice: 5,
          subtotal: 5,
        },
      });
      expect(await sendOk(fee)).toBe("SENT");
    });

    it("F-T6 guard: an NSF fee line (systemKind NSF_FEE) is exempt from the link test and sends", async () => {
      const nsf = await seedInStep("g3", {});
      await prisma.invoiceItem.create({
        data: {
          tenantId: nsf.tenantId,
          invoiceId: nsf.invoiceId,
          orderItemId: null,
          description: "Returned payment fee",
          systemKind: "NSF_FEE",
          qty: 1,
          unitPrice: 5,
          subtotal: 5,
        },
      });
      expect(await sendOk(nsf)).toBe("SENT");
    });

    it("F-T6 guard (a): a route order with a SENT drop-1 batch invoice and a DRAFT for the remainder sends the DRAFT", async () => {
      // line 1: 6 on the SENT batch invoice + 4 on the DRAFT; line 2: 4 on the DRAFT. Every counter equals what the live
      // invoices bill, so nothing is high.
      const s = await seedInStep("ga", {
        orderStatus: "DELIVERED",
        l1Invoiced: 10,
        l1Billed: 4,
        l2Invoiced: 4,
        l2Billed: 4,
      });
      const l1 = await prisma.orderItem.findFirstOrThrow({
        where: { orderId: s.orderId!, productId: s.p1Id },
      });
      const batch = await prisma.deliveryBatch.create({
        data: { tenantId: s.tenantId, customerId: s.customerId },
      });
      seq += 1;
      const drop1 = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.orderId,
          deliveryBatchId: batch.id,
          invoiceNumber: `INV-B1659S-${RUN}-${seq}`,
          status: "SENT",
          sentAt: new Date(),
          subtotal: 60,
          total: 60,
          createdAt: new Date(Date.now() - 60_000),
        },
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: drop1.id,
          orderItemId: l1.id,
          productId: s.p1Id,
          description: "p1 drop 1",
          qty: 6,
          unitPrice: 10,
          subtotal: 60,
        },
      });
      expect(await sendOk(s)).toBe("SENT");
      expect(await statusOf(drop1.id)).toBe("SENT");
    });

    it("F-T6 guard (b): a split line billed partly on a SENT invoice and the rest on the DRAFT, subtotals a cent off (LINE_MONEY_DIFF, medium), sends", async () => {
      const s = await seedInStep("gb", {
        orderStatus: "DELIVERED",
        l1Invoiced: 10,
        l1Billed: 4,
        l2Invoiced: 4,
        l2Billed: 4,
      });
      const l1 = await prisma.orderItem.findFirstOrThrow({
        where: { orderId: s.orderId!, productId: s.p1Id },
      });
      // the copier's telescoped parts of the 100.00 line: the DRAFT's 4 carry 40.01, the SENT invoice's 6 carry 60.00
      await prisma.invoiceItem.updateMany({
        where: { invoiceId: s.invoiceId, orderItemId: l1.id },
        data: { subtotal: 40.01 },
      });
      seq += 1;
      const sent = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.orderId,
          invoiceNumber: `INV-B1659S-${RUN}-${seq}`,
          status: "SENT",
          sentAt: new Date(),
          subtotal: 60,
          total: 60,
          createdAt: new Date(Date.now() - 60_000),
        },
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: sent.id,
          orderItemId: l1.id,
          productId: s.p1Id,
          description: "p1 first part",
          qty: 6,
          unitPrice: 10,
          subtotal: 60,
        },
      });
      // positive control: the order really does read LINE_MONEY_DIFF, and nothing high
      const { found } = await findOutOfStepOrders(prisma, s.tenantId, {
        orderId: s.orderId!,
        onlyHigh: false,
      });
      expect({ high: found[0]?.high, reasons: found[0]?.reasons }).toEqual({
        high: false,
        reasons: ["LINE_MONEY_DIFF"],
      });
      expect(await sendOk(s)).toBe("SENT");
    });

    it("F-T11 (the rule, F-3): Email again on an issued, out-of-step order-linked invoice still emails (no state changes)", async () => {
      const s = await seedInStep("t11", { unlinked: true, l2Invoiced: 4 });
      await prisma.invoice.update({
        where: { id: s.invoiceId },
        data: { status: "SENT", sentAt: new Date() },
      });
      await asTenant(s.tenantId, () => invoices.sendEmail(...emailArgs(s.invoiceId)));
      expect(sentCalls()).toBe(1);
      expect(await statusOf(s.invoiceId)).toBe("SENT");
    });

    it("W-2142 a draft cut below the handed-over qty and billed in full sends; a real short bill still refuses", async () => {
      // qty 23 of 160 handed over, billed 23: nothing could ever bill more than the line's qty.
      const cut = await seedInStep("w2142a", {
        orderStatus: "DELIVERED",
        l1Qty: 23,
        l1Delivered: 160,
        l1Invoiced: 23,
        l1Billed: 23,
        l2Invoiced: 4,
        l2Billed: 4,
      });
      await asTenant(cut.tenantId, () => invoices.send(cut.invoiceId, { allowPreDelivery: true }));
      expect(await statusOf(cut.invoiceId)).toBe("SENT");
      // Guard: handed over 10, qty 10, billed 7 of it is a real short bill.
      const short = await seedInStep("w2142b", {
        orderStatus: "DELIVERED",
        l1Invoiced: 7,
        l1Billed: 7,
        l2Invoiced: 4,
        l2Billed: 4,
      });
      const err: any = await asTenant(short.tenantId, () =>
        invoices.send(short.invoiceId, { allowPreDelivery: true }),
      ).catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(err.getResponse()).toMatchObject({ code: "ORDER_INVOICES_NEED_REVIEW" });
      expect(await statusOf(short.invoiceId)).toBe("DRAFT");
    });

    it("F-8 one ranking for every reason: with a DRAFT and an issued candidate the 409 names the DRAFT", async () => {
      // BROKEN_LINK: both invoices carry an unlinked order line; the DRAFT is named although the SENT one is newer.
      const broken = await seedInStep("r1", { unlinked: true, l2Invoiced: 4 });
      const newerSent = await addInvoice(broken, "r1", "SENT");
      const b = await bodyOf(await inStep409(broken, broken.invoiceId));
      expect({ id: b.invoiceId, reason: b.reason }).toEqual({
        id: broken.invoiceId,
        reason: "BROKEN_LINK",
      });
      expect(newerSent).not.toBe(b.invoiceId);
      // COUNTER_DRIFT and OVER_BILLED name no invoice of their own: every live invoice is a candidate, the DRAFT first.
      for (const [label, billed, reason] of [
        ["r2", 6, "COUNTER_DRIFT"],
        ["r3", 12, "OVER_BILLED"],
      ] as const) {
        const s = await seedInStep(label, { l1Invoiced: 10, l1Billed: billed, l2Invoiced: 4 });
        await addInvoice(s, label, "SENT", true);
        const body = await bodyOf(await inStep409(s, s.invoiceId));
        expect({ id: body.invoiceId, reason: body.reason }).toEqual({ id: s.invoiceId, reason });
      }
      // DELIVERED_UNBILLED: a DELIVERED order whose remainder was never billed.
      const unbilled = await seedInStep("r4", { orderStatus: "DELIVERED" });
      await addInvoice(unbilled, "r4", "SENT", true);
      const u = await bodyOf(await inStep409(unbilled, unbilled.invoiceId));
      expect({ id: u.invoiceId, reason: u.reason }).toEqual({
        id: unbilled.invoiceId,
        reason: "DELIVERED_UNBILLED",
      });
    });

    it("F-T10 deposit at order: a strict out-of-step order stays DRAFT through a real deposit create (no SENT written)", async () => {
      // A SENT invoice holds a line linked to a CANCELLED order line (BROKEN_LINK: high). The narrow rule never looked
      // at a link to a dead line, so after the create billed the remainder the flip issued the new mirror.
      const s = await seedInStep("t10", { orderless: true });
      const order = await prisma.order.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          fulfillPath: "ROUTE",
          status: "PENDING",
          subtotal: 100,
          total: 100,
        },
      });
      const live = await prisma.orderItem.create({
        data: {
          tenantId: s.tenantId,
          orderId: order.id,
          productId: s.p1Id,
          qty: 10,
          invoicedQty: 6,
          unitPrice: 10,
          subtotal: 100,
        },
      });
      const dead = await prisma.orderItem.create({
        data: {
          tenantId: s.tenantId,
          orderId: order.id,
          productId: s.p2Id,
          qty: 4,
          invoicedQty: 0,
          unitPrice: 10,
          subtotal: 40,
          status: "CANCELLED",
        },
      });
      const issued = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: order.id,
          invoiceNumber: `INV-B1659S-${RUN}-dep-${seq}`,
          status: "SENT",
          sentAt: new Date(),
          subtotal: 100,
          total: 100,
        },
      });
      await prisma.invoiceItem.createMany({
        data: [
          {
            tenantId: s.tenantId,
            invoiceId: issued.id,
            orderItemId: live.id,
            productId: s.p1Id,
            description: "live",
            qty: 6,
            unitPrice: 10,
            subtotal: 60,
          },
          {
            tenantId: s.tenantId,
            invoiceId: issued.id,
            orderItemId: dead.id, // a link to a line that is no longer one of the order's
            productId: s.p2Id,
            description: "dead",
            qty: 4,
            unitPrice: 10,
            subtotal: 40,
          },
        ],
      });
      await prisma.systemConfig.create({
        data: { tenantId: s.tenantId, key: "invoice.depositCollectAtOrder", value: "true" },
      });
      const created: any = await asTenant(s.tenantId, () =>
        invoices.createInvoiceFromOrderWithTenant(order.id, s.tenantId, { depositPercent: 50 }),
      );
      const rows = (Array.isArray(created) ? created : [created]).map((c: any) => c.id);
      expect(rows).toHaveLength(1);
      const row = await prisma.invoice.findUniqueOrThrow({ where: { id: rows[0] } });
      expect({ status: row.status, sentAt: row.sentAt }).toEqual({ status: "DRAFT", sentAt: null });
    });
  },
);
