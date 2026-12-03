/**
 * W-1503 A4 (W-1471): the driver's stop payment on the one planner. The stop's payable invoices are locked in ONE
 * id-sorted statement, re-read under the lock, and planned by `planAllocation` in `ALLOCATION_ORDER` (invoice date
 * first). The over-collection advance links to the stop's first written payment row (SA-879 / B839), and stays
 * unlinked when no invoice took money.
 * SAFETY: throwaway `qa-a4stop-<run>-<n>` tenants only (assertTestTenant); afterAll deletes what it made.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { AfterCommit } from "../common/after-commit";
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
import { NumberingService } from "../import/numbering.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");
const RUN = randomUUID().slice(0, 8);
let seq = 0;

async function build(prisma: PrismaService, tenantCtx: TenantContextService) {
  const m = await Test.createTestingModule({
    providers: [
      InvoicesService,
      NumberingService,
      { provide: SellingRestrictionsService, useValue: { assertLinesSellable: jest.fn() } },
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
        useValue: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
      },
    ],
  }).compile();
  return m.get(InvoicesService);
}

describeDb("W-1503 A4: the driver's stop payment on the one planner", () => {
  let ctx: TenantContextService;
  let prisma: PrismaService;
  let invoices: InvoicesService;
  const tenants: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    invoices = await build(prisma, ctx);
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      await prisma.advancePayment.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.invoicePayment
        .deleteMany({ where: { invoice: { tenantId } } })
        .catch(() => undefined);
      await prisma.invoice.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.order.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.paymentCounter.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
      await prisma.customer.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  /**
   * One customer, two delivered orders with one $100 invoice each. `first` is created first but dated LATER
   * (11-20); `backDated` is created second and dated EARLIER (11-10): the case where created order and invoice-date
   * order disagree.
   */
  async function seed(opts: { status?: "SENT" | "PAID" } = {}) {
    seq += 1;
    const slug = assertTestTenant(`qa-a4stop-${RUN}-${seq}`, "delivery-payment-writer.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `A4 ${slug}` } });
    tenants.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: {
        email: `${tenantId}@example.invalid`,
        username: tenantId,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "A4 c", contactName: "A4", tenantId },
    });
    const invoiceOn = async (issueDate: string, createdAt: string, n: string) => {
      const order = await prisma.order.create({
        data: {
          tenantId,
          customerId: customer.id,
          status: "DELIVERED",
          fulfillPath: "ROUTE",
          subtotal: 100,
          tax: 0,
          total: 100,
        },
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-A4-${n}-${randomUUID().slice(0, 6)}`,
          status: opts.status ?? "SENT",
          subtotal: 100,
          total: 100,
          issueDate: new Date(issueDate),
          createdAt: new Date(createdAt),
        },
      });
      return { order, invoice };
    };
    const first = await invoiceOn("2026-11-20T12:00:00Z", "2026-11-01T12:00:00Z", "B");
    const backDated = await invoiceOn("2026-11-10T12:00:00Z", "2026-11-02T12:00:00Z", "A");
    const orderIds = [first.order.id, backDated.order.id];
    const pay = (amount: number, wrap: (tx: any) => any = (tx) => tx) =>
      ctx.run(tenantId, () =>
        prisma.tenantTransaction((tx: any) =>
          invoices.recordDeliveryPaymentInTx(
            wrap(tx),
            new AfterCommit(),
            orderIds,
            amount,
            "CASH",
            null,
            null,
          ),
        ),
      );
    const paidOn = async (invoiceId: string) =>
      (await prisma.invoicePayment.findMany({ where: { invoiceId, status: "PAID" } })).reduce(
        (s, p) => s + Number(p.amount),
        0,
      );
    return { tenantId, first: first.invoice, backDated: backDated.invoice, pay, paidOn };
  }

  it("pays the earlier-dated invoice first (ALLOCATION_ORDER), not the earlier-created one", async () => {
    const s = await seed();
    const r = await s.pay(150);
    expect({
      backDated: await s.paidOn(s.backDated.id),
      first: await s.paidOn(s.first.id),
    }).toEqual({
      backDated: 100,
      first: 50,
    });
    expect(r.invoiceIds).toEqual([s.backDated.id, s.first.id]);
    expect(r).toMatchObject({ applied: 150, excess: 0, advancePaymentId: null });
  });

  it("links the over-collection advance to the stop's first written payment row", async () => {
    const s = await seed();
    const r = await s.pay(250);
    expect(r).toMatchObject({ applied: 200, excess: 50 });
    const advance = await prisma.advancePayment.findUniqueOrThrow({
      where: { id: r.advancePaymentId! },
    });
    expect({ amount: Number(advance.amount), sourcePaymentId: advance.sourcePaymentId }).toEqual({
      amount: 50,
      sourcePaymentId: r.paymentIds[0],
    });
  });

  it("leaves the advance unlinked when no invoice took money", async () => {
    const s = await seed({ status: "PAID" });
    const r = await s.pay(30);
    expect(r).toMatchObject({ applied: 0, excess: 30, paymentIds: [] });
    const advance = await prisma.advancePayment.findUniqueOrThrow({
      where: { id: r.advancePaymentId! },
    });
    expect(advance.sourcePaymentId).toBeNull();
  });

  it("locks the stop's invoices in one id-sorted statement", async () => {
    const s = await seed();
    const locks: { sql: string; ids: unknown[] }[] = [];
    const recording = (tx: any) =>
      new Proxy(tx, {
        get(target, key, recv) {
          const v = Reflect.get(target, key, recv);
          if (key !== "$executeRaw") return typeof v === "function" ? v.bind(target) : v;
          return (strings: TemplateStringsArray, ...values: unknown[]) => {
            const sql = strings.join("?");
            if (/"Invoice"/.test(sql) && /FOR UPDATE/i.test(sql))
              locks.push({ sql, ids: values.flatMap((x: any) => x?.values ?? [x]) });
            return v.call(target, strings, ...values);
          };
        },
      });
    await s.pay(150, recording);
    expect(locks).toHaveLength(1);
    expect(locks[0].sql).toMatch(/ORDER BY id/i);
    const ids = [s.first.id, s.backDated.id].sort();
    expect(locks[0].ids).toEqual(ids);
  });
});
