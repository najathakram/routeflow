/**
 * W-1884 (under W-1722; DB lane): a credit memo made for "paid beyond this total" (`excessOverTotal`) is bounded by what
 * was paid in cash beyond that total and not yet credited, read on the server under the Invoice lock (one pure figure:
 * `uncreditedExcess` in @routeflow/pricing). Without the field nothing changes.
 *
 * Real CreditNotesService on real Postgres. Every tenant is a throwaway `qa-w1884-<run>-<n>` slug approved by
 * `assertTestTenant`, with acme data; `afterAll` deletes exactly the rows this file created. Collected only by
 * `jest.db.config.js`.
 */
import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "./credit-notes.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

describeDb("W-1884: the credit memo bounded by the uncredited overpayment: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let creditNotes: CreditNotesService;
  const reserveNext = jest.fn();
  const tenantIds: string[] = [];
  let seq = 0;
  let cnSeq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const anyMethod = new Proxy(
      {},
      { get: (_t, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : jest.fn()) },
    );
    reserveNext.mockImplementation(async () => `CN-W1884-${RUN}-${++cnSeq}`);
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        IdempotencyService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: anyMethod },
        { provide: NumberingService, useValue: { reserveNext } },
      ],
    }).compile();
    creditNotes = mod.get(CreditNotesService);
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    try {
      for (const tenantId of tenantIds) {
        const where = { where: { tenantId } };
        await prisma.invoicePayment.deleteMany(where).catch(swallow);
        await prisma.creditNoteApplyBlock.deleteMany(where).catch(swallow);
        await (prisma as any).creditNoteItem.deleteMany(where).catch(swallow);
        await prisma.creditNote.deleteMany(where).catch(swallow);
        await prisma.invoiceItem.deleteMany(where).catch(swallow);
        await prisma.invoice.deleteMany(where).catch(swallow);
        await prisma.customer.deleteMany(where).catch(swallow);
        await prisma.user.deleteMany(where).catch(swallow);
        await prisma.auditLog.deleteMany(where).catch(swallow);
        await (prisma as any).tenantConfig.deleteMany(where).catch(swallow);
        await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
      }
    } finally {
      await prisma?.$disconnect();
    }
  }, 120_000);

  /** A tenant with one customer and one PAID invoice of 100.00 with 100.00 cash on it. */
  async function seed(
    label: string,
    o: { cash?: number; extra?: Array<{ amount: number; method: string }> } = {},
  ) {
    seq += 1;
    const slug = assertTestTenant(
      `qa-w1884-${RUN}-${seq}-${label}`,
      "credit-note-excess-bound.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: `w1884 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    await (prisma as any).tenantConfig.create({ data: { tenantId, timezone: "UTC" } });
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: user.id, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        invoiceNumber: `INV-W1884-${RUN}-${seq}`,
        status: "PAID",
        subtotal: 100,
        taxAmount: 0,
        total: 100,
      },
    });
    for (const p of [{ amount: o.cash ?? 100, method: "CASH" }, ...(o.extra ?? [])])
      await prisma.invoicePayment.create({
        data: {
          invoiceId: invoice.id,
          amount: p.amount,
          method: p.method as any,
          status: "PAID",
          tenantId,
        },
      });
    const as = (fn: () => Promise<any>): Promise<any> =>
      tenantCtx.run(tenantId, fn) as Promise<any>;
    const notes = () => prisma.creditNote.findMany({ where: { tenantId } });
    const make = (amount: number, overTotal?: number) =>
      as(() =>
        (creditNotes as any).create({
          customerId: customer.id,
          invoiceId: invoice.id,
          amount,
          ...(overTotal === undefined ? {} : { excessOverTotal: overTotal }),
        }),
      );
    return { tenantId, customerId: customer.id, invoice, as, notes, make };
  }

  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e: any) {
      return { status: e.getStatus?.(), body: e.getResponse?.() };
    }
    return null;
  };

  it("a second memo of 20 at the same total 80 is refused with nothing left (master wrote CN-2)", async () => {
    const s = await seed("again");
    await s.make(20, 80);
    const r = await refusal(s.make(20, 80));
    expect(r?.status).toBe(400);
    expect(r?.body).toMatchObject({
      code: "CREDIT_NOTE_OVER_HEADROOM",
      excessBound: true,
      remaining: 0,
    });
    expect(await s.notes()).toHaveLength(1);
  });

  it("30 at total 70 is refused with 10 left (master accepted it), then 10 passes", async () => {
    const s = await seed("remainder");
    await s.make(20, 80);
    const r = await refusal(s.make(30, 70));
    expect(r?.body).toMatchObject({ excessBound: true, remaining: 10 });
    await s.make(10, 70);
    expect(await s.notes()).toHaveLength(2);
  });

  it("two concurrent creates of 20 at total 80: exactly one note (master wrote two)", async () => {
    const s = await seed("race");
    const out = await Promise.allSettled([s.make(20, 80), s.make(20, 80)]);
    expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(await s.notes()).toHaveLength(1);
  });

  it("a refused create burns no credit note number", async () => {
    const s = await seed("no-burn");
    await s.make(20, 80);
    reserveNext.mockClear();
    await refusal(s.make(30, 70));
    expect(reserveNext).not.toHaveBeenCalled();
  });

  it("an applied credit-note payment row is not cash: cash 60 + CN 40, total 80 leaves nothing", async () => {
    const s = await seed("cn-row", { cash: 60, extra: [{ amount: 40, method: "CREDIT_NOTE" }] });
    const r = await refusal(s.make(20, 80));
    expect(r?.status).toBe(400);
    expect(r?.body).toMatchObject({
      code: "CREDIT_NOTE_OVER_HEADROOM",
      excessBound: true,
      remaining: 0,
    });
    expect(await s.notes()).toHaveLength(0);
  });

  it("the field without an invoiceId is a 400", async () => {
    const s = await seed("no-invoice");
    const r = await refusal(
      s.as(() =>
        (creditNotes as any).create({
          customerId: s.customerId,
          amount: 5,
          excessOverTotal: 80,
        }),
      ),
    );
    expect(r?.status).toBe(400);
    expect(await s.notes()).toHaveLength(0);
  });

  it("without the field the behavior is unchanged: only the invoice-total cap applies", async () => {
    const s = await seed("unchanged");
    await s.make(20);
    await s.make(20);
    expect(await s.notes()).toHaveLength(2);
  });
});
