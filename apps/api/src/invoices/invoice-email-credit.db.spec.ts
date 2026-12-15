// Prevent Jest from traversing ESM-only dependencies (same guard as invoices.service.spec.ts /
// invoice-numbering.db.spec.ts).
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
import { Pool } from "pg";
import { InvoicesService } from "./invoices.service";
import { PolicyService } from "../policy/policy.service";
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
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { ProductLabelsService } from "../product-labels/product-labels.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);

describeDb(
  "W-1963 C3: an emailed plain invoice is judged before the email, never refused after it",
  () => {
    let pool: Pool;
    let policies: PolicyService;
    let prisma: PrismaService;
    let tenantCtx: TenantContextService;
    let invoicesService: InvoicesService;
    let tenantId = "";
    let n = 0;
    const actor = "11111111-1111-4111-8111-111111111111";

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
    const mockPdf = { getOrGenerate: jest.fn() };
    const mockCreditNotes = {
      autoApplyOldestCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, invoiceStatus: null }),
      settleOrderCreditsInTx: jest.fn().mockResolvedValue({ applied: 0, unapplied: 0 }),
      releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
    };
    const mockMessaging = {
      notify: jest.fn().mockResolvedValue([]),
      notifyEvent: jest.fn().mockResolvedValue(undefined),
    };
    const mockStorage = {
      upload: jest.fn().mockResolvedValue("stored"),
      presignedUrl: jest.fn().mockResolvedValue("https://signed/url"),
      delete: jest.fn().mockResolvedValue(undefined),
      download: jest.fn().mockResolvedValue(Buffer.from("pdf")),
    };
    const mockEntitlements = { hasFlag: jest.fn().mockResolvedValue(false) };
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

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          InvoicesService,
          PolicyService,
          SellingRestrictionsService,
          ProductLabelsService,
          EstimatesService,
          NumberingService,
          { provide: PrismaService, useValue: prisma },
          { provide: RouteFlowGateway, useValue: mockGateway },
          { provide: EmailService, useValue: mockEmailService },
          { provide: InvoicePdfService, useValue: mockPdf },
          { provide: SystemConfigService, useValue: mockSystemConfig },
          {
            provide: RegulatedLedgerService,
            useValue: { writeSaleEntries: jest.fn(), reverseInvoiceEntries: jest.fn() },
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
          { provide: EntitlementsService, useValue: mockEntitlements },
          entitlementAuthorityFromEntitlements, // #2241
          { provide: CommissionEngineService, useValue: mockCommissionEngine },
        ],
      }).compile();

      invoicesService = module.get(InvoicesService);
      policies = module.get(PolicyService);
      pool = new Pool({ connectionString: process.env.DATABASE_URL });

      const slug = assertTestTenant(`qa-w1963c3e-${RUN_SUFFIX}`, "invoice-email-credit.db.spec.ts");
      tenantId = (await prisma.tenant.create({ data: { slug, name: `Resend ${slug}` } })).id;
      await prisma.policyValue.create({
        data: {
          tenantId,
          key: "credit.limitMode",
          scopeType: "TENANT",
          value: "block",
          reason: "invoice-email-credit.db.spec",
        },
      });
      policies.invalidate(tenantId);
    }, 120_000);

    afterAll(async () => {
      if (tenantId) {
        const ids = (
          await prisma.invoice.findMany({ where: { tenantId }, select: { id: true } })
        ).map((i) => i.id);
        await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await prisma.policyValue.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await prisma.invoiceItem.deleteMany({ where: { tenantId } }).catch(() => undefined);
        if (ids.length)
          await prisma.invoicePayment
            .deleteMany({ where: { invoiceId: { in: ids } } })
            .catch(() => undefined);
        await prisma.invoice.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await prisma.numberingSequence.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await prisma.customer.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await prisma.systemConfig.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
      }
      await prisma?.$disconnect();
      await pool?.end();
    });

    /** A fresh customer (limit 100.00) per test, so what one test commits never counts in the next. */
    const customer = async () => {
      n += 1;
      const user = await prisma.user.create({
        data: {
          email: `buyer-${n}-${RUN_SUFFIX}@example.invalid`,
          username: `buyer-${n}-${RUN_SUFFIX}`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      return (
        await prisma.customer.create({
          data: {
            userId: user.id,
            businessName: `C3 email co ${n}`,
            contactName: "T",
            email: "ap@c3email.test",
            creditLimit: "100.00",
            tenantId,
          },
        })
      ).id;
    };
    const run = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
    const lockKey = (c: string) => `${tenantId}:${c}`;
    /** A plain 60.00 DRAFT invoice (no order) for the customer (limit 100.00). */
    const draft = async (customerId: string) =>
      (
        (await run(() =>
          invoicesService.create({
            customerId,
            items: [{ description: "Widget", qty: 2, unitPrice: 30 }],
          } as never),
        )) as { id: string }
      ).id;
    /** Another write of the same customer commits: an issued 60.00 invoice, so 60.00 + 60.00 is over 100.00. */
    const useUpTheLimit = async (customerId: string) => {
      const other = await draft(customerId);
      await run(() =>
        prisma.invoice.update({
          where: { id: other },
          data: { status: "SENT", sentAt: new Date() },
        }),
      );
    };
    const row = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id } });
    const watchRows = (id: string) =>
      prisma.auditLog.count({
        where: { entityType: "Invoice", entityId: id, action: "credit-limit.watch" },
      });
    const outcome = async (p: Promise<unknown>) => {
      try {
        return { ok: true as const, value: await p };
      } catch (e: any) {
        if (typeof e?.getStatus !== "function") throw e;
        return { ok: false as const, status: e.getStatus(), body: e.getResponse() };
      }
    };
    const email = (id: string) =>
      run(() => invoicesService.sendEmail(id, undefined, "final", actor));
    /** Holds the customer's credit lock on its own connection while `fn` runs (another write in flight). */
    const withLockHeld = async <T>(customerId: string, fn: () => Promise<T>) => {
      const holder = await pool.connect();
      try {
        await holder.query("SELECT pg_advisory_lock(hashtext('customer-credit'), hashtext($1))", [
          lockKey(customerId),
        ]);
        return await fn();
      } finally {
        await holder
          .query("SELECT pg_advisory_unlock(hashtext('customer-credit'), hashtext($1))", [
            lockKey(customerId),
          ])
          .catch(() => undefined);
        holder.release();
      }
    };

    beforeEach(() => {
      mockEmailService.sendInvoice
        .mockClear()
        .mockResolvedValue({ delivered: true, transport: "resend" });
      mockEmailService.isEmailConfigured.mockReset().mockResolvedValue(true);
    });

    it("a refused or busy email send never sends the email", async () => {
      // (1) the limit is used up AFTER the early gate passed (it runs before isEmailConfigured): the late judge refuses
      const c = await customer();
      const refused = await draft(c);
      mockEmailService.isEmailConfigured.mockImplementationOnce(
        async () => (await useUpTheLimit(c), true),
      );
      expect(await outcome(email(refused))).toMatchObject({
        ok: false,
        status: 409,
        body: { code: expect.stringMatching(/^CREDIT_LIMIT_/) },
      });
      expect(mockEmailService.sendInvoice).not.toHaveBeenCalled();
      expect((await row(refused)).status).toBe("DRAFT");

      // (2) the customer's lock is held: a coded retryable 503 before the email, nothing saved
      const c2 = await customer(); // (a fresh customer: part 1 used up the first one's limit)
      const busy = await draft(c2);
      const r = await withLockHeld(c2, () => outcome(email(busy)));
      expect(r).toMatchObject({ ok: false, status: 503, body: { code: "LOCK_UNAVAILABLE" } });
      expect(mockEmailService.sendInvoice).not.toHaveBeenCalled();
      expect((await row(busy)).status).toBe("DRAFT");
    }, 90_000);

    it("a plain send (no email) answers the coded 503 on a busy lock and the invoice stays DRAFT", async () => {
      const c = await customer();
      const id = await draft(c);
      const r = await withLockHeld(c, () => outcome(run(() => invoicesService.send(id))));
      expect(r).toMatchObject({ ok: false, status: 503, body: { code: "LOCK_UNAVAILABLE" } });
      expect((await row(id)).status).toBe("DRAFT");
    }, 60_000);

    it("a plain send (no email) over the limit answers the 409 and the invoice stays DRAFT", async () => {
      const c = await customer();
      const id = await draft(c);
      await useUpTheLimit(c);
      const r = await outcome(run(() => invoicesService.send(id)));
      expect(r).toMatchObject({
        ok: false,
        status: 409,
        body: { code: expect.stringMatching(/^CREDIT_LIMIT_/) },
      });
      expect((await row(id)).status).toBe("DRAFT");
    }, 60_000);

    it("over the limit after delivery: marked SENT once and recorded", async () => {
      // another write commits while the transport is sending: the email goes, the invoice must still be marked SENT
      const c = await customer();
      const id = await draft(c);
      mockEmailService.sendInvoice.mockImplementationOnce(async () => {
        await useUpTheLimit(c);
        return { delivered: true, transport: "resend" };
      });
      const r = await outcome(email(id));
      expect(r.ok).toBe(true);
      expect(mockEmailService.sendInvoice).toHaveBeenCalledTimes(1);
      expect((await row(id)).status).toBe("SENT");
      expect(await watchRows(id)).toBe(1);
    }, 60_000);

    it("over the limit after delivery with the lock busy: marked SENT anyway, recorded once", async () => {
      const c = await customer();
      const id = await draft(c);
      const holder = await pool.connect();
      mockEmailService.sendInvoice.mockImplementationOnce(async () => {
        // the late gate has passed; now another write holds the lock and commits while the transport is sending
        await holder.query("SELECT pg_advisory_lock(hashtext('customer-credit'), hashtext($1))", [
          lockKey(c),
        ]);
        await useUpTheLimit(c);
        return { delivered: true, transport: "resend" };
      });
      const started = Date.now();
      try {
        expect((await outcome(email(id))).ok).toBe(true);
        expect(Date.now() - started).toBeLessThan(4_000); // a try-lock: the busy lock is never waited for (W-2161)
      } finally {
        await holder
          .query("SELECT pg_advisory_unlock(hashtext('customer-credit'), hashtext($1))", [
            lockKey(c),
          ])
          .catch(() => undefined);
        holder.release();
      }
      expect(mockEmailService.sendInvoice).toHaveBeenCalledTimes(1);
      expect((await row(id)).status).toBe("SENT");
      expect(await watchRows(id)).toBe(1);
    }, 90_000);
  },
);
