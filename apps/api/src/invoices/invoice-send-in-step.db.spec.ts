/**
 * B1659 A-15 (panel decision 2026-12-04, F3 / Finding 2): Send of an order-linked DRAFT refuses (409
 * ORDER_INVOICES_NEED_REVIEW, still DRAFT) while the order has an unbilled remainder beside an unlinked order line on its
 * invoices: the settle's own rule (`invoicesNeedReview`, onlyWhenRemainder). Guards: a linked partial DRAFT sends; an
 * order-less invoice sends.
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
          {
            provide: EmailService,
            useValue: {
              sendInvoice: jest.fn(),
              isEmailConfigured: jest.fn().mockResolvedValue(true),
            },
          },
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
    async function seedInStep(label: string, opts: { unlinked?: boolean; orderless?: boolean }) {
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
        data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
      });
      const p1 = await prisma.product.create({
        data: { tenantId, name: `p1 ${label}`, unit: "each", pricePerUnit: 10 },
      });
      const p2 = await prisma.product.create({
        data: { tenantId, name: `p2 ${label}`, unit: "each", pricePerUnit: 10 },
      });
      let orderId: string | null = null;
      let l1: string | null = null;
      if (!opts.orderless) {
        const order = await prisma.order.create({
          data: {
            tenantId,
            customerId: customer.id,
            fulfillPath: "ROUTE",
            status: "DELIVERED",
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
              qty: 10,
              deliveredQty: 10,
              invoicedQty: 6,
              unitPrice: 10,
              subtotal: 100,
            },
          })
        ).id;
        await prisma.orderItem.create({
          data: {
            tenantId,
            orderId,
            productId: p2.id,
            qty: 4,
            deliveredQty: 4,
            invoicedQty: 0,
            unitPrice: 10,
            subtotal: 40,
          },
        });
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
          qty: 6,
          unitPrice: 10,
          subtotal: 60,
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
      return { tenantId, invoiceId: inv.id, orderId };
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
  },
);
