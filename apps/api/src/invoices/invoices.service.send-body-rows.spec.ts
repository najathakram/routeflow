/**
 * W-1476: the send record (`invoice.emailed`) keeps the account rows the email body printed, copied from the send's ONE
 * account read. Same harness as invoices.service.send-cc.spec.ts (real service over a mocked Prisma, EmailService mocked
 * at the module boundary). It lives beside the service spec because that file sits at its size-ratchet headroom.
 */
jest.mock("../common/db-locks", () => require("../common/testing/pass-through-locks").locks());
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://files.example.test/invoice.pdf"),
  })),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import * as acct from "../customers/invoice-account-balance";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { PrismaService } from "../prisma/prisma.service";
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
import { NumberingService } from "../import/numbering.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";

const INVOICE_ID = "inv-w1476-1";

const invoiceFixture = () => ({
  id: INVOICE_ID,
  orderId: null as string | null,
  tenantId: "t-1",
  customerId: "cust-w1476-1",
  invoiceNumber: "INV-W1476-1",
  status: InvoiceStatus.DRAFT,
  deliveryBatchId: null as string | null,
  total: 100,
  issueDate: new Date("2026-09-01T00:00:00.000Z"),
  dueDate: new Date("2026-09-15T00:00:00.000Z"),
  paymentTermsLabel: "Net 15",
  depositPercent: null as number | null,
  depositDueDate: null as Date | null,
  customer: {
    id: "cust-w1476-1",
    businessName: "Acme Wholesale",
    contactName: "QA Buyer",
    email: "buyer@acme.test",
  },
  items: [] as unknown[],
  payments: [] as unknown[],
});

const FIGURES = {
  show: true as const,
  others: 60,
  thisInvoice: 100,
  openBalance: 160,
  asOf: "2026-12-18",
  asOfAt: "2026-12-18T15:00:00.000Z",
  zone: "America/Los_Angeles",
};

describe("InvoicesService.sendEmail - the send record keeps the body's account rows (W-1476)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let config: Record<string, string>;

  beforeEach(async () => {
    config = {};
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
        {
          provide: EmailService,
          useValue: {
            isEmailConfigured: jest.fn().mockResolvedValue(true),
            sendInvoice: jest.fn().mockResolvedValue({ delivered: true }),
          },
        },
        {
          provide: InvoicePdfService,
          useValue: {
            getOrGenerate: jest.fn().mockResolvedValue("https://files.example.test/invoice.pdf"),
          },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn(async (k: string) => config[k] ?? "false"),
            getAll: jest.fn(async () => config),
          },
        },
        { provide: RegulatedLedgerService, useValue: {} },
        { provide: AuthorizationGuardService, useValue: {} },
        {
          provide: CreditNotesService,
          useValue: {
            settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
            autoApplyOldestCreditsInTx: jest
              .fn()
              .mockResolvedValue({ applied: 0, invoiceStatus: InvoiceStatus.SENT }),
          },
        },
        {
          provide: MessagingService,
          useValue: { notifyEvent: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: StorageService, useValue: {} },
        {
          provide: EntitlementAuthority,
          inject: [EntitlementsService],
          useFactory: (e: { hasFlag?: (t: string, k: string) => Promise<boolean> }) => ({
            can: (t: string, k: string) => e.hasFlag?.(t, k) ?? Promise.resolve(false),
          }),
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue("INV-2026-0001") },
        },
      ],
    }).compile();

    service = module.get<InvoicesService>(InvoicesService);
    const fixture = invoiceFixture();
    prisma.invoice.findUnique.mockResolvedValue(fixture);
    prisma.invoice.update.mockResolvedValue(fixture);
    prisma.orderCreditNote.findMany.mockResolvedValue([]);
  });

  afterEach(() => jest.restoreAllMocks());

  /** One send with the account reader returning `account`; returns the invoice.emailed meta and the reader spy. */
  async function send(account: unknown) {
    const read = jest.spyOn(acct, "readInvoiceAccountBalance").mockResolvedValue(account as never);
    await service.sendEmail(INVOICE_ID, undefined, "final", null);
    const row = prisma.auditLog.create.mock.calls
      .map((c: any) => c[0].data)
      .find((d: any) => d.action === AUDIT_ACTIONS.INVOICE_EMAILED);
    return { meta: row?.meta, read };
  }

  it("a hideBalanceDue send records only the openBalanceOn row", async () => {
    config["invoice.hideBalanceDue"] = "true";
    const { meta } = await send(FIGURES);
    expect(meta.bodyAccountRows).toHaveLength(1);
    expect(meta.bodyAccountRows[0]).toMatchObject({ kind: "openBalanceOn", amount: 160 });
  });

  it("a full block records every printed row, from the same read", async () => {
    const { meta } = await send(FIGURES);
    expect(meta.bodyAccountRows.map((r: { kind: string }) => r.kind)).toEqual([
      "heading",
      "others",
      "thisInvoice",
      "openBalance",
    ]);
  });

  it("a send with no account block (switch off, walk-in, paid at counter) records []", async () => {
    const { meta } = await send({ show: false });
    expect(meta.bodyAccountRows).toEqual([]);
  });

  it("one account read per send", async () => {
    const { read } = await send(FIGURES);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
