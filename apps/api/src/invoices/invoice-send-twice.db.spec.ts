/**
 * W-3664 part 1. A send whose mail went but whose issue failed, pressed again, must not mail twice.
 * REAL Postgres, REAL InvoicesService; transport and PDF are spies. Set-up is that of
 * invoice-send-stale.db.spec.ts. The rules without SQL are in invoice-send-twice.spec.ts.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { InvoicesService } from "./invoices.service";
import { InvoicePdfService } from "./invoice-pdf.service";
import { readSendState, recordInvoiceEmailed } from "./invoice-send-state";
import { CUSTOMER_MOVE_ACTION } from "./invoice-moved-from";
import { RecurringInvoicesService } from "../recurring-invoices/recurring-invoices.service";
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
import { NotificationsService } from "../notifications/notifications.service";
import { AuditService } from "../audit/audit.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { ProductLabelsService } from "../product-labels/product-labels.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const ACTOR = "11111111-1111-4111-8111-111111111111";

type Page = { version: string; lastSentAt: string | null };

describeDb("W-3664 a repeated send does not mail twice, real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let invoices: InvoicesService;
  let recurring: RecurringInvoicesService;
  const tenantIds: string[] = [];
  let seq = 0;

  const email = { sendInvoice: jest.fn(), isEmailConfigured: jest.fn().mockResolvedValue(true) };
  const pdf = { getOrGenerate: jest.fn() };
  const delivered = { delivered: true, transport: "resend" };

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const mod = await Test.createTestingModule({
      providers: [
        InvoicesService,
        RecurringInvoicesService,
        CreditNotesService,
        ProductLabelsService,
        {
          provide: SellingRestrictionsService,
          useValue: {
            assertLinesSellable: jest.fn().mockResolvedValue(undefined),
            checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
          },
        },
        EstimatesService,
        NumberingService,
        { provide: PrismaService, useValue: prisma },
        { provide: TenantContextService, useValue: tenantCtx },
        { provide: NotificationsService, useValue: { sendToUser: jest.fn() } },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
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
    recurring = mod.get(RecurringInvoicesService);
  }, 120_000);

  let markSent: jest.SpyInstance | undefined;
  beforeEach(() => {
    email.sendInvoice.mockReset().mockResolvedValue(delivered);
    pdf.getOrGenerate.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => {
    markSent?.mockRestore();
    markSent = undefined;
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.emailDelivery.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.stockMovement.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.recurringInvoiceItem.deleteMany(where).catch(swallow);
      await prisma.recurringInvoice.deleteMany(where).catch(swallow);
      await prisma.paymentCounter.deleteMany(where).catch(swallow);
      await prisma.numberingSequence.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  async function addCustomer(tenantId: string, slug: string, tag: string, to?: string) {
    const user = await prisma.user.create({
      data: {
        email: `${slug}-${tag}@example.invalid`,
        username: `${slug}-${tag}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    return prisma.customer.create({
      data: {
        userId: user.id,
        businessName: "acme",
        contactName: "acme",
        email: to ?? `ap-${slug}@example.test`,
        tenantId,
      },
    });
  }

  /** A tenant, a customer and one invoice of 20.00 (or `total`). */
  async function seed(extra: Record<string, unknown> = {}, total = 20) {
    seq += 1;
    const slug = assertTestTenant(`qa-3664-${RUN}-${seq}`, "invoice-send-twice.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    await prisma.tenantConfig.create({ data: { tenantId, creditAutoApplyOnSend: false } });
    const customer = await addCustomer(tenantId, slug, "a");
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-3664-${RUN}-${seq}`,
        status: "DRAFT",
        subtotal: total,
        total,
        ...extra,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        description: "goods",
        qty: 1,
        unitPrice: total,
        taxRate: 0,
        subtotal: total,
      },
    });
    return { tenantId, id: invoice.id as string, customerId: customer.id, slug };
  }

  const row = async (id: string) => (await prisma.invoice.findUnique({ where: { id } }))!;

  /** What a freshly opened invoice page holds: the version and the last email it shows. */
  const page = (tenantId: string, id: string): Promise<Page> =>
    tenantCtx.run(tenantId, async () => {
      const inv = await row(id);
      const state = await readSendState(prisma, (invoices as any).featureConfig, {
        id,
        sentAt: inv.sentAt,
      });
      return { version: inv.updatedAt.toISOString(), lastSentAt: state.lastSentAt };
    });

  /**
   * One press of Send: the page sends its version and the last email it showed (null = none).
   */
  const press = (
    tenantId: string,
    id: string,
    shown: Page,
    to?: string,
    variant: "draft" | "final" = "final",
  ) =>
    tenantCtx.run(tenantId, () =>
      invoices.sendEmail(id, to, variant, ACTOR, {
        expectedUpdatedAt: shown.version,
        shownLastSentAt: shown.lastSentAt,
      }),
    );

  const failMarkSentOnce = () => {
    markSent = jest.spyOn(invoices as any, "markSent").mockRejectedValueOnce(new Error("db down"));
  };

  const mails = () => email.sendInvoice.mock.calls.length;

  /** The fault: the mail goes, the SENT flip throws. */
  async function mailedNotIssued(s: { tenantId: string; id: string }) {
    const shown = await page(s.tenantId, s.id);
    failMarkSentOnce();
    await expect(press(s.tenantId, s.id, shown)).rejects.toBeDefined();
    expect(mails()).toBe(1);
    return shown;
  }

  /** A colleague moves the invoice to another customer: the column and the move row. */
  async function moveTo(s: { tenantId: string; id: string; customerId: string }, next: string) {
    await prisma.invoice.update({ where: { id: s.id }, data: { customerId: next } });
    await prisma.auditLog.create({
      data: {
        tenantId: s.tenantId,
        action: CUSTOMER_MOVE_ACTION,
        entityType: "invoice",
        entityId: s.id,
        meta: { before: { customerId: s.customerId } },
      },
    });
  }

  /** A delivery row only: what a reminder or a hand-over leaves (the mock transport writes none). */
  const deliveryRow = (s: { tenantId: string; id: string; slug: string }, kind: string) =>
    prisma.emailDelivery.create({
      data: {
        tenantId: s.tenantId,
        kind,
        toAddress: `ap-${s.slug}@example.test`,
        entityType: "Invoice",
        entityId: s.id,
        status: "SENT",
      },
    });

  it("the failed press says the mail went and it is not issued", async () => {
    const s = await seed();
    const shown = await page(s.tenantId, s.id);
    failMarkSentOnce();

    await expect(press(s.tenantId, s.id, shown)).rejects.toThrow(/not issued yet/);
  }, 120_000);

  it("(a) same press again: 1 mail and SENT", async () => {
    const s = await seed();
    const shown = await mailedNotIssued(s);

    await press(s.tenantId, s.id, shown);

    expect(mails()).toBe(1);
    expect((await row(s.id)).status).toBe("SENT");
  }, 120_000);

  it("(b) press from a freshly read page: 1 mail and SENT", async () => {
    const s = await seed();
    await mailedNotIssued(s);

    await press(s.tenantId, s.id, await page(s.tenantId, s.id));

    expect(mails()).toBe(1);
    expect((await row(s.id)).status).toBe("SENT");
  }, 120_000);

  // One process on the real lock. Two servers need two processes on one database.
  it("(c) two presses at once: 1 mail and two good answers", async () => {
    const s = await seed();
    const shown = await page(s.tenantId, s.id);
    email.sendInvoice.mockImplementation(
      () => new Promise((done) => setTimeout(() => done(delivered), 500)),
    );

    const answers = await Promise.allSettled([
      press(s.tenantId, s.id, shown),
      press(s.tenantId, s.id, shown),
    ]);

    expect(answers.map((a) => a.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(mails()).toBe(1);
  }, 120_000);

  it("(d) a hand-over's second invoice: the old page mails 0, a fresh page 1", async () => {
    const s = await seed({ status: "SENT", sentAt: new Date() });
    const old = await page(s.tenantId, s.id);
    await deliveryRow(s, "INVOICE_SENT");

    await press(s.tenantId, s.id, old);
    expect(mails()).toBe(0);

    await press(s.tenantId, s.id, await page(s.tenantId, s.id));
    expect(mails()).toBe(1);
  }, 120_000);

  it("(d2) 100 emailed, 120 emailed, back to 100: the page that saw neither mails, only the newest counts", async () => {
    const s = await seed({ status: "SENT", sentAt: new Date() });
    const { lastSentAt } = await page(s.tenantId, s.id);
    const { total } = await row(s.id);
    const setTotal = (value: typeof total) =>
      prisma.invoice.update({ where: { id: s.id }, data: { total: value } });
    await press(s.tenantId, s.id, await page(s.tenantId, s.id));
    await setTotal(total.plus(20));
    await press(s.tenantId, s.id, await page(s.tenantId, s.id));
    await setTotal(total);

    await press(s.tenantId, s.id, { ...(await page(s.tenantId, s.id)), lastSentAt });

    expect(mails()).toBe(3);
  }, 120_000);

  it("(e) after a reminder, Email again from a fresh page mails", async () => {
    const s = await seed({ status: "SENT", sentAt: new Date() });
    await deliveryRow(s, "INVOICE_REMINDER");

    await press(s.tenantId, s.id, await page(s.tenantId, s.id));

    expect(mails()).toBe(1);
  }, 120_000);

  it("(f) taken back to draft, the old page presses: no mail, stays DRAFT", async () => {
    const s = await seed();
    const old = await page(s.tenantId, s.id);
    await press(s.tenantId, s.id, old);
    // Shortcut for the revert: the same columns, and `updatedAt` moves.
    await prisma.invoice.update({ where: { id: s.id }, data: { status: "DRAFT", sentAt: null } });

    await expect(press(s.tenantId, s.id, old)).rejects.toMatchObject({
      response: { code: API_ERROR_CODES.INVOICE_STALE },
    });

    expect(mails()).toBe(1);
    expect((await row(s.id)).status).toBe("DRAFT");
  }, 120_000);

  it("(g) after a correction row, a fresh page mails", async () => {
    const s = await seed();
    await press(s.tenantId, s.id, await page(s.tenantId, s.id));
    await tenantCtx.run(s.tenantId, () =>
      recordInvoiceEmailed(prisma, {
        id: s.id,
        actorId: ACTOR,
        to: `ap-${s.slug}@example.test`,
        fingerprint: null,
        note: "the copy emailed may not match the credits applied",
      }),
    );

    await press(s.tenantId, s.id, await page(s.tenantId, s.id));

    expect(mails()).toBe(2);
  }, 120_000);

  it("(h) after the failure, another address gets its mail", async () => {
    const s = await seed();
    await mailedNotIssued(s);

    await press(s.tenantId, s.id, await page(s.tenantId, s.id), "other@example.test");

    expect(mails()).toBe(2);
  }, 120_000);

  it("(i) repeating invoice: the run never says 'not emailed', and the operator's press does not mail", async () => {
    const s = await seed();
    const template = await prisma.recurringInvoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        frequency: "MONTHLY",
        dayOfMonth: 1,
        nextRunAt: new Date("2026-07-01T00:00:00Z"),
        autoSend: true,
        items: {
          create: [{ tenantId: s.tenantId, description: "acme service", qty: 1, unitPrice: 20 }],
        },
      },
      include: { items: true },
    });
    failMarkSentOnce();

    await tenantCtx.run(s.tenantId, () => (recurring as any).generateInvoiceFromTemplate(template));

    expect(mails()).toBe(1);
    const run = await prisma.recurringInvoice.findUnique({ where: { id: template.id } });
    expect(run!.lastError).not.toMatch(/could not be emailed|not emailed/);
    const made = await prisma.invoice.findFirst({ where: { recurringInvoiceId: template.id } });

    // The run mailed the draft stage (no order, not issued yet), which is also what the page offers.
    await press(s.tenantId, made!.id, await page(s.tenantId, made!.id), undefined, "draft");

    expect(mails()).toBe(1);
    expect((await row(made!.id)).status).toBe("SENT");
  }, 120_000);

  it("(j) moved to another customer with the same address: mail goes", async () => {
    const s = await seed();
    await press(s.tenantId, s.id, await page(s.tenantId, s.id));
    const next = await addCustomer(s.tenantId, s.slug, "b");
    await moveTo(s, next.id);
    await prisma.invoice.update({ where: { id: s.id }, data: { status: "DRAFT", sentAt: null } });

    await press(s.tenantId, s.id, await page(s.tenantId, s.id));

    expect(mails()).toBe(2);
  }, 120_000);

  it("(k) moved from A to B while A's 500.00 mail goes: B's draft stays DRAFT", async () => {
    const s = await seed({}, 500);
    const bAddress = `b-${s.slug}@example.test`;
    const b = await addCustomer(s.tenantId, s.slug, "b", bAddress);
    // The move lands after the mail is made and before the `invoice.emailed` row is written.
    email.sendInvoice.mockImplementationOnce(async () => {
      await moveTo(s, b.id);
      return delivered;
    });

    await expect(press(s.tenantId, s.id, await page(s.tenantId, s.id))).rejects.toThrow(
      /moved to another customer/,
    );

    expect(await row(s.id)).toMatchObject({ status: "DRAFT", sentAt: null, customerId: b.id });
    const [sent] = await prisma.auditLog.findMany({
      where: { entityType: "invoice", entityId: s.id, action: "invoice.emailed" },
    });
    expect(sent.meta).toMatchObject({ customerId: s.customerId });
    const shownToB = await page(s.tenantId, s.id);
    expect(shownToB.lastSentAt).toBeNull();

    await press(s.tenantId, s.id, shownToB);

    expect(mails()).toBe(2);
    expect(JSON.stringify(email.sendInvoice.mock.calls[1][0])).toContain(bAddress);
    expect((await row(s.id)).status).toBe("SENT");
  }, 120_000);

  it("(l) customers merged after the mail (no move row): the mail still counts as theirs", async () => {
    const s = await seed();
    await press(s.tenantId, s.id, await page(s.tenantId, s.id));
    const kept = await addCustomer(s.tenantId, s.slug, "kept");
    await prisma.invoice.update({ where: { id: s.id }, data: { customerId: kept.id } });

    expect((await page(s.tenantId, s.id)).lastSentAt).not.toBeNull();
    const state = await tenantCtx.run(s.tenantId, async () =>
      readSendState(prisma, (invoices as any).featureConfig, { id: s.id, sentAt: null }),
    );
    expect(state.lastSentTo).toBe(`ap-${s.slug}@example.test`);
  }, 120_000);
});
