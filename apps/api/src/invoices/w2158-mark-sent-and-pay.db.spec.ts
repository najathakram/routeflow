/**
 * W-2158 PR B1 - "Mark sent and pay" on a real database: a post-delivery DRAFT is marked sent through the existing
 * no-email send, the plan is read again, and the payment goes through the normal allocation (no advance, no second
 * money writer). Rows 11-13 of the decision. Real: PrismaService, InvoicesService, CreditNotesService,
 * PaymentAllocationService; the usual collaborators stubbed (see credit-auto-apply-sa436.db.spec.ts).
 *
 * Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-2158-<run>-<n>` slug approved by
 * `assertTestTenant`, deleted in FK order in afterAll.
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
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { randomUUID } from "crypto";
import { ConflictException } from "@nestjs/common";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { PaymentAllocationService } from "./payment-allocation.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { MessagingService } from "../messaging/messaging.service";
import { StorageService } from "../storage/storage.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-2158 mark sent and pay a post-delivery draft", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
  let creditNotes: CreditNotesService;
  const tenantIds: string[] = [];
  let seq = 0;

  const mockLedger = {
    reverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
    unreverseCreditNoteEntries: jest.fn().mockResolvedValue(undefined),
    settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
  };
  const mockCommissionEngine = {
    syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
    syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
    removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
  };

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();

    const mod = await Test.createTestingModule({
      providers: [
        InvoicesService,
        CreditNotesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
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
            emitCreditNoteCreated: jest.fn(),
            emitCreditNoteVoided: jest.fn(),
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
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
            set: jest.fn(),
          },
        },
        { provide: RegulatedLedgerService, useValue: mockLedger },
        {
          provide: AuthorizationGuardService,
          useValue: {
            assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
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
        { provide: CommissionEngineService, useValue: mockCommissionEngine },
      ],
    }).compile();
    invoices = mod.get(InvoicesService);
    creditNotes = mod.get(CreditNotesService);
  });

  afterAll(async () => {
    const swallow = () => undefined; // a failed cleanup must never mask a test's result
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.orderReviewFlag.deleteMany(where).catch(swallow);
      await prisma.creditNoteApplyBlock.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.orderCreditNote.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.paymentCounter.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.deliveryMutation.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** One tenant, one customer, a DELIVERED order of 2 x $40 and its unsent post-delivery DRAFT invoice of $80. */
  async function seed(label: string, autoApplyOnSend = false) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-2158-${RUN}-${seq}-${label}`,
      "w2158-mark-sent-and-pay.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `W-2158 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    await prisma.tenantConfig.create({
      data: { tenantId, creditAutoApplyOnSend: autoApplyOnSend },
    });
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: `p ${label}`, unit: "each", pricePerUnit: 40 },
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        fulfillPath: "ROUTE",
        status: "DELIVERED",
        subtotal: 80,
        total: 80,
      },
    });
    const li = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        qty: 2,
        invoicedQty: 2,
        unitPrice: 40,
        subtotal: 80,
      },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-2158-${RUN}-${seq}`,
        status: "DRAFT",
        subtotal: 80,
        total: 80,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        orderItemId: li.id,
        productId: product.id,
        description: `p ${label}`,
        qty: 2,
        unitPrice: 40,
        subtotal: 80,
      },
    });
    return {
      tenantId,
      customerId: customer.id,
      orderId: order.id,
      invoiceId: invoice.id as string,
      li,
    };
  }

  const as = <T>(tenantId: string, fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const plan = (s: { tenantId: string; customerId: string }, totalAmount: number): Promise<any> =>
    as(s.tenantId, () =>
      new PaymentAllocationService(prisma as any).preview({
        customerId: s.customerId,
        totalAmount,
      } as any),
    );
  /** Record at customer level exactly as the screen does: the plan's rows as allocations, seen balances kept. */
  const recordPlan = (s: { tenantId: string; customerId: string }, totalAmount: number, p: any) =>
    as(s.tenantId, () =>
      invoices.recordStandalonePayment(
        {
          customerId: s.customerId,
          totalAmount,
          method: "CASH",
          allocations: p.rows
            .filter((r: any) => r.amount > 0)
            .map((r: any) => ({
              invoiceId: r.invoiceId,
              amount: r.amount,
              seenBalance: r.balanceBefore,
            })),
        } as any,
        { by: TEST_RECORDER, source: "STAFF_ALLOCATION", allocationCheck: "SEEN_MATCHES" },
      ),
    );
  it("W-3459: the plan names the version its balance was read from; a change since refuses the send, the new plan's goes through", async () => {
    const s = await seed("r3459");
    const [shown] = (await plan(s, 80)).unsent;
    const draft = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    expect(shown.updatedAt).toBe(draft.updatedAt.toISOString());

    await prisma.invoice.update({ where: { id: s.invoiceId }, data: { total: 60, subtotal: 60 } });
    const send = (expectedUpdatedAt: string) =>
      as(s.tenantId, () => invoices.send(s.invoiceId, { expectedUpdatedAt }));
    await expect(send(shown.updatedAt)).rejects.toMatchObject({
      response: { code: "INVOICE_STALE" },
    });
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } })).status).toBe(
      "DRAFT",
    );
    const [now] = (await plan(s, 80)).unsent;
    expect(now.balance).toBe(60);
    expect(now.updatedAt).not.toBe(shown.updatedAt);
  }, 30_000);

  const advances = (tenantId: string) => prisma.advancePayment.findMany({ where: { tenantId } });

  it("11: mark sent (no email), refetch, record $80 at customer level: invoice PAID, no advance", async () => {
    const s = await seed("r11");
    const before = await plan(s, 80);
    expect(before.unsent).toEqual([
      expect.objectContaining({ invoiceId: s.invoiceId, balance: 80 }),
    ]);
    expect(before.rows).toHaveLength(0);

    await as(s.tenantId, () => invoices.send(s.invoiceId));
    const after = await plan(s, 80);
    expect(after.unsent).toEqual([]);
    expect(after.rows).toEqual([expect.objectContaining({ invoiceId: s.invoiceId, amount: 80 })]);

    await recordPlan(s, 80, after);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    expect(inv.status).toBe("PAID");
    expect(await advances(s.tenantId)).toHaveLength(0);
    // no email went out: the send is the no-email door
    expect(
      await prisma.invoicePayment.count({ where: { invoiceId: s.invoiceId, status: "PAID" } }),
    ).toBe(1);
  }, 30_000);

  it("12: credit auto-apply ON with a $30 credit: mark sent applies 30, the plan places 50, $80 leaves a $30 advance, nothing applied twice", async () => {
    const s = await seed("r12", true);
    const cn = await as(s.tenantId, () =>
      creditNotes.create({ customerId: s.customerId, amount: 30 } as any),
    );
    await as(s.tenantId, () => invoices.send(s.invoiceId));
    const after = await plan(s, 80);
    expect(after.rows).toEqual([
      expect.objectContaining({ invoiceId: s.invoiceId, balanceBefore: 50, amount: 50 }),
    ]);
    expect(after.excess).toBe(30);

    await recordPlan(s, 80, after);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    expect(inv.status).toBe("PAID");
    const note = await prisma.creditNote.findUniqueOrThrow({ where: { id: cn.id } });
    expect(Number(note.amountUsed)).toBe(30);
    const adv = await advances(s.tenantId);
    expect(adv.map((a) => Number(a.amount))).toEqual([30]);
    const applied = await prisma.invoicePayment.count({
      where: { invoiceId: s.invoiceId, method: "CREDIT_NOTE", status: { not: "VOID" } },
    });
    expect(applied).toBe(1);
  }, 30_000);

  it("13: mark sent refused (order price review pending): no SENT, no payment, coded error, the row stays listed", async () => {
    const s = await seed("r13");
    await prisma.orderReviewFlag.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        orderItemId: s.li.id,
        kind: "PRICE_CHANGED_OFFLINE",
        detail: { quotedUnitPrice: 35, currentUnitPrice: 40 },
      },
    });
    const err: any = await as(s.tenantId, () => invoices.send(s.invoiceId)).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: "ORDER_REVIEW_REQUIRED" });
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    expect(inv.status).toBe("DRAFT");
    expect(await prisma.invoicePayment.count({ where: { invoiceId: s.invoiceId } })).toBe(0);
    expect((await plan(s, 80)).unsent).toHaveLength(1);
  }, 30_000);
});
