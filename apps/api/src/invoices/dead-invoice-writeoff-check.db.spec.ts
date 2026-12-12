/**
 * B1665 (real Postgres): the `payment-on-dead-invoice` and `payment-on-undated-writeoff` checks of
 * `scripts/data-integrity-report.mjs`.
 *
 * A write-off covers only what is still owed after every payment (`writeOffInTx`, invoice-write-off.ts), so a credit applied BEFORE the
 * write-off paid real money on the invoice and is legitimate. The B66/B67 footprint is a credit applied AFTER the invoice went dead.
 * The old check flagged every live CREDIT_NOTE/ADVANCE row on a WRITTEN_OFF invoice with no time condition. This is a CHECK bug: the
 * app state in R1 is correct and no app code changes.
 *
 *   R1  a real credit applied (CreditNotesService.applyToInvoice) then a real write-off (InvoicesService.writeOff): neither check
 *       flags it. TODAY (before the fix) payment-on-dead-invoice shows this row, the false positive.
 *   R1b the same with an ADVANCE row typed in before the write-off (no ADVANCE apply writer is in scope): neither check flags it.
 *   R2  written off by the real writer, then a credit row typed in AFTER `writtenOffAt`: critical, before and after the fix.
 *   R3  a VOID invoice (real voidInvoice) with a live credit row typed in after the void: critical, before and after.
 *   R4  legacy: `writtenOffAt` NULL with a live credit row: payment-on-undated-writeoff only.
 *   R5  tenant isolation: tenant B's R2 and R4 rows never appear in a `--tenant A` run.
 *   R6  reinstate then write off again: SKIPPED. No reinstate writer exists in the app today (only the append helper's REINSTATE
 *       event kind), so the case cannot be driven with real writers. The check reads the CURRENT `writtenOffAt` as R1 does.
 *
 * Runs only under `npm run local:test:db` (jest.db.config.js). Tenants are throwaway `qa-b1665-<run>-<n>-<label>` slugs approved by
 * `assertTestTenant`; afterAll deletes what this run made.
 */
import { randomUUID } from "crypto";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { spawnSync } from "child_process";
import path from "path";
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
import { InvoicesService } from "./invoices.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const REPO_ROOT = path.resolve(__dirname, "../../../..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "data-integrity-report.mjs");
const DEAD = "payment-on-dead-invoice";
const UNDATED = "payment-on-undated-writeoff";
// The two checks under test plus neighbours: every run asserts ALL of them print a number, so a rename or a removal cannot pass.
const CHECKS = [
  DEAD,
  UNDATED,
  "payment-stuck-draft",
  "invoice-unpaid-with-payments",
  "invoice-header-math",
] as const;

describeDb("B1665: dead-invoice write-off checks (real Postgres)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let creditNotes: CreditNotesService;
  let invoices: InvoicesService;
  let ctl: Client; // raw connection: fixture UPDATEs
  let url = "";
  const tenantIds: string[] = [];
  let seq = 0;
  let invSeq = 0;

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
          useValue: { reserveNext: jest.fn().mockResolvedValue(`CN-B1665-${RUN}`) },
        },
      ],
    }).compile();
    creditNotes = mod.get(CreditNotesService);
    // The real InvoicesService.writeOff / voidInvoice on the real connected prisma (the credit-drift-report.db.spec.ts wiring).
    invoices = Object.assign(Object.create(InvoicesService.prototype), {
      prisma,
      creditNotes,
      ledger: anyMethod,
      gateway: anyMethod,
      commissionEngine: anyMethod,
      sellingRestrictions: anyMethod,
      logger: new Logger("b1665-invoices"),
    });
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.invoiceWriteOffEvent.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await ctl?.end().catch(swallow);
    await prisma?.$disconnect();
  }, 120_000);

  const sql = (q: string, p: unknown[] = []) => ctl.query(q, p);

  /** One tenant with a customer and an actor. */
  async function seed(label: string) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-b1665-${RUN}-${seq}-${label}`,
      "dead-invoice-writeoff-check.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `b1665 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: `c ${label}`, contactName: `c ${label}`, tenantId },
    });
    const actor = await prisma.user.create({
      data: {
        email: `op-${slug}@example.invalid`,
        username: `op-${slug}`,
        role: "OPERATOR",
        tenantId,
      },
    });
    return { tenantId, slug, customerId: customer.id, actorId: actor.id };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /** An open SENT invoice of $100.00 with no payments. */
  async function openInvoice(s: Seed): Promise<string> {
    invSeq += 1;
    const inv = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceNumber: `INV-B1665-${RUN}-${invSeq}`,
        status: "SENT",
        subtotal: 100,
        taxAmount: 0,
        total: 100,
      },
    });
    return inv.id;
  }

  /** A $40.00 credit memo in the customer's wallet (the memo is typed in; the APPLY below is the real writer). */
  async function memo(s: Seed): Promise<string> {
    invSeq += 1;
    const cn = await prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        creditNoteNumber: `CN-B1665-${RUN}-${invSeq}`,
        amount: 40,
        status: "ISSUED",
      },
    });
    return cn.id;
  }

  /** The REAL apply writer: writes the CREDIT_NOTE InvoicePayment and moves the memo's amountUsed. */
  const applyCredit = async (s: Seed, invoiceId: string): Promise<string> => {
    const cnId = await memo(s);
    await tenantCtx.run(s.tenantId, () =>
      creditNotes.applyToInvoice(cnId, invoiceId, TEST_RECORDER, 40),
    );
    const row = await prisma.invoicePayment.findFirstOrThrow({
      where: { invoiceId, method: "CREDIT_NOTE", status: { not: "VOID" } },
    });
    return row.id;
  };

  /** The REAL write-off writer (InvoicesService.writeOff, which calls writeOffInvoice). */
  const writeOff = (s: Seed, invoiceId: string) =>
    tenantCtx.run(s.tenantId, () =>
      invoices.writeOff(invoiceId, { reason: "uncollectable" }, s.actorId),
    );

  /** A hand-typed credit row (a CREDIT_NOTE/ADVANCE InvoicePayment) whose createdAt is `offsetMinutes` from the write-off. */
  async function typeCreditRow(
    s: Seed,
    invoiceId: string,
    method: "CREDIT_NOTE" | "ADVANCE",
    offsetMinutes: number,
  ): Promise<string> {
    const row = await prisma.invoicePayment.create({
      data: { tenantId: s.tenantId, invoiceId, amount: 10, method, status: "PAID" } as any,
    });
    await sql(
      `UPDATE "InvoicePayment" SET "createdAt" = (SELECT "writtenOffAt" FROM "Invoice" WHERE id = $2)
         + ($3 || ' minutes')::interval WHERE id = $1`,
      [row.id, invoiceId, String(offsetMinutes)],
    );
    return row.id;
  }

  /** Runs the report for one tenant slug with --verbose; returns the offending ids per check name. */
  function runReport(slug: string): {
    ids: Record<string, string[]>;
    counts: Record<string, number>;
  } {
    const res = spawnSync("node", [SCRIPT, "--tenant", slug, "--verbose"], {
      cwd: REPO_ROOT,
      env: { ...process.env, DATABASE_URL: url },
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(res.status).not.toBe(2); // 2 = a check errored or the run failed
    const counts: Record<string, number> = {};
    for (const line of res.stdout.split("\n")) {
      const m = /^(\S+)\s+(critical|high|medium|low)\s+(\d+|ERR|skip)\b/.exec(line);
      if (m && (CHECKS as readonly string[]).includes(m[1])) counts[m[1]] = Number(m[3]);
    }
    // A rename or a removal of any named check shows up here as a missing number.
    for (const name of CHECKS) expect(Number.isInteger(counts[name])).toBe(true);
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
    return { ids, counts };
  }
  const idsOf = (r: ReturnType<typeof runReport>, c: string) => r.ids[c] ?? [];

  // One shared fixture set in tenant A; tenant B holds an R2 and an R4 row of its own for the isolation case.
  let a: Seed;
  let b: Seed;
  const f: Record<string, string> = {}; // payment-row ids by case
  const inv: Record<string, string> = {}; // invoice ids by case
  let r1Gap = 0; // writtenOffAt - credit createdAt, ms (R1)

  beforeAll(async () => {
    a = await seed("a");
    b = await seed("b");

    // R1: real apply, then real write-off of the rest
    inv.r1 = await openInvoice(a);
    f.r1 = await applyCredit(a, inv.r1);
    await writeOff(a, inv.r1);

    // R1b: an ADVANCE row typed in BEFORE the write-off (-5 min relative to the write-off, so set after it is dated)
    inv.r1b = await openInvoice(a);
    await writeOff(a, inv.r1b);
    f.r1b = await typeCreditRow(a, inv.r1b, "ADVANCE", -5);

    // R2: written off by the real writer, then a credit row AFTER writtenOffAt (B67 footprint, hand-typed)
    inv.r2 = await openInvoice(a);
    await writeOff(a, inv.r2);
    f.r2 = await typeCreditRow(a, inv.r2, "CREDIT_NOTE", 5);

    // R3: a real void, then a live credit row typed in after it (the void already released every application)
    inv.r3 = await openInvoice(a);
    await tenantCtx.run(a.tenantId, () =>
      invoices.voidInvoice(
        inv.r3,
        { sub: a.actorId, role: "TENANT_ADMIN", tenantId: a.tenantId } as any,
        undefined,
      ),
    );
    f.r3 = (
      await prisma.invoicePayment.create({
        data: {
          tenantId: a.tenantId,
          invoiceId: inv.r3,
          amount: 10,
          method: "CREDIT_NOTE",
          status: "PAID",
        } as any,
      })
    ).id;

    // R4: legacy undated write-off (writtenOffAt set NULL by UPDATE) carrying a live credit row
    inv.r4 = await openInvoice(a);
    f.r4 = await applyCredit(a, inv.r4);
    await writeOff(a, inv.r4);
    await sql(`UPDATE "Invoice" SET "writtenOffAt" = NULL WHERE id = $1`, [inv.r4]);

    // tenant B: an R2 row and an R4 row of its own
    inv.bR2 = await openInvoice(b);
    await writeOff(b, inv.bR2);
    f.bR2 = await typeCreditRow(b, inv.bR2, "CREDIT_NOTE", 5);
    inv.bR4 = await openInvoice(b);
    f.bR4 = await applyCredit(b, inv.bR4);
    await writeOff(b, inv.bR4);
    await sql(`UPDATE "Invoice" SET "writtenOffAt" = NULL WHERE id = $1`, [inv.bR4]);

    const r1 = (
      await sql(
        `SELECT extract(epoch FROM (i."writtenOffAt" - x."createdAt")) * 1000 AS gap
           FROM "InvoicePayment" x JOIN "Invoice" i ON i.id = x."invoiceId" WHERE x.id = $1`,
        [f.r1],
      )
    ).rows[0];
    r1Gap = Number(r1.gap);
  }, 240_000);

  it("fixtures are what the writers produce: the write-off is dated and later than the applied credit", async () => {
    const written = await prisma.invoice.findUniqueOrThrow({ where: { id: inv.r1 } });
    expect(written.status).toBe("WRITTEN_OFF");
    expect(written.writtenOffAt).not.toBeNull();
    // the writer left the applied credit alone: it is still a live CREDIT_NOTE row, created strictly BEFORE the write-off
    const credit = await prisma.invoicePayment.findUniqueOrThrow({ where: { id: f.r1 } });
    expect(credit.status).not.toBe("VOID");
    expect(credit.method).toBe("CREDIT_NOTE");
    expect(r1Gap).toBeGreaterThan(0);
    // and the writer wrote off only the rest (60.00 of 100.00)
    const event = await prisma.invoiceWriteOffEvent.findFirstOrThrow({
      where: { invoiceId: inv.r1, kind: "WRITE_OFF" },
    });
    expect(Number(event.amount)).toBe(60);
    // R3: the void left the invoice VOID; R4: the legacy invoice is WRITTEN_OFF and undated
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: inv.r3 } })).status).toBe("VOID");
    const legacy = await prisma.invoice.findUniqueOrThrow({ where: { id: inv.r4 } });
    expect(legacy.status).toBe("WRITTEN_OFF");
    expect(legacy.writtenOffAt).toBeNull();
  });

  it("R1: a credit applied before the write-off is in neither check", async () => {
    const r = runReport(a.slug);
    expect(idsOf(r, DEAD)).not.toContain(f.r1);
    expect(idsOf(r, UNDATED)).not.toContain(f.r1);
  });

  it("R1b: an ADVANCE row dated before the write-off is in neither check", async () => {
    const r = runReport(a.slug);
    expect(idsOf(r, DEAD)).not.toContain(f.r1b);
    expect(idsOf(r, UNDATED)).not.toContain(f.r1b);
  });

  it("R2: B67 footprint (hand-typed, no writer makes it after the fix): credit created after the write-off is critical", async () => {
    const r = runReport(a.slug);
    expect(idsOf(r, DEAD)).toContain(f.r2);
    expect(idsOf(r, UNDATED)).not.toContain(f.r2);
  });

  it("R3: a live credit row on a VOID invoice is critical", async () => {
    const r = runReport(a.slug);
    expect(idsOf(r, DEAD)).toContain(f.r3);
    expect(idsOf(r, UNDATED)).not.toContain(f.r3);
  });

  it("R4: a credit row on an undated (legacy) write-off is in payment-on-undated-writeoff only", async () => {
    const r = runReport(a.slug);
    expect(idsOf(r, UNDATED)).toContain(f.r4);
    expect(idsOf(r, DEAD)).not.toContain(f.r4);
  });

  it("exact sets for tenant A: dead = R2 + R3, undated = R4", async () => {
    const r = runReport(a.slug);
    expect([...idsOf(r, DEAD)].sort()).toEqual([f.r2, f.r3].sort());
    expect(idsOf(r, UNDATED)).toEqual([f.r4]);
    expect(r.counts[DEAD]).toBe(2);
    expect(r.counts[UNDATED]).toBe(1);
  });

  it("R5: tenant B's rows never appear in a --tenant A run, and its own run lists only its own", async () => {
    const ra = runReport(a.slug);
    for (const id of [f.bR2, f.bR4]) {
      expect(idsOf(ra, DEAD)).not.toContain(id);
      expect(idsOf(ra, UNDATED)).not.toContain(id);
    }
    const rb = runReport(b.slug);
    expect(idsOf(rb, DEAD)).toEqual([f.bR2]);
    expect(idsOf(rb, UNDATED)).toEqual([f.bR4]);
  });
});
