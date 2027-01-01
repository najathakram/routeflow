/**
 * W-1649: mark a check kept whole as credit (a CHECK advance with no source payment row) bounced, against real Postgres.
 * Run with `npm run local:test:db` or `RUN_DB_SPECS=1` on an `rf_dbspec_*` database.
 *
 * Fixture: a $500 sourceless CHECK advance (reference "1234"); invoice A ($200) is paid from it by the apply path, invoice
 * C ($60) is open. T1-T4 and T6-T9 are the panel's failing tests (decision 2026-12-17); T6 (apply vs bounce) is in this
 * file, observed in both orders.
 *
 * SAFETY: throwaway `qa-w1649-<run>-<n>-<label>` tenants only (`assertTestTenant`); `afterAll` deletes what it made.
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));

import "reflect-metadata";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { TEST_RECORDER } from "../common/testing/test-recorder";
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
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import {
  buildDbPaymentServices,
  makeBarrier,
  prismaPausingAfterFirstRead,
} from "../common/testing/payment-db-harness";
import { recordRefund } from "../refunds/refund-writer";
import { loadAvailableCredit } from "../customers/available-credit";
import { loadAdvanceHistory } from "../customers/advance-history";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { AdvanceBounceController } from "./advance-bounce.controller";
import * as keptCredit from "./kept-credit-undo";
import { TILL_ADMIN } from "../testing/till-user";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILE = "advance-bounce.db.spec.ts";
const RUN_SUFFIX = randomUUID().slice(0, 8);
let tenantSeq = 0;

async function buildInvoices(prisma: PrismaService, tenantCtx: TenantContextService) {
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
  return module.get(InvoicesService);
}

const status = (e: any) => (typeof e?.getStatus === "function" ? e.getStatus() : "ok");
const code = (e: any) => e?.getResponse?.()?.code;
const n = (v: unknown) => Number(v);
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb("W-1649 bounce a check kept whole as credit — real Postgres", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let prismaB: PrismaService;
  let invoices: InvoicesService;
  let controller: AdvanceBounceController;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    prismaB = new PrismaService(tenantCtx);
    await prisma.$connect();
    await prismaB.$connect();
    invoices = await buildInvoices(prisma, tenantCtx);
    controller = new AdvanceBounceController(invoices, prisma);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await prisma?.$disconnect();
    await prismaB?.$disconnect();
    await _resetLockPoolForTests();
  });

  async function cleanupTenant(tenantId: string): Promise<void> {
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
    await prisma.advancePayment.deleteMany({ where: { tenantId } });
    await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } });
    await prisma.invoice.deleteMany({ where: { tenantId } });
    await prisma.customer.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function makeTenant(label: string) {
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w1649-${RUN_SUFFIX}-${tenantSeq}-${label}`, FILE);
    const tenant = await prisma.tenant.create({ data: { slug, name: `W1649 ${slug}` } });
    createdTenantIds.push(tenant.id);
    const buyer = await prisma.user.create({
      data: {
        email: `w1649-${tenant.id}@example.invalid`,
        username: `w1649-${tenant.id}`,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: buyer.id,
        businessName: "acme-w1649",
        contactName: "acme-w1649",
        tenantId: tenant.id,
      },
    });
    return { tenantId: tenant.id, customer };
  }

  /** A $500 sourceless CHECK advance and two invoices: A $200 (paid from the advance, unless `spent` is 0), C $60. */
  async function seed(
    label: string,
    opts: { spent?: number; method?: string; reference?: string | null; extra?: any } = {},
  ) {
    const { tenantId, customer } = await makeTenant(label);
    const invoice = (total: number, st: string) =>
      prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceNumber: `INV-W1649-${randomUUID().slice(0, 8)}`,
          status: st as any,
          subtotal: total,
          total,
        },
      });
    const invA = await invoice(200, "SENT");
    const invC = await invoice(60, "SENT");
    const advance = await prisma.advancePayment.create({
      data: {
        tenantId,
        customerId: customer.id,
        amount: 500,
        balance: 500,
        method: (opts.method ?? "CHECK") as any,
        reference: opts.reference === undefined ? "1234" : opts.reference,
        receivedAt: new Date("2026-11-20T15:00:00Z"),
        ...opts.extra,
      } as any,
    });
    const asTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
    const payments = buildDbPaymentServices(prisma);
    const apply = (invoiceId: string, amount: number, via = payments) =>
      asTenant(() =>
        via.customers.applyAdvancePaymentToInvoice(
          advance.id,
          { invoiceId, amount },
          customer.id,
          TEST_RECORDER,
        ),
      );
    if ((opts.spent ?? 200) > 0) await apply(invA.id, opts.spent ?? 200);
    const bounce = (customerId = customer.id, advanceId = advance.id) =>
      asTenant(() => controller.bounce(customerId, advanceId, TILL_ADMIN as any));
    const impact = () => asTenant(() => controller.impact(customer.id, advance.id));
    const ap = () => prisma.advancePayment.findUniqueOrThrow({ where: { id: advance.id } });
    const inv = (id: string) =>
      prisma.invoice.findUniqueOrThrow({ where: { id }, include: { payments: true } });
    const useOn = (invoiceId: string) =>
      prisma.invoicePayment.findFirst({ where: { invoiceId, method: "ADVANCE" } });
    const audits = (action: string) => prisma.auditLog.findMany({ where: { tenantId, action } });
    return {
      tenantId,
      customer,
      invA,
      invC,
      advance,
      asTenant,
      apply,
      bounce,
      impact,
      ap,
      inv,
      useOn,
      audits,
    };
  }

  it("T1 bounces a kept-whole check: the use is voided SOURCE_BOUNCED, A reopens, the advance is reversed to 0", async () => {
    const s = await seed("t1");
    expect(n((await s.ap()).balance)).toBe(300);
    expect((await s.inv(s.invA.id)).status).toBe("PAID");
    const use = (await s.useOn(s.invA.id))!;
    const res: any = await s.bounce();
    expect((await s.inv(s.invA.id)).status).not.toBe("PAID");
    expect((await prisma.invoicePayment.findUniqueOrThrow({ where: { id: use.id } })).status).toBe(
      "VOID",
    );
    const ap = await s.ap();
    expect(n(ap.balance)).toBe(0);
    expect(ap.reference).toBe("1234:REVERSED");
    expect(ap.notes).toMatch(new RegExp(`check bounced \\(advance ${s.advance.id}\\)$`));
    const voids = await s.audits("payment.voided");
    expect(voids.map((v) => (v.meta as any)?.reason)).toEqual(["SOURCE_BOUNCED"]);
    expect(await s.audits("customer-credit.bounced")).toHaveLength(1);
    expect(await s.audits("customer-credit.reversed")).toHaveLength(0);
    expect(res).toMatchObject({
      voidedUseIds: [use.id],
      skippedUseIds: [],
      reopenedInvoiceCount: 1,
    });
    // The frozen tile now reads the whole $500 (nothing of it is spendable, none of it was refunded).
    const credit = await s.asTenant(() => loadAvailableCredit(prisma.forTenant(), s.customer.id));
    expect(credit.frozenByBouncedCheck).toBe(500);
    const history: any[] = await s.asTenant(() =>
      loadAdvanceHistory(prisma.forTenant() as any, s.customer.id),
    );
    expect(history.map((h) => [h.checkBounced, h.bounceable])).toEqual([[true, false]]);
  }, 60_000);

  it("T2 an advance with no uses bounces (no empty Invoice lock)", async () => {
    const s = await seed("t2", { spent: 0 });
    await s.bounce();
    const ap = await s.ap();
    expect([n(ap.balance), ap.reference]).toEqual([0, "1234:REVERSED"]);
  }, 60_000);

  it("T2b a null reference bounces and stamps :REVERSED", async () => {
    const s = await seed("t2b", { spent: 0, reference: null });
    await s.bounce();
    expect((await s.ap()).reference).toBe(":REVERSED");
  }, 60_000);

  it("T3 a second bounce is refused (409 ADVANCE_REVERSED) and writes nothing", async () => {
    const s = await seed("t3");
    await s.bounce();
    const before = await s.audits("customer-credit.bounced");
    const err: any = await s.bounce().catch((e) => e);
    expect(status(err)).toBe(409);
    expect(code(err)).toBe("ADVANCE_REVERSED");
    expect(await s.audits("customer-credit.bounced")).toHaveLength(before.length);
  }, 60_000);

  it.each([
    ["a CASH advance", { method: "CASH" }],
    ["an imported opening advance", { extra: { legacyDocumentId: "open-1" } }],
    ["a driver door (RUN:) advance", { reference: "RUN:r1:STOP:s1" }],
  ])(
    "T4 refuses %s (400) and writes nothing",
    async (_n, opts) => {
      const s = await seed("t4", { spent: 0, ...(opts as any) });
      const err: any = await s.bounce().catch((e) => e);
      expect(status(err)).toBe(400);
      expect(n((await s.ap()).balance)).toBe(500);
      expect(await s.audits("customer-credit.bounced")).toHaveLength(0);
    },
    60_000,
  );

  it("T4b refuses a sourced check (it is bounced through its payment row)", async () => {
    const s = await seed("t4b", { spent: 0 });
    await prisma.advancePayment.update({
      where: { id: s.advance.id },
      data: { sourcePaymentId: randomUUID() },
    });
    const err: any = await s.bounce().catch((e) => e);
    expect(status(err)).toBe(400);
    expect(n((await s.ap()).balance)).toBe(500);
  }, 60_000);

  it("T6 race (i): the apply holds the lock first; the bounce waits, then undoes it too", async () => {
    const s = await seed("t6i");
    const pause = makeBarrier(1_500);
    const payB = buildDbPaymentServices(
      prismaPausingAfterFirstRead(prismaB, "advancePayment", "findUnique", pause),
    );
    const applying = s.apply(s.invC.id, 60, payB);
    await later(300);
    const [applied, bounced] = await Promise.allSettled([applying, s.bounce()]);
    // eslint-disable-next-line no-console
    console.log(`T6(i) observed: apply ${applied.status}, bounce ${bounced.status}`);
    expect([applied.status, bounced.status]).toEqual(["fulfilled", "fulfilled"]);
    expect((await s.inv(s.invC.id)).status).toBe("SENT");
    expect((await s.inv(s.invA.id)).status).not.toBe("PAID");
    expect(n((await s.ap()).balance)).toBe(0);
  }, 60_000);

  it("T6 race (ii): the bounce holds the lock first; the apply waits, then is refused (4xx) and writes nothing", async () => {
    const s = await seed("t6ii");
    const real = keptCredit.lockKeptCreditInTx;
    jest.spyOn(keptCredit, "lockKeptCreditInTx").mockImplementation(async (tx, plan) => {
      await real(tx, plan);
      await later(1_500);
    });
    const bouncing = s.bounce();
    await later(300);
    const payB = buildDbPaymentServices(prismaB);
    const [applied, bounced] = await Promise.allSettled([s.apply(s.invC.id, 60, payB), bouncing]);
    // eslint-disable-next-line no-console
    console.log(
      `T6(ii) observed: apply ${applied.status} (${(applied as any).reason?.message}), bounce ${bounced.status}`,
    );
    expect(bounced.status).toBe("fulfilled");
    expect(applied.status).toBe("rejected");
    expect(status((applied as any).reason)).toBeGreaterThanOrEqual(400);
    expect(status((applied as any).reason)).toBeLessThan(500);
    expect(await s.useOn(s.invC.id)).toBeNull();
    expect(n((await s.ap()).balance)).toBe(0);
  }, 60_000);

  it("T7 another customer's id, another business's id, and a missing id all give 404; FINANCE guards both routes", async () => {
    const s = await seed("t7", { spent: 0 });
    const other = await seed("t7b", { spent: 0 });
    for (const call of [
      () => s.bounce(other.customer.id, s.advance.id), // right advance, another customer's path
      () => other.bounce(other.customer.id, s.advance.id), // another business's advance, own customer
      () => s.bounce(s.customer.id, randomUUID()),
    ]) {
      const err: any = await call().catch((e) => e);
      expect(status(err)).toBe(404);
    }
    expect(n((await s.ap()).balance)).toBe(500);
    for (const fn of [controller.bounce, controller.impact])
      expect(Reflect.getMetadata(PERMISSION_KEY, fn)).toEqual(["FINANCE"]);
  }, 60_000);

  it("T8 a partly refunded advance: the bounce reverses 300 to 0, bills the 200 paid out, and the frozen tile is what was not paid out", async () => {
    const s = await seed("t8");
    try {
      await s.asTenant(() =>
        recordRefund(prisma, {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          sourceKind: "ADVANCE",
          sourceId: s.advance.id,
          amount: 200,
          tender: "CASH",
          reason: "Customer asked for the kept credit back",
          registerKey: null,
          idempotencyKey: randomUUID(),
          requestedById: "user-admin",
          threshold: 0,
          selfApprove: true,
        }),
      );
      expect(await s.impact()).toMatchObject({
        credit: 500,
        unspent: 100,
        paidOut: 200,
        paidOutBillable: true,
      });
      const res: any = await s.bounce();
      expect(n((await s.ap()).balance)).toBe(0);
      expect(res.advances[0]).toMatchObject({ reconciled: true });
      expect(res.paidBack).toMatchObject({ amount: 200 });
      const charge = await s.inv(res.paidBack.invoice.id);
      expect(charge).toMatchObject({
        status: "SENT",
        feeForPaymentId: `paid-back:${s.advance.id}`,
      });
      expect(n(charge.total)).toBe(200);
      // W-2034 already subtracts paid refunds: 500 kept, 200 paid out, 300 frozen (no bundle needed).
      const credit = await s.asTenant(() => loadAvailableCredit(prisma.forTenant(), s.customer.id));
      expect(credit.frozenByBouncedCheck).toBe(300);
    } finally {
      await prisma.$executeRaw`DELETE FROM "CustomerRefund" WHERE "tenantId" = ${s.tenantId}`;
    }
  }, 60_000);

  it("T9 a use on a WRITTEN_OFF invoice stays and is listed; the advance still freezes", async () => {
    const s = await seed("t9");
    await prisma.invoice.update({ where: { id: s.invA.id }, data: { status: "WRITTEN_OFF" } });
    const use = (await s.useOn(s.invA.id))!;
    const res: any = await s.bounce();
    expect(res.skippedUseIds).toEqual([use.id]);
    expect((await prisma.invoicePayment.findUniqueOrThrow({ where: { id: use.id } })).status).toBe(
      "PAID",
    );
    expect((await s.ap()).reference).toBe("1234:REVERSED");
  }, 60_000);

  it("bounce-impact lists the use on A and the amounts", async () => {
    const s = await seed("impact");
    const use = (await s.useOn(s.invA.id))!;
    const imp: any = await s.impact();
    expect(imp).toMatchObject({ credit: 500, unspent: 300, useCount: 1, invoiceCount: 1 });
    expect(imp.uses.map((u: any) => [u.paymentId, u.amount])).toEqual([[use.id, 200]]);
    expect(imp.paidOut).toBeUndefined(); // nothing left the credit but its use
    expect(n((await s.ap()).balance)).toBe(300); // read-only
  }, 60_000);
});
