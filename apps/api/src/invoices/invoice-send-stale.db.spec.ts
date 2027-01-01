/**
 * W-3455: an email send names the invoice version the sender was shown; a newer row is 409 INVOICE_STALE and nothing goes
 * out. REAL Postgres, the REAL InvoicesService; the transport and the PDF are spies.
 * Collected only by jest.db.config.js (`npm run local:test:db`); every tenant is a throwaway qa- slug.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { markOverdueForTenant } from "./overdue-sweep.service";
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
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { ProductLabelsService } from "../product-labels/product-labels.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const ACTOR = "11111111-1111-4111-8111-111111111111";
const STALE = { status: 409, response: { code: API_ERROR_CODES.INVOICE_STALE } };

describeDb("W-3455 a send of a changed invoice stops, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;

  const email = { sendInvoice: jest.fn(), isEmailConfigured: jest.fn().mockResolvedValue(true) };
  const pdf = { getOrGenerate: jest.fn() };

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const mod = await Test.createTestingModule({
      providers: [
        InvoicesService,
        CreditNotesService,
        ProductLabelsService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: RouteFlowGateway,
          useValue: { emitInvoiceUpdated: jest.fn(), emitCreditNoteCreated: jest.fn() },
        },
        { provide: EmailService, useValue: email },
        { provide: InvoicePdfService, useValue: pdf },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
            set: jest.fn(),
          },
        },
        {
          provide: RegulatedLedgerService,
          useValue: {
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
            writeSaleEntries: jest.fn(),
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
          provide: MessagingService,
          useValue: {
            notify: jest.fn().mockResolvedValue([]),
            notifyEvent: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: StorageService,
          useValue: { download: jest.fn().mockResolvedValue(Buffer.from("pdf")) },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements,
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined),
            syncOrderInvoices: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();
    invoices = mod.get(InvoicesService);
  }, 120_000);

  beforeEach(() => {
    email.sendInvoice.mockReset().mockResolvedValue({ delivered: true, transport: "resend" });
    pdf.getOrGenerate.mockReset().mockResolvedValue(undefined);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.paymentCounter.deleteMany(where).catch(swallow);
      await prisma.numberingSequence.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A tenant, a customer and one invoice of 20.00. */
  async function seed(extra: Record<string, unknown> = {}) {
    seq += 1;
    const slug = assertTestTenant(`qa-3455-${RUN}-${seq}`, "invoice-send-stale.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    await prisma.tenantConfig.create({ data: { tenantId, creditAutoApplyOnSend: false } });
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: "acme",
        contactName: "acme",
        email: `ap-${slug}@example.test`,
        tenantId,
      },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-3455-${RUN}-${seq}`,
        status: "DRAFT",
        subtotal: 20,
        total: 20,
        ...extra,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        description: "goods",
        qty: 1,
        unitPrice: 20,
        taxRate: 0,
        subtotal: 20,
      },
    });
    return { tenantId, id: invoice.id as string };
  }

  const row = async (id: string) => (await prisma.invoice.findUnique({ where: { id } }))!;
  const version = async (id: string) => (await row(id)).updatedAt.toISOString();
  const changeTo = async (id: string, total: number) => {
    await prisma.invoiceItem.updateMany({
      where: { invoiceId: id },
      data: { unitPrice: total, subtotal: total },
    });
    await prisma.invoice.update({ where: { id }, data: { subtotal: total, total } });
  };
  const send = (tenantId: string, id: string, expectedUpdatedAt?: string) =>
    tenantCtx.run(tenantId, () =>
      invoices.sendEmail(id, undefined, "final", ACTOR, { expectedUpdatedAt }),
    );
  const emailedRows = (id: string) =>
    prisma.auditLog.findMany({
      where: { entityType: "invoice", entityId: id, action: "invoice.emailed" },
    });

  it("a draft changed since it was read is not emailed, issued or recorded", async () => {
    const { tenantId, id } = await seed();
    const shown = await version(id);
    await changeTo(id, 15);

    await expect(send(tenantId, id, shown)).rejects.toMatchObject(STALE);

    expect(email.sendInvoice).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ status: "DRAFT", sentAt: null });
    expect(await emailedRows(id)).toHaveLength(0);
  }, 120_000);

  it("the same draft with its new version is sent once, showing 15.00", async () => {
    const { tenantId, id } = await seed();
    await changeTo(id, 15);

    await send(tenantId, id, await version(id));

    expect(email.sendInvoice).toHaveBeenCalledTimes(1);
    expect(email.sendInvoice.mock.calls[0][0]).toMatchObject({ balanceDue: 15 });
  }, 120_000);

  it("a send with no version goes as before", async () => {
    const { tenantId, id } = await seed();
    await changeTo(id, 15);

    await send(tenantId, id);

    expect(email.sendInvoice).toHaveBeenCalledTimes(1);
    expect((await row(id)).status).toBe("SENT");
  }, 120_000);

  it("Email again of a sent invoice whose total changed stops: no second email", async () => {
    const { tenantId, id } = await seed();
    await send(tenantId, id, await version(id));
    const shown = await version(id);
    await changeTo(id, 15);

    await expect(send(tenantId, id, shown)).rejects.toMatchObject(STALE);

    expect(email.sendInvoice).toHaveBeenCalledTimes(1);
  }, 120_000);

  it("a lost answer: the same send repeated with the first version is told it went, and does not email twice", async () => {
    const { tenantId, id } = await seed();
    const shown = await version(id);
    await send(tenantId, id, shown);

    await expect(send(tenantId, id, shown)).resolves.toMatchObject({ alreadyEmailed: true });

    expect(email.sendInvoice).toHaveBeenCalledTimes(1);
  }, 120_000);

  it("the overdue sweep moves updatedAt, so a send with the earlier version stops", async () => {
    const dueDate = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const { tenantId, id } = await seed({ status: "SENT", sentAt: dueDate, dueDate });
    const shown = await version(id);

    expect(await markOverdueForTenant(prisma, tenantId, new Date())).toBe(1);

    expect((await row(id)).status).toBe("OVERDUE");
    expect(await version(id)).not.toBe(shown);
    await expect(send(tenantId, id, shown)).rejects.toMatchObject(STALE);
    expect(email.sendInvoice).not.toHaveBeenCalled();
  }, 120_000);
});
