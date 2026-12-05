// Prevent Jest from traversing ESM-only dependencies (mirrors invoices.service.spec.ts).
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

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
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { InvoiceStatus } from "@prisma/client";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";

/**
 * B1600 (plan-w1475 Lens ruling 2026-12-02, same class as B1594): `reconcileOrderDraftInvoiceLocked` deleted and
 * re-created every non-NSF line of an issued deposit mirror on every order edit, so an unchanged line's credit-note
 * and return citations pointed at a deleted id. It now uses the sibling path's `rebuildKeptItems`.
 * Each case runs the reconcile twice: pass 1 builds the lines the invoice stores, pass 2 is the edit under test.
 */
describe("B1600 — the order reconcile keeps unchanged lines and hands a changed line's citations over", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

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
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements,
        {
          provide: CommissionEngineService,
          useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: NumberingService, useValue: { reserveNext: jest.fn() } },
      ],
    }).compile();
    service = module.get(InvoicesService);
  });

  const line = (id: string, qty: number) => ({
    id,
    productId: `p-${id}`,
    qty,
    deliveredQty: 0,
    unitPrice: 10,
    originalPrice: null,
    priceType: "STANDARD",
    product: { name: `P ${id}` },
    status: "PENDING",
  });

  /** One reconcile pass of order A 10 x $10 and B `bQty` x $10 against `stored` invoice lines. */
  async function pass(kind: "deposit" | "draft", bQty: number, stored: any[]) {
    prisma.invoice.update.mockClear();
    prisma.invoiceItem.deleteMany.mockClear();
    prisma.creditNoteItem.updateMany.mockClear();
    prisma.returnItem.updateMany.mockClear();
    const inv = {
      id: "inv-1",
      status: kind === "deposit" ? InvoiceStatus.SENT : InvoiceStatus.DRAFT,
      deliveryBatchId: null,
      discount: 0,
      shippingFee: 0,
      depositPercent: kind === "deposit" ? 50 : null,
      dueDate: new Date("2026-10-01"),
      items: [],
      payments: kind === "deposit" ? [{ amount: 20, status: "PAID" }] : [],
    };
    prisma.invoice.findFirst.mockResolvedValue(kind === "draft" ? inv : null);
    prisma.order.findFirst.mockResolvedValue({ status: "PENDING" });
    prisma.invoice.findMany.mockResolvedValue([inv]);
    const subtotal = 100 + bQty * 10;
    prisma.order.findUnique.mockResolvedValue({
      id: "o-1",
      customerId: "c1",
      subtotal,
      tax: 0,
      lineItems: [line("li-a", 10), line("li-b", bQty)],
    });
    prisma.customer.findFirst.mockResolvedValue({ isTaxExempt: false });
    prisma.invoiceItem.findMany.mockResolvedValue(stored);
    prisma.invoiceItem.deleteMany.mockResolvedValue({});
    prisma.invoiceItem.update.mockResolvedValue({});
    prisma.creditNoteItem.updateMany.mockResolvedValue({ count: 0 });
    prisma.returnItem.updateMany.mockResolvedValue({ count: 0 });
    prisma.invoice.update.mockImplementation((args: any) =>
      Promise.resolve({ id: "inv-1", ...args.data, items: args.data.items?.create ?? [] }),
    );
    prisma.orderItem.findMany.mockResolvedValue([{ id: "li-a" }, { id: "li-b" }]);
    prisma.orderItem.update.mockResolvedValue({});
    prisma.invoice.aggregate.mockResolvedValue({ _sum: { shippingFee: 0 } });
    await service.reconcileOrderDraftInvoice("o-1", { basis: "order" });
    return prisma.invoice.update.mock.calls[0][0].data;
  }

  /** Pass 1's created lines as the invoice stores them: row ids row-a / row-b. */
  async function storedLines(kind: "deposit" | "draft") {
    const first = await pass(kind, 10, []);
    return first.items.create.map((c: any) => ({
      ...c,
      id: c.orderItemId === "li-a" ? "row-a" : "row-b",
      invoiceId: "inv-1",
      systemKind: null,
      product: { name: `P ${c.orderItemId}` },
    }));
  }

  it("REG-B1600: an order edit that changes line B keeps the deposit mirror's line A as the same row", async () => {
    const stored = await storedLines("deposit");
    const data = await pass("deposit", 8, stored);
    // wrong value before B1600: deleteMany notIn [] (row-a deleted) and both lines re-created
    expect(prisma.invoiceItem.deleteMany).toHaveBeenCalledWith({
      where: { invoiceId: "inv-1", id: { notIn: ["row-a"] } },
    });
    expect(data.items.create.map((c: any) => c.orderItemId)).toEqual(["li-b"]);
  });

  it("REG-B1600: a changed line on a deposit mirror hands its credit-note item and return item to its one successor", async () => {
    const stored = await storedLines("deposit");
    const data = await pass("deposit", 8, stored);
    const heir = data.items.create.find((c: any) => c.orderItemId === "li-b");
    expect(typeof heir.id).toBe("string"); // pre-set so the pointers can follow it
    expect(prisma.creditNoteItem.updateMany).toHaveBeenCalledWith({
      where: { invoiceItemId: "row-b" },
      data: { invoiceItemId: heir.id },
    });
    expect(prisma.returnItem.updateMany).toHaveBeenCalledWith({
      where: { sourceInvoiceItemId: "row-b" },
      data: { sourceInvoiceItemId: heir.id },
    });
    expect(prisma.creditNoteItem.updateMany).toHaveBeenCalledTimes(1); // row-a is kept, nothing to move
  });

  it("REG-B1600 guard: a plain pending-mirror DRAFT rebuild keeps status DRAFT and bills the same totals", async () => {
    const stored = await storedLines("draft");
    const data = await pass("draft", 8, stored);
    expect(data.status).toBe(InvoiceStatus.DRAFT);
    expect(data.subtotal).toBeCloseTo(180, 2); // A 100 + B 80
    expect(data.total).toBeCloseTo(180, 2);
  });
});
