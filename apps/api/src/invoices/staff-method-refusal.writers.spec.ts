/**
 * The standalone payment save (`recordStandalonePayment`, POST /invoices/payments) and the advance record
 * (`createAdvancePayment`, POST /customers/:id/advance-payments) refuse CREDIT_NOTE and ADVANCE the way the invoice
 * record does (`recordPayment`): those methods are written only by the dedicated apply actions, which debit the source
 * balance. Same 400, same message, and nothing is written.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => unknown) => ({
    acquired: true,
    value: await fn(),
  })),
}));

import { Test } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { BadRequestException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InvoiceStatus } from "@prisma/client";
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
import { CustomersService } from "../customers/customers.service";
import { MeterService } from "../billing/meter.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";

/** The invoice record's message (invoices.service.ts `recordPayment`), the one every staff writer gives. */
const RECORD_REFUSAL =
  "Use the dedicated 'Apply Credit Note' or 'Apply Advance Payment' actions for these methods so the source balance is properly debited.";

const SOURCE_METHODS = ["CREDIT_NOTE", "ADVANCE"] as const;

async function refusal(run: () => Promise<unknown>) {
  const caught: any = await run().then(
    (value) => ({ accepted: value }),
    (e: unknown) => e,
  );
  return caught instanceof BadRequestException
    ? { status: 400, message: caught.message }
    : { accepted: true };
}

describe("standalone payment save: CREDIT_NOTE and ADVANCE are refused like the invoice record", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
        { provide: EmailService, useValue: { sendInvoice: jest.fn() } },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: { get: jest.fn(), getAll: jest.fn().mockResolvedValue({}), set: jest.fn() },
        },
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
        {
          provide: CreditNotesService,
          useValue: { autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0 }) },
        },
        { provide: MessagingService, useValue: { notify: jest.fn(), notifyEvent: jest.fn() } },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(false) } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
      ],
    }).compile();
    service = module.get(InvoicesService);

    prisma.paymentCounter.upsert.mockResolvedValue({ id: "test-tenant", next: 3 });
    prisma.invoice.findFirst.mockResolvedValue({
      id: "inv-1",
      status: InvoiceStatus.SENT,
      total: 100,
      dueDate: null,
      payments: [],
      items: [],
    });
    prisma.invoicePayment.findMany.mockResolvedValue([]);
    prisma.invoicePayment.create.mockImplementation(async ({ data }: any) => ({
      id: "pay-1",
      ...data,
    }));
  });

  const save = (method: string) =>
    service.recordStandalonePayment(
      {
        customerId: "cust-1",
        totalAmount: 150,
        method,
        allocations: [{ invoiceId: "inv-1", amount: 100 }],
      } as any,
      { by: TEST_RECORDER, source: "STAFF_ALLOCATION", allocationCheck: "SEEN_MATCHES" },
    );

  it.each(SOURCE_METHODS)(
    "%s: 400 with the invoice record's message, and no row written",
    async (m) => {
      expect(await refusal(() => save(m))).toEqual({ status: 400, message: RECORD_REFUSAL });
      expect(prisma.invoicePayment.create).not.toHaveBeenCalled();
      expect(prisma.advancePayment.create).not.toHaveBeenCalled();
    },
  );

  it("guard: CASH still saves (one row and the $50 excess advance)", async () => {
    await save("CASH");
    expect(prisma.invoicePayment.create).toHaveBeenCalledTimes(1);
    expect(prisma.advancePayment.create).toHaveBeenCalledTimes(1);
  });
});

describe("advance record: CREDIT_NOTE and ADVANCE are refused like the invoice record", () => {
  let service: CustomersService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module = await Test.createTestingModule({
      providers: [
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn(), syncInvoiceCommission: jest.fn() },
        },
        CustomersService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(null) } },
        {
          provide: StorageService,
          useValue: { upload: jest.fn(), delete: jest.fn(), presignedUrl: jest.fn() },
        },
        { provide: MeterService, useValue: { read: jest.fn() } },
        { provide: PlanCatalogService, useValue: { getPublishedVersion: jest.fn() } },
        { provide: EntitlementAuthority, useValue: { can: jest.fn() } },
        {
          provide: RegulatedLedgerService,
          useValue: {
            reverseInvoiceEntries: jest.fn(),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        { provide: EmailService, useValue: { send: jest.fn() } },
      ],
    }).compile();
    service = module.get(CustomersService);
    prisma.customer.findUnique.mockResolvedValue({ id: "cust-1", businessName: "Acme Corp" });
    prisma.customer.findFirst.mockResolvedValue({ id: "cust-1", businessName: "Acme Corp" });
  });

  const record = (method: string) =>
    service.createAdvancePayment("cust-1", { amount: 50, method } as any, TEST_RECORDER);

  it.each(SOURCE_METHODS)(
    "%s: 400 with the invoice record's message, and no advance written",
    async (m) => {
      expect(await refusal(() => record(m))).toEqual({ status: 400, message: RECORD_REFUSAL });
      expect(prisma.advancePayment.create).not.toHaveBeenCalled();
    },
  );

  it("guard: CASH still records the advance", async () => {
    await record("CASH");
    expect(prisma.advancePayment.create).toHaveBeenCalledTimes(1);
  });
});
