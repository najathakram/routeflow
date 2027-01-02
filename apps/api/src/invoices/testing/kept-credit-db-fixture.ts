/**
 * W-1899 PR W1899-1: the one fixture the kept-credit DB specs share (a staff void of money never received, a PATCH void,
 * an amount edit on a receipt that kept credit, a reopen after the credit was reversed). Not a spec: jest's regex skips
 * `.test.ts` in the API, and the writer census pins read it as test code. Real Postgres, throwaway `qa-w1899-*` tenants
 * (`assertTestTenant`), dummy data only; the caller's `afterAll` calls `cleanupTenant` for every id in `tenantIds`.
 *
 * The receipt: a cash row A of `receipt` (default 150) pays invoice A (total 100) and keeps the rest as an advance
 * sourced to row A. Invoice B (total 50) is open, so `applyCredit(B, 50)` spends the kept credit on it.
 */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));

import { Test } from "@nestjs/testing";
import { TEST_RECORDER } from "../../common/testing/test-recorder";
import { roundMoney } from "@routeflow/pricing";
import { randomUUID } from "crypto";
import { InvoicesService } from "../invoices.service";
import { InvoicePdfService } from "../invoice-pdf.service";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { EmailService } from "../../email/email.service";
import { SystemConfigService } from "../../system-config/system-config.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { AuthorizationGuardService } from "../../authorizations/authorization-guard.service";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { MessagingService } from "../../messaging/messaging.service";
import { StorageService } from "../../storage/storage.service";
import { EntitlementsService } from "../../billing/entitlements.service";
import { EntitlementAuthority } from "../../billing/entitlement-authority.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { NumberingService } from "../../import/numbering.service";
import { SellingRestrictionsService } from "../../selling-restrictions/selling-restrictions.service";
import { buildDbPaymentServices } from "../../common/testing/payment-db-harness";
import { TILL_ADMIN } from "../../testing/till-user";

// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

export const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;
export const n = (v: unknown) => Number(v);

export async function buildInvoicesService(
  prisma: PrismaService,
  tenantCtx: TenantContextService,
  commissionSync: jest.Mock = jest.fn().mockResolvedValue(undefined),
) {
  const module = await Test.createTestingModule({
    providers: [
      InvoicesService,
      NumberingService,
      {
        provide: SellingRestrictionsService,
        useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
      },
      { provide: PrismaService, useValue: prisma },
      { provide: TenantContextService, useValue: tenantCtx },
      { provide: RouteFlowGateway, useValue: { emitInvoiceUpdated: jest.fn() } },
      { provide: EmailService, useValue: { sendInvoice: jest.fn(), isEmailConfigured: jest.fn() } },
      { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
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
        useValue: { writeSaleEntries: jest.fn(), reverseInvoiceEntries: jest.fn() },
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
        useValue: {
          putVoidedMoneyBackInTx: jest.fn().mockResolvedValue(null),
          autoApplyOldestCreditsInTx: jest
            .fn()
            .mockResolvedValue({ applied: 0, invoiceStatus: null }),
          releaseInvoiceCreditsInTx: jest.fn().mockResolvedValue([]),
        },
      },
      {
        provide: MessagingService,
        useValue: { notify: jest.fn().mockResolvedValue([]), notifyEvent: jest.fn() },
      },
      { provide: StorageService, useValue: {} },
      { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(false) } },
      { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
      {
        provide: CommissionEngineService,
        useValue: { syncInvoiceCommissionSafe: commissionSync },
      },
    ],
  }).compile();
  return module.get(InvoicesService);
}

/** The real credit-note service over a spec's database, in place of the stub above: applied credit moves as it does live. */
export const realCreditNotes = (prisma: any) =>
  new CreditNotesService(
    prisma,
    { emitInvoiceUpdated: jest.fn() } as any,
    {} as any,
    { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) } as any,
    {} as any,
  );

/**
 * Seeds one fixture row by model name. These rows are test data written straight into the test database, not a payment
 * or advance writer of the product, so they stay out of the writer censuses.
 */
async function seedRow(
  prisma: PrismaService,
  model: "invoicePayment" | "advancePayment",
  data: any,
): Promise<any> {
  return (prisma as any)[model].create({ data });
}

export async function cleanupTenant(prisma: PrismaService, tenantId: string): Promise<void> {
  await prisma.auditLog.deleteMany({ where: { tenantId } });
  // SA-1050 A-1 WIPE: the write-off events go before the invoices they point at (ON DELETE RESTRICT).
  await prisma.invoiceWriteOffEvent.deleteMany({ where: { tenantId } });
  await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
  await prisma.advancePayment.deleteMany({ where: { tenantId } });
  await prisma.creditNote.deleteMany({ where: { tenantId } });
  await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } });
  // W-2375: the tenant is wiped (customers too), so its collections rows go first (RESTRICT FKs).
  await prisma.collectionEntry.deleteMany({ where: { tenantId } });
  await prisma.invoiceFollowUpState.deleteMany({ where: { tenantId } });
  await prisma.customerCollectionState.deleteMany({ where: { tenantId } });
  await prisma.invoice.deleteMany({ where: { tenantId } });
  await prisma.order.deleteMany({ where: { tenantId } });
  await prisma.routeRunStop.deleteMany({ where: { tenantId } });
  await prisma.routeRun.deleteMany({ where: { tenantId } });
  await prisma.routeStop.deleteMany({ where: { tenantId } });
  await prisma.route.deleteMany({ where: { tenantId } });
  await prisma.customer.deleteMany({ where: { tenantId } });
  await prisma.user.deleteMany({ where: { tenantId } });
  await prisma.tenant.delete({ where: { id: tenantId } });
}

export type KeptCreditSeed = Awaited<ReturnType<typeof seedKeptCredit>>;

/** The void body a staff client sends: the reason and, on a written-off invoice, the ack. Cast: master's type has no reason. */
export const body = (reason?: "STAFF_VOID" | "MISAPPLIED", ack = false) =>
  ({ ...(reason ? { reason } : {}), ...(ack ? { ackWriteOffGrow: true } : {}) }) as any;

export async function seedKeptCredit(
  ctx: {
    prisma: PrismaService;
    tenantCtx: TenantContextService;
    invoices: InvoicesService;
    tenantIds: string[];
    commissionSync?: jest.Mock;
  },
  label: string,
  opts: { receipt?: number; extraLeg?: { total: number; amount: number } } = {},
) {
  const { prisma, tenantCtx, invoices } = ctx;
  tenantSeq += 1;
  const slug = assertTestTenant(`qa-w1899-${RUN_SUFFIX}-${tenantSeq}-${label}`, "kept-credit");
  const tenant = await prisma.tenant.create({ data: { slug, name: `W1899 ${slug}` } });
  ctx.tenantIds.push(tenant.id);
  const tenantId = tenant.id;
  const buyer = await prisma.user.create({
    data: {
      email: `w1899-${tenantId}@example.invalid`,
      username: `w1899-${tenantId}`,
      role: "CUSTOMER",
      tenantId,
    },
  });
  const customer = await prisma.customer.create({
    data: { userId: buyer.id, businessName: "acme-w1899", contactName: "acme-w1899", tenantId },
  });
  const invoice = (total: number, st: string, extra: Record<string, unknown> = {}) =>
    prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-W1899-${randomUUID().slice(0, 8)}`,
        status: st as any,
        subtotal: total,
        total,
        ...extra,
      },
    });
  const receipt = opts.receipt ?? 150;
  const legA = 100;
  const kept = receipt - legA - (opts.extraLeg?.amount ?? 0);
  const invA = await invoice(100, "PAID");
  const invB = await invoice(50, "SENT");
  const invC = opts.extraLeg ? await invoice(opts.extraLeg.total, "PAID") : null;
  const paidAt = new Date("2026-11-20T15:00:00Z");
  const groupId = opts.extraLeg ? randomUUID() : null;
  const row = (invoiceId: string, amount: number, over: Record<string, unknown> = {}) =>
    seedRow(prisma, "invoicePayment", {
      tenantId,
      invoiceId,
      amount,
      method: "CASH",
      paidAt,
      status: "PAID",
      paymentGroupId: groupId,
      ...over,
    });
  const rowA = await row(invA.id, legA);
  const rowC = invC ? await row(invC.id, opts.extraLeg!.amount) : null;
  const advance = kept
    ? await seedRow(prisma, "advancePayment", {
        tenantId,
        customerId: customer.id,
        amount: kept,
        balance: kept,
        method: "CASH",
        receivedAt: paidAt,
        sourcePaymentId: rowA.id,
      })
    : null;
  const asTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
  const payments = buildDbPaymentServices(prisma);
  const applyCredit = (invoiceId: string, amount: number) =>
    asTenant(() =>
      payments.customers.applyAdvancePaymentToInvoice(
        advance!.id,
        { invoiceId, amount },
        customer.id,
        TEST_RECORDER,
      ),
    );
  const voidRow = (inv: { id: string }, pay: { id: string }, reason?: any, ack = false) =>
    asTenant(() => invoices.voidPayment(inv.id, pay.id, TILL_ADMIN as any, body(reason, ack)));
  /** The error a call throws, as `{ status, response }`, or `null` when it did not throw. */
  const refused = async (run: () => Promise<unknown>) => {
    try {
      await run();
      return null;
    } catch (e: any) {
      return { status: e?.getStatus?.() ?? "n/a", response: e?.getResponse?.() ?? String(e) };
    }
  };
  const pay = (id: string) => prisma.invoicePayment.findUniqueOrThrow({ where: { id } });
  const inv = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id } });
  const ap = () => prisma.advancePayment.findUniqueOrThrow({ where: { id: advance!.id } });
  const useOn = (invoiceId: string) =>
    prisma.invoicePayment.findFirst({ where: { invoiceId, method: "ADVANCE" } });
  /** What the customer owes: Σ over the tenant's invoices of total less confirmed payments. */
  const owes = async () => {
    const rows = await prisma.invoice.findMany({
      where: { tenantId, status: { notIn: ["VOID", "WRITTEN_OFF"] as any } },
      include: { payments: { where: { status: "PAID" } } },
    });
    return rows.reduce(
      (s, i) =>
        roundMoney(
          s + roundMoney(n(i.total)) - i.payments.reduce((p, r) => roundMoney(p + n(r.amount)), 0),
        ),
      0,
    );
  };
  return {
    tenantId,
    customer,
    invA,
    invB,
    invC,
    rowA,
    rowC,
    advance,
    asTenant,
    applyCredit,
    voidRow,
    refused,
    pay,
    inv,
    ap,
    useOn,
    owes,
    invoices,
    groupId,
  };
}
