/**
 * B1660 PR-3d (R-1616 / R-1617) - real-Postgres proof of QuickBooks' "Automatically apply credits" on a memo save.
 *
 * With `TenantConfig.creditAutoApplyOnSend` ON, a SECOND transaction after the memo commits applies it to the
 * customer's open invoices oldest first (issueDate, then invoiceNumber), only through `applyCreditInTx`. OFF: nothing
 * moves. A DRAFT is never a target; a return refund, an excluded note and a walk-in note are never applied; an invoice
 * held by a price review is SKIPPED (never a `break`); two memos saved at once spend each dollar once.
 *
 * Runs only under `npm run local:test:db`. Every tenant is a throwaway `qa-1660d-<run>-<n>-<label>` approved by
 * `assertTestTenant`; `afterAll` deletes exactly what this run created. No client identifiers anywhere.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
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
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { CreditNotesService } from "./credit-notes.service";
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
import { commissionBase } from "../sales-agents/commission-math";
import { buildAccountStatement } from "../customers/account-statement";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { EstimatesService } from "../estimates/estimates.service";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("B1660 PR-3d: a new credit memo is used on the oldest unpaid invoices (R-1616)", () => {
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
      await prisma.creditNoteApplyBlock.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.orderCreditNote.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.paymentCounter.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.tenantConfig.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  /** A fresh tenant (+ optional TenantConfig row) with one customer. */
  async function seedTenant(label: string, autoApplyOnSend: boolean | null) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-1660d-${RUN}-${seq}-${label}`,
      "credit-memo-auto-apply-pr3d.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `B1660d ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    if (autoApplyOnSend !== null) {
      await prisma.tenantConfig.create({
        data: { tenantId, creditAutoApplyOnSend: autoApplyOnSend },
      });
    }
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    return { tenantId, customerId: customer.id };
  }

  /** A DRAFT invoice with one goods line, ready to `invoices.send`. */
  async function seedDraftInvoice(tenantId: string, customerId: string, total: number) {
    seq += 1;
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        invoiceNumber: `INV-1660D-${RUN}-${seq}`,
        status: "DRAFT",
        subtotal: total,
        total,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        description: `goods ${seq}`,
        qty: 1,
        unitPrice: total,
        taxRate: 0,
        subtotal: total,
      },
    });
    return invoice.id as string;
  }

  /** A minted, ISSUED, standalone open credit note via the REAL create() path, backdated to
   * control oldest-first ordering when `ageMinutesAgo` is given. */
  async function seedOpenCredit(
    tenantId: string,
    customerId: string,
    amount: number,
    ageMinutesAgo = 0,
  ) {
    const cn = await tenantCtx.run(tenantId, () =>
      creditNotes.create({ customerId, amount } as any),
    );
    if (ageMinutesAgo > 0) {
      await prisma.creditNote.update({
        where: { id: cn.id },
        data: { createdAt: new Date(Date.now() - ageMinutesAgo * 60_000) },
      });
    }
    return cn.id as string;
  }

  async function blocksFor(creditNoteId: string) {
    return prisma.creditNoteApplyBlock.findMany({ where: { creditNoteId } });
  }

  async function activePaymentsFor(creditNoteId: string, invoiceId?: string) {
    return prisma.invoicePayment.findMany({
      where: {
        creditNoteId,
        method: "CREDIT_NOTE",
        status: { not: "VOID" },
        ...(invoiceId ? { invoiceId } : {}),
      },
    });
  }
  /** An invoice in the given status with a total, issued `ageDays` ago, no payments. */
  async function seedInvoice(
    tenantId: string,
    customerId: string,
    total: number,
    over: { status?: any; ageDays?: number; orderId?: string; number?: string } = {},
  ) {
    seq += 1;
    const inv = await prisma.invoice.create({
      data: {
        tenantId,
        customerId,
        invoiceNumber: over.number ?? `INV-1660D-${RUN}-${seq}`,
        status: over.status ?? "SENT",
        subtotal: total,
        total,
        issueDate: new Date(Date.now() - (over.ageDays ?? 0) * 86_400_000),
        ...(over.orderId ? { orderId: over.orderId } : {}),
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: inv.id,
        description: `goods ${seq}`,
        qty: 1,
        unitPrice: total,
        taxRate: 0,
        subtotal: total,
      },
    });
    return inv.id as string;
  }

  /** The memo exactly as POST /credit-notes saves it, then the PR-3d second transaction. */
  async function giveMemo(
    tenantId: string,
    customerId: string,
    amount: number,
    fromInvoiceId?: string,
  ) {
    const cn = await tenantCtx.run(tenantId, () =>
      creditNotes.create({ customerId, amount, invoiceId: fromInvoiceId } as any),
    );
    const applied = await tenantCtx.run(tenantId, () =>
      creditNotes.autoApplyMemoAcrossInvoices(cn.id, TEST_RECORDER),
    );
    return { id: cn.id as string, applied };
  }

  const owed = async (invoiceId: string) => {
    const inv = await prisma.invoice.findUnique({
      where: { id: invoiceId },
      include: { payments: true },
    });
    const paid = inv!.payments
      .filter((p: any) => p.status !== "VOID")
      .reduce((s: number, p: any) => s + Number(p.amount), 0);
    return { status: inv!.status as string, balance: Number(inv!.total) - paid };
  };
  const noteState = async (id: string) => {
    const n = await prisma.creditNote.findUnique({ where: { id } });
    return { used: Number(n!.amountUsed), status: n!.status as string };
  };

  it("T1: ON - INV-old $30 and INV-n $100, memo $40 given from INV-n: INV-old PAID at 0, INV-n owes 90, wallet 0", async () => {
    const { tenantId, customerId } = await seedTenant("t1", true);
    const old = await seedInvoice(tenantId, customerId, 30, { ageDays: 10 });
    const invN = await seedInvoice(tenantId, customerId, 100, { ageDays: 1 });
    const memo = await giveMemo(tenantId, customerId, 40, invN);

    expect(await owed(old)).toEqual({ status: "PAID", balance: 0 });
    expect(await owed(invN)).toMatchObject({ balance: 90 }); // not 60 (sent to INV-n), not 100 (never applied)
    expect(await noteState(memo.id)).toEqual({ used: 40, status: "APPLIED" });
    expect(memo.applied.applications.map((a: any) => a.applied)).toEqual([30, 10]);
    expect(memo.applied.remaining).toBe(0);
    const pays = await activePaymentsFor(memo.id);
    expect(pays.every((p: any) => p.autoApplied === true)).toBe(true);
  }, 30_000);

  it("T1a (W-1504 PR-3b, B1660 door): the auto-apply leaves one credit-note.applied row per invoice it pays, on the memo, with the invoice and payment refs and the before/after figures", async () => {
    const { tenantId, customerId } = await seedTenant("t1a", true);
    const old = await seedInvoice(tenantId, customerId, 30, { ageDays: 10 });
    const invN = await seedInvoice(tenantId, customerId, 100, { ageDays: 1 });
    const memo = await giveMemo(tenantId, customerId, 40, invN);
    expect(memo.applied.applications.map((a: any) => a.applied)).toEqual([30, 10]);

    const stored = await prisma.auditLog.findMany({
      where: { entityType: "CreditNote", entityId: memo.id },
    });
    const fig = (status: string, amountUsed: number) => ({
      status,
      amount: 40,
      amountUsed,
      remaining: 40 - amountUsed,
    });
    const refsOf = (r: any) => (r.meta?.refs ?? []).map((x: any) => `${x.type}:${x.id}`);
    const applied = stored.filter((r: any) => r.action === "credit-note.applied");
    // wrong value on a base without the writer: no credit-note.applied row at all (0 rows, not 2)
    expect(applied).toHaveLength(2);
    const payOld = (await activePaymentsFor(memo.id, old))[0];
    const payN = (await activePaymentsFor(memo.id, invN))[0];
    const byInvoice = (id: string) => applied.find((r: any) => refsOf(r)[0] === `Invoice:${id}`);
    expect(refsOf(byInvoice(old))).toEqual([`Invoice:${old}`, `InvoicePayment:${payOld.id}`]);
    expect((byInvoice(old) as any).meta.before).toEqual(fig("ISSUED", 0));
    expect((byInvoice(old) as any).meta.after).toEqual(fig("ISSUED", 30));
    expect(refsOf(byInvoice(invN))).toEqual([`Invoice:${invN}`, `InvoicePayment:${payN.id}`]);
    expect((byInvoice(invN) as any).meta.before).toEqual(fig("ISSUED", 30));
    expect((byInvoice(invN) as any).meta.after).toEqual(fig("APPLIED", 40));
  }, 30_000);

  it("T6: the credit is counted once everywhere - memo $40 applied to INV-n $100: invoice 60, credit 0, owed after credit 60, commission base 60", async () => {
    const { tenantId, customerId } = await seedTenant("t6", true);
    const invN = await seedInvoice(tenantId, customerId, 100, { ageDays: 1 });
    const memo = await giveMemo(tenantId, customerId, 40, invN);
    expect(memo.applied.applications.map((a: any) => a.applied)).toEqual([40]);

    const customer = await prisma.customer.findUnique({ where: { id: customerId } });
    const statement = await tenantCtx.run(tenantId, () =>
      buildAccountStatement(prisma, customer as any, { staff: true, now: new Date() }),
    );
    // wrong values: 20 (credit counted twice: once on the invoice, again as available credit) or 100 (never applied)
    expect(statement.openBalance).toBe(60);
    expect(statement.creditAvailable).toBe(0);
    expect(statement.afterCredit).toBe(60);
    expect((await owed(invN)).balance).toBe(60);

    const inv = await prisma.invoice.findUnique({
      where: { id: invN },
      include: { payments: true },
    });
    const creditApplied = inv!.payments
      .filter((p: any) => p.status === "PAID" && p.method === "CREDIT_NOTE")
      .reduce((s: number, p: any) => s + Number(p.amount), 0);
    expect(creditApplied).toBe(40); // one CREDIT_NOTE payment, not two
    const base = (applied: number) =>
      commissionBase({
        subtotal: 100,
        discount: 0,
        total: 100,
        cashCollected: 0,
        creditApplied: applied,
        nsfFees: 0,
      });
    expect(base(creditApplied)).toBe(60); // base falls by the $40 once (not 20, not 100)
  }, 30_000);

  it("T2: OFF - the same data: nothing moves", async () => {
    const { tenantId, customerId } = await seedTenant("t2", false);
    const old = await seedInvoice(tenantId, customerId, 30, { ageDays: 10 });
    const invN = await seedInvoice(tenantId, customerId, 100, { ageDays: 1 });
    const memo = await giveMemo(tenantId, customerId, 40, invN);

    expect(memo.applied.enabled).toBe(false);
    expect(await owed(old)).toEqual({ status: "SENT", balance: 30 });
    expect(await owed(invN)).toEqual({ status: "SENT", balance: 100 });
    expect(await noteState(memo.id)).toEqual({ used: 0, status: "ISSUED" });
  }, 30_000);

  it("T2b: no TenantConfig row reads as OFF", async () => {
    const { tenantId, customerId } = await seedTenant("t2b", null);
    await seedInvoice(tenantId, customerId, 30, { ageDays: 10 });
    const memo = await giveMemo(tenantId, customerId, 40);
    expect(memo.applied.enabled).toBe(false);
    expect(await noteState(memo.id)).toEqual({ used: 0, status: "ISSUED" });
  }, 30_000);

  it("T3: the oldest invoice is held by a price review - it is skipped and the next one takes the credit", async () => {
    const { tenantId, customerId } = await seedTenant("t3", true);
    const order = await prisma.order.create({
      data: { tenantId, customerId, status: "PENDING", total: 30 },
    });
    await prisma.orderReviewFlag.create({
      data: {
        tenantId,
        orderId: order.id,
        kind: "PRICE_CHANGED_OFFLINE",
        detail: {},
      },
    });
    const held = await seedInvoice(tenantId, customerId, 30, { ageDays: 10, orderId: order.id });
    const next = await seedInvoice(tenantId, customerId, 100, { ageDays: 5 });
    const memo = await giveMemo(tenantId, customerId, 40);

    expect(await owed(held)).toEqual({ status: "SENT", balance: 30 }); // skipped, untouched
    expect(await owed(next)).toMatchObject({ balance: 60 }); // the run did not stop
    expect(await noteState(memo.id)).toEqual({ used: 40, status: "APPLIED" });
  }, 30_000);

  it("T3b (R-1654): a held oldest invoice that alone would cover the memo does not eat the prefix - INV-next takes it", async () => {
    const { tenantId, customerId } = await seedTenant("t3b", true);
    const order = await prisma.order.create({
      data: { tenantId, customerId, status: "PENDING", total: 30 },
    });
    await prisma.orderReviewFlag.create({
      data: { tenantId, orderId: order.id, kind: "PRICE_CHANGED_OFFLINE", detail: {} },
    });
    const held = await seedInvoice(tenantId, customerId, 30, { ageDays: 10, orderId: order.id });
    const next = await seedInvoice(tenantId, customerId, 100, { ageDays: 5 });
    const memo = await giveMemo(tenantId, customerId, 20); // $20 <= the held invoice's $30 room

    expect(await owed(held)).toEqual({ status: "SENT", balance: 30 }); // skipped, untouched
    expect(await owed(next)).toMatchObject({ balance: 80 }); // not 100: the covering prefix skipped the held one
    expect(await noteState(memo.id)).toEqual({ used: 20, status: "APPLIED" });
    expect(memo.applied.applications.map((a: any) => a.invoiceId)).toEqual([next]);
  }, 30_000);

  it("T3d (R-1626): held INV-old $50, INV-n $100, memo $40 - nothing is left idle, INV-n owes 60", async () => {
    const { tenantId, customerId } = await seedTenant("t3d", true);
    const order = await prisma.order.create({
      data: { tenantId, customerId, status: "PENDING", total: 50 },
    });
    await prisma.orderReviewFlag.create({
      data: { tenantId, orderId: order.id, kind: "PRICE_CHANGED_OFFLINE", detail: {} },
    });
    const held = await seedInvoice(tenantId, customerId, 50, { ageDays: 10, orderId: order.id });
    const invN = await seedInvoice(tenantId, customerId, 100, { ageDays: 1 });
    const memo = await giveMemo(tenantId, customerId, 40, invN);

    expect(await owed(held)).toEqual({ status: "SENT", balance: 50 }); // the held invoice is untouched
    expect(await owed(invN)).toMatchObject({ balance: 60 }); // not 100 with $40 left on the account
    expect(await noteState(memo.id)).toEqual({ used: 40, status: "APPLIED" });
    expect(memo.applied.remaining).toBe(0);
  }, 30_000);

  it("T3c (R-1654): an operator's unapply is remembered - the pass leaves that pair alone and the next invoice takes the credit", async () => {
    const { tenantId, customerId } = await seedTenant("t3c", true);
    const old = await seedInvoice(tenantId, customerId, 30, { ageDays: 10 });
    const next = await seedInvoice(tenantId, customerId, 100, { ageDays: 5 });
    const cn = await tenantCtx.run(tenantId, () =>
      creditNotes.create({ customerId, amount: 20 } as any),
    );
    await prisma.creditNoteApplyBlock.create({
      data: { tenantId, creditNoteId: cn.id, invoiceId: old, reason: "UNAPPLIED" },
    });
    const applied = await tenantCtx.run(tenantId, () =>
      creditNotes.autoApplyMemoAcrossInvoices(cn.id, TEST_RECORDER),
    );

    expect(await owed(old)).toEqual({ status: "SENT", balance: 30 }); // the block held
    expect(await owed(next)).toMatchObject({ balance: 80 });
    expect(await noteState(cn.id)).toEqual({ used: 20, status: "APPLIED" });
    expect(applied.applications.map((a: any) => a.invoiceId)).toEqual([next]);
  }, 30_000);

  it("n-2 (R-1655): unpaid invoices exist but every one is held or blocked - nothing applied, not 'no unpaid invoices', the whole memo stays", async () => {
    const { tenantId, customerId } = await seedTenant("n2", true);
    const order = await prisma.order.create({
      data: { tenantId, customerId, status: "PENDING", total: 30 },
    });
    await prisma.orderReviewFlag.create({
      data: { tenantId, orderId: order.id, kind: "PRICE_CHANGED_OFFLINE", detail: {} },
    });
    const held = await seedInvoice(tenantId, customerId, 30, { ageDays: 10, orderId: order.id });
    const blockedInv = await seedInvoice(tenantId, customerId, 100, { ageDays: 5 });
    const cn = await tenantCtx.run(tenantId, () =>
      creditNotes.create({ customerId, amount: 20 } as any),
    );
    await prisma.creditNoteApplyBlock.create({
      data: { tenantId, creditNoteId: cn.id, invoiceId: blockedInv, reason: "UNAPPLIED" },
    });
    const applied = await tenantCtx.run(tenantId, () =>
      creditNotes.autoApplyMemoAcrossInvoices(cn.id, TEST_RECORDER),
    );

    expect(applied.applications).toEqual([]);
    expect(applied.noUnpaidInvoices).toBe(false); // there ARE unpaid invoices; none may take it now
    expect(applied.remaining).toBe(20);
    expect(await owed(held)).toEqual({ status: "SENT", balance: 30 });
    expect(await owed(blockedInv)).toEqual({ status: "SENT", balance: 100 });
    expect(await noteState(cn.id)).toEqual({ used: 0, status: "ISSUED" });
  }, 30_000);

  it("T5: a DRAFT is never a target; a VOID or written-off invoice neither; the credit stays on account", async () => {
    const { tenantId, customerId } = await seedTenant("t5a", true);
    const draft = await seedInvoice(tenantId, customerId, 30, { status: "DRAFT", ageDays: 9 });
    const dead = await seedInvoice(tenantId, customerId, 30, { status: "VOID", ageDays: 8 });
    const off = await seedInvoice(tenantId, customerId, 30, { status: "WRITTEN_OFF", ageDays: 7 });
    const memo = await giveMemo(tenantId, customerId, 40);

    expect(memo.applied.noUnpaidInvoices).toBe(true);
    expect(memo.applied.remaining).toBe(40);
    for (const id of [draft, dead, off]) expect((await owed(id)).balance).toBe(30);
    expect(await noteState(memo.id)).toEqual({ used: 0, status: "ISSUED" });
  }, 30_000);

  it("T5: a return-refund memo is never auto-applied (the note a Return links)", async () => {
    const { tenantId, customerId } = await seedTenant("t5b", true);
    const invoiceId = await seedInvoice(tenantId, customerId, 30, { ageDays: 9 });
    const order = await prisma.order.create({
      data: { tenantId, customerId, status: "PENDING", total: 30 },
    });
    const cn = await tenantCtx.run(tenantId, () =>
      creditNotes.create({ customerId, amount: 40 } as any),
    );
    await prisma.return.create({
      data: {
        tenantId,
        orderId: order.id,
        customerId,
        reason: "DAMAGED",
        creditNoteId: cn.id,
      },
    });
    const res = await tenantCtx.run(tenantId, () =>
      creditNotes.autoApplyMemoAcrossInvoices(cn.id, TEST_RECORDER),
    );
    expect(res.applications).toEqual([]);
    expect((await owed(invoiceId)).balance).toBe(30);
    expect(await noteState(cn.id)).toEqual({ used: 0, status: "ISSUED" });
  }, 30_000);

  it("T5: a note an operator kept out of the sweep is never auto-applied", async () => {
    const { tenantId, customerId } = await seedTenant("t5c", true);
    const invoiceId = await seedInvoice(tenantId, customerId, 30, { ageDays: 9 });
    const cn = await tenantCtx.run(tenantId, () =>
      creditNotes.create({ customerId, amount: 40 } as any),
    );
    await prisma.creditNote.update({ where: { id: cn.id }, data: { autoApplyExcluded: true } });
    const res = await tenantCtx.run(tenantId, () =>
      creditNotes.autoApplyMemoAcrossInvoices(cn.id, TEST_RECORDER),
    );
    expect(res.applications).toEqual([]);
    expect((await owed(invoiceId)).balance).toBe(30);
  }, 30_000);

  it("same-age invoices go by invoice number; a partly paid one takes only its balance", async () => {
    const { tenantId, customerId } = await seedTenant("order", true);
    const b = await seedInvoice(tenantId, customerId, 50, { ageDays: 3, number: `B-${RUN}` });
    const a = await seedInvoice(tenantId, customerId, 50, { ageDays: 3, number: `A-${RUN}` });
    const sameDay = new Date(Date.now() - 3 * 86_400_000);
    await prisma.invoice.updateMany({
      where: { id: { in: [a, b] } },
      data: { issueDate: sameDay },
    });
    await prisma.invoicePayment.create({
      data: { tenantId, invoiceId: a, amount: 20, method: "CASH", status: "PAID" } as any,
    });
    await prisma.invoice.update({ where: { id: a }, data: { status: "PARTIAL" } });
    const memo = await giveMemo(tenantId, customerId, 45);
    expect(await owed(a)).toEqual({ status: "PAID", balance: 0 }); // A first, only its $30 balance
    expect(await owed(b)).toMatchObject({ balance: 35 });
    expect(await noteState(memo.id)).toEqual({ used: 45, status: "APPLIED" });
  }, 30_000);

  it("T4: two memos saved at once for the same customer: no deadlock, no 409, each dollar applied once", async () => {
    const { tenantId, customerId } = await seedTenant("t4", true);
    const old = await seedInvoice(tenantId, customerId, 30, { ageDays: 10 });
    const invN = await seedInvoice(tenantId, customerId, 100, { ageDays: 1 });
    const [m1, m2] = await Promise.all([
      giveMemo(tenantId, customerId, 20, old),
      giveMemo(tenantId, customerId, 40, invN),
    ]);
    const s1 = await noteState(m1.id);
    const s2 = await noteState(m2.id);
    expect(s1.used + s2.used).toBe(60);
    expect((await owed(old)).balance).toBe(0);
    expect((await owed(invN)).balance).toBe(70); // 100 - (60 - 30)
    const allPays = [...(await activePaymentsFor(m1.id)), ...(await activePaymentsFor(m2.id))];
    expect(allPays.reduce((s: number, p: any) => s + Number(p.amount), 0)).toBe(60);
  }, 60_000);
});
