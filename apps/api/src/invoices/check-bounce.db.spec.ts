/**
 * W-1473 C3 (R-834): a check bounce freezes the credit kept from the check and undoes its uses, against real Postgres.
 * Run with `npm run local:test:db` or `RUN_DB_SPECS=1` on an `rf_dbspec_*` database.
 *
 * Fixture: a $500 CHECK group pays invoice A $250 and invoice B $150 and keeps $100 as an advance (source = row A);
 * invoice C ($60) is open. T1-T8, T11 and T13-T16 are the brief's failing tests as amended (R-834 amendment 1: only the
 * clicked row bounces; A2/T12 withdrawn); T9b pins one retry on an injected 40P01, T10b the null stamp end to end.
 *
 * SAFETY: throwaway `qa-c3-<run>-<n>-<label>` tenants only (`assertTestTenant`); `afterAll` deletes what it made.
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));

import { recordRefund } from "../refunds/refund-writer";
import { Test } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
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
import { NumberingService } from "../import/numbering.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { _resetLockPoolForTests } from "../common/db-locks";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import {
  buildDbPaymentServices,
  makeBarrier,
  prismaPausingAfterFirstRead,
} from "../common/testing/payment-db-harness";
import { filterAvailableAdvances, loadAvailableCredit } from "../customers/available-credit";
import { counterPay } from "./counter-payment-guard";
import * as keptCredit from "./kept-credit-undo";
import { goneCreditUses } from "./payment-void-tx";
import { TILL_ADMIN } from "../testing/till-user";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const FILE = "check-bounce.db.spec.ts";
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
const n = (v: unknown) => Number(v);

/** The trail pick: the bounce appends one note line to the advance (readers never parse it; it is for staff). */
const noteLine = (paymentId: string) =>
  new RegExp(`^REVERSED \\d{4}-\\d{2}-\\d{2}T[\\d:.]+Z: check bounced \\(payment ${paymentId}\\)$`);
const lastNote = (notes: string | null | undefined) => (notes ?? "").split("\n").pop();

describeDb("W-1473 C3 a check bounce freezes its kept credit — real Postgres", () => {
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let prismaB: PrismaService;
  let invoices: InvoicesService;
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    prismaB = new PrismaService(tenantCtx);
    await prisma.$connect();
    await prismaB.$connect();
    invoices = await buildInvoices(prisma, tenantCtx);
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
    await prisma.invoiceWriteOffEvent.deleteMany({ where: { tenantId } });
    await prisma.invoicePayment.deleteMany({ where: { invoice: { tenantId } } });
    await prisma.advancePayment.deleteMany({ where: { tenantId } });
    await prisma.creditNote.deleteMany({ where: { tenantId } });
    await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId } } });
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

  /**
   * The $500 check: row A pays invoice A $250, row B pays invoice B $150, $100 kept as an advance sourced to row A.
   * `opts.excess` 0 is T8's $400 check with no advance.
   */
  async function seed(label: string, opts: { excess?: number; ref?: string | null } = {}) {
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-c3-${RUN_SUFFIX}-${tenantSeq}-${label}`, FILE);
    const tenant = await prisma.tenant.create({ data: { slug, name: `C3 ${slug}` } });
    createdTenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const buyer = await prisma.user.create({
      data: {
        email: `c3-${tenantId}@example.invalid`,
        username: `c3-${tenantId}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await prisma.customer.create({
      data: { userId: buyer.id, businessName: "acme-c3", contactName: "acme-c3", tenantId },
    });
    const invoice = (total: number, st: string, extra: Record<string, unknown> = {}) =>
      prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceNumber: `INV-C3-${randomUUID().slice(0, 8)}`,
          status: st as any,
          subtotal: total,
          total,
          ...extra,
        },
      });
    const invA = await invoice(250, "PAID");
    const invB = await invoice(150, "PAID");
    const invC = await invoice(60, "SENT");
    const groupId = randomUUID();
    const ref = opts.ref === undefined ? "CHK 1001" : opts.ref;
    const paidAt = new Date("2026-11-20T15:00:00Z");
    const row = (invoiceId: string, amount: number, over: Record<string, unknown> = {}) =>
      prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId,
          amount,
          method: "CHECK",
          reference: ref,
          paidAt,
          status: "PAID",
          paymentGroupId: groupId,
          ...over,
        } as any,
      });
    const rowA = await row(invA.id, 250);
    const rowB = await row(invB.id, 150);
    const excess = opts.excess ?? 100;
    const advance = excess
      ? await prisma.advancePayment.create({
          data: {
            tenantId,
            customerId: customer.id,
            amount: excess,
            balance: excess,
            method: "CHECK",
            reference: ref,
            receivedAt: paidAt,
            sourcePaymentId: rowA.id,
          } as any,
        })
      : null;
    const asTenant = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
    const payments = buildDbPaymentServices(prisma);
    const apply = (invoiceId: string, amount: number) =>
      asTenant(() =>
        payments.customers.applyAdvancePaymentToInvoice(
          advance!.id,
          { invoiceId, amount },
          customer.id,
          TEST_RECORDER,
        ),
      );
    const bounce = (inv: { id: string }, pay: { id: string }, fee = 25) =>
      asTenant(() =>
        invoices.setCheckStatus(
          inv.id,
          pay.id,
          { status: "BOUNCED", nsfFeeAmount: fee } as any,
          TILL_ADMIN as any,
        ),
      );
    const pay = (id: string) => prisma.invoicePayment.findUniqueOrThrow({ where: { id } });
    const inv = (id: string) =>
      prisma.invoice.findUniqueOrThrow({ where: { id }, include: { payments: true } });
    const ap = () => prisma.advancePayment.findUniqueOrThrow({ where: { id: advance!.id } });
    const feeLines = () =>
      prisma.invoiceItem.findMany({
        where: { invoice: { tenantId }, systemKind: "NSF_FEE" as any },
        select: { invoiceId: true, subtotal: true },
      });
    const confirmed = async (...ids: string[]) => {
      const rows = await prisma.invoicePayment.findMany({
        where: { invoiceId: { in: ids }, status: "PAID" },
      });
      return Math.round(rows.reduce((s, r) => s + n(r.amount) * 100, 0)) / 100;
    };
    const useOn = (invoiceId: string) =>
      prisma.invoicePayment.findFirst({ where: { invoiceId, method: "ADVANCE" } });
    return {
      tenantId,
      customer,
      invA,
      invB,
      invC,
      invoice,
      rowA,
      rowB,
      advance,
      asTenant,
      apply,
      bounce,
      pay,
      inv,
      ap,
      feeLines,
      confirmed,
      useOn,
      groupId,
    };
  }

  /** Every figure the brief asks to observe, in one object so a red run prints them all at once. */
  async function snapshot(s: Awaited<ReturnType<typeof seed>>) {
    const [a, b, c, ap, fees] = await Promise.all([
      s.pay(s.rowA.id),
      s.pay(s.rowB.id),
      s.inv(s.invC.id),
      s.advance ? s.ap() : null,
      s.feeLines(),
    ]);
    return {
      rowA: `${a.status}/${a.checkStatus ?? "-"}`,
      rowB: `${b.status}/${b.checkStatus ?? "-"}`,
      invC: c.status,
      advanceBalance: ap ? n(ap.balance) : null,
      advanceRef: ap?.reference ?? null,
      fees: fees.map((f) => ({ invoiceId: f.invoiceId, fee: n(f.subtotal) })),
    };
  }

  it("T1 freeze: bouncing row A reverses the advance to 0 and nothing offers it", async () => {
    const s = await seed("t1");
    await s.bounce(s.invA, s.rowA);
    const snap = await snapshot(s);
    expect(snap.advanceBalance).toBe(0);
    expect(snap.advanceRef).toBe("CHK 1001:REVERSED");
    expect(lastNote((await s.ap()).notes)).toMatch(noteLine(s.rowA.id));
    const offered = await s.asTenant(async () =>
      filterAvailableAdvances(prisma.forTenant(), [await s.ap()]),
    );
    expect(offered.filter((a) => n(a.balance) > 0)).toHaveLength(0);
  }, 60_000);

  it("SA-1552: a bounce after its kept credit was paid out in cash still goes through and bills the 30.00 again (W-3415)", async () => {
    const s = await seed("refunded");
    try {
      await s.asTenant(() =>
        recordRefund(prisma, {
          tenantId: s.tenantId,
          customerId: s.customer.id,
          sourceKind: "ADVANCE",
          sourceId: s.advance!.id,
          amount: 30,
          tender: "CASH",
          reason: "Customer asked for the kept credit back",
          registerKey: null,
          idempotencyKey: randomUUID(),
          requestedById: "user-admin",
          threshold: 0,
          selfApprove: true,
        }),
      );
      await s.bounce(s.invA, s.rowA);
      expect((await s.pay(s.rowA.id)).status).toBe("VOID");
      expect(n((await s.ap()).balance)).toBe(0);
      // W-2034: 100.00 was kept and 30.00 paid out, so 70.00 is frozen, not 100.00
      const credit = await s.asTenant(() => loadAvailableCredit(prisma.forTenant(), s.customer.id));
      expect(credit.frozenByBouncedCheck).toBe(70);
      const charges = await prisma.invoice.findMany({
        where: { tenantId: s.tenantId, feeForPaymentId: `paid-back:${s.rowA.id}` },
      });
      expect(charges.map((c) => [c.status, n(c.total)])).toEqual([["SENT", 30]]);
    } finally {
      await prisma.$executeRaw`DELETE FROM "CustomerRefund" WHERE "tenantId" = ${s.tenantId}`;
    }
  }, 60_000);

  it("T2 undo: the $60 use is voided (SOURCE_BOUNCED), C reopens, the advance 40 -> 100 -> 0", async () => {
    const s = await seed("t2");
    await s.apply(s.invC.id, 60);
    expect((await s.inv(s.invC.id)).status).toBe("PAID");
    expect(n((await s.ap()).balance)).toBe(40);
    const use = await s.useOn(s.invC.id);
    const res: any = await s.bounce(s.invA, s.rowA);
    const snap = await snapshot(s);
    expect({ use: (await s.pay(use!.id)).status, invC: snap.invC }).toEqual({
      use: "VOID",
      invC: "SENT",
    });
    expect(snap.advanceBalance).toBe(0);
    expect(snap.advanceRef).toBe("CHK 1001:REVERSED");
    const voids = await prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action: "payment.voided", entityId: use!.id },
    });
    expect(voids.map((v) => (v.meta as any)?.reason)).toEqual(["SOURCE_BOUNCED"]);
    expect(res.check).toMatchObject({ voidedUseIds: [use!.id], skippedUseIds: [] });
    expect(res.check.advances).toEqual([
      expect.objectContaining({ reconciled: true, expected: 40, actual: 40 }),
    ]);
    // Conservation: nothing confirmed is left on A + C; B's own row is untouched (amendment 1: only the clicked row).
    expect(await s.confirmed(s.invA.id, s.invC.id)).toBe(0);
    expect(await s.confirmed(s.invB.id)).toBe(150);
  }, 60_000);

  it("T3 bouncing row B (not the source) bounces B only; A stays PAID; the advance is reversed", async () => {
    const s = await seed("t3");
    const res: any = await s.bounce(s.invB, s.rowB);
    const snap = await snapshot(s);
    // R-834 amendment 1 (B): only the clicked row bounces (SA-1208 M1-02 kept: every VOID stays per row).
    expect({ rowA: snap.rowA, rowB: snap.rowB }).toEqual({ rowA: "PAID/-", rowB: "VOID/BOUNCED" });
    expect(snap.fees).toEqual([{ invoiceId: s.invB.id, fee: 25 }]);
    expect(snap.advanceBalance).toBe(0);
    expect(snap.advanceRef).toBe("CHK 1001:REVERSED");
    expect(res.check.bouncedIds).toEqual([s.rowB.id]);
    expect((await s.inv(s.invA.id)).status).toBe("PAID");
    expect(lastNote((await s.ap()).notes)).toMatch(noteLine(s.rowB.id));
  }, 60_000);

  it("T4 double bounce of one row: the second is refused, no second fee, the advance untouched", async () => {
    const s = await seed("t4");
    await s.bounce(s.invA, s.rowA);
    const before = await snapshot(s);
    const err = await s.bounce(s.invA, s.rowA).catch((e) => e);
    expect(status(err)).toBe(400);
    expect(await snapshot(s)).toEqual(before);
    expect((await s.feeLines()).length).toBe(1);
  }, 60_000);

  it("T4b bounce B then A: A bounces with its own fee (owner box), the frozen advance is not touched again", async () => {
    const s = await seed("t4b");
    await s.bounce(s.invB, s.rowB);
    const frozen = await s.ap();
    const res: any = await s.bounce(s.invA, s.rowA);
    expect((await s.feeLines()).map((f) => f.invoiceId).sort()).toEqual(
      [s.invA.id, s.invB.id].sort(),
    );
    const ap = await s.ap();
    expect({ balance: n(ap.balance), ref: ap.reference }).toEqual({
      balance: 0,
      ref: frozen.reference,
    });
    expect(res.check.advances).toEqual([expect.objectContaining({ alreadyFrozen: true })]);
  }, 60_000);

  /** T5: the $60 apply to C on its own connection, optionally pausing inside its transaction (holding the lock). */
  function applyOnB(s: Awaited<ReturnType<typeof seed>>, pause?: ReturnType<typeof makeBarrier>) {
    const db = pause
      ? prismaPausingAfterFirstRead(prismaB, "advancePayment", "findUnique", pause)
      : prismaB;
    const payB = buildDbPaymentServices(db);
    return s.asTenant(() =>
      payB.customers.applyAdvancePaymentToInvoice(
        s.advance!.id,
        { invoiceId: s.invC.id, amount: 60 },
        s.customer.id,
        TEST_RECORDER,
      ),
    );
  }
  const later = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const why = (e: any) => e?.getResponse?.()?.code ?? e?.getResponse?.()?.message ?? e?.message;

  it("T5 race (i): the apply holds the lock first; the bounce waits, then undoes it", async () => {
    const s = await seed("t5i");
    const applying = applyOnB(s, makeBarrier(1_500)); // pauses 1.5 s inside its transaction, lock held
    await later(300);
    const [applied, bounced] = await Promise.allSettled([applying, s.bounce(s.invA, s.rowA)]);
    // eslint-disable-next-line no-console
    console.log(
      `T5(i) observed: apply ${applied.status}, bounce ${bounced.status}`,
      why((bounced as any).reason ?? (applied as any).reason),
    );
    expect([applied.status, bounced.status]).toEqual(["fulfilled", "fulfilled"]);
    const use = await s.useOn(s.invC.id);
    expect((await s.pay(use!.id)).status).toBe("VOID");
    const snap = await snapshot(s);
    expect({ invC: snap.invC, balance: snap.advanceBalance }).toEqual({ invC: "SENT", balance: 0 });
    expect(await s.confirmed(s.invA.id, s.invC.id)).toBe(0);
    expect(await s.confirmed(s.invB.id)).toBe(150);
  }, 60_000);

  it("T5 race (ii): the bounce holds the lock first; the apply waits, then is refused (4xx) and writes nothing", async () => {
    const s = await seed("t5ii");
    const real = keptCredit.lockKeptCreditInTx;
    jest.spyOn(keptCredit, "lockKeptCreditInTx").mockImplementation(async (tx, plan) => {
      await real(tx, plan);
      await later(1_500); // hold the transaction (and the customer lock) while the apply arrives
    });
    const bouncing = s.bounce(s.invA, s.rowA);
    await later(300);
    const [applied, bounced] = await Promise.allSettled([applyOnB(s), bouncing]);
    // eslint-disable-next-line no-console
    console.log(
      `T5(ii) observed: apply ${applied.status} (${why((applied as any).reason)}), bounce ${bounced.status}`,
    );
    expect(bounced.status).toBe("fulfilled");
    // R-834 amendment 1: the apply's existing plain 400 is the refusal (no new code); it writes nothing.
    expect(applied.status).toBe("rejected");
    const refused = (applied as any).reason;
    expect(status(refused)).toBeGreaterThanOrEqual(400);
    expect(status(refused)).toBeLessThan(500);
    expect(refused.message).toBe("Advance payment has no remaining balance");
    expect(await s.useOn(s.invC.id)).toBeNull();
    const snap = await snapshot(s);
    expect({ invC: snap.invC, balance: snap.advanceBalance }).toEqual({ invC: "SENT", balance: 0 });
    expect(n((await s.inv(s.invC.id)).total)).toBe(60);
    expect(await s.confirmed(s.invC.id)).toBe(0);
  }, 60_000);

  it("T6 divergence: a corrupt balance (90, no use) still bounces, reverses to 0, reports reconciled false", async () => {
    const s = await seed("t6");
    await prisma.advancePayment.update({ where: { id: s.advance!.id }, data: { balance: 90 } });
    const res: any = await s.bounce(s.invA, s.rowA);
    expect(n((await s.ap()).balance)).toBe(0);
    expect(res.check.advances).toEqual([
      expect.objectContaining({ reconciled: false, expected: 100, actual: 90 }),
    ]);
  }, 60_000);

  it("T7 a credit note applied to A stays applied", async () => {
    const s = await seed("t7");
    const cn = await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        creditNoteNumber: `CN-C3-${randomUUID().slice(0, 8)}`,
        amount: 30,
        amountUsed: 30,
        status: "APPLIED",
      },
    });
    const cnRow = await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invA.id,
        amount: 30,
        method: "CREDIT_NOTE",
        creditNoteId: cn.id,
        paidAt: new Date("2026-11-21T15:00:00Z"),
        status: "PAID",
      } as any,
    });
    await s.bounce(s.invA, s.rowA);
    expect((await s.pay(cnRow.id)).status).toBe("PAID");
    const after = await prisma.creditNote.findUniqueOrThrow({ where: { id: cn.id } });
    expect({ used: n(after.amountUsed), status: after.status }).toEqual({
      used: 30,
      status: "APPLIED",
    });
  }, 60_000);

  it("T8 no advance: a $400 check bounced on row B bounces B only and writes no advance", async () => {
    const s = await seed("t8", { excess: 0 });
    const res: any = await s.bounce(s.invB, s.rowB);
    const snap = await snapshot(s);
    expect({ rowA: snap.rowA, rowB: snap.rowB }).toEqual({ rowA: "PAID/-", rowB: "VOID/BOUNCED" });
    expect(await prisma.advancePayment.count({ where: { tenantId: s.tenantId } })).toBe(0);
    expect(res.check.advances).toEqual([]);
  }, 60_000);

  it("T9b one injected 40P01 is retried and the bounce lands once", async () => {
    const s = await seed("t9b");
    const real = keptCredit.lockKeptCreditInTx;
    const spy = jest
      .spyOn(keptCredit, "lockKeptCreditInTx")
      .mockImplementationOnce(async () => {
        throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
      })
      .mockImplementation(real);
    await s.bounce(s.invA, s.rowA);
    expect(spy).toHaveBeenCalledTimes(2);
    expect((await s.feeLines()).length).toBe(1);
    expect(n((await s.ap()).balance)).toBe(0);
  }, 60_000);

  it("T11 a plain staff void of the $60 use credits the advance back and does not reverse it", async () => {
    const s = await seed("t11");
    await s.apply(s.invC.id, 60);
    const use = await s.useOn(s.invC.id);
    await s.asTenant(() => invoices.voidPayment(s.invC.id, use!.id, TILL_ADMIN as any));
    const ap = await s.ap();
    expect({ balance: n(ap.balance), ref: ap.reference }).toEqual({
      balance: 100,
      ref: "CHK 1001",
    });
  }, 60_000);

  it("T10b a check with no reference: the advance reverses to ':REVERSED'", async () => {
    const s = await seed("t10b", { ref: null });
    await s.bounce(s.invB, s.rowB);
    expect((await s.pay(s.rowA.id)).status).toBe("PAID");
    expect((await s.ap()).reference).toBe(":REVERSED");
  }, 60_000);

  it("T13 row A voided earlier: bouncing row B still reverses the advance", async () => {
    const s = await seed("t13");
    await prisma.invoicePayment.update({ where: { id: s.rowA.id }, data: { status: "VOID" } });
    await s.bounce(s.invB, s.rowB);
    const ap = await s.ap();
    expect(n(ap.balance)).toBe(0);
    expect(lastNote(ap.notes)).toMatch(noteLine(s.rowB.id));
  }, 60_000);

  it("T14 a use on a PICKUP-order invoice: its till scope's close lock is taken (A1)", async () => {
    const s = await seed("t14");
    const order = await prisma.order.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        status: "DELIVERED" as any,
        total: 60,
        fulfillPath: "PICKUP",
      } as any,
    });
    await prisma.invoice.update({ where: { id: s.invC.id }, data: { orderId: order.id } });
    await s.apply(s.invC.id, 60);
    const use = await s.useOn(s.invC.id);
    const lockSpy = jest.spyOn(counterPay, "lock");
    await s.bounce(s.invA, s.rowA);
    const scoped = lockSpy.mock.calls.map((c) => (c[1] as any)?.orderId).filter(Boolean);
    expect(scoped).toContain(order.id);
    expect((await s.pay(use!.id)).status).toBe("VOID");
  }, 60_000);

  it("T15 a use on a run-stop invoice whose RUN advance was spent: the bounce goes through and leaves the RUN advance alone (W-1899 B306 slice)", async () => {
    const s = await seed("t15");
    const route = await prisma.route.create({
      data: { tenantId: s.tenantId, name: `C3 ${RUN_SUFFIX}` },
    });
    const stop = await prisma.routeStop.create({
      data: { tenantId: s.tenantId, routeId: route.id, customerId: s.customer.id, stopNumber: 1 },
    });
    const run = await prisma.routeRun.create({
      data: {
        tenantId: s.tenantId,
        routeId: route.id,
        scheduledDate: new Date("2026-11-20T12:00:00Z"),
      },
    });
    const runStop = await prisma.routeRunStop.create({
      data: { tenantId: s.tenantId, routeRunId: run.id, routeStopId: stop.id, stopNumber: 1 },
    });
    const order = await prisma.order.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        status: "DELIVERED" as any,
        total: 60,
        routeRunId: run.id,
        routeRunStopId: runStop.id,
      } as any,
    });
    await prisma.invoice.update({ where: { id: s.invC.id }, data: { orderId: order.id } });
    await s.apply(s.invC.id, 60);
    const runAdvance = await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customer.id,
        amount: 20,
        balance: 10,
        method: "CASH",
        reference: `RUN:${run.id}:STOP:${runStop.id}`,
        receivedAt: new Date("2026-11-20T18:00:00Z"),
      } as any,
    });
    // W-1899 (B306 slice): voiding an ADVANCE use never touches the stop's door advance, so a spent RUN advance no
    // longer blocks the bounce (before: 400 "already been applied" from the door-advance reversal).
    const use = await s.useOn(s.invC.id);
    await s.bounce(s.invA, s.rowA);
    const runAfter = await prisma.advancePayment.findUniqueOrThrow({
      where: { id: runAdvance.id },
    });
    expect(n(runAfter.balance)).toBe(10);
    expect(runAfter.reference ?? "").not.toMatch(/:REVERSED$/);
    // The use is voided, its invoice is reopened, and the receipt's kept credit is frozen.
    expect((await s.pay(use!.id)).status).toBe("VOID");
    expect((await s.inv(s.invC.id)).status).not.toBe("PAID");
    expect(n((await s.ap()).balance)).toBe(0);
    expect((await s.ap()).reference ?? "").toMatch(/:REVERSED$/);
  }, 60_000);

  it("T16 a use on a WRITTEN_OFF invoice is left in place and listed; the advance still freezes", async () => {
    const s = await seed("t16");
    await s.apply(s.invC.id, 60);
    const use = await s.useOn(s.invC.id);
    await prisma.invoice.update({ where: { id: s.invC.id }, data: { status: "WRITTEN_OFF" } });
    const res: any = await s.bounce(s.invA, s.rowA);
    expect((await s.pay(use!.id)).status).toBe("PAID");
    expect(res.check).toMatchObject({ skippedUseIds: [use!.id], voidedUseIds: [] });
    expect(n((await s.ap()).balance)).toBe(0);
  }, 60_000);

  it("T17 W-3625: taking that write-off back undoes the use: the whole invoice is owed, the credit stays gone", async () => {
    const s = await seed("t17");
    await s.apply(s.invC.id, 40);
    const use = await s.useOn(s.invC.id);
    await s.asTenant(() => invoices.writeOff(s.invC.id, { reason: "closed" }, null));
    await s.bounce(s.invA, s.rowA);
    expect((await s.asTenant(() => goneCreditUses(prisma, s.invC.id))).map((u) => u.id)).toEqual([
      use!.id,
    ]);
    const open: any = await s.asTenant(() =>
      invoices.reinstate(s.invC.id, { reason: "pays after all" }, null),
    );
    expect(open.status).toBe("SENT");
    expect(await s.pay(use!.id)).toMatchObject({ status: "VOID", voidReason: "SOURCE_BOUNCED" });
    expect(await s.confirmed(s.invC.id)).toBe(0); // 60.00 is owed again, not 20.00
    expect(n((await s.ap()).balance)).toBe(0);
    const events = await prisma.invoiceWriteOffEvent.findMany({
      where: { invoiceId: s.invC.id },
      orderBy: { createdAt: "asc" },
    });
    expect(events.map((e) => n(e.amount))).toEqual([20, -20]);
    const voided = await prisma.auditLog.count({
      where: { tenantId: s.tenantId, action: "payment.voided", entityId: use!.id },
    });
    expect(voided).toBe(1);
    // History: 20.00 comes off the write-off, 60.00 is what the invoice asks for now
    const story: any = await prisma.auditLog.findFirst({
      where: { tenantId: s.tenantId, action: "invoice.reinstated", entityId: s.invC.id },
    });
    expect(JSON.stringify(story)).toContain('"writtenOff":20');
    expect(JSON.stringify(story)).toContain('"balanceDue":60');
  }, 60_000);

  it("T18 W-3625: credit that is still good stays on the invoice when the write-off is taken back", async () => {
    const s = await seed("t18");
    await s.apply(s.invC.id, 40);
    await s.asTenant(() => invoices.writeOff(s.invC.id, { reason: "closed" }, null));
    const open: any = await s.asTenant(() =>
      invoices.reinstate(s.invC.id, { reason: "pays after all" }, null),
    );
    expect(open.status).toBe("PARTIAL");
    expect(await s.confirmed(s.invC.id)).toBe(40);
  }, 60_000);
});
