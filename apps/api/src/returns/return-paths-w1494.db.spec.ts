/**
 * W-1494 (backlog row 28, "test all return paths"): the STANDARD return path (web /returns and the phone's returns/new +
 * driver stop return, all POST /returns -> approve -> receive -> processRefund) on REAL Postgres: the money, the cap at the
 * charged price and the restock, and (SA-1553 + r1) where the store credit lands: processRefund applies it to the return's
 * own source invoice when that invoice is SENT, VIEWED, PARTIAL or OVERDUE, in its own transaction after the mint, and the
 * apply never fails the refund. The counter and the INLINE capture (web RecordReturnAction, phone returns/inline) are pinned
 * by counter-returns-proof.db.spec.ts R1-R4, R7 and T1.
 *
 * Fixture: product P ($10 each), order O of 10 delivered, ONE invoice $100 (SENT and unpaid unless a case says otherwise).
 * Return 4 (EXCESS_ORDER, a restocking reason; DAMAGED never restocks by design).
 *
 * Runs only under `npm run local:test:db`. Throwaway `qa-r28-<run>-<n>` tenants (assertTestTenant); acme placeholders only.
 */
import { randomUUID } from "crypto";
import { Test } from "@nestjs/testing";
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

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

type SeedOpts = { charged?: number; status?: string; paid?: number; otherInvoice?: boolean };

describeDb("W-1494: the STANDARD return path, $100 sale with a $40 return — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let returns: ReturnsService;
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
        {
          provide: NumberingService,
          useValue: {
            reserveNext: jest.fn().mockImplementation(async () => `CN-R28-${RUN}-${++cnSeq}`),
          },
        },
      ],
    }).compile();
    returns = mod.get(ReturnsService);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.stockMovement.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.returnItem.deleteMany(where).catch(swallow);
      await prisma.return.deleteMany(where).catch(swallow);
      await prisma.creditNoteItem.deleteMany(where).catch(swallow);
      await prisma.creditNote.deleteMany(where).catch(swallow);
      await prisma.invoiceItem.deleteMany(where).catch(swallow);
      await prisma.invoice.deleteMany(where).catch(swallow);
      await prisma.orderReviewFlag.deleteMany(where).catch(swallow);
      await prisma.orderItem.deleteMany(where).catch(swallow);
      await prisma.order.deleteMany(where).catch(swallow);
      await prisma.product.deleteMany(where).catch(swallow);
      await prisma.customer.deleteMany(where).catch(swallow);
      await prisma.auditLog.deleteMany(where).catch(swallow);
      await prisma.user.deleteMany(where).catch(swallow);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(swallow);
    }
    await prisma?.$disconnect();
  });

  async function seed(label: string, opts: SeedOpts = {}) {
    const charged = opts.charged ?? 10;
    seq += 1;
    const slug = assertTestTenant(`qa-r28-${RUN}-${seq}-${label}`, "return-paths-w1494.db.spec.ts");
    const tenant = await prisma.tenant.create({ data: { slug, name: `r28 ${slug}` } });
    tenantIds.push(tenant.id);
    const tenantId = tenant.id;
    const staff = await prisma.user.create({
      data: {
        email: `op-${slug}@example.invalid`,
        username: `op-${slug}`,
        role: "OPERATOR",
        tenantId,
      },
    });
    const buyer = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, username: slug, role: "CUSTOMER", tenantId },
    });
    const customer = await prisma.customer.create({
      data: { userId: buyer.id, businessName: `Acme ${label}`, contactName: "Acme", tenantId },
    });
    const product = await prisma.product.create({
      data: { tenantId, name: `Acme widget ${slug}`, unit: "each", pricePerUnit: 10 } as any,
    });
    const order = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderNumber: `ORD-R28-${RUN}-${seq}`,
        subtotal: 10 * charged,
        tax: 0,
        total: 10 * charged,
        status: "DELIVERED",
      } as any,
    });
    const line = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: order.id,
        productId: product.id,
        name: product.name,
        position: 0,
        qty: 10,
        deliveredQty: 10,
        unitPrice: charged,
        subtotal: 10 * charged,
      } as any,
    });
    const invoiceNumber = `INV-R28-${RUN}-${seq}`;
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber,
        status: (opts.status ?? "SENT") as any,
        subtotal: 10 * charged,
        taxAmount: 0,
        total: 10 * charged,
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        orderItemId: line.id,
        productId: product.id,
        description: "Acme widget",
        qty: 10,
        unitPrice: charged,
        subtotal: 10 * charged,
        ...(charged !== 10 ? { originalPrice: 10 } : {}),
      } as any,
    });
    if (opts.paid) {
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: opts.paid,
          method: "CASH",
          status: "PAID",
        } as any,
      });
    }
    // Red 6: the customer's OTHER open invoice (no order) must never take this return's credit.
    let otherInvoiceId: string | undefined;
    if (opts.otherInvoice) {
      const other = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceNumber: `INV-R28-${RUN}-${seq}-B`,
          status: "SENT",
          subtotal: 25,
          taxAmount: 0,
          total: 25,
        },
      });
      otherInvoiceId = other.id;
    }
    return {
      tenantId,
      staffId: staff.id,
      customerId: customer.id,
      orderId: order.id,
      productId: product.id,
      invoiceId: invoice.id,
      invoiceNumber,
      otherInvoiceId,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;

  /**
   * POST /returns -> approve -> receive -> refund (store credit, the default), as the operator does it on web or phone.
   * `beforeRefund` runs after receive, so a case can change the order's state the refund then meets.
   */
  async function returnFour(s: Seed, beforeRefund?: () => Promise<unknown>) {
    const ret: any = await tenantCtx.run(s.tenantId, async () => {
      const r: any = await returns.create(
        {
          orderId: s.orderId,
          reason: "EXCESS_ORDER",
          items: [{ productId: s.productId, qty: 4 }],
        } as any,
        s.staffId,
        "OPERATOR",
      );
      await returns.approve(r.id);
      await returns.receive(r.id, s.staffId, { restock: true });
      return r;
    });
    if (beforeRefund) await beforeRefund();
    const res: any = await tenantCtx.run(s.tenantId, () => returns.processRefund(ret.id));
    return { returnId: ret.id as string, res };
  }

  /** What the customer owes on an invoice: total less settled (PAID) payments, CREDIT_NOTE rows included. */
  async function balanceOf(s: Seed, invoiceId = s.invoiceId) {
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const paid = await prisma.invoicePayment.findMany({
      where: { tenantId: s.tenantId, invoiceId, status: "PAID" },
    });
    return Number(inv.total) - paid.reduce((n, p) => n + Number(p.amount), 0);
  }

  async function creditRows(s: Seed) {
    return prisma.invoicePayment.findMany({
      where: { tenantId: s.tenantId, method: "CREDIT_NOTE" },
    });
  }

  async function theNote(s: Seed) {
    const note = await prisma.creditNote.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    return { note, unapplied: Number(note.amount) - Number(note.amountUsed) };
  }

  it("P-S1) money and cap: one credit note of 40.00 (4 x the charged 10.00), sourced to the sale's invoice", async () => {
    const s = await seed("money");
    const { returnId } = await returnFour(s);
    const ret = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    expect(ret.status).toBe("REFUNDED");
    const notes = await prisma.creditNote.findMany({ where: { tenantId: s.tenantId } });
    expect(notes).toHaveLength(1);
    expect(Number(notes[0].amount)).toBe(40);
    expect(notes[0].invoiceId).toBe(s.invoiceId);
  });

  it("P-S1b) cap is the charged price: a line sold on promotion at 8.00 (list 10.00) credits 4 x 8.00 = 32.00, never 40.00", async () => {
    const s = await seed("promo", { charged: 8 });
    await returnFour(s);
    const note = await prisma.creditNote.findFirstOrThrow({ where: { tenantId: s.tenantId } });
    expect(Number(note.amount)).toBe(32);
  });

  it("P-S2) stock: one RETURN movement of +4 pieces under the return's reference", async () => {
    const s = await seed("stock");
    await returnFour(s);
    const moves = await prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId, productId: s.productId },
    });
    expect(moves.map((m) => [m.type, Number(m.quantity)])).toEqual([["RETURN", 4]]);
  });

  it("P-S3) aging: the unpaid $100 sale owes $60 after the $40 return, with $0 unapplied credit (owner rule, row 28)", async () => {
    const s = await seed("aging");
    const { res } = await returnFour(s);
    const { note, unapplied } = await theNote(s);
    const rows = await creditRows(s);
    // Recorded together so one red run shows every half of the wrong state.
    expect({
      owes: await balanceOf(s),
      unapplied,
      noteStatus: note.status,
      rows: rows.map((r) => [r.invoiceId, Number(r.amount), r.creditNoteId, r.autoApplied]),
      creditApplied: res.creditApplied,
    }).toEqual({
      owes: 60,
      unapplied: 0,
      noteStatus: "APPLIED",
      rows: [[s.invoiceId, 40, note.id, false]],
      creditApplied: { invoiceNumber: s.invoiceNumber, applied: 40, balanceDue: 60, kept: 0 },
    });
  });

  it("SA-1553 red 2) partly paid: $70 cash then a $40 return applies $30; the invoice is PAID and $10 stays as credit", async () => {
    const s = await seed("partly", { status: "PARTIAL", paid: 70 });
    const { res } = await returnFour(s);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    expect({
      owes: await balanceOf(s),
      status: inv.status,
      unapplied: (await theNote(s)).unapplied,
      rows: (await creditRows(s)).map((r) => Number(r.amount)),
      creditApplied: res.creditApplied,
    }).toEqual({
      owes: 0,
      status: "PAID",
      unapplied: 10,
      rows: [30],
      // W-1575 D: `kept` is the note's own remaining credit, the same $10 as `unapplied`
      creditApplied: { invoiceNumber: s.invoiceNumber, applied: 30, balanceDue: 0, kept: 10 },
    });
  });

  it("SA-1553 red 3) paid in full: nothing is applied, the refund succeeds, the $40 stays as credit", async () => {
    const s = await seed("paid", { status: "PAID", paid: 100 });
    const { returnId, res } = await returnFour(s);
    const ret = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    expect({
      status: ret.status,
      unapplied: (await theNote(s)).unapplied,
      rows: (await creditRows(s)).length,
      creditApplied: res.creditApplied,
    }).toEqual({ status: "REFUNDED", unapplied: 40, rows: 0, creditApplied: null });
  });

  it("SA-1553 red 4) an open price review on the order: the refund succeeds, nothing is applied, no 409 escapes", async () => {
    const s = await seed("review");
    const { returnId, res } = await returnFour(s, () =>
      prisma.orderReviewFlag.create({
        data: {
          tenantId: s.tenantId,
          orderId: s.orderId,
          kind: "PRICE_CHANGED_OFFLINE",
          detail: {},
        },
      }),
    );
    const ret = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    expect({
      status: ret.status,
      owes: await balanceOf(s),
      unapplied: (await theNote(s)).unapplied,
      creditApplied: res.creditApplied,
    }).toEqual({ status: "REFUNDED", owes: 100, unapplied: 40, creditApplied: null });
  });

  it("SA-1553 red 6) the customer's other open invoice is untouched: the credit lands only on the return's source", async () => {
    const s = await seed("other", { otherInvoice: true });
    await returnFour(s);
    expect({
      source: await balanceOf(s),
      other: await balanceOf(s, s.otherInvoiceId),
      rows: (await creditRows(s)).map((r) => r.invoiceId),
    }).toEqual({ source: 60, other: 25, rows: [s.invoiceId] });
  });

  it("SA-1553 r1) a DRAFT source is not applied: no payment row, the $40 stays as credit, creditApplied null", async () => {
    const s = await seed("draft", { status: "DRAFT" });
    const { res } = await returnFour(s);
    expect({
      rows: (await creditRows(s)).length,
      unapplied: (await theNote(s)).unapplied,
      creditApplied: res.creditApplied,
    }).toEqual({ rows: 0, unapplied: 40, creditApplied: null });
  });

  it("SA-1553 r1) an OVERDUE source is applied the same way (the allow-list is SENT, VIEWED, PARTIAL, OVERDUE)", async () => {
    const s = await seed("overdue", { status: "OVERDUE" });
    const { res } = await returnFour(s);
    expect(res.creditApplied).toEqual({
      invoiceNumber: s.invoiceNumber,
      applied: 40,
      balanceDue: 60,
      kept: 0,
    });
  });

  it("SA-1553 r1) a replayed processRefund is refused (no longer RECEIVED) and exactly one CREDIT_NOTE payment remains", async () => {
    const s = await seed("replay");
    const { returnId } = await returnFour(s);
    await expect(tenantCtx.run(s.tenantId, () => returns.processRefund(returnId))).rejects.toThrow(
      /Only RECEIVED returns can be refunded/,
    );
    expect((await creditRows(s)).map((r) => Number(r.amount))).toEqual([40]);
  });
});
