/**
 * B1660 PR-2a: the STANDARD return undo (POST /returns/:id/undo, GET /returns/:id/undo-preview) on REAL Postgres. A return
 * refunded to store credit is cancelled, its restock and ledger reversal undone, its credit memo pulled back from every
 * invoice it paid and voided; a cash, card or check refund, the mint window, a legacy row, a never-billed close and a memo
 * used on a written-off invoice are refused with nothing written. Tests 1-14, 19 and 20 of the decision's PR-2a list
 * (local-assets, B1660 panel); test 15 is in regulated/sa839-void-unvoid-undo.db.spec.ts (it needs the regulated fixture).
 *
 * Fixture (as return-paths-w1494.db.spec.ts): product P ($10 each), order O of 10 delivered, ONE invoice $100. Return 4
 * (EXCESS_ORDER, restocked unless a case says otherwise) refunded to credit: one $40 memo sourced to the invoice.
 *
 * Runs only under `npm run local:test:db`. Throwaway `qa-b1660-<run>-<n>` tenants (assertTestTenant); acme placeholders.
 */
import { randomUUID } from "crypto";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { Test } from "@nestjs/testing";
import { Pool } from "pg";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { ReturnsService } from "./returns.service";
import { ReturnUndoService } from "./return-undo";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NumberingService } from "../import/numbering.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { waitUntilBlockedBy } from "../common/testing/blocked-wait";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const REPS = 20;

type SeedOpts = { status?: string; paid?: number; otherInvoice?: boolean };

const codeOf = (err: unknown) =>
  (err as { getResponse?: () => { code?: string } })?.getResponse?.()?.code;
const statusOf = (err: unknown) => (err as { getStatus?: () => number })?.getStatus?.();
const isDeadlock = (err: unknown) =>
  /40P01|deadlock detected/i.test(String((err as any)?.message ?? err));

describeDb("B1660 PR-2a: undo a STANDARD return refunded to credit — real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let returns: ReturnsService;
  let undoSvc: ReturnUndoService;
  let creditNotes: CreditNotesService;
  let pool: Pool;
  const emitCreditNoteVoided = jest.fn();
  const tenantIds: string[] = [];
  let seq = 0;
  let cnSeq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const gateway = new Proxy(
      { emitCreditNoteVoided },
      {
        get: (t: any, prop) =>
          prop in t ? t[prop] : prop === "then" || typeof prop === "symbol" ? undefined : jest.fn(),
      },
    );
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        ReturnUndoService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: gateway },
        {
          provide: NumberingService,
          useValue: {
            reserveNext: jest.fn().mockImplementation(async () => `CN-B1660-${RUN}-${++cnSeq}`),
          },
        },
      ],
    }).compile();
    returns = mod.get(ReturnsService);
    undoSvc = mod.get(ReturnUndoService);
    creditNotes = mod.get(CreditNotesService);
  });

  afterAll(async () => {
    const swallow = () => undefined;
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.stockMovement.deleteMany(where).catch(swallow);
      await prisma.invoicePayment.deleteMany(where).catch(swallow);
      await prisma.returnParkedRestock.deleteMany(where).catch(swallow);
      await prisma.orderCreditNote.deleteMany(where).catch(swallow);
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
    await pool?.end();
    await prisma?.$disconnect();
  });

  async function seed(label: string, opts: SeedOpts = {}) {
    seq += 1;
    const slug = assertTestTenant(`qa-b1660-${RUN}-${seq}-${label}`, "return-undo.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `b1660 ${slug}` } })).id;
    tenantIds.push(tenantId);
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
        orderNumber: `ORD-B1660-${RUN}-${seq}`,
        subtotal: 100,
        tax: 0,
        total: 100,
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
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId: order.id,
        invoiceNumber: `INV-B1660-${RUN}-${seq}`,
        status: (opts.status ?? "SENT") as any,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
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
        unitPrice: 10,
        subtotal: 100,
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
    let otherInvoiceId = "";
    if (opts.otherInvoice) {
      otherInvoiceId = (
        await prisma.invoice.create({
          data: {
            tenantId,
            customerId: customer.id,
            invoiceNumber: `INV-B1660-${RUN}-${seq}-B`,
            status: "SENT",
            subtotal: 25,
            taxAmount: 0,
            total: 25,
          },
        })
      ).id;
    }
    return {
      tenantId,
      staffId: staff.id,
      orderId: order.id,
      productId: product.id,
      invoiceId: invoice.id,
      otherInvoiceId,
    };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;
  const staff = (s: Seed) => ({ sub: s.staffId, role: "OPERATOR", tenantId: s.tenantId }) as any;
  const as = <T>(s: Seed, fn: () => Promise<T>) => tenantCtx.run(s.tenantId, fn);

  /** POST /returns -> approve -> receive (restock unless told otherwise); `refund: false` stops at RECEIVED. */
  async function returnFour(s: Seed, opts: { restock?: boolean; refund?: boolean } = {}) {
    return as(s, async () => {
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
      await returns.receive(r.id, s.staffId, { restock: opts.restock ?? true });
      if (opts.refund !== false) await returns.processRefund(r.id);
      return r.id as string;
    });
  }
  const undo = (s: Seed, id: string) => as(s, () => undoSvc.undo(id, staff(s)));
  const preview = (s: Seed, id: string) => as(s, () => undoSvc.preview(id));
  const ref = (id: string) => `RET-${id.slice(0, 8)}`;

  async function balanceOf(s: Seed, invoiceId = s.invoiceId) {
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const paid = await prisma.invoicePayment.findMany({
      where: { tenantId: s.tenantId, invoiceId, status: "PAID" },
    });
    return Number(inv.total) - paid.reduce((n, p) => n + Number(p.amount), 0);
  }
  const noteOf = async (returnId: string) => {
    const r = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    return r.creditNoteId
      ? prisma.creditNote.findUniqueOrThrow({ where: { id: r.creditNoteId } })
      : null;
  };
  const movements = (s: Seed, returnId: string) =>
    prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId, reference: ref(returnId) },
      orderBy: { createdAt: "asc" },
    });
  const net = (rows: Array<{ quantity: unknown }>) =>
    rows.reduce((n, r) => n + Number(r.quantity), 0);

  /** Everything an undo could write, for the "nothing written" refusals. */
  async function snapshot(s: Seed, returnId: string) {
    const r = await prisma.return.findUniqueOrThrow({ where: { id: returnId } });
    return {
      status: r.status,
      creditNoteId: r.creditNoteId,
      movements: await prisma.stockMovement.count({ where: { tenantId: s.tenantId } }),
      notes: (
        await prisma.creditNote.findMany({
          where: { tenantId: s.tenantId },
          select: { status: true },
        })
      ).map((n) => n.status),
      payments: await prisma.invoicePayment.count({
        where: { tenantId: s.tenantId, status: { not: "VOID" } },
      }),
    };
  }
  async function expectRefused(s: Seed, returnId: string, status: number, code: string) {
    const before = await snapshot(s, returnId);
    const err = await undo(s, returnId).then(
      () => undefined,
      (e) => e,
    );
    expect({ status: statusOf(err), code: codeOf(err) }).toEqual({ status, code });
    expect(await snapshot(s, returnId)).toEqual(before);
  }

  it("1) refunded to credit, unused, received with restock: CANCELLED, memo VOID, one reversing RET- row so the reference nets to zero", async () => {
    const s = await seed("unused", { status: "PAID", paid: 100 });
    const id = await returnFour(s);
    expect((await noteOf(id))?.amountUsed.toString()).toBe("0");
    const res: any = await undo(s, id);
    expect(res.status).toBe("CANCELLED");
    expect((await noteOf(id))?.status).toBe("VOID");
    const rows = await movements(s, id);
    expect(
      rows.filter((m) => m.notes === "RETURN_CANCELLED").map((m) => Number(m.quantity)),
    ).toEqual([-4]);
    expect(net(rows)).toBe(0);
    expect(res.amendedPeriod).toBeNull();
  });

  it("2) resolved without restocking: the undo writes zero stock rows and voids the memo", async () => {
    const s = await seed("norestock", { status: "PAID", paid: 100 });
    const id = await returnFour(s, { restock: false });
    expect(await movements(s, id)).toHaveLength(0);
    await undo(s, id);
    expect(await movements(s, id)).toHaveLength(0);
    expect((await noteOf(id))?.status).toBe("VOID");
  });

  it("3) memo auto-applied to its own source invoice: the payment is pulled back and the invoice owes the pre-credit figure", async () => {
    const s = await seed("applied");
    const statusBefore = (await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } }))
      .status;
    const id = await returnFour(s);
    expect(await balanceOf(s)).toBe(60);
    const res: any = await undo(s, id);
    expect(await balanceOf(s)).toBe(100);
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } })).status).toBe(
      statusBefore,
    );
    expect(res.undo.restored).toBe(40);
    const live = await prisma.invoicePayment.count({
      where: { tenantId: s.tenantId, method: "CREDIT_NOTE", status: { not: "VOID" } },
    });
    expect(live).toBe(0);
  });

  it("4) an unresolved parked restock is deleted before the movement scan; a resolved one is undone from its movement", async () => {
    const s = await seed("parked", { status: "PAID", paid: 100 });
    const id = await returnFour(s);
    const item = await prisma.returnItem.findFirstOrThrow({ where: { returnId: id } });
    // a second line's restock resolved later (its movement booked under the same RET- reference), and one still parked
    const resolved = await prisma.stockMovement.create({
      data: {
        tenantId: s.tenantId,
        productId: s.productId,
        type: "RETURN",
        quantity: 2,
        reference: ref(id),
        notes: "parked restock resolved",
      } as any,
    });
    await prisma.returnParkedRestock.create({
      data: {
        tenantId: s.tenantId,
        returnId: id,
        returnItemId: item.id,
        productId: s.productId,
        returnedQty: 3,
        reason: "unknown pack",
      },
    });
    const planned = await preview(s, id);
    expect(planned.stock).toEqual([{ productId: s.productId, quantity: 6 }]);
    await undo(s, id);
    expect(await prisma.returnParkedRestock.count({ where: { returnId: id } })).toBe(0);
    const rows = await movements(s, id);
    expect(rows.map((m) => m.id)).toContain(resolved.id);
    expect(net(rows)).toBe(0);
  });

  it("5) refunded by cash, card or check: 409 RETURN_REFUNDED_CASH, nothing written", async () => {
    const s = await seed("cash", { status: "PAID", paid: 100 });
    const id = await returnFour(s, { refund: false });
    await prisma.return.update({
      where: { id },
      data: {
        status: "REFUNDED",
        refundMethod: "EXTERNAL_REFUND",
        refundAmount: 40,
        refundedAt: new Date(),
      },
    });
    await expectRefused(s, id, 409, "RETURN_REFUNDED_CASH");
  });

  it("6) mint window (refunded to credit, no memo linked yet, amount above 0): 409 RETURN_UNDO_CREDIT_PENDING", async () => {
    const s = await seed("mint", { status: "PAID", paid: 100 });
    const id = await returnFour(s, { refund: false });
    await prisma.return.update({
      where: { id },
      data: {
        status: "REFUNDED",
        refundMethod: "CREDIT_NOTE",
        refundAmount: 40,
        refundedAt: new Date(),
      },
    });
    await expectRefused(s, id, 409, "RETURN_UNDO_CREDIT_PENDING");
  });

  it("7) legacy row (no refund method, but a memo): 409 RETURN_UNDO_LEGACY", async () => {
    const s = await seed("legacy", { status: "PAID", paid: 100 });
    const id = await returnFour(s);
    await prisma.return.update({ where: { id }, data: { refundMethod: null } });
    await expectRefused(s, id, 409, "RETURN_UNDO_LEGACY");
  });

  it("8) never-billed return closed at 0.00 (W-3157): the goods leave again, no memo and no money moves", async () => {
    const s = await seed("zero", { status: "PAID", paid: 100 });
    const id = await returnFour(s, { refund: false });
    await prisma.return.update({
      where: { id },
      data: {
        status: "REFUNDED",
        refundMethod: "CREDIT_NOTE",
        refundAmount: 0,
        refundedAt: new Date(),
      },
    });
    const owed = await balanceOf(s);
    const planned = await preview(s, id);
    expect(planned).toMatchObject({ creditNoteId: null, creditRemoved: 0, invoices: [] });
    expect(planned.stock).toEqual([{ productId: s.productId, quantity: 4 }]);
    const two = await Promise.allSettled([undo(s, id), undo(s, id)]);
    expect(two.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(net(await movements(s, id))).toBe(0);
    expect((await prisma.return.findUniqueOrThrow({ where: { id } })).status).toBe("CANCELLED");
    expect(await balanceOf(s)).toBe(owed);
  });

  type RaceMode = "sweep" | "invoice" | "newPayment";
  /**
   * One rep: a raw writer holds the source Order -> Invoice; the undo starts and must block on it; then the writer
   * finishes like the send-time sweep (takes the memo), like a source-invoice write, or like a sweep that applies the
   * memo to ANOTHER invoice (a new payment target the undo read past: it must answer 409 RETURN_CANCEL_RETRY).
   */
  async function raceRep(mode: RaceMode) {
    const s = await seed(mode, { otherInvoice: mode === "newPayment" });
    const id = await returnFour(s);
    const noteId = (await noteOf(id))!.id;
    const writer = await pool.connect();
    let undoErr: unknown;
    let writerErr: unknown;
    let blocked = false;
    try {
      await writer.query("BEGIN");
      await writer.query("SET LOCAL lock_timeout = '15s'");
      const pid = Number((await writer.query("SELECT pg_backend_pid() AS pid")).rows[0].pid);
      await writer.query('SELECT id FROM "Order" WHERE id = $1 FOR UPDATE', [s.orderId]);
      await writer.query('SELECT id FROM "Invoice" WHERE id = $1 FOR UPDATE', [s.invoiceId]);
      let settled = false;
      const running = undo(s, id)
        .catch((e) => {
          undoErr = e;
        })
        .finally(() => {
          settled = true;
        });
      blocked = await waitUntilBlockedBy(pool, pid, {
        timeoutMs: 10_000,
        intervalMs: 20,
        until: () => settled,
      });
      try {
        if (mode === "newPayment")
          await writer.query(
            `INSERT INTO "InvoicePayment" (id, "tenantId", "invoiceId", amount, method, status, "creditNoteId") VALUES ($1, $2, $3, 5, 'CREDIT_NOTE', 'PAID', $4)`,
            [randomUUID(), s.tenantId, s.otherInvoiceId, noteId],
          );
        if (mode === "invoice")
          await writer.query('UPDATE "Invoice" SET "updatedAt" = now() WHERE id = $1', [
            s.invoiceId,
          ]);
        else
          await writer.query('SELECT id FROM "CreditNote" WHERE id = $1 FOR NO KEY UPDATE', [
            noteId,
          ]);
        await writer.query("COMMIT");
      } catch (e) {
        writerErr = e;
        await writer.query("ROLLBACK").catch(() => undefined);
      }
      await running;
    } finally {
      writer.release();
    }
    const status = (await prisma.return.findUniqueOrThrow({ where: { id } })).status;
    return { undoErr, writerErr, blocked, status };
  }

  it("9) 20-rep barrier against the send-time sweep, a source-invoice writer and a new payment target: both commit, or 409 RETURN_CANCEL_RETRY with nothing written; never a 500 or a deadlock", async () => {
    const modes: RaceMode[] = ["sweep", "invoice", "newPayment"];
    const bad: string[] = [];
    for (let i = 0; i < REPS; i++) {
      const mode = modes[i % modes.length];
      const { undoErr, writerErr, blocked, status } = await raceRep(mode);
      const want =
        mode === "newPayment"
          ? { blocked: true, writer: "none", undo: "RETURN_CANCEL_RETRY", status: "REFUNDED" }
          : { blocked: true, writer: "none", undo: "none", status: "CANCELLED" };
      const got = {
        blocked,
        writer: writerErr ? String(writerErr) : "none",
        undo: undoErr
          ? (codeOf(undoErr) ?? `${isDeadlock(undoErr) ? "DEADLOCK " : ""}${String(undoErr)}`)
          : "none",
        status,
      };
      if (JSON.stringify(got) !== JSON.stringify(want))
        bad.push(`rep ${i} ${mode}: ${JSON.stringify(got)}`);
    }
    expect(bad).toEqual([]);
  }, 300_000);

  it("10) two undos at once: exactly one succeeds, stock is reversed once, the loser gets a 409", async () => {
    const s = await seed("twice", { status: "PAID", paid: 100 });
    const id = await returnFour(s);
    const results = await Promise.allSettled([undo(s, id), undo(s, id)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(statusOf(lost.reason)).toBe(409);
    expect(net(await movements(s, id))).toBe(0);
  });

  it("11) credit used on another invoice: a traced payment is pulled back; an untraced use refuses 400 RETURN_CREDIT_CONSUMED", async () => {
    const s = await seed("used", { status: "PAID", paid: 100, otherInvoice: true });
    const id = await returnFour(s);
    const note = (await noteOf(id))!;
    await as(s, () => creditNotes.applyToInvoice(note.id, s.otherInvoiceId, TEST_RECORDER, 25));
    expect(await balanceOf(s, s.otherInvoiceId)).toBe(0);
    await undo(s, id);
    expect(await balanceOf(s, s.otherInvoiceId)).toBe(25);

    const s2 = await seed("untraced", { status: "PAID", paid: 100 });
    const id2 = await returnFour(s2);
    await prisma.creditNote.update({
      where: { id: (await noteOf(id2))!.id },
      data: { amountUsed: 10 },
    });
    const err = await undo(s2, id2).then(
      () => undefined,
      (e) => e,
    );
    expect(statusOf(err)).toBe(400);
    expect(JSON.stringify((err as any).getResponse())).toContain("RETURN_CREDIT_CONSUMED");
    expect((await prisma.return.findUniqueOrThrow({ where: { id: id2 } })).status).toBe("REFUNDED");
  });

  it("12) memo used on a written-off invoice: 409 RETURN_UNDO_WRITTEN_OFF, nothing written", async () => {
    const s = await seed("writtenoff");
    const id = await returnFour(s);
    await prisma.invoice.update({
      where: { id: s.invoiceId },
      data: { status: "WRITTEN_OFF" as any },
    });
    await expectRefused(s, id, 409, "RETURN_UNDO_WRITTEN_OFF");
  });

  it("13) after the undo, the same quantity can be credited again: a second return of 4 mints a second $40 memo", async () => {
    const s = await seed("again", { status: "PAID", paid: 100 });
    const first = await returnFour(s);
    await undo(s, first);
    const second = await returnFour(s);
    const note = await noteOf(second);
    expect((await prisma.return.findUniqueOrThrow({ where: { id: second } })).status).toBe(
      "REFUNDED",
    );
    expect(Number(note?.amount)).toBe(40);
  });

  it("14) the preview equals the write for cases 1 to 4 (creditRemoved, invoices[], stock[])", async () => {
    const cases: Array<[string, SeedOpts, { restock?: boolean; parked?: boolean }]> = [
      ["p-unused", { status: "PAID", paid: 100 }, {}],
      ["p-norestock", { status: "PAID", paid: 100 }, { restock: false }],
      ["p-applied", {}, {}],
      ["p-parked", { status: "PAID", paid: 100 }, { parked: true }],
    ];
    for (const [label, opts, ret] of cases) {
      const s = await seed(label, opts);
      const id = await returnFour(s, ret);
      if (ret.parked) {
        // case 4: a resolved parked restock (its movement under the RET- reference) and one still parked
        const item = await prisma.returnItem.findFirstOrThrow({ where: { returnId: id } });
        await prisma.stockMovement.create({
          data: {
            tenantId: s.tenantId,
            productId: s.productId,
            type: "RETURN",
            quantity: 2,
            reference: ref(id),
            notes: "parked restock resolved",
          } as any,
        });
        await prisma.returnParkedRestock.create({
          data: {
            tenantId: s.tenantId,
            returnId: id,
            returnItemId: item.id,
            productId: s.productId,
            returnedQty: 3,
            reason: "unknown pack",
          },
        });
      }
      const before = await movements(s, id);
      const planned = await preview(s, id);
      const res: any = await undo(s, id);
      const { restored, ...written } = res.undo;
      expect(written).toEqual(planned);
      const note = (await prisma.creditNote.findUniqueOrThrow({
        where: { id: planned.creditNoteId! },
      }))!;
      expect(planned.creditRemoved).toBe(Number(note.amount));
      expect(restored).toBe(planned.invoices.reduce((n, i) => n + i.amount, 0));
      const added = (await movements(s, id)).filter((m) => !before.some((b) => b.id === m.id));
      expect(added.map((m) => ({ productId: m.productId, quantity: -Number(m.quantity) }))).toEqual(
        planned.stock,
      );
    }
  });

  it("19) credit-notes create() refuses to link a CANCELLED or REJECTED return, and mints nothing", async () => {
    for (const status of ["CANCELLED", "REJECTED"] as const) {
      const s = await seed(`link-${status.toLowerCase()}`, { status: "PAID", paid: 100 });
      const id = await returnFour(s, { refund: false });
      const { customerId } = await prisma.return.update({ where: { id }, data: { status } });
      const err = await as(s, () =>
        creditNotes.create(
          {
            customerId,
            amount: 5,
            reason: "acme",
          } as any,
          { returnId: id } as any,
        ),
      ).then(
        () => undefined,
        (e) => e,
      );
      expect(statusOf(err)).toBe(409);
      expect((await prisma.return.findUniqueOrThrow({ where: { id } })).creditNoteId).toBeNull();
      expect(await prisma.creditNote.count({ where: { tenantId: s.tenantId } })).toBe(0);
    }
  });

  it("20) the old cancel of a legacy PROCESSED return that has a live memo: 409 RETURN_HAS_CREDIT_USE_UNDO, nothing written", async () => {
    const s = await seed("processed", { status: "PAID", paid: 100 });
    const id = await returnFour(s);
    await prisma.return.update({
      where: { id },
      data: { status: "PROCESSED", refundMethod: null },
    });
    const before = await snapshot(s, id);
    const err = await as(s, () => returns.cancel(id, staff(s))).then(
      () => undefined,
      (e) => e,
    );
    expect({ status: statusOf(err), code: codeOf(err) }).toEqual({
      status: 409,
      code: "RETURN_HAS_CREDIT_USE_UNDO",
    });
    expect(await snapshot(s, id)).toEqual(before);
  });

  it("an INLINE return id is refused by both the preview and the undo with the inline-endpoints code, nothing written", async () => {
    const s = await seed("inline", { status: "PAID", paid: 100 });
    const id = await returnFour(s);
    await prisma.return.update({ where: { id }, data: { kind: "INLINE" } });
    const before = await snapshot(s, id);
    for (const call of [() => preview(s, id), () => undo(s, id)]) {
      const err: any = await call().then(
        () => undefined,
        (e) => e,
      );
      expect(statusOf(err)).toBe(400);
      expect(err?.getResponse?.()?.message).toBe("INLINE_RETURN_USE_INLINE_ENDPOINTS");
    }
    expect(await snapshot(s, id)).toEqual(before);
  });

  it("16 (DB half) the memo's OrderCreditNote rows are gone and creditNoteVoided is emitted once, after the commit", async () => {
    const s = await seed("event", { status: "PAID", paid: 100 });
    const id = await returnFour(s);
    const note = (await noteOf(id))!;
    await prisma.orderCreditNote.create({
      data: { tenantId: s.tenantId, orderId: s.orderId, creditNoteId: note.id } as any,
    });
    emitCreditNoteVoided.mockClear();
    await undo(s, id);
    expect(await prisma.orderCreditNote.count({ where: { creditNoteId: note.id } })).toBe(0);
    expect(emitCreditNoteVoided).toHaveBeenCalledTimes(1);
    expect(emitCreditNoteVoided.mock.calls[0][1]).toMatchObject({ creditNoteId: note.id });
  });
});
