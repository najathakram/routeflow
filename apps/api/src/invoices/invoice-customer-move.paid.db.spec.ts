jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { randomUUID } from "crypto";
import { describeDb, waitForBlockedSession } from "../common/testing/db-spec";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import { openBalancesByCustomer } from "../customers/open-balances";
import { TILL_ADMIN } from "../testing/till-user";
import { InvoiceCustomerMove } from "./invoice-customer-move";
import { issuedEditDbHarness, type IssuedEditSeed as S } from "./testing/issued-edit-db-harness";

/**
 * W-1913 PR-A (TA1-TA9), real Postgres: an admin moves a PAID invoice to another customer in place when the NEW customer
 * paid. No payment, advance or ledger row is written; every edge case refuses with its own code and a next step. Throwaway
 * `qa-w1913a-*` tenants, acme-style dummy data.
 */
describeDb("W-1913 PR-A: move a PAID invoice to the customer who paid - real Postgres", () => {
  const h = issuedEditDbHarness("w1913a", "invoice-customer-move.paid.db.spec.ts", {
    extraCleanup: async (p, tenantId) => {
      await p.customerRefund.deleteMany({ where: { tenantId } });
      await p.creditNoteApplyBlock.deleteMany({ where: { tenantId } });
      await p.advancePayment.deleteMany({ where: { tenantId } });
      await p.order.updateMany({
        where: { tenantId },
        data: { routeRunId: null, routeRunStopId: null },
      });
      await p.routeRunStop.deleteMany({ where: { tenantId } });
      await p.routeRun.deleteMany({ where: { tenantId } });
      await p.routeStop.deleteMany({ where: { tenantId } });
      await p.route.deleteMany({ where: { tenantId } });
    },
  });
  const { seed, run, token } = h;
  let prisma: (typeof h)["ctx"]["prisma"];
  let mover: InvoiceCustomerMove;

  beforeAll(async () => {
    ({ prisma } = h.ctx);
    mover = new InvoiceCustomerMove(
      prisma,
      h.ctx.commission as never,
      { assertLinesSellable: jest.fn().mockResolvedValue(undefined) } as never,
      { can: async () => false } as never,
    );
    await warmLockPool("order-merge", 2);
  });

  let n = 0;
  const customerOf = async (s: S) => {
    n += 1;
    const user = await prisma.user.create({
      data: {
        email: `w1913a-${n}-${s.tenantId}@example.invalid`,
        username: `w1913a-${n}-${s.tenantId}`,
        role: "CUSTOMER",
        tenantId: s.tenantId,
      },
    });
    return prisma.customer.create({
      data: {
        userId: user.id,
        businessName: `acme ${n}`,
        contactName: `c${n}`,
        tenantId: s.tenantId,
      },
    });
  };
  const PLAIN = { qty: 2, unitPrice: 50, subtotal: 100 };
  /** A PAID invoice with one $100 payment row (method CASH, or a DEPOSITED CHECK). */
  const paid = async (label: string, o: { check?: boolean; withOrder?: boolean } = {}) => {
    const s = await seed(label, { status: "PAID", lines: [PLAIN], withOrder: o.withOrder });
    const row = await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.inv.id,
        amount: 100,
        method: o.check ? "CHECK" : "CASH",
        status: "PAID",
        ...(o.check ? { checkStatus: "DEPOSITED", checkNumber: "1001" } : {}),
      } as never,
    });
    return { s, row };
  };
  const move = async (
    s: S,
    target: string,
    over: Record<string, unknown> = {},
    role = "TENANT_ADMIN",
  ) =>
    run(s.tenantId, async () =>
      mover.move(
        s.inv.id,
        {
          customerId: target,
          expectedUpdatedAt: await token(s.inv.id),
          reason: "wrong account",
          paidBy: "NEW_CUSTOMER",
          ...over,
        } as never,
        s.actor(role),
      ),
    );
  const moves = (s: S) =>
    prisma.auditLog.count({
      where: { tenantId: s.tenantId, action: "invoice.customer-changed", entityId: s.inv.id },
    });
  const rowCounts = async (s: S) => [
    await prisma.invoicePayment.count({ where: { invoiceId: s.inv.id } }),
    await prisma.advancePayment.count({ where: { tenantId: s.tenantId } }),
  ];
  const customerIdOf = async (s: S) =>
    (await prisma.invoice.findUniqueOrThrow({ where: { id: s.inv.id } })).customerId;
  const open = (tenantId: string, id: string) =>
    run(
      tenantId,
      async () => (await openBalancesByCustomer(prisma, [id], new Date())).get(id) ?? 0,
    );
  /** The words each PAID-only refusal carries: no step, and the invoice stays with the old customer. */
  const STAYS = { nextStep: null, message: expect.stringContaining("stays with") };
  /** The move is refused with `reason`; nothing is written. */
  const refuses = async (
    s: S,
    target: string,
    reason: string,
    over: Record<string, unknown> = {},
    extra = {},
  ) => {
    const before = JSON.stringify(
      await prisma.invoice.findUniqueOrThrow({ where: { id: s.inv.id } }),
    );
    await expect(move(s, target, over)).rejects.toMatchObject({
      response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason, ...extra },
    });
    expect(
      JSON.stringify(await prisma.invoice.findUniqueOrThrow({ where: { id: s.inv.id } })),
    ).toBe(before);
    expect(await moves(s)).toBe(0);
  };

  it("TA1 an admin moves a PAID invoice when NEW_CUSTOMER paid: status PAID, payments follow, no new row", async () => {
    const { s } = await paid("ta1");
    const b = await customerOf(s);
    const before = await rowCounts(s);
    expect([await open(s.tenantId, s.customerId), await open(s.tenantId, b.id)]).toEqual([0, 0]);
    const out: any = await move(s, b.id);
    expect(out.customerId).toBe(b.id);
    expect([await open(s.tenantId, s.customerId), await open(s.tenantId, b.id)]).toEqual([0, 0]);
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.inv.id } });
    expect([inv.status, inv.customerId]).toEqual(["PAID", b.id]);
    expect(await rowCounts(s)).toEqual(before);
    const audit = await prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action: "invoice.customer-changed" },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0].meta).toMatchObject({
      before: { customerId: s.customerId },
      after: { customerId: b.id },
      reason: "wrong account",
      extra: { paidBy: "NEW_CUSTOMER" },
    });
  });

  it("TA2 an operator keeps NOT_DRAFT; a blank reason is 400; OLD_CUSTOMER and NOT_SURE refuse with the credit memo step", async () => {
    const { s } = await paid("ta2");
    const b = await customerOf(s);
    await prisma.policyValue.create({
      data: {
        tenantId: s.tenantId,
        key: "invoicing.issuedEditBy",
        scopeType: "TENANT",
        value: "admins",
        reason: "W-2915 spec",
      },
    });
    await expect(move(s, b.id, {}, "OPERATOR")).rejects.toMatchObject({
      response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "NOT_DRAFT" },
    });
    await expect(move(s, b.id, { reason: " " })).rejects.toMatchObject({
      response: { code: "AUDIT_REASON_REQUIRED" },
    });
    for (const paidBy of ["OLD_CUSTOMER", "NOT_SURE"])
      await refuses(s, b.id, "WHO_PAID", { paidBy }, { nextStep: "CREDIT_MEMO" });
    expect(await customerIdOf(s)).toBe(s.customerId);
  });

  it("W-2915: staff move a PAID invoice as an admin does", async () => {
    const { s } = await paid("w2915a");
    const b = await customerOf(s);
    const before = await rowCounts(s);
    await move(s, b.id, {}, "OPERATOR");
    const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: s.inv.id } });
    expect([inv.status, inv.customerId]).toEqual(["PAID", b.id]);
    expect([await open(s.tenantId, s.customerId), await open(s.tenantId, b.id)]).toEqual([0, 0]);
    expect(await rowCounts(s)).toEqual(before);
  });

  it("W-2915: staff moving a PAID invoice get the admin's refusals", async () => {
    const { s } = await paid("w2915b");
    const b = await customerOf(s);
    for (const paidBy of ["OLD_CUSTOMER", "NOT_SURE"])
      for (const role of ["TENANT_ADMIN", "OPERATOR"])
        await expect(move(s, b.id, { paidBy }, role)).rejects.toMatchObject({
          response: { reason: "WHO_PAID", nextStep: "CREDIT_MEMO" },
        });
    expect(await customerIdOf(s)).toBe(s.customerId);
  });

  it("TA3 a pay request on the invoice or on its group refuses; a null recordedVia does not", async () => {
    const onInvoice = await paid("ta3a");
    const bA = await customerOf(onInvoice.s);
    const request = (s: S, data: Record<string, unknown>) =>
      prisma.buyerPaymentRequest.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          kind: "CARD",
          status: "SETTLED",
          amount: 100,
          ...data,
        } as never,
      });
    await request(onInvoice.s, { invoiceId: onInvoice.s.inv.id });
    await refuses(onInvoice.s, bA.id, "CARD_OR_ONLINE", {}, STAYS);
    const viaGroup = await paid("ta3b");
    const bB = await customerOf(viaGroup.s);
    const group = randomUUID();
    await prisma.invoicePayment.update({
      where: { id: viaGroup.row.id },
      data: { paymentGroupId: group },
    });
    await request(viaGroup.s, { paymentGroupId: group });
    await refuses(viaGroup.s, bB.id, "CARD_OR_ONLINE", {}, STAYS);
    // only captured card money counts: a cancelled or expired request and an approved cash one do not
    for (const [kind, status] of [
      ["CARD", "CANCELLED"],
      ["CARD", "EXPIRED"],
      ["CASH", "APPROVED"],
    ]) {
      const soft = await paid(`ta3-${kind}-${status}`);
      await request(soft.s, { invoiceId: soft.s.inv.id, kind, status });
      expect(((await move(soft.s, (await customerOf(soft.s)).id)) as any).status).toBe("PAID");
    }
    const clean = await paid("ta3c"); // recordedVia is null here: it is never read
    expect(
      (await prisma.invoicePayment.findUniqueOrThrow({ where: { id: clean.row.id } })).recordedVia,
    ).toBeNull();
    expect(((await move(clean.s, (await customerOf(clean.s)).id)) as any).status).toBe("PAID");
  });

  it("TA4 a group that touches another invoice refuses PAYMENT_GROUP, a VOID row included", async () => {
    const { s, row } = await paid("ta4");
    const b = await customerOf(s);
    const group = randomUUID();
    await prisma.invoicePayment.update({ where: { id: row.id }, data: { paymentGroupId: group } });
    const other = await prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceNumber: `INV-OTHER-${s.tenantId}`,
        status: "SENT",
        subtotal: 1,
        total: 1,
      },
    });
    await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: other.id,
        amount: 1,
        method: "CHECK",
        status: "VOID",
        paymentGroupId: group,
      } as never,
    });
    await refuses(
      s,
      b.id,
      "PAYMENT_GROUP",
      {},
      {
        nextStep: null,
        message:
          "This payment also covers another invoice, so this invoice stays with the old customer.",
      },
    );
    // the shared order: a kept overpay on the same receipt answers EXCESS_KEPT, before PAYMENT_GROUP
    await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        amount: 10,
        balance: 10,
        method: "CASH",
        sourcePaymentId: row.id,
      },
    });
    await refuses(s, b.id, "EXCESS_KEPT", {}, STAYS);
  });

  it("TA5 kept overpay refuses EXCESS_KEPT: by sourcePaymentId, and by the RUN tag with a null sourcePaymentId", async () => {
    const linked = await paid("ta5a");
    await prisma.advancePayment.create({
      data: {
        tenantId: linked.s.tenantId,
        customerId: linked.s.customerId,
        amount: 10,
        balance: 10,
        method: "CASH",
        sourcePaymentId: linked.row.id,
      },
    });
    await refuses(linked.s, (await customerOf(linked.s)).id, "EXCESS_KEPT", {}, STAYS);
    const door = await paid("ta5b", { withOrder: true });
    const route = await prisma.route.create({
      data: { name: "acme route", tenantId: door.s.tenantId },
    });
    const runRow = await prisma.routeRun.create({
      data: {
        routeId: route.id,
        status: "COMPLETED",
        scheduledDate: new Date(),
        tenantId: door.s.tenantId,
      },
    });
    const rs = await prisma.routeStop.create({
      data: {
        routeId: route.id,
        customerId: door.s.customerId,
        stopNumber: 1,
        tenantId: door.s.tenantId,
      },
    });
    const stop = await prisma.routeRunStop.create({
      data: {
        routeRunId: runRow.id,
        routeStopId: rs.id,
        customerId: door.s.customerId,
        stopNumber: 1,
        status: "COMPLETED",
        tenantId: door.s.tenantId,
      },
    });
    await prisma.order.update({
      where: { id: door.s.orderId! },
      data: { routeRunId: runRow.id, routeRunStopId: stop.id },
    });
    await prisma.advancePayment.create({
      data: {
        tenantId: door.s.tenantId,
        customerId: door.s.customerId,
        amount: 10,
        balance: 10,
        method: "CASH",
        reference: `RUN:${runRow.id}:STOP:${stop.id}`,
      },
    });
    await refuses(door.s, (await customerOf(door.s)).id, "EXCESS_KEPT", {}, STAYS);
  });

  it("TA6 a check that bounces after the move bills the fee and the reopened balance to B; A is unchanged", async () => {
    const { s, row } = await paid("ta6", { check: true });
    const b = await customerOf(s);
    await move(s, b.id);
    await run(s.tenantId, () =>
      h.ctx.invoicesService.setCheckStatus(
        s.inv.id,
        row.id,
        { status: "BOUNCED", nsfFeeAmount: 25 } as never,
        TILL_ADMIN as never,
      ),
    );
    expect(await open(s.tenantId, b.id)).toBe(125);
    expect(await open(s.tenantId, s.customerId)).toBe(0);
    expect(await customerIdOf(s)).toBe(b.id);
  }, 60_000);

  it("TA7 a credit, an advance, a refund, a bounced row, an NSF line and a write-off event each refuse", async () => {
    const mk = (s: S, data: Record<string, unknown>) =>
      prisma.invoicePayment.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.inv.id,
          amount: 5,
          status: "PAID",
          method: "CASH",
          ...data,
        } as never,
      });
    const cases: Array<[string, (s: S) => Promise<unknown>]> = [
      [
        "credit",
        async (s) => {
          const note = await prisma.creditNote.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.customerId,
              creditNoteNumber: `CN-${s.tenantId}`,
              amount: 5,
            },
          });
          return mk(s, { method: "CREDIT_NOTE", creditNoteId: note.id });
        },
      ],
      [
        "advance",
        async (s) => {
          const a = await prisma.advancePayment.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.customerId,
              amount: 5,
              balance: 0,
              method: "CASH",
            },
          });
          return mk(s, { method: "ADVANCE", advancePaymentId: a.id });
        },
      ],
      [
        "refund",
        async (s) => {
          const a = await prisma.advancePayment.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.customerId,
              amount: 5,
              balance: 5,
              method: "CASH",
            },
          });
          return prisma.customerRefund.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.customerId,
              invoiceId: s.inv.id,
              sourceKind: "ADVANCE",
              advancePaymentId: a.id,
              amount: 5,
              tender: "CASH",
              status: "REQUESTED",
              reason: "acme test",
              requestedById: "spec-admin",
              requestedAt: new Date(),
            } as never,
          });
        },
      ],
      ["bounced", (s) => mk(s, { method: "CHECK", status: "VOID", checkStatus: "BOUNCED" })],
      [
        "nsf",
        (s) =>
          prisma.invoiceItem.create({
            data: {
              tenantId: s.tenantId,
              invoiceId: s.inv.id,
              description: "NSF fee",
              position: 9,
              qty: 1,
              unitPrice: 25,
              subtotal: 25,
              systemKind: "NSF_FEE",
            } as never,
          }),
      ],
      [
        "write-off",
        (s) =>
          prisma.invoiceWriteOffEvent.create({
            data: {
              tenantId: s.tenantId,
              invoiceId: s.inv.id,
              kind: "WRITE_OFF",
              amount: 5,
              preTax: 5,
              reason: "acme",
            },
          }),
      ],
    ];
    for (const [label, add] of cases) {
      const { s } = await paid(`ta7-${label}`);
      await add(s);
      await refuses(s, (await customerOf(s)).id, "PAID_MONEY_LINKED", {}, STAYS);
    }
  }, 120_000);

  it("TA8 Undo skips Who paid when it exactly reverses the last move; it skips nothing after a new payment", async () => {
    const { s } = await paid("ta8");
    const b = await customerOf(s);
    await move(s, b.id);
    const back: any = await move(s, s.customerId, { paidBy: undefined, reason: "undo" });
    expect(back.customerId).toBe(s.customerId);
    expect([await open(s.tenantId, s.customerId), await open(s.tenantId, b.id)]).toEqual([0, 0]);
    // an Undo writes no answer (it carries undoOf), and is never itself an undo target
    const rows = await prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action: "invoice.customer-changed" },
      orderBy: { createdAt: "asc" },
    });
    expect((rows[1].meta as any).extra).toEqual({ undoOf: rows[0].id });
    await expect(move(s, b.id, { paidBy: undefined })).rejects.toMatchObject({
      response: { reason: "NOT_DRAFT" },
    });
    // moved again with an answer, then a payment lands: Undo has no shortcut and gets today's refusal
    await move(s, b.id);
    await prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.inv.id,
        amount: 5,
        method: "CASH",
        status: "PAID",
      } as never,
    });
    await expect(
      move(s, s.customerId, { paidBy: undefined, reason: "undo" }),
    ).rejects.toMatchObject({
      response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "NOT_DRAFT" },
    });
    expect(await customerIdOf(s)).toBe(b.id);
  }, 60_000);

  it("TA9 a bounce that commits between the pre-read and the lock refuses on the LOCKED row", async () => {
    const { s, row } = await paid("ta9", { check: true });
    const b = await customerOf(s);
    let held!: () => void;
    const inTx = new Promise<void>((r) => (held = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const holder = (prisma as any).$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${s.inv.id} FOR UPDATE`;
      held();
      await gate;
      await tx.invoicePayment.update({
        where: { id: row.id },
        data: { status: "VOID", checkStatus: "BOUNCED", bouncedAt: new Date() },
      });
    });
    await inTx;
    const racing = move(s, b.id).catch((e: unknown) => e);
    await waitForBlockedSession(prisma as never);
    release();
    await holder;
    expect(await racing).toMatchObject({
      response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "PAID_MONEY_LINKED" },
    });
    expect(await customerIdOf(s)).toBe(s.customerId);
    expect(await moves(s)).toBe(0);
  }, 60_000);
});
