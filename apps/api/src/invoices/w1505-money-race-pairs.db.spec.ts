/**
 * W-1505 PR2: three writer pairs that had no race spec, on real Postgres (two connections, the interleave driven by the
 * database through `awaitBlockedWrite`, never a clock). The single-invoice "void vs one payment" case already lives in
 * `invoice-send-void-race.db.spec.ts` (SA-404f F1); these are the neighbours:
 *   P1  void vs allocate:  a payment spread over TWO invoices while one of them is voided. All or nothing.
 *   P2  memo apply vs void: a credit memo applied to an invoice while it is voided (void first, then both queued).
 *   P3  split-by-hand vs void: the staff hand-split save (`opts.handSplit`, live) while one listed invoice is voided.
 * Each asserts the money afterwards: no payment row hangs off a VOID invoice, a refused writer wrote nothing, and a
 * memo's `amountUsed` equals the live CREDIT_NOTE rows that carry it. Runs under `npm run local:test:db` only.
 * SAFETY: throwaway `qa-w1505-<run>-<n>-<label>` tenants (assertTestTenant); afterAll deletes what this run made.
 */
import { randomUUID } from "crypto";
import { Client } from "pg";
import { Test } from "@nestjs/testing";
import { Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { awaitBlockedWrite } from "../common/testing/await-blocked-write";
import { InvoicesService } from "./invoices.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
type Outcome = { ok: true; v: unknown } | { ok: false; e: any };
const settle = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(
    (v) => ({ ok: true as const, v }),
    (e) => ({ ok: false as const, e }),
  );
const statusOf = (o: Outcome) => (o.ok ? 200 : (o.e?.getStatus?.() ?? o.e?.status));

describeDb("W-1505 PR2: void vs allocate, memo apply, hand-split (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let creditNotes: CreditNotesService;
  let invoices: InvoicesService;
  let holder: Client; // holds the invoice lock and writes the void, as the void's own first statements do
  let obs: Client; // watches pg_blocking_pids
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    const url = requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    holder = new Client({ connectionString: url });
    obs = new Client({ connectionString: url });
    await Promise.all([holder.connect(), obs.connect()]);
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue(`CN-W1505-${RUN}`) },
        },
      ],
    }).compile();
    creditNotes = mod.get(CreditNotesService);
    // The real InvoicesService writers on the real connected prisma (the dead-invoice-writeoff-check.db.spec.ts wiring).
    invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes,
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: anyMethod,
      sellingRestrictions: anyMethod,
      logger: new Logger("w1505-invoices"),
    });
  }, 120_000);

  afterEach(async () => {
    await holder?.query("ROLLBACK").catch(() => undefined);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.advancePayment.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.paymentCounter.deleteMany({ where: { id: tenantId } }).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await holder?.end().catch(swallow);
    await obs?.end().catch(swallow);
    await prisma?.$disconnect();
  }, 120_000);

  /** A tenant, a customer, an actor, and two SENT $100.00 invoices (A older, B newer). */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w1505-${RUN}-${seq}-${label}`,
      "w1505-money-race-pairs.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `w1505 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `acme ${label}`, contactName: "acme", tenantId },
    });
    const mk = async (n: number, daysAgo: number) =>
      (
        await prisma.invoice.create({
          data: {
            tenantId,
            customerId: customer.id,
            invoiceNumber: `INV-W1505-${RUN}-${seq}-${n}`,
            status: "SENT",
            issueDate: new Date(Date.now() - daysAgo * 86_400_000),
            dueDate: new Date(Date.now() - daysAgo * 86_400_000),
            subtotal: 100,
            total: 100,
          },
        })
      ).id;
    const a = await mk(1, 10);
    const b = await mk(2, 5);
    const principal = { sub: user.id, role: "TENANT_ADMIN", tenantId } as any;
    return { tenantId, customerId: customer.id, a, b, principal };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /** The holder voids `invoiceId` (lock + write, uncommitted); `writers` start and must all block; then it commits. */
  async function voidWhile(invoiceId: string, writers: Array<() => Promise<unknown>>) {
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM "Invoice" WHERE id = $1 FOR UPDATE`, [invoiceId]);
    await holder.query(`UPDATE "Invoice" SET status = 'VOID', "updatedAt" = now() WHERE id = $1`, [
      invoiceId,
    ]);
    const running = writers.map((w) => settle(w()));
    await awaitBlockedWrite(obs, Promise.race(running.map((r) => r.then(() => undefined))));
    await holder.query("COMMIT");
    return Promise.all(running);
  }

  const state = async (id: string) => {
    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { id },
      include: { payments: true },
    });
    return {
      status: inv.status as string,
      live: inv.payments
        .filter((p) => p.status !== "VOID")
        .map((p) => `${p.method} ${Number(p.amount)}`),
    };
  };

  const pay = (s: Seed, rows: Array<{ invoiceId: string; amount: number }>, hand = false) =>
    tenantCtx.run(s.tenantId, () =>
      invoices.recordStandalonePayment(
        {
          customerId: s.customerId,
          totalAmount: rows.reduce((t, r) => t + r.amount, 0),
          method: "CASH",
          status: "PAID",
          allocations: hand ? rows.map((r) => ({ ...r, handSet: true })) : rows,
          ...(hand ? { scopeInvoiceIds: rows.map((r) => r.invoiceId) } : {}),
        } as any,
        {
          source: "STAFF_ALLOCATION",
          allocationCheck: "SEEN_MATCHES",
          ...(hand ? { handSplit: { principal: s.principal, mode: "live" as const } } : {}),
        } as any,
      ),
    );

  it("P1 void vs allocate: B voided while a $60 + $40 payment over A and B waits, the whole payment is refused and A stays unpaid", async () => {
    const s = await seed("p1");
    const [out] = await voidWhile(s.b, [
      () =>
        pay(s, [
          { invoiceId: s.a, amount: 60 },
          { invoiceId: s.b, amount: 40 },
        ]),
    ]);
    expect(statusOf(out)).toBe(400);
    expect(await state(s.a)).toEqual({ status: "SENT", live: [] });
    expect(await state(s.b)).toEqual({ status: "VOID", live: [] });
  });

  it("P1 control: nothing interleaves, the same payment lands $60 on A and $40 on B", async () => {
    const s = await seed("p1c");
    await pay(s, [
      { invoiceId: s.a, amount: 60 },
      { invoiceId: s.b, amount: 40 },
    ]);
    expect((await state(s.a)).live).toEqual(["CASH 60"]);
    expect((await state(s.b)).live).toEqual(["CASH 40"]);
  });

  it("P2 memo apply vs void: the void commits first, the queued apply is refused, the memo is untouched", async () => {
    const s = await seed("p2");
    const cn = await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        creditNoteNumber: `CN-W1505-${RUN}-${seq}`,
        amount: 40,
        status: "ISSUED",
      },
    });
    const [out] = await voidWhile(s.a, [
      () => tenantCtx.run(s.tenantId, () => creditNotes.applyToInvoice(cn.id, s.a, 40)),
    ]);
    expect(statusOf(out)).toBe(400);
    expect(await state(s.a)).toEqual({ status: "VOID", live: [] });
    const after = await prisma.creditNote.findUniqueOrThrow({ where: { id: cn.id } });
    expect({ used: Number(after.amountUsed), status: after.status }).toEqual({
      used: 0,
      status: "ISSUED",
    });
  });

  it("P2 both queued behind a held lock: apply and void serialize, and the memo's amountUsed always equals the live credit rows", async () => {
    const s = await seed("p2q");
    const cn = await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        creditNoteNumber: `CN-W1505-${RUN}-${seq}q`,
        amount: 40,
        status: "ISSUED",
      },
    });
    // The holder only holds the lock (no write); both writers queue behind it and run in whatever order Postgres grants.
    await holder.query("BEGIN");
    await holder.query(`SELECT id FROM "Invoice" WHERE id = $1 FOR UPDATE`, [s.a]);
    const apply = settle(
      tenantCtx.run(s.tenantId, () => creditNotes.applyToInvoice(cn.id, s.a, 40)),
    );
    const voiding = settle(
      tenantCtx.run(s.tenantId, () => invoices.voidInvoice(s.a, s.principal, undefined)),
    );
    await awaitBlockedWrite(
      obs,
      Promise.race([apply, voiding]).then(() => undefined),
    );
    await holder.query("COMMIT");
    await Promise.all([apply, voiding]);

    const inv = await prisma.invoice.findUniqueOrThrow({
      where: { id: s.a },
      include: { payments: true },
    });
    const memo = await prisma.creditNote.findUniqueOrThrow({ where: { id: cn.id } });
    const liveCredit = inv.payments
      .filter((p) => p.method === "CREDIT_NOTE" && p.status !== "VOID")
      .reduce((t, p) => t + Number(p.amount), 0);
    // Whichever order won: a credit never stays booked against a VOID invoice, and the memo agrees with its rows.
    expect(Number(memo.amountUsed)).toBe(liveCredit);
    if (inv.status === "VOID") expect(liveCredit).toBe(0);
  });

  it("P3 hand-split vs void: B voided while a staff hand-split of $70 / $30 over A and B waits, nothing is written", async () => {
    const s = await seed("p3");
    const [out] = await voidWhile(s.b, [
      () =>
        pay(
          s,
          [
            { invoiceId: s.a, amount: 70 },
            { invoiceId: s.b, amount: 30 },
          ],
          true,
        ),
    ]);
    expect(statusOf(out)).toBe(400);
    expect(await state(s.a)).toEqual({ status: "SENT", live: [] });
    expect(await state(s.b)).toEqual({ status: "VOID", live: [] });
  });
});
