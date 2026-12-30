/**
 * C-2 / B-5a, Lens fix 1: a plain invoice's issue is judged against the credit limit BEFORE anything goes to the
 * customer. `deliverEmail()` emails first and marks SENT after, so the gate runs with its fast guards: an ENFORCED denial
 * is a 409 with no email, no PDF and no SENT write. Real gate and guard; the exposure derivation is mocked at its module
 * boundary. Bootstrap copied from invoices.service.send-failure.spec.ts (the size ratchet keeps that file closed).
 */
jest.mock("../common/db-locks", () => require("../common/testing/pass-through-locks").locks());
jest.mock("./credit-exposure", () => ({
  ...jest.requireActual("./credit-exposure"),
  loadCreditExposure: jest.fn().mockResolvedValue({
    counted: 900,
    openAdvances: 0,
    excludedOrderPaid: 0,
    excludedOrderUnsettledOutstanding: 0,
  }),
}));
// Prevent Jest from traversing ESM-only dependencies
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));

jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { BadRequestException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
import { NumberingService } from "../import/numbering.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { EmailService } from "../email/email.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { StorageService } from "../storage/storage.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../authorizations/authorization-guard.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { MessagingService } from "../messaging/messaging.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { PolicyService } from "../policy/policy.service";

describe("InvoicesService — C-2 credit gate on send (Lens fix 1)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  const mockGateway = {
    emitInvoiceUpdated: jest.fn(),
    emitOrderCreated: jest.fn(),
    emitOrderStatusChanged: jest.fn(),
    emitLowStock: jest.fn(),
    emitStopCompleted: jest.fn(),
    emitUrgentOrder: jest.fn(),
  };
  const mockEmailService = {
    sendInvoice: jest.fn().mockResolvedValue({ delivered: true, transport: "resend" }),
    isEmailConfigured: jest.fn().mockResolvedValue(true),
  };
  const mockSystemConfig = {
    get: jest.fn().mockResolvedValue(null),
    getAll: jest.fn().mockResolvedValue({}),
    set: jest.fn().mockResolvedValue(undefined),
  };
  const mockMessaging = {
    notify: jest.fn().mockResolvedValue([]),
    notifyEvent: jest.fn().mockResolvedValue(undefined),
  };
  const mockCreditNotes = {
    autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, invoiceStatus: null }),
    settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
    releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
  };
  const mockStorage = {
    upload: jest.fn().mockResolvedValue("stored"),
    presignedUrl: jest.fn().mockResolvedValue("https://signed/url"),
    delete: jest.fn().mockResolvedValue(undefined),
  };
  const mockEntitlements = { hasFlag: jest.fn().mockResolvedValue(false) };
  const mockCommissionEngine = {
    syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
    syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
    removeInvoiceCommission: jest.fn().mockResolvedValue(undefined),
  };
  const mockPolicies = { resolve: jest.fn().mockResolvedValue(null) };
  const mockNumbering = { reserveNext: jest.fn().mockResolvedValue("INV-2026-0001") };

  beforeEach(async () => {
    prisma = createMockPrisma();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: mockGateway },
        { provide: EmailService, useValue: mockEmailService },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        { provide: SystemConfigService, useValue: mockSystemConfig },
        {
          provide: RegulatedLedgerService,
          useValue: {
            writeSaleEntries: jest.fn(),
            reverseInvoiceEntries: jest.fn(),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        {
          provide: AuthorizationGuardService,
          useValue: {
            assertAuthorizedOrThrow: jest.fn().mockResolvedValue(undefined),
            checkAuthorized: jest.fn().mockResolvedValue({ blocked: [] }),
          },
        },
        { provide: CreditNotesService, useValue: mockCreditNotes },
        { provide: MessagingService, useValue: mockMessaging },
        { provide: StorageService, useValue: mockStorage },
        {
          provide: EntitlementAuthority,
          inject: [EntitlementsService],
          useFactory: (e: { hasFlag?: (t: string, k: string) => Promise<boolean> }) => ({
            can: (t: string, k: string) => e.hasFlag?.(t, k) ?? Promise.resolve(false),
          }),
        },
        { provide: EntitlementsService, useValue: mockEntitlements },
        { provide: CommissionEngineService, useValue: mockCommissionEngine },
        { provide: NumberingService, useValue: mockNumbering },
        { provide: PolicyService, useValue: mockPolicies },
      ],
    }).compile();

    service = module.get<InvoicesService>(InvoicesService);
  });

  const DRAFT = {
    id: "inv-1",
    status: "DRAFT",
    orderId: null,
    deliveryBatchId: null,
    invoiceNumber: "INV-1",
    customerId: "cust-1",
    total: 500,
    customer: { businessName: "Acme Test", email: "ap@acme.test" },
    items: [],
    payments: [],
  };
  const STAFF = { sub: "u-1", role: "OPERATOR", tenantId: "test-tenant" } as any;

  function overLimit(mode = "block") {
    mockPolicies.resolve.mockResolvedValue(mode); // W-1963: credit.limitMode (the old SystemConfig switch is retired)
    prisma.customer.findFirst.mockResolvedValue({ creditLimit: 1000 });
    prisma.invoice.findUnique.mockResolvedValue(DRAFT);
    prisma.invoice.findFirst.mockResolvedValue(DRAFT);
  }

  it("sendEmail, ENFORCED and over the limit: 409 before the email, the PDF or any SENT write", async () => {
    overLimit();
    await expect(
      service.sendEmail("inv-1", undefined, undefined, "u-1", { principal: STAFF }),
    ).rejects.toMatchObject({
      response: { code: "CREDIT_LIMIT_EXCEEDED", limit: 1000, exposure: 1400 },
    });
    expect(mockEmailService.isEmailConfigured).not.toHaveBeenCalled();
    expect(mockEmailService.sendInvoice).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  });

  it("send, ENFORCED and over the limit: 409 and no SENT write", async () => {
    overLimit();
    await expect(service.send("inv-1", { principal: STAFF })).rejects.toMatchObject({
      response: { code: "CREDIT_LIMIT_EXCEEDED", limit: 1000, exposure: 1400 },
    });
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
  });

  it("create({ send: true }) keeps the draft and names it on the 409, with the staff figures", async () => {
    overLimit();
    jest
      .spyOn(service as any, "resolveTenantInvoiceDefaults")
      .mockResolvedValue({ notes: null, terms: null });
    prisma.customer.findUnique.mockResolvedValue({ id: "cust-1", businessName: "Acme Test" });
    prisma.product.findMany.mockResolvedValue([]);
    prisma.invoice.create.mockResolvedValue({
      ...DRAFT,
      id: "inv-kept",
      taxAmount: 0,
      customer: { id: "cust-1" },
    });
    prisma.invoice.findFirst.mockResolvedValue({ ...DRAFT, id: "inv-kept" });
    await expect(
      service.create(
        {
          customerId: "cust-1",
          send: true,
          items: [{ description: "Widget", qty: 1, unitPrice: 500 }],
        } as any,
        { ...STAFF, role: "TENANT_ADMIN" }, // an admin: the price-edit check lets the typed price through
      ),
    ).rejects.toMatchObject({
      response: { code: "CREDIT_LIMIT_EXCEEDED", invoiceId: "inv-kept", limit: 1000 },
    });
  });
});
