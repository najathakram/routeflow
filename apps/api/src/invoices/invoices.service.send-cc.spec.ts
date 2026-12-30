/**
 * IF-8b (PR 27): the business CC list on the invoice email in InvoicesService.sendEmail. Same harness as
 * invoices.service.staff-copy.spec.ts: real service over a mocked Prisma, EmailService mocked at the module boundary.
 * Fixtures use acme addresses.
 */
const COMPLETION_ATTACHMENTS = [
  { filename: "INV-2.pdf", content: Buffer.from("two"), contentType: "application/pdf" },
];
jest.mock("../common/db-locks", () => require("../common/testing/pass-through-locks").locks());
jest.mock("./invoice-completion-email", () => ({
  completionEmailParts: jest.fn().mockResolvedValue({
    completion: { orderNumber: "ORD-1" },
    extraAttachments: [
      { filename: "INV-2.pdf", content: Buffer.from("two"), contentType: "application/pdf" },
    ],
    alsoInvoiceIds: ["inv-w1443-2"],
  }),
}));
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://files.example.test/invoice.pdf"),
  })),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";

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

const PRESSED = { copyActorId: "u-ops", staffCc: {} }; // what the send-email route passes (R-239 M1, IF-8b)
const INVOICE_ID = "inv-w1443-1";
const ORDER_ID = "ord-w1443-1";
const CUSTOMER_ID = "cust-w1443-1";

function buildInvoiceFixture() {
  return {
    id: INVOICE_ID,
    orderId: ORDER_ID,
    tenantId: "t-1",
    customerId: CUSTOMER_ID,
    invoiceNumber: "INV-F07-SETTLE-1",
    status: InvoiceStatus.DRAFT, // SA-857: only the DRAFT -> SENT issue settles and sweeps credits
    deliveryBatchId: null as string | null,
    total: 100,
    issueDate: new Date("2026-09-01T00:00:00.000Z"),
    dueDate: new Date("2026-09-15T00:00:00.000Z"),
    paymentTermsLabel: "Net 15",
    depositPercent: null as number | null,
    depositDueDate: null as Date | null,
    customer: {
      id: CUSTOMER_ID,
      businessName: "Acme Wholesale",
      contactName: "QA Buyer",
      email: "buyer@acme.test",
    },
    items: [] as unknown[],
    payments: [] as unknown[],
  };
}

describe("InvoicesService.sendEmail - CC list (IF-8b)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let sendInvoice: jest.Mock;
  let config: Record<string, string>; // SystemConfig as the business saved it; any other key reads "false"

  beforeEach(async () => {
    config = {};
    prisma = createMockPrisma();
    // the transport reports the CC addresses it took (IF-8b, R-1766 MF1); by default every one asked for
    sendInvoice = jest.fn(async (p: { cc?: string[] }) => ({
      delivered: true,
      ...(p.cc?.length ? { ccDelivered: p.cc } : {}),
    }));
    const creditNotes = {
      settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
      autoApplyOldestCreditsInTx: jest
        .fn()
        .mockResolvedValue({ applied: 0, invoiceStatus: InvoiceStatus.SENT }),
    };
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
            sendInvoice,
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
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: RegulatedLedgerService, useValue: {} },
        { provide: AuthorizationGuardService, useValue: {} },
        { provide: CreditNotesService, useValue: creditNotes },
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
    const fixture = buildInvoiceFixture();
    prisma.invoice.findUnique.mockResolvedValue(fixture);
    prisma.invoice.update.mockResolvedValue(fixture);
    prisma.orderCreditNote.findMany.mockResolvedValue([]);
    // an opted-in, active operator who pressed Send
    prisma.user.findFirst.mockResolvedValue({ email: "ops@acme.test" });
    prisma.userPreference.findUnique.mockResolvedValue({ value: "true" });
  });

  const LIST = JSON.stringify(["owner@shop.test", "books@shop.test"]);
  const customerCall = () => sendInvoice.mock.calls.find((c) => !c[0].staffCopy)![0];

  it("a staff send puts the whole list on CC of the customer's email and says so in the answer", async () => {
    config["invoice.ccRecipients"] = LIST;
    const res = await service.sendEmail(INVOICE_ID, undefined, "final", "u-ops", PRESSED);
    expect(customerCall().to).toBe("buyer@acme.test");
    expect(customerCall().cc).toEqual(["owner@shop.test", "books@shop.test"]);
    expect(res).toMatchObject({ success: true, sentTo: "buyer@acme.test" });
    expect((res as any).ccTo).toEqual(["owner@shop.test", "books@shop.test"]);
  });

  it("R-1766 MF1: an address the transport refused is not named as copied", async () => {
    config["invoice.ccRecipients"] = LIST;
    sendInvoice.mockResolvedValueOnce({ delivered: true, ccDelivered: ["owner@shop.test"] });
    const res = await service.sendEmail(INVOICE_ID, undefined, "final", "u-ops", PRESSED);
    expect(customerCall().cc).toEqual(["owner@shop.test", "books@shop.test"]);
    expect((res as any).ccTo).toEqual(["owner@shop.test"]);
  });

  it("R-1766 MF1: a send that went out without any cc (a retry without cc) carries no ccTo", async () => {
    config["invoice.ccRecipients"] = LIST;
    sendInvoice.mockResolvedValueOnce({ delivered: true, ccDelivered: [] });
    const res = await service.sendEmail(INVOICE_ID, undefined, "final", "u-ops", PRESSED);
    expect(res).not.toHaveProperty("ccTo");
  });

  it("R-1766: staff typed another To: the customer on file is dropped from CC as well", async () => {
    config["invoice.ccRecipients"] = JSON.stringify(["buyer@acme.test", "books@shop.test"]);
    await service.sendEmail(INVOICE_ID, "other@elsewhere.test", "final", "u-ops", PRESSED);
    expect(customerCall().to).toBe("other@elsewhere.test");
    expect(customerCall().cc).toEqual(["books@shop.test"]);
  });

  it("no list saved: today's email, no cc key at all", async () => {
    const res = await service.sendEmail(INVOICE_ID, undefined, "final", "u-ops", PRESSED);
    expect(customerCall()).not.toHaveProperty("cc");
    expect(res).not.toHaveProperty("ccTo");
  });

  it("a list address equal to the customer's own address is dropped from CC", async () => {
    config["invoice.ccRecipients"] = JSON.stringify(["Buyer@Acme.test", "books@shop.test"]);
    await service.sendEmail(INVOICE_ID, undefined, "final", "u-ops", PRESSED);
    expect(customerCall().cc).toEqual(["books@shop.test"]);
  });

  it("staff remove one address for this send: that send carries the other, the saved list is not written", async () => {
    config["invoice.ccRecipients"] = LIST;
    await service.sendEmail(INVOICE_ID, undefined, "final", "u-ops", {
      ...PRESSED,
      staffCc: { remove: ["books@shop.test"] },
    });
    expect(customerCall().cc).toEqual(["owner@shop.test"]);
    expect(config["invoice.ccRecipients"]).toBe(LIST);
  });

  it("an automatic send (no staff dialog) with ccAutomaticSends off: no cc", async () => {
    config["invoice.ccRecipients"] = LIST;
    await service.sendEmail(INVOICE_ID, undefined, "final", null);
    expect(customerCall()).not.toHaveProperty("cc");
  });

  it("an automatic send with ccAutomaticSends on: the list", async () => {
    config["invoice.ccRecipients"] = LIST;
    config["invoice.ccAutomaticSends"] = "true";
    await service.sendEmail(INVOICE_ID, undefined, "final", null);
    expect(customerCall().cc).toEqual(["owner@shop.test", "books@shop.test"]);
  });

  it("the completion email follows the automatic rule: off = no cc, on = the list", async () => {
    config["invoice.ccRecipients"] = LIST;
    await service.sendCompletionEmail(ORDER_ID, [INVOICE_ID, "inv-w1443-2"], "u-ops");
    expect(customerCall()).not.toHaveProperty("cc");
    sendInvoice.mockClear();
    config["invoice.ccAutomaticSends"] = "true";
    await service.sendCompletionEmail(ORDER_ID, [INVOICE_ID, "inv-w1443-2"], "u-ops");
    expect(customerCall().cc).toEqual(["owner@shop.test", "books@shop.test"]);
  });

  it("the sender's private copy stays its own separate email: to the sender, never on the CC list, carrying no cc", async () => {
    config["invoice.ccRecipients"] = LIST;
    const res = await service.sendEmail(INVOICE_ID, undefined, "final", "u-ops", PRESSED);
    expect(sendInvoice).toHaveBeenCalledTimes(2);
    expect(customerCall().cc).not.toContain("ops@acme.test");
    const copy = sendInvoice.mock.calls.find((c) => c[0].staffCopy)![0];
    expect(copy.to).toBe("ops@acme.test");
    expect(copy.cc).toBeUndefined();
    expect(res).toMatchObject({ copiedTo: "ops@acme.test" });
  });

  it("a failed read of the list never stops the customer's email", async () => {
    const cfg = (service as any).systemConfig;
    cfg.get.mockImplementation(async (k: string) => {
      if (k === "invoice.ccRecipients") throw new Error("db down");
      return "false";
    });
    const res = await service.sendEmail(INVOICE_ID, undefined, "final", "u-ops", PRESSED);
    expect(res).toMatchObject({ success: true });
    expect(customerCall()).not.toHaveProperty("cc");
  });
});
