/**
 * W-1503 A4 (W-1471): the driver's stop payment on the one planner. The stop's payable invoices are locked in ONE
 * id-sorted statement, re-read under the lock, and planned by `planAllocation` in `ALLOCATION_ORDER` (invoice date
 * first). The over-collection advance links to the stop's first written payment row (SA-879 / B839, W-1899 D2), and stays
 * unlinked when no invoice took money. A one-customer stop that writes 2 or more rows shares one `paymentGroupId`
 * (W-1899 D2), so a void or a bounce of the receipt finds the credit it kept and takes it back.
 * SAFETY: throwaway `qa-a4stop-<run>-<n>` tenants only (assertTestTenant); afterAll deletes what it made.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));

import { Test } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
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
import { filterAvailableAdvances } from "../customers/available-credit";
import { readReceiptGroup } from "./payment-receipt-group";
import { _resetLockPoolForTests } from "../common/db-locks";
import { TILL_ADMIN } from "../testing/till-user";
import { recorderOf, type PaymentRecorder } from "./payment-row-writer";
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
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.advancePayment.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.invoicePayment
        .deleteMany({ where: { invoice: { tenantId } } })
        .catch(() => undefined);
      await prisma.invoice.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.order.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.routeRunStop.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.routeRun.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.routeStop.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.route.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.paymentCounter.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
      await prisma.customer.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
    await _resetLockPoolForTests(); // the staff void takes the order-merge advisory lock
  });

  /**
   * One customer, two delivered orders with one $100 invoice each. `first` is created first but dated LATER
   * (11-20); `backDated` is created second and dated EARLIER (11-10): the case where created order and invoice-date
   * order disagree. `onStop`: both orders sit on one run stop and the payment carries that stop (B306 reference).
   * `single`: only the `first` invoice exists (a one-row collection). `twoCustomers`: the earlier-dated invoice belongs
   * to a second customer (a multi-customer stop, which writes no group and no advance).
   */
  async function seed(
    opts: {
      status?: "DRAFT" | "SENT" | "PAID";
      onStop?: boolean;
      single?: boolean;
      twoCustomers?: boolean;
    } = {},
  ) {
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
    let other = customer;
    if (opts.twoCustomers) {
      const user2 = await prisma.user.create({
        data: {
          email: `${tenantId}-2@example.invalid`,
          username: `${tenantId}-2`,
          role: "CUSTOMER",
          tenantId,
        },
      });
      other = await prisma.customer.create({
        data: { userId: user2.id, businessName: "A4 c2", contactName: "A4b", tenantId },
      });
    }
    let stop: { runId: string; stopId: string } | undefined;
    if (opts.onStop) {
      const route = await prisma.route.create({ data: { name: "A4 r", tenantId } });
      const routeStop = await prisma.routeStop.create({
        data: { routeId: route.id, customerId: customer.id, stopNumber: 1, tenantId },
      });
      const run = await prisma.routeRun.create({
        data: { routeId: route.id, scheduledDate: new Date("2026-11-20T12:00:00Z"), tenantId },
      });
      const runStop = await prisma.routeRunStop.create({
        data: {
          routeRunId: run.id,
          routeStopId: routeStop.id,
          customerId: customer.id,
          stopNumber: 1,
          tenantId,
        },
      });
      stop = { runId: run.id, stopId: runStop.id };
    }
    const invoiceOn = async (
      issueDate: string,
      createdAt: string,
      n: string,
      owner: { id: string } = customer,
    ) => {
      const order = await prisma.order.create({
        data: {
          ...(stop ? { routeRunId: stop.runId, routeRunStopId: stop.stopId } : {}),
          tenantId,
          customerId: owner.id,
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
          customerId: owner.id,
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
    const backDated = opts.single
      ? first
      : await invoiceOn("2026-11-10T12:00:00Z", "2026-11-02T12:00:00Z", "A", other);
    const orderIds = opts.single ? [first.order.id] : [first.order.id, backDated.order.id];
    const pay = (
      amount: number,
      wrap: (tx: any) => any = (tx) => tx,
      method = "CASH",
      by: PaymentRecorder = TEST_RECORDER,
    ) =>
      ctx.run(tenantId, () =>
        prisma.tenantTransaction((tx: any) =>
          invoices.recordDeliveryPaymentInTx(
            wrap(tx),
            new AfterCommit(),
            orderIds,
            amount,
            method,
            null,
            null,
            by,
            stop,
          ),
        ),
      );
    /**
     * W-1899: a staff void goes through the one opener (`voidPayment`), which takes back the credit the receipt kept. The
     * reason is the client's: "never received" (the default) or "went on the wrong invoice".
     */
    const voidRow = (
      invoiceId: string,
      paymentId: string,
      reason: "STAFF_VOID" | "MISAPPLIED" = "STAFF_VOID",
    ) =>
      ctx.run(tenantId, () =>
        invoices.voidPayment(invoiceId, paymentId, TILL_ADMIN as any, { reason } as any),
      );
    const bounce = (invoiceId: string, paymentId: string) =>
      ctx.run(tenantId, () =>
        invoices.setCheckStatus(
          invoiceId,
          paymentId,
          { status: "BOUNCED", nsfFeeAmount: 25 } as any,
          TILL_ADMIN as any,
        ),
      );
    const advanceState = async (advanceId: string) => {
      const advance = await prisma.advancePayment.findUniqueOrThrow({ where: { id: advanceId } });
      return {
        balance: Number(advance.balance),
        reversed: (advance.reference ?? "").endsWith(":REVERSED"),
      };
    };
    const rowsOf = (ids: string[]) =>
      prisma.invoicePayment.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } });
    /** The one filter every apply list, apply write and credit tile runs (B1385). */
    const available = async (advanceId: string) => {
      const advance = await prisma.advancePayment.findUniqueOrThrow({ where: { id: advanceId } });
      return {
        balance: Number(advance.balance),
        offered: (await filterAvailableAdvances(prisma, [advance])).length === 1,
      };
    };
    const paidOn = async (invoiceId: string) =>
      (await prisma.invoicePayment.findMany({ where: { invoiceId, status: "PAID" } })).reduce(
        (s, p) => s + Number(p.amount),
        0,
      );
    return {
      tenantId,
      first: first.invoice,
      backDated: backDated.invoice,
      pay,
      paidOn,
      voidRow,
      bounce,
      advanceState,
      rowsOf,
      available,
    };
  }

  // W-1503 K2a (ruling 2): who completed the stop is who recorded the money. An office user stamps STAFF, a driver DRIVER,
  // and the over-collection advance carries the same recorder and links to the stop's first written row.
  it.each([
    ["an office user", { sub: "u-office", role: "OPERATOR" }, "STAFF", "u-office"],
    ["a driver", { sub: "u-driver", role: "DRIVER" }, "DRIVER", "u-driver"],
  ] as const)(
    "K2a: %s completes a stop with an over-collection: rows and advance stamp %s, the advance carries sourcePaymentId",
    async (_who, user, via, userId) => {
      const s = await seed({ onStop: true, single: true });
      const r = await s.pay(130, undefined, "CASH", recorderOf(user, "STOP"));
      expect(r).toMatchObject({ applied: 100, excess: 30 });
      const paid = await s.rowsOf(r.paymentIds);
      expect(paid).toHaveLength(1);
      expect(paid[0]).toMatchObject({ recordedVia: via, recordedById: userId });
      const advance = await prisma.advancePayment.findUniqueOrThrow({
        where: { id: r.advancePaymentId! },
      });
      expect(advance).toMatchObject({ recordedVia: via, recordedById: userId });
      expect(advance.sourcePaymentId).toBe(paid[0].id);
      expect(Number(advance.amount)).toBe(30);
    },
  );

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

  // W-1899 D2 (replaces the A4 Lens 12-03 pin "stays unlinked"): the advance is always linked to the first written row, so a
  // void or a bounce of the receipt finds the credit it kept. The first row is the earlier-dated invoice's (ALLOCATION_ORDER).
  it("the stop's over-collection advance is linked to its first door row", async () => {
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

  it("two payable invoices at a one-customer stop share one paymentGroupId", async () => {
    const s = await seed();
    const r = await s.pay(150);
    expect(r.paymentIds).toHaveLength(2);
    const groups = (await s.rowsOf(r.paymentIds)).map((p) => p.paymentGroupId);
    expect(groups[0]).not.toBeNull();
    expect(groups[1]).toBe(groups[0]);
  });

  it("a one-row collection writes no paymentGroupId", async () => {
    const s = await seed({ single: true });
    const r = await s.pay(130);
    expect(r).toMatchObject({ applied: 100, excess: 30 });
    expect(r.paymentIds).toHaveLength(1);
    expect((await s.rowsOf(r.paymentIds))[0].paymentGroupId).toBeNull();
    // the advance is still linked, to the one row
    const advance = await prisma.advancePayment.findUniqueOrThrow({
      where: { id: r.advancePaymentId! },
    });
    expect(advance.sourcePaymentId).toBe(r.paymentIds[0]);
  });

  it("a two-customer stop writes no paymentGroupId and no advance", async () => {
    const s = await seed({ onStop: true, twoCustomers: true });
    const r = await s.pay(250);
    expect(r).toMatchObject({ applied: 200, excess: 50, advancePaymentId: null });
    expect(r.paymentIds).toHaveLength(2);
    expect((await s.rowsOf(r.paymentIds)).map((p) => p.paymentGroupId)).toEqual([null, null]);
    expect(await prisma.advancePayment.count({ where: { tenantId: s.tenantId } })).toBe(0);
  });

  it("a grouped door collection reads as one receipt with its total and its unapplied amount", async () => {
    const s = await seed({ onStop: true });
    const r = await s.pay(250);
    const view = await ctx.run(s.tenantId, () => readReceiptGroup(prisma, r.paymentIds[1]));
    expect(view.kind).toBe("OFFICE_GROUP");
    expect(view.header).toMatchObject({ total: 200, confirmed: true, partlyVoided: false });
    expect(view.applications.map((a) => a.paymentId).sort()).toEqual([...r.paymentIds].sort());
    expect(view.tenders).toHaveLength(1);
    // W-1896 (merged from master) adds what of the kept amount can still be spent: all 50, nothing held back.
    // W-1900 adds `since`, the kept credit's own createdAt; read it from the row so the check stays exact.
    const kept = await prisma.advancePayment.findUniqueOrThrow({
      where: { id: r.advancePaymentId! },
    });
    expect(view.unapplied).toEqual({
      amount: 50,
      advancePaymentId: r.advancePaymentId,
      spendable: 50,
      unavailable: null,
      since: kept.createdAt.toISOString(),
    });
  });

  // W-1899 D2 (replaces "voiding only the stop's first door row keeps the advance available"): voided as never received,
  // the first door row takes its over-collection back, while the stop's other invoice stays paid.
  it("voiding the stop's first door row as never received takes the over-collection back while another invoice of the stop stays paid", async () => {
    const s = await seed({ onStop: true });
    const r = await s.pay(250);
    expect(r).toMatchObject({ applied: 200, excess: 50 });
    await s.voidRow(r.invoiceIds[0], r.paymentIds[0], "STAFF_VOID");
    expect(await s.advanceState(r.advancePaymentId!)).toEqual({ balance: 0, reversed: true });
    expect(await s.available(r.advancePaymentId!)).toEqual({ balance: 0, offered: false });
    // The second door row is untouched: its invoice stays paid.
    expect(await s.paidOn(r.invoiceIds[1])).toBe(100);
    expect(await s.paidOn(r.invoiceIds[0])).toBe(0);
  });

  it("a bounced door check takes its over-collection back", async () => {
    const s = await seed({ onStop: true });
    const r = await s.pay(250, (tx) => tx, "CHECK");
    expect(r).toMatchObject({ applied: 200, excess: 50 });
    expect(await s.available(r.advancePaymentId!)).toEqual({ balance: 50, offered: true });
    await s.bounce(r.invoiceIds[0], r.paymentIds[0]);
    expect(await s.advanceState(r.advancePaymentId!)).toEqual({ balance: 0, reversed: true });
  });

  it("voiding every door row reverses the advance (B306)", async () => {
    const s = await seed({ onStop: true });
    const r = await s.pay(250);
    // W-1899: the advance is linked to its rows, so the staff void's undo takes it back (the stop rule leaves it alone).
    await s.voidRow(r.invoiceIds[0], r.paymentIds[0]);
    await s.voidRow(r.invoiceIds[1], r.paymentIds[1]);
    expect((await s.available(r.advancePaymentId!)).balance).toBe(0);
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

  // ---- B1659 PR-F (lens-0710 F-5, F-T4): path 4 is the one issue that never refuses (money in hand), so it RECORDS ------
  const AUDIT_ACTION = "invoice.issued-out-of-step";
  const issuedRows = (tenantId: string) =>
    prisma.auditLog.findMany({ where: { tenantId, action: AUDIT_ACTION } });

  it("F-T4 driver cash on an out-of-step DRAFT is recorded and the issue is logged: same payment, same status, one audit row", async () => {
    const s = await seed({ status: "DRAFT" });
    // The earlier-dated invoice (it takes the cash first) bills a line that lost its order link: BROKEN_LINK (high).
    const product = await prisma.product.create({
      data: { tenantId: s.tenantId, name: "F-T4 p", unit: "each", pricePerUnit: 10 },
    });
    await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.backDated.orderId!,
        productId: product.id,
        qty: 10,
        deliveredQty: 10,
        invoicedQty: 10,
        unitPrice: 10,
        subtotal: 100,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.backDated.id,
        orderItemId: null,
        productId: product.id,
        description: "F-T4 p",
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
      },
    });
    const r = await s.pay(100);
    // The money is exactly what it was before F: the payment, the amount, the status.
    expect(r).toMatchObject({ applied: 100, excess: 0 });
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.backDated.id } });
    expect(inv.status).toBe("PAID");
    expect(await s.paidOn(s.backDated.id)).toBe(100);
    // Wrong value at A: no row at all. Now exactly one, on the invoice that was issued out of step, codes and ids only.
    const rows = await issuedRows(s.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entityType: "invoice", entityId: s.backDated.id });
    const meta = JSON.stringify(rows[0].meta);
    expect(meta).toContain("BROKEN_LINK");
    expect(meta).toContain(s.backDated.orderId!);
    expect(meta).not.toMatch(/F-T4 p/); // no names
  });

  it("F-T4 guard: an in-step DRAFT finalized at the door writes no row", async () => {
    const s = await seed({ status: "DRAFT" });
    const r = await s.pay(200);
    expect(r).toMatchObject({ applied: 200 });
    expect(await issuedRows(s.tenantId)).toHaveLength(0);
  });
});
