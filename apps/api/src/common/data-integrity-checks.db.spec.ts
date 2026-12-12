/**
 * W-1505 PR1 (real Postgres): the three new checks of `scripts/data-integrity-report.mjs`, one firing row and one clean row each.
 *
 *   invoice-partial-status-drift     a PARTIAL invoice with no confirmed payment fires; one with a part payment is clean
 *   payment-group-mixed-tenant       a payment group whose rows sit in two tenants fires (in BOTH tenants' runs); a one-tenant group is clean
 *   buyer-request-group-overapplied  an APPROVED cash request whose group applied more than its amount fires; an APPROVED request
 *                                    applied exactly, and a SETTLED card request (it records what Stripe charged), are clean
 *
 * W-1797 PR-3: four read-only write-off checks (second section at the end of this file).
 *   payment-unrecorded              (W-1503 K2a, I5) a row with no recordedVia written AFTER the tenant's first live-stamped row fires;
 *                                    a stamped row, and an older null row (the self-test row, written before the cut), are clean
 *   payment-void-unstamped          (W-1503 K2a, I6) a VOID row with no voidReason dated after the tenant's first stamped void fires;
 *                                    an older one, and a stamped one, are clean
 *
 * Runs only under `npm run local:test:db`. Tenants are throwaway `qa-w1505-<run>-<n>` slugs approved by `assertTestTenant`;
 * afterAll deletes what this run made.
 */
import { randomUUID } from "crypto";
import { spawnSync } from "child_process";
import path from "path";
import { Client } from "pg";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "./testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const SCRIPT = path.join(
  path.resolve(__dirname, "../../../.."),
  "scripts",
  "data-integrity-report.mjs",
);
const CHECKS = [
  "invoice-partial-status-drift",
  "payment-group-mixed-tenant",
  "buyer-request-group-overapplied",
  "payment-unrecorded",
  "payment-void-unstamped",
] as const;
const WRITEOFF_CHECKS = [
  "writeoff-events-differ-from-balance",
  "writeoff-legacy-no-events-or-date",
  "void-with-net-writeoff-events",
  "writeoff-check-payment-not-cleared",
] as const;

describeDb("W-1505 PR1: integrity report new checks (real Postgres)", () => {
  let prisma: PrismaService;
  let ctl: Client;
  let url = "";
  const tenantIds: string[] = [];
  let seq = 0;
  let invSeq = 0;

  type T = { id: string; slug: string; customerId: string };
  const fx: Record<string, string> = {};
  let a: T;
  let b: T;
  let c: T; // W-1797 PR-3 tenant
  let d: T; // W-1503 K2a I6 tenant
  let rawLines: Record<string, string[]> = {};

  beforeAll(async () => {
    url = requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
    ctl = new Client({ connectionString: url });
    await ctl.connect();
    a = await seedTenant("a");
    b = await seedTenant("b");
    c = await seedTenant("c");
    d = await seedTenant("d");

    // payment-void-unstamped (I6): the cut is the tenant's first stamped void (day 10). A VOID row with no reason before it
    // is the old row (clean); one after it fires; a stamped void, and a bounce dated by bouncedAt, follow the same rule.
    const day6 = (n: number) => new Date(Date.UTC(2026, 0, n));
    const inD = await invoice(d, "SENT", 500);
    fx.pvOld = (await voidAt(d, inD.id, { voidedAt: day6(5) })).id;
    await voidAt(d, inD.id, { voidedAt: day6(10), voidReason: "STAFF_VOID" });
    fx.pvFire = (await voidAt(d, inD.id, { voidedAt: day6(11) })).id;
    fx.pvBounceFire = (await voidAt(d, inD.id, { bouncedAt: day6(12) })).id;
    fx.pvStamped = (await voidAt(d, inD.id, { voidedAt: day6(13), voidReason: "BOUNCED" })).id;
    fx.pvBounceOld = (await voidAt(d, inD.id, { bouncedAt: day6(6) })).id; // a bounce before the cut stays clean
    // tenant a has no stamped void, so no cut of its own: an unstamped void dated AFTER d's cut must stay clean in a's run
    const pvInvA = await invoice(a, "SENT", 500);
    fx.pvOtherTenant = (await voidAt(a, pvInvA.id, { voidedAt: day6(20) })).id;

    // payment-unrecorded (I5): the cut is the first row stamped by a live surface (day 10). A null row before it is the
    // self-test row (clean); a null row after it fires; a stamped row after it is clean.
    const day = (n: number) => new Date(Date.UTC(2026, 0, n));
    const inC = await invoice(c, "SENT", 500);
    fx.unrecOld = (await paymentAt(c, inC.id, day(5), null)).id;
    await paymentAt(c, inC.id, day(10), "STAFF");
    fx.unrecFire = (await paymentAt(c, inC.id, day(11), null)).id;
    fx.unrecStamped = (await paymentAt(c, inC.id, day(12), "COUNTER")).id;

    // invoice-partial-status-drift
    fx.partialFire = (await invoice(a, "PARTIAL", 100)).id;
    const partialClean = await invoice(a, "PARTIAL", 100);
    fx.partialClean = partialClean.id;
    await payment(a, partialClean.id, 40);

    // payment-group-mixed-tenant: one group across A and B fires; a group inside A is clean
    fx.mixedGroup = randomUUID();
    fx.oneTenantGroup = randomUUID();
    await payment(a, (await invoice(a, "SENT", 100)).id, 10, fx.mixedGroup);
    await payment(b, (await invoice(b, "SENT", 100)).id, 10, fx.mixedGroup);
    const inA = await invoice(a, "SENT", 100);
    await payment(a, inA.id, 10, fx.oneTenantGroup);
    await payment(a, inA.id, 10, fx.oneTenantGroup);

    // buyer-request-group-overapplied
    const over = await invoice(a, "SENT", 200);
    fx.overGroup = randomUUID();
    await payment(a, over.id, 60, fx.overGroup);
    fx.overReq = await request(a, "CASH", "APPROVED", 50, fx.overGroup);
    const exact = await invoice(a, "SENT", 200);
    fx.exactGroup = randomUUID();
    await payment(a, exact.id, 60, fx.exactGroup);
    fx.exactReq = await request(a, "CASH", "APPROVED", 60, fx.exactGroup);
    const card = await invoice(a, "SENT", 200);
    fx.cardGroup = randomUUID();
    await payment(a, card.id, 60, fx.cardGroup);
    fx.cardReq = await request(a, "CARD", "SETTLED", 50, fx.cardGroup);

    // W-1797 PR-3 (tenant c). A 100.00 invoice with a 40.00 PAID payment has a confirmed balance of 60.00.
    const wo = async (events: Array<[string, number, boolean?]>) => {
      const inv = await invoice(c, "WRITTEN_OFF", 100);
      await payment(c, inv.id, 40);
      for (const [kind, amount, undated] of events) {
        await writeOffEvent(c, inv.id, kind, amount, !undated);
      }
      return inv.id;
    };
    fx.woDiffers = await wo([["WRITE_OFF", 100]]); // events 100.00 vs balance 60.00
    fx.woExact = await wo([["WRITE_OFF", 60]]); // events 60.00 = balance
    fx.woReinstated = await wo([
      ["WRITE_OFF", 100],
      ["REINSTATE", -40], // stored negative (the kind/sign CHECK): net 60.00
    ]);
    fx.woNoEvents = await wo([]);
    fx.woUndated = await wo([["WRITE_OFF", 60, true]]); // at NULL (imported, authorless)
    const voidFire = await invoice(c, "VOID", 100);
    fx.voidFire = voidFire.id;
    await writeOffEvent(c, voidFire.id, "WRITE_OFF", 100, true);
    const voidClean = await invoice(c, "VOID", 100);
    fx.voidClean = voidClean.id;
    await writeOffEvent(c, voidClean.id, "WRITE_OFF", 100, true);
    await writeOffEvent(c, voidClean.id, "REINSTATE", -100, true);
    const woChecks = await invoice(c, "WRITTEN_OFF", 100);
    await writeOffEvent(c, woChecks.id, "WRITE_OFF", 100, true);
    const checkPay = (status: string, checkStatus: string | null, method = "CHECK") =>
      payment(c, woChecks.id, 40, undefined, { method, status, checkStatus });
    fx.checkDeposited = (await checkPay("PAID", "DEPOSITED")).id;
    fx.checkCleared = (await checkPay("PAID", "CLEARED")).id;
    fx.checkVoid = (await checkPay("VOID", "DEPOSITED")).id;
    fx.cashOnWo = (await checkPay("PAID", null, "CASH")).id;
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.buyerPaymentRequest.deleteMany(where).catch(swallow);
      await prisma.customerRefund.deleteMany(where).catch(swallow); // Restrict FKs: before the wallets
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.invoiceWriteOffEvent.deleteMany(where).catch(swallow); // Restrict FK: before the invoices
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await ctl?.end().catch(swallow);
    await prisma?.$disconnect();
  }, 120_000);

  async function seedTenant(label: string): Promise<T> {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w1505-${RUN}-${seq}-${label}`,
      "data-integrity-checks.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `w1505 ${slug}` } });
    tenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "CUSTOMER",
        tenantId: tenant.id,
      },
    });
    const customer = await prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `c ${label}`,
        contactName: `c ${label}`,
        tenantId: tenant.id,
      },
    });
    return { id: tenant.id, slug, customerId: customer.id };
  }

  function invoice(t: T, status: string, total: number) {
    invSeq += 1;
    return prisma.invoice.create({
      data: {
        tenantId: t.id,
        customerId: t.customerId,
        invoiceNumber: `INV-W1505-${RUN}-${invSeq}`,
        status,
        subtotal: total,
        total,
      } as any,
    });
  }

  function payment(
    t: T,
    invoiceId: string,
    amount: number,
    paymentGroupId?: string,
    extra: Record<string, unknown> = {},
  ) {
    return prisma.invoicePayment.create({
      data: {
        tenantId: t.id,
        invoiceId,
        amount,
        method: "CASH",
        status: "PAID",
        paymentGroupId,
        ...extra,
      } as any,
    });
  }

  function writeOffEvent(t: T, invoiceId: string, kind: string, amount: number, dated: boolean) {
    return prisma.invoiceWriteOffEvent.create({
      data: {
        tenantId: t.id,
        invoiceId,
        kind,
        amount,
        preTax: amount,
        at: dated ? new Date("2026-11-20T12:00:00Z") : null,
        reason: "w1797 fixture",
      } as any,
    });
  }

  function voidAt(
    t: T,
    invoiceId: string,
    over: { voidedAt?: Date; bouncedAt?: Date; voidReason?: string },
  ) {
    return prisma.invoicePayment.create({
      data: {
        tenantId: t.id,
        invoiceId,
        amount: 10,
        method: "CASH",
        status: "VOID",
        recordedVia: "SYSTEM",
        ...over,
      } as any,
    });
  }

  function paymentAt(t: T, invoiceId: string, createdAt: Date, recordedVia: string | null) {
    return prisma.invoicePayment.create({
      data: {
        tenantId: t.id,
        invoiceId,
        amount: 10,
        method: "CASH",
        status: "PAID",
        createdAt,
        recordedVia,
        recordedById: recordedVia ? "u-test" : null,
      } as any,
    });
  }

  async function request(
    t: T,
    kind: string,
    status: string,
    amount: number,
    paymentGroupId: string,
  ) {
    const r = await prisma.buyerPaymentRequest.create({
      data: {
        tenantId: t.id,
        customerId: t.customerId,
        kind,
        status,
        amount,
        paymentGroupId,
      } as any,
    });
    return r.id;
  }

  function runReport(slug: string): Record<string, string[]> {
    const res = spawnSync("node", [SCRIPT, "--tenant", slug, "--verbose"], {
      env: { ...process.env, DATABASE_URL: url },
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(res.status).not.toBe(2); // 2 = a check errored or the run failed
    const ids: Record<string, string[]> = {};
    rawLines = {};
    const verbose = res.stdout.split("--- VERBOSE")[1] ?? "";
    for (const block of verbose.split(/\n(?=\[(?:critical|high|medium|low)\] )/)) {
      const head = /^\[\w+\] (\S+) \(\d+ rows\):/.exec(block.trim());
      if (head) {
        rawLines[head[1]] = block
          .split("\n")
          .slice(1)
          .map((l) => l.trim());
        ids[head[1]] = block
          .split("\n")
          .slice(1)
          .map((l) => l.trim().split(/\s+/)[0])
          .filter((id) => /^[0-9a-f-]{36}$/.test(id));
      }
    }
    return ids;
  }

  it("invoice-partial-status-drift: fires on a PARTIAL invoice with no payment, clean with a part payment", () => {
    const ids = runReport(a.slug)[CHECKS[0]] ?? [];
    expect(ids).toContain(fx.partialFire);
    expect(ids).not.toContain(fx.partialClean);
  }, 150_000);

  it("payment-group-mixed-tenant: fires for a group across two tenants (both runs), clean for a one-tenant group", () => {
    const ra = runReport(a.slug)[CHECKS[1]] ?? [];
    expect(ra).toContain(fx.mixedGroup);
    expect(ra).not.toContain(fx.oneTenantGroup);
    expect(runReport(b.slug)[CHECKS[1]] ?? []).toContain(fx.mixedGroup);
  }, 150_000);

  it("buyer-request-group-overapplied: fires on an over-applied APPROVED cash request, clean when exact or a SETTLED card request", () => {
    const ids = runReport(a.slug)[CHECKS[2]] ?? [];
    expect(ids).toContain(fx.overReq);
    expect(ids).not.toContain(fx.exactReq);
    expect(ids).not.toContain(fx.cardReq);
  }, 150_000);

  it.each([
    ["creditnote-used-drift", "note"],
    ["advance-balance-drift", "advance"],
  ])(
    "%s (W-2034): a wallet drawn by a payment and a paid refund is clean; a requested refund explains nothing",
    async (check, kind) => {
      const t = await seedTenant(`refund-${kind}`);
      // 100.00 of credit: 30.00 applied to an invoice, 20.00 refunded, so 50.00 is drawn
      const drawn = async (refundStatus: "PAID" | "REQUESTED") => {
        const own = { tenantId: t.id, customerId: t.customerId, amount: 100 };
        const inv = await invoice(t, "SENT", 100);
        const wallet =
          kind === "note"
            ? await prisma.creditNote.create({
                data: { ...own, amountUsed: 50, creditNoteNumber: inv.invoiceNumber } as any,
              })
            : await prisma.advancePayment.create({
                data: { ...own, balance: 50, method: "CASH" } as any,
              });
        const source =
          kind === "note" ? { creditNoteId: wallet.id } : { advancePaymentId: wallet.id };
        const method = kind === "note" ? "CREDIT_NOTE" : "ADVANCE";
        await payment(t, inv.id, 30, undefined, { method, ...source });
        await prisma.customerRefund.create({
          data: {
            ...own,
            ...source,
            amount: 20,
            sourceKind: method,
            tender: "CASH",
            status: refundStatus,
            reason: "w2034 fixture",
            requestedById: "u-test",
            requestedAt: new Date(),
            refundedAt: refundStatus === "PAID" ? new Date() : null,
          },
        });
        return wallet.id;
      };
      const paid = await drawn("PAID");
      const requested = await drawn("REQUESTED");
      const ids = runReport(t.slug)[check] ?? [];
      expect(ids).not.toContain(paid);
      expect(ids).toContain(requested);
    },
    150_000,
  );

  it("payment-void-unstamped fires on a VOID row with no reason after a stamped void, clean on an old one", () => {
    const ids = runReport(d.slug)[CHECKS[4]] ?? [];
    expect(ids).toContain(fx.pvFire);
    expect(ids).toContain(fx.pvBounceFire); // dated by bouncedAt when voidedAt is null
    expect(ids).not.toContain(fx.pvStamped);
    expect(ids).not.toContain(fx.pvOld);
    expect(ids).not.toContain(fx.pvBounceOld);
    // the cut is per tenant: d's cut (day 10) never reaches a's row (day 20), and d's rows never enter a's run
    const inA = runReport(a.slug)[CHECKS[4]] ?? [];
    expect(inA).not.toContain(fx.pvOtherTenant);
    expect(inA).not.toContain(fx.pvFire);
  }, 150_000);

  // ── W-1797 PR-3: write-off detection counts (ids and amounts only) ──────────────────────────────
  describe("W-1797 PR-3: write-off checks", () => {
    const lineOf = (check: string, id: string) =>
      rawLines[check]?.find((l) => l.startsWith(id)) ?? "";

    it("writeoff-events-differ-from-balance: fires when dated events (100.00) differ from the balance (60.00); clean at 60.00 and at WRITE_OFF 100 + REINSTATE 40", () => {
      const ids = runReport(c.slug)[WRITEOFF_CHECKS[0]] ?? [];
      expect(ids).toContain(fx.woDiffers);
      expect(lineOf(WRITEOFF_CHECKS[0], fx.woDiffers)).toContain("diff=40");
      expect(ids).not.toContain(fx.woExact);
      expect(ids).not.toContain(fx.woReinstated);
    }, 150_000);

    it("writeoff-legacy-no-events-or-date: no events, or an event with at NULL, fires here and NOT in the differ check; the dated clean invoice is in neither", () => {
      const all = runReport(c.slug);
      const legacy = all[WRITEOFF_CHECKS[1]] ?? [];
      const differs = all[WRITEOFF_CHECKS[0]] ?? [];
      for (const id of [fx.woNoEvents, fx.woUndated]) {
        expect(legacy).toContain(id);
        expect(differs).not.toContain(id);
      }
      expect(legacy).not.toContain(fx.woExact);
      expect(differs).not.toContain(fx.woExact);
    }, 150_000);

    it("void-with-net-writeoff-events: a VOID invoice with a dated WRITE_OFF 100.00 fires with 100.00; WRITE_OFF 100 + REINSTATE 100 nets to zero and is clean", () => {
      const ids = runReport(c.slug)[WRITEOFF_CHECKS[2]] ?? [];
      expect(ids).toContain(fx.voidFire);
      expect(lineOf(WRITEOFF_CHECKS[2], fx.voidFire)).toContain("net=100");
      expect(ids).not.toContain(fx.voidClean);
    }, 150_000);

    it("writeoff-check-payment-not-cleared: a DEPOSITED CHECK on a WRITTEN_OFF invoice fires with 40.00; CLEARED, VOID and non-CHECK payments are clean", () => {
      const ids = runReport(c.slug)[WRITEOFF_CHECKS[3]] ?? [];
      expect(ids).toContain(fx.checkDeposited);
      expect(lineOf(WRITEOFF_CHECKS[3], fx.checkDeposited)).toContain("amount=40");
      expect(ids).not.toContain(fx.checkCleared);
      expect(ids).not.toContain(fx.checkVoid);
      expect(ids).not.toContain(fx.cashOnWo);
    }, 150_000);
  });
  it("payment-unrecorded fires on a null-recorder row written after a stamped row, clean on a stamped row and on an older null row (the self-test row)", () => {
    const ids = runReport(c.slug)[CHECKS[3]] ?? [];
    expect(ids).toContain(fx.unrecFire);
    expect(ids).not.toContain(fx.unrecStamped);
    expect(ids).not.toContain(fx.unrecOld);
    // tenant isolation: another tenant's unstamped rows never enter this run, and this tenant's cut never reaches tenant A
    expect(runReport(a.slug)[CHECKS[3]] ?? []).not.toContain(fx.unrecFire);
  }, 150_000);
});
