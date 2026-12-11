/**
 * B1660 PR-10 (real Postgres): the four credit-memo-vs-return checks of `scripts/data-integrity-report.mjs`.
 *
 *   return-memo-amount-drift        a live return-backed memo whose amount differs from `Return.refundAmount` (rounded to
 *                                   cents); skips only what an invoice void can explain (a memo on a VOID invoice BELOW refund)
 *   return-live-memo-void           a live return (not CANCELLED/REJECTED) whose memo is VOID
 *   return-cancelled-memo-live      a CANCELLED return whose memo is not VOID
 *   return-memo-cut-by-invoice-void a memo an invoice void voided or capped below the refund (F09/B66)
 *
 * The clean rows come from the REAL writers: a STANDARD return resolved with `ReturnsService.processRefund` (CREDIT_NOTE) and
 * an INLINE return captured through `InlineReturnsService.capture` (which mints the memo and sets `refundAmount` to it). The
 * drift rows are those same writer-made shapes with ONE column then bent by an UPDATE. The held row is a real DRIVER capture
 * above the cap. The hand-shaped exceptions are the legacy row (refundAmount NULL on a live, memo-linked return) and the
 * above-refund memo on a VOID invoice (test 3d), neither of which a writer produces today.
 *
 * Runs only under `npm run local:test:db` (jest.db.config.js). Tenants are throwaway `qa-pr10-<run>-<label>` slugs approved by
 * `assertTestTenant`; afterAll deletes what this run made.
 */
import { randomUUID } from "crypto";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { spawnSync } from "child_process";
import { readFileSync } from "fs";
import path from "path";
import { Client } from "pg";
import { Test } from "@nestjs/testing";
import { Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { ReturnsService } from "./returns.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { IdempotencyService } from "../common/idempotency.service";
import { EncryptionService } from "../common/encryption.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InlineReturnsQuoteService } from "./inline-returns-quote.service";
import { InlineReturnsService } from "./inline-returns.service";
import { InvoicesService } from "../invoices/invoices.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "data-integrity-report.mjs");
const CHECKS = [
  "return-memo-amount-drift",
  "return-live-memo-void",
  "return-cancelled-memo-live",
  "return-memo-cut-by-invoice-void",
] as const;
type CheckName = (typeof CHECKS)[number];

describeDb("B1660 PR-10: credit memo vs return drift checks (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let returns: ReturnsService;
  let inline: any;
  let creditNotes: CreditNotesService;
  let invoices: InvoicesService;
  let ctl: Client; // raw connection: fixture UPDATEs and counts
  let url = "";
  const tenantIds: string[] = [];
  let seq = 0;
  let numSeq = 0;
  let keySeq = 0;

  beforeAll(async () => {
    url = requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    ctl = new Client({ connectionString: url });
    await ctl.connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const numbering = {
      reserveNext: jest.fn().mockImplementation(async () => `CN-PR10-${RUN}-${++numSeq}`),
    };
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        { provide: NumberingService, useValue: numbering },
      ],
    }).compile();
    returns = mod.get(ReturnsService);
    creditNotes = mod.get(CreditNotesService);
    // The real InvoicesService.voidInvoice on the real connected prisma (the invoice-void-audit.db.spec.ts wiring)
    invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes,
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: anyMethod,
      sellingRestrictions: anyMethod,
      logger: new Logger("pr10-invoices"),
    });
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    inline = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway: anyMethod,
      ledger: mod.get(RegulatedLedgerService),
      creditNotes: mod.get(CreditNotesService),
      numbering,
      addonService: { hasAddon: async () => true },
      quoteService: new InlineReturnsQuoteService(prisma, systemConfig),
      idempotency: new IdempotencyService(),
    });
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.orderCreditNote.deleteMany(where).catch(swallow);
      await prisma.returnItem.deleteMany(where).catch(swallow);
      await prisma.return.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.stockMovement.deleteMany({ where: { product: { tenantId } } }).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.routeRunStop.deleteMany(where).catch(swallow);
      await prisma.routeRun.deleteMany(where).catch(swallow);
      await prisma.routeStop.deleteMany(where).catch(swallow);
      await prisma.route.deleteMany(where).catch(swallow);
      await prisma.driver.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await ctl?.end().catch(swallow);
    await prisma?.$disconnect();
  }, 120_000);

  /** One tenant with a customer and ONE paid sale of 10 pieces at $10.00 (order, item, invoice, line, CASH payment). */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-pr10-${RUN}-${seq}-${label}`,
      "credit-drift-report.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `pr10 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: `Widget ${slug}`, unit: "each", pricePerUnit: 10 } as any,
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-PR10-${RUN}-${seq}`,
        subtotal: 100,
        tax: 0,
        total: 100,
        status: "DELIVERED",
      } as any,
    });
    const orderItem = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-PR10-${RUN}-${seq}`,
        status: "PAID",
        subtotal: 100,
        taxAmount: 0,
        total: 100,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        orderItemId: orderItem.id,
        productId: product.id,
        description: "Widget",
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    await prisma.invoicePayment.create({
      data: { tenantId, invoiceId: invoice.id, amount: 100, method: "CASH", status: "PAID" } as any,
    });
    return {
      tenantId,
      slug,
      userId: user.id,
      customerId: customer.id,
      productId: product.id,
      orderId: order.id,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  const staff = (s: Seed, role = "OPERATOR") =>
    ({
      sub: s.userId,
      username: role.toLowerCase(),
      role,
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId: s.tenantId,
      tenantSlug: s.slug,
    }) as any;

  /** INLINE capture of `pieces` by the real writer (STORE_CREDIT mints the memo and sets refundAmount to it). */
  const capture = async (
    s: Seed,
    pieces: number,
    role = "OPERATOR",
    driver?: { userId: string; routeRunStopId: string },
  ): Promise<any> =>
    tenantCtx.run(s.tenantId, () =>
      inline.capture(
        {
          customerId: s.customerId,
          orderId: s.orderId,
          items: [{ productId: s.productId, qty: pieces, boxes: 0, pieces }],
          returnKey: `pr10-${RUN}-${++keySeq}`,
          ...(driver ? { routeRunStopId: driver.routeRunStopId } : {}),
        },
        { ...staff(s, role), ...(driver ? { sub: driver.userId } : {}) },
      ),
    );

  /** A driver on an IN_PROGRESS run whose stop carries the sale's order (the driver path of `capture`). */
  async function putOrderOnDriverRun(s: Seed) {
    const t = s.tenantId;
    const user = await prisma.user.create({
      data: {
        email: `drv-${s.slug}@example.invalid`,
        username: `drv-${s.slug}`,
        role: "DRIVER",
        tenantId: t,
      },
    });
    const driver = await prisma.driver.create({ data: { userId: user.id, tenantId: t } as any });
    const route = await prisma.route.create({
      data: { name: `route ${s.slug}`, tenantId: t } as any,
    });
    const routeStop = await prisma.routeStop.create({
      data: { routeId: route.id, stopNumber: 1, tenantId: t } as any,
    });
    const run = await prisma.routeRun.create({
      data: {
        routeId: route.id,
        driverId: driver.id,
        status: "IN_PROGRESS",
        scheduledDate: new Date(),
        tenantId: t,
      } as any,
    });
    const stop = await prisma.routeRunStop.create({
      data: {
        routeRunId: run.id,
        routeStopId: routeStop.id,
        customerId: s.customerId,
        stopNumber: 1,
        status: "IN_PROGRESS",
        podPhotoUrls: [],
        tenantId: t,
      } as any,
    });
    await sql(`UPDATE "Order" SET "routeRunId" = $2, "routeRunStopId" = $3 WHERE id = $1`, [
      s.orderId,
      run.id,
      stop.id,
    ]);
    return { userId: user.id, routeRunStopId: stop.id };
  }

  /** STANDARD return of 2 pieces resolved to store credit by `ReturnsService.processRefund` (CREDIT_NOTE). */
  async function standardRefundedToCredit(s: Seed): Promise<string> {
    const ret = await prisma.return.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.orderId,
        customerId: s.customerId,
        reason: "DAMAGED",
        status: "RECEIVED",
        returnNumber: `RTN-PR10-${RUN}-${++keySeq}`,
        items: { create: [{ tenantId: s.tenantId, productId: s.productId, qty: 2 }] },
      } as any,
    });
    await tenantCtx.run(s.tenantId, () =>
      returns.processRefund(
        ret.id,
        { method: "CREDIT_NOTE" } as any,
        {
          sub: s.userId,
          role: "OPERATOR",
        } as any,
      ),
    );
    return ret.id;
  }

  /**
   * A third tenant for the invoice-void path: three sales (a CASH payment would refuse the void) of one customer,
   * each 10 pieces at $10 on its own order and SENT invoice.
   */
  async function seedVoidTenant() {
    const base = await seed("c");
    const sale = async (n: number) => {
      const product = await prisma.product.create({
        data: {
          tenantId: base.tenantId,
          name: `W${n} ${base.slug}`,
          unit: "each",
          pricePerUnit: 10,
        } as any,
      });
      const order = await prisma.order.create({
        data: {
          tenantId: base.tenantId,
          customerId: base.customerId,
          orderNumber: `ORD-PR10-${RUN}-c${n}`,
          subtotal: 100,
          tax: 0,
          total: 100,
          status: "DELIVERED",
        } as any,
      });
      const orderItem = await prisma.orderItem.create({
        data: {
          tenantId: base.tenantId,
          orderId: order.id,
          productId: product.id,
          name: product.name,
          qty: 10,
          unitPrice: 10,
          subtotal: 100,
        } as any,
      });
      const invoice = await prisma.invoice.create({
        data: {
          tenantId: base.tenantId,
          customerId: base.customerId,
          orderId: order.id,
          invoiceNumber: `INV-PR10-${RUN}-c${n}`,
          status: n === 3 ? "SENT" : "PAID",
          subtotal: 100,
          taxAmount: 0,
          total: 100,
        },
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId: base.tenantId,
          invoiceId: invoice.id,
          orderItemId: orderItem.id,
          productId: product.id,
          description: "Widget",
          qty: 10,
          unitPrice: 10,
          subtotal: 100,
        } as any,
      });
      // Sales 1 and 2 are paid by an ADVANCE tender: it is not external money (the void is not refused), and nothing is
      // due, so the refund's store credit is NOT auto-applied to its own source invoice. Sale 3 stays open (the target).
      if (n !== 3) {
        await prisma.invoicePayment.create({
          data: {
            tenantId: base.tenantId,
            invoiceId: invoice.id,
            amount: 100,
            method: "ADVANCE",
            status: "PAID",
          } as any,
        });
      }
      return { s: { ...base, orderId: order.id, productId: product.id }, invoiceId: invoice.id };
    };
    return { base, one: await sale(1), two: await sale(2), open: await sale(3) };
  }

  const sql = (q: string, p: unknown[] = []) => ctl.query(q, p);
  const memoOf = async (returnId: string): Promise<string> =>
    (await sql(`SELECT "creditNoteId" AS id FROM "Return" WHERE id = $1`, [returnId])).rows[0].id;

  /** Runs the report for one tenant slug with --verbose; returns the offending ids per check name. */
  function runReport(slug: string): {
    ids: Record<string, string[]>;
    counts: Record<string, number>;
    out: string;
  } {
    const res = spawnSync("node", [SCRIPT, "--tenant", slug, "--verbose"], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: url },
      encoding: "utf8",
      timeout: 120_000,
    });
    const out = `${res.stdout}\n${res.stderr}`;
    expect(res.status).not.toBe(2); // 2 = a check errored or the run failed
    const counts: Record<string, number> = {};
    for (const line of res.stdout.split("\n")) {
      const m = /^(\S+)\s+(critical|high|medium|low)\s+(\d+|ERR|skip)\b/.exec(line);
      if (m && (CHECKS as readonly string[]).includes(m[1])) counts[m[1]] = Number(m[3]);
    }
    const ids: Record<string, string[]> = {};
    const verbose = res.stdout.split("--- VERBOSE")[1] ?? "";
    for (const block of verbose.split(/\n(?=\[(?:critical|high|medium|low)\] )/)) {
      const head = /^\[\w+\] (\S+) \(\d+ rows\):/.exec(block.trim());
      if (head) {
        ids[head[1]] = block
          .split("\n")
          .slice(1)
          .map((l) => l.trim().split(/\s+/)[0])
          .filter((id) => /^[0-9a-f-]{36}$/.test(id));
      }
    }
    return { ids, counts, out };
  }
  const only = (r: ReturnType<typeof runReport>, c: CheckName) => r.ids[c] ?? [];

  // One shared fixture set in tenant A; tenant B holds a drift row of its own for the isolation case.
  let a: Seed;
  let b: Seed;
  let c: Awaited<ReturnType<typeof seedVoidTenant>>;
  let d: Seed;
  const f: Record<string, string> = {};

  beforeAll(async () => {
    a = await seed("a");
    b = await seed("b");

    // clean rows, each from its real writer
    f.cleanStandard = await standardRefundedToCredit(a);
    f.cleanInline = (await capture(a, 1)).id;

    // drift rows: an INLINE capture each, then one bent column
    f.amountDrift = (await capture(a, 1)).id;
    await sql(`UPDATE "CreditNote" SET amount = amount + 5 WHERE id = $1`, [
      await memoOf(f.amountDrift),
    ]);
    // these two ALSO get a memo amount that differs from refundAmount (+3), so only the status filters of check 1
    // (memo not VOID, return not CANCELLED/REJECTED) keep them out of return-memo-amount-drift
    f.liveVoid = (await capture(a, 1)).id;
    await sql(`UPDATE "CreditNote" SET status = 'VOID', amount = amount + 3 WHERE id = $1`, [
      await memoOf(f.liveVoid),
    ]);
    f.cancelledLive = (await capture(a, 1)).id;
    await sql(`UPDATE "CreditNote" SET amount = amount + 3 WHERE id = $1`, [
      await memoOf(f.cancelledLive),
    ]);
    await sql(`UPDATE "Return" SET status = 'CANCELLED' WHERE id = $1`, [f.cancelledLive]);
    // the legacy shape no current writer produces: a live memo-linked return with NO refundAmount
    f.legacy = (await capture(a, 1)).id;
    await sql(`UPDATE "Return" SET "refundAmount" = NULL, status = 'REFUNDED' WHERE id = $1`, [
      f.legacy,
    ]);

    // held INLINE: a real DRIVER capture above the cap (order gross lowered to $5.00 first; the capture is $10.00)
    await sql(`UPDATE "Order" SET total = 5 WHERE id = $1`, [a.orderId]);
    const held = await capture(a, 1, "DRIVER", await putOrderOnDriverRun(a));
    f.held = held.id;

    // invoice-void path (F09/B66), the LEGACY shape, no current writer since B1664: a clean STANDARD return refunded to credit
    // by processRefund, then the REAL voidInvoice on the memo's source invoice. B1664 refuses a void that would cut a live
    // return's memo, so the return is parked CANCELLED while the real void runs and put back to REFUNDED after (the shape
    // master's void produced before B1664). (a) memo unused: the void sets it VOID. (b) memo partly used on ANOTHER open
    // invoice of the customer through the real applyToInvoice: the void caps the memo to amountUsed (APPLIED, below refundAmount).
    c = await seedVoidTenant();
    const tillAdmin = { ...staff(c.base, "TENANT_ADMIN") };
    const voidLegacy = async (returnId: string, invoiceId: string) => {
      await sql(`UPDATE "Return" SET status = 'CANCELLED' WHERE id = $1`, [returnId]);
      await tenantCtx.run(c.base.tenantId, () =>
        invoices.voidInvoice(invoiceId, tillAdmin, undefined),
      );
      await sql(`UPDATE "Return" SET status = 'REFUNDED' WHERE id = $1`, [returnId]);
    };
    f.voidUnused = await standardRefundedToCredit(c.one.s);
    await voidLegacy(f.voidUnused, c.one.invoiceId);
    f.voidPartial = await standardRefundedToCredit(c.two.s);
    const partialMemo = await memoOf(f.voidPartial); // the memo id the writer linked on the return
    await tenantCtx.run(c.base.tenantId, () =>
      creditNotes.applyToInvoice(partialMemo, c.open.invoiceId, TEST_RECORDER, 5),
    );
    await voidLegacy(f.voidPartial, c.two.invoiceId);

    // hand-shaped edge of check 1's void exclusion (tenant D, no writer produces it): a clean STANDARD return refunded to credit,
    // then its source invoice set VOID and its memo amount bent ABOVE refundAmount. An invoice void can only void or cap a memo
    // down, so this is plain drift, not a void cut.
    d = await seed("d");
    f.aboveRefundOnVoid = await standardRefundedToCredit(d);
    await sql(`UPDATE "CreditNote" SET amount = amount + 5 WHERE id = $1`, [
      await memoOf(f.aboveRefundOnVoid),
    ]);
    await sql(
      `UPDATE "Invoice" SET status = 'VOID' WHERE id = (SELECT cn."invoiceId" FROM "CreditNote" cn WHERE cn.id = $1)`,
      [await memoOf(f.aboveRefundOnVoid)],
    );

    // tenant B: one drift row (amount), to prove a --tenant A run never lists it
    f.bDrift = (await capture(b, 1)).id;
    await sql(`UPDATE "CreditNote" SET amount = amount + 5 WHERE id = $1`, [
      await memoOf(f.bDrift),
    ]);
  }, 180_000);

  it("fixtures are what the writers produce: clean rows match their memo, the held row is held", async () => {
    for (const id of [f.cleanStandard, f.cleanInline]) {
      const r = (
        await sql(
          `SELECT x.status, x."refundAmount"::float8 AS ra, cn.amount::float8 AS cn, cn.status AS cs
           FROM "Return" x JOIN "CreditNote" cn ON cn.id = x."creditNoteId" WHERE x.id = $1`,
          [id],
        )
      ).rows[0];
      expect(r.cs).not.toBe("VOID");
      expect(r.ra).toBeCloseTo(r.cn, 2);
    }
    // the void fixtures prove themselves: (a) memo VOID; (b) memo APPLIED and capped below the refund
    const memoRow = async (id: string) =>
      (
        await sql(
          `SELECT cn.status AS cs, cn.amount::float8 AS cn, cn."amountUsed"::float8 AS used,
                  x."refundAmount"::float8 AS ra, i.status AS inv
           FROM "Return" x JOIN "CreditNote" cn ON cn.id = x."creditNoteId"
           JOIN "Invoice" i ON i.id = cn."invoiceId" WHERE x.id = $1`,
          [id],
        )
      ).rows[0];
    const va = await memoRow(f.voidUnused);
    expect(va).toMatchObject({ cs: "VOID", inv: "VOID" });
    const vb = await memoRow(f.voidPartial);
    expect(vb).toMatchObject({ cs: "APPLIED", inv: "VOID" });
    expect(vb.cn).toBeCloseTo(5, 2);
    expect(vb.cn).toBeLessThan(vb.ra);
    const h = (
      await sql(
        `SELECT status, "holdReason", "heldAmount", "creditNoteId" FROM "Return" WHERE id = $1`,
        [f.held],
      )
    ).rows[0];
    expect(h.holdReason).toBe("DRIVER_CAP");
    expect(h.heldAmount).not.toBeNull();
    expect(h.creditNoteId).toBeNull();
  });

  it("1. one fixture row per check trips exactly that check", () => {
    const r = runReport(a.slug);
    expect(r.out).toContain("return-memo-amount-drift");
    expect(only(r, "return-memo-amount-drift")).toContain(f.amountDrift);
    expect(only(r, "return-live-memo-void")).toEqual([f.liveVoid]);
    expect(only(r, "return-cancelled-memo-live")).toEqual([f.cancelledLive]);
    // the amount-drift row is not in the other two, the void and cancelled rows are not in amount drift
    expect(only(r, "return-memo-amount-drift")).not.toContain(f.liveVoid);
    expect(only(r, "return-memo-amount-drift")).not.toContain(f.cancelledLive);
    expect(only(r, "return-memo-cut-by-invoice-void")).toEqual([]); // no fixture of A went through an invoice void
    expect(r.counts["return-live-memo-void"]).toBe(1);
    expect(r.counts["return-cancelled-memo-live"]).toBe(1);
  }, 150_000);

  it("2. a clean STANDARD refunded-to-credit return and a clean INLINE captured return trip none of the three", () => {
    const r = runReport(a.slug);
    for (const c of CHECKS) {
      expect(typeof r.counts[c]).toBe("number"); // the check ran: without it "trips none" is vacuous
      expect(only(r, c)).not.toContain(f.cleanStandard);
      expect(only(r, c)).not.toContain(f.cleanInline);
    }
  }, 150_000);

  // A pin, not a driver of the SQL: the held row has a NULL creditNoteId and every check inner-joins on it, so no SQL
  // change here can fail it. It guards a future check that reads heldAmount or a left join.
  it("3. (pin) a held INLINE return (heldAmount set, awaiting approval) trips none of the three", () => {
    const r = runReport(a.slug);
    for (const c of CHECKS) {
      expect(typeof r.counts[c]).toBe("number");
      expect(only(r, c)).not.toContain(f.held);
    }
  }, 150_000);

  it("3c. an invoice void that voided or capped a return's memo (F09/B66) is reported by check 4 only, not by checks 1 and 2", () => {
    const r = runReport(c.base.slug);
    for (const c of CHECKS) expect(typeof r.counts[c]).toBe("number");
    expect(only(r, "return-memo-cut-by-invoice-void").sort()).toEqual(
      [f.voidUnused, f.voidPartial].sort(),
    );
    for (const id of [f.voidUnused, f.voidPartial]) {
      expect(only(r, "return-memo-amount-drift")).not.toContain(id);
      expect(only(r, "return-live-memo-void")).not.toContain(id);
    }
    expect(r.counts["return-memo-amount-drift"]).toBe(0);
    expect(r.counts["return-live-memo-void"]).toBe(0);
    expect(r.counts["return-cancelled-memo-live"]).toBe(0);
  }, 150_000);

  it("3b. legacy shape, no current writer: a live memo-linked return with refundAmount NULL trips amount drift and prints as null", () => {
    const r = runReport(a.slug);
    expect(only(r, "return-memo-amount-drift").sort()).toEqual([f.amountDrift, f.legacy].sort());
    const line = r.out.split("\n").find((l) => l.includes(f.legacy)) ?? "";
    expect(line).toMatch(/refund_amount=null/);
    const drift = r.out.split("\n").find((l) => l.includes(f.amountDrift)) ?? "";
    expect(drift).not.toMatch(/refund_amount=null/);
  }, 150_000);

  it("3d. a live STANDARD return whose memo on a VOID invoice is ABOVE refundAmount is plain drift: check 1 only (no writer produces it; pins the exclusion's edge)", async () => {
    const shape = (
      await sql(
        `SELECT cn.status AS cs, cn.amount::float8 AS cn, x."refundAmount"::float8 AS ra, x.kind, i.status AS inv
         FROM "Return" x JOIN "CreditNote" cn ON cn.id = x."creditNoteId"
         JOIN "Invoice" i ON i.id = cn."invoiceId" WHERE x.id = $1`,
        [f.aboveRefundOnVoid],
      )
    ).rows[0];
    expect(shape).toMatchObject({ inv: "VOID", kind: "STANDARD" });
    expect(shape.cs).not.toBe("VOID");
    expect(shape.cn).toBeGreaterThan(shape.ra);

    const r = runReport(d.slug);
    for (const check of CHECKS) expect(typeof r.counts[check]).toBe("number");
    expect(r.counts).toEqual({
      "return-memo-amount-drift": 1,
      "return-live-memo-void": 0,
      "return-cancelled-memo-live": 0,
      "return-memo-cut-by-invoice-void": 0,
    });
    expect(only(r, "return-memo-amount-drift")).toEqual([f.aboveRefundOnVoid]);
    expect(only(r, "return-live-memo-void")).toEqual([]);
    expect(only(r, "return-cancelled-memo-live")).toEqual([]);
    expect(only(r, "return-memo-cut-by-invoice-void")).toEqual([]);
    expect(r.counts["return-memo-amount-drift"]).toBe(1);
  }, 150_000);

  it("4. tenant B's drift row does not appear in a --tenant A run, and does in its own", () => {
    const ra = runReport(a.slug);
    expect(ra.out).not.toContain(f.bDrift);
    expect(ra.out).not.toContain(f.voidUnused); // tenant C's void rows stay in tenant C's run
    const rb = runReport(b.slug);
    expect(only(rb, "return-memo-amount-drift")).toEqual([f.bDrift]);
    expect(rb.counts["return-live-memo-void"]).toBe(0);
    expect(rb.counts["return-cancelled-memo-live"]).toBe(0);
    expect(rb.counts["return-memo-cut-by-invoice-void"]).toBe(0);
  }, 150_000);

  it("5. the run stays read-only: the session is set read-only before any check, and no row changes", async () => {
    const src = readFileSync(SCRIPT, "utf8");
    const readOnlyAt = src.indexOf('client.query("SET default_transaction_read_only = on")');
    const loopCallAt = src.indexOf("await client.query(check.sql(");
    expect(readOnlyAt).toBeGreaterThan(-1);
    expect(loopCallAt).toBeGreaterThan(-1);
    expect(readOnlyAt).toBeLessThan(loopCallAt);
    const snap = async () =>
      JSON.stringify(
        (await sql(`SELECT id, status, "refundAmount"::text FROM "Return" ORDER BY id`)).rows,
      ) +
      JSON.stringify(
        (await sql(`SELECT id, status, amount::text FROM "CreditNote" ORDER BY id`)).rows,
      );
    const before = await snap();
    runReport(a.slug);
    expect(await snap()).toBe(before);
  }, 150_000);
});
