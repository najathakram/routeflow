/**
 * W-2858: the form opened from one invoice is limited to it (`scopeInvoiceIds`), so money over its balance is kept as
 * credit and never paid to the customer's other open invoices. Real: PrismaService, InvoicesService,
 * PaymentAllocationService. Runs only under the DB lane, on throwaway `qa-2858-*` tenants.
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

describeDb("W-2858 paying more than one invoice owes, limited to that invoice", () => {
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

  /** One customer with an older open $50 invoice and a newer $69 one, both sent. */
  async function seed(label: string) {
    const slug = assertTestTenant(`qa-2858-${RUN}-${label}`, "w2858-scoped-excess.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `W-2858 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    await prisma.tenantConfig.create({ data: { tenantId } });
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const sent = (suffix: string, total: number, issued: string) =>
      prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceNumber: `INV-2858-${RUN}-${label}-${suffix}`,
          status: "SENT",
          issueDate: new Date(issued),
          dueDate: new Date(issued),
          subtotal: total,
          total,
        },
      });
    const older = await sent("old", 50, "2026-08-01T00:00:00.000Z");
    const newer = await sent("new", 69, "2026-09-01T00:00:00.000Z");
    return { tenantId, customerId: customer.id, older: older.id, newer: newer.id };
  }

  const as = <T>(tenantId: string, fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);

  // [may split by hand: the focused invoice is pinned; may not: the scope alone] as the form sends it
  it.each([
    ["pinned", true],
    ["scope-only", false],
  ])(
    "%s: $100 on the $69 invoice pays it, leaves the older one alone and keeps $31 as credit",
    async (label, pinned) => {
      const s = await seed(label);
      const preview: any = await as(s.tenantId, () =>
        new PaymentAllocationService(prisma as any).preview({
          customerId: s.customerId,
          totalAmount: 100,
          pinned: pinned ? [{ invoiceId: s.newer, amount: 69 }] : [],
          fillRest: true,
          scopeInvoiceIds: [s.newer],
        } as any),
      );
      expect(preview.excess).toBe(31);
      const allocations = preview.rows
        .filter((r: any) => r.amount > 0)
        .map((r: any) => ({
          invoiceId: r.invoiceId,
          amount: r.amount,
          seenBalance: r.balanceBefore,
        }));
      expect(allocations).toEqual([{ invoiceId: s.newer, amount: 69, seenBalance: 69 }]);

      await as(s.tenantId, () =>
        invoices.recordStandalonePayment(
          {
            customerId: s.customerId,
            totalAmount: 100,
            method: "CASH",
            status: "PAID",
            allocations,
            scopeInvoiceIds: [s.newer],
          } as any,
          {
            by: TEST_RECORDER,
            source: "STAFF_ALLOCATION",
            allocationCheck: "SEEN_MATCHES",
            handSplit: { principal: { sub: "u", role: "OPERATOR", tenantId: s.tenantId } as any },
          },
        ),
      );

      const paid = await prisma.invoice.findUniqueOrThrow({ where: { id: s.newer } });
      expect(paid.status).toBe("PAID");
      const other = await prisma.invoice.findUniqueOrThrow({ where: { id: s.older } });
      expect(other.status).toBe("SENT");
      expect(await prisma.invoicePayment.count({ where: { invoiceId: s.older } })).toBe(0);
      const rows = await prisma.invoicePayment.findMany({ where: { tenantId: s.tenantId } });
      expect(rows.map((r) => [r.invoiceId, Number(r.amount)])).toEqual([[s.newer, 69]]);
      const credit = await prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
      expect(credit.map((a) => [Number(a.amount), Number(a.balance)])).toEqual([[31, 31]]);
    },
    30_000,
  );
});
