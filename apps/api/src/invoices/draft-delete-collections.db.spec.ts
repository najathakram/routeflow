/**
 * W-2358 (reproduction), real Postgres: deleting a DRAFT invoice that carries collections rows. FollowUpService only refuses
 * VOID on a contact and PAID/VOID/WRITTEN_OFF on a promise, so a DRAFT can receive CollectionEntry and InvoiceFollowUpState
 * rows. Both hold RESTRICT foreign keys to Invoice, and `deleteInvoice` removes neither before `invoice.delete`.
 * Throwaway `qa-w2358d-*` tenant (`assertTestTenant`), dummy data. Collected only by `jest.db.config.js`.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { Test, TestingModule } from "@nestjs/testing";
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
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { FollowUpService } from "../collections/follow-up.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const TODAY = "2030-01-01";
const PROMISE_DAY = "2030-01-15";

describeDb("W-2358: deleting a draft invoice with collections rows - real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoicesService: InvoicesService;
  let followUp: FollowUpService;
  let tenantId = "";

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const slug = assertTestTenant(`qa-w2358d-${RUN}`, "draft-delete-collections.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: `W2358 ${slug}` } })).id;
    followUp = new FollowUpService(prisma);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InvoicesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: RouteFlowGateway,
          useValue: { emitInvoiceUpdated: jest.fn(), emitOrderCreated: jest.fn() },
        },
        {
          provide: EmailService,
          useValue: { isEmailConfigured: jest.fn().mockResolvedValue(true) },
        },
        { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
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
          useValue: { releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]) },
        },
        {
          provide: MessagingService,
          useValue: { notify: jest.fn().mockResolvedValue([]), notifyEvent: jest.fn() },
        },
        { provide: StorageService, useValue: { delete: jest.fn() } },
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
          useValue: { removeInvoiceCommission: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();
    invoicesService = module.get(InvoicesService);
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await prisma.collectionEntry.deleteMany({ where: { tenantId } });
      await prisma.invoiceFollowUpState.deleteMany({ where: { tenantId } });
      await prisma.customerCollectionState.deleteMany({ where: { tenantId } });
      await prisma.invoiceItem.deleteMany({ where: { tenantId } });
      await prisma.invoice.deleteMany({ where: { tenantId } });
      await prisma.customer.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }
    await prisma?.$disconnect();
  }, 120_000);

  async function seedDraftWithCollections(tag: string) {
    const user = await prisma.user.create({
      data: {
        email: `${tag}-${RUN}@example.invalid`,
        username: `w2358d-${tag}-${RUN}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `acme ${tag}`, contactName: tag, tenantId },
    });
    const draft = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-W2358D-${RUN}-${tag}`,
        status: "DRAFT",
        subtotal: 40,
        total: 40,
      },
    });
    await tenantCtx.run(tenantId, async () => {
      await followUp.logContact("staff-1", {
        customerId: customer.id,
        invoiceId: draft.id,
        channel: "CALL",
      });
      await followUp.recordPromise(
        "staff-1",
        { invoiceId: draft.id, amount: 40, date: PROMISE_DAY },
        TODAY,
      );
    });
    return draft;
  }

  it("deleting a draft invoice keeps its contact log as account history and does not fail", async () => {
    const draft = await seedDraftWithCollections("d1");
    expect(await prisma.collectionEntry.count({ where: { invoiceId: draft.id } })).toBe(2);
    expect(await prisma.invoiceFollowUpState.count({ where: { invoiceId: draft.id } })).toBe(1);

    // Today (claim): invoice.delete trips the RESTRICT FKs -> a raw P2003 (500), nothing deleted.
    await tenantCtx.run(tenantId, () => invoicesService.deleteInvoice(draft.id));

    expect(await prisma.invoice.findUnique({ where: { id: draft.id } })).toBeNull();
    expect(await prisma.invoiceFollowUpState.count({ where: { invoiceId: draft.id } })).toBe(0);
    // The contact log stays: the entries are detached (invoiceId null), still on the customer, amounts as written.
    const entries = await prisma.collectionEntry.findMany({
      where: { tenantId, customerId: draft.customerId },
    });
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.invoiceId === null)).toBe(true);
    const promise = entries.find((e) => e.kind === "PROMISE");
    expect(Number(promise?.promiseAmount)).toBe(40);
  }, 60_000);
});
