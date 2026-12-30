/**
 * SA-763r P-3 (M4 + M5, red rows 8 and 9): an order edit never creates an overpayment. The judge runs at the
 * tail of the edit tx, after the Order row, and locks the order's invoices FOR UPDATE (id-sorted) before it
 * reads payments. It projects each invoice's post-edit total with the re-sync's own builder (plan mode), counts
 * EXTERNAL held payments only (PAID + in-flight DRAFT / PENDING; never CREDIT_NOTE / ADVANCE / VOID) and
 * refuses with 409 ORDER_EDIT_WOULD_OVERPAY {invoiceId, paid, projectedTotal, excess}, writing nothing.
 *
 * Fixtures are built with the real writer over the stateful fake in invoices/testing/split-invoice-fake-db.ts.
 */

jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { ConflictException } from "@nestjs/common";
import { InvoicesService } from "../invoices/invoices.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { SplitInvoiceFakeDb, fakeOrderLine } from "../invoices/testing/split-invoice-fake-db";
import { buildSplitInvoicesService } from "../invoices/testing/split-invoice-service";
import {
  assertEditCannotOverpay,
  judgeEditTail,
  assertNoCutBelowCredit,
} from "./edit-overpay-judge";

describe("assertEditCannotOverpay", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let db: SplitInvoiceFakeDb;
  let sql: string[];
  let payments: Array<{ invoiceId: string; amount: number; method: string; status: string }>;
  let tx: any;
  const mockLedger = {
    writeSaleEntries: jest.fn(),
    reverseInvoiceEntries: jest.fn(),
    settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
  };

  beforeEach(async () => {
    sql = [];
    payments = [];
    prisma = createMockPrisma();
    db = new SplitInvoiceFakeDb();
    db.install(prisma);
    service = await buildSplitInvoicesService(InvoicesService, prisma, mockLedger);
    const p = prisma as any;
    // The payment read honours the WHERE the judge sends (method notIn, status in), like Postgres would.
    p.invoicePayment.findMany.mockImplementation(async (args: any) =>
      payments.filter(
        (x) =>
          args.where.invoiceId.in.includes(x.invoiceId) &&
          !(args.where.method?.notIn ?? []).includes(x.method) &&
          (args.where.status?.in ?? [x.status]).includes(x.status),
      ),
    );
    tx = {
      ...p.forTenant(),
      invoicePayment: p.invoicePayment,
      $executeRaw: jest.fn((strings: TemplateStringsArray) => {
        const q = strings.join("?").replace(/\s+/g, " ");
        sql.push(
          /FROM "Order"/.test(q) ? "lock:Order" : /FROM "Invoice"/.test(q) ? "lock:Invoices" : q,
        );
        return Promise.resolve(0);
      }),
    };
  });

  const judge = (scope = { resync: true, partials: false }) =>
    assertEditCannotOverpay({ invoices: service, tenantId: "test-tenant" }, tx, "ord-1", scope);

  /** A DELIVERED order: 90 of goods + a 10 invoice shipping fee = 100, one invoice, nothing taxed. */
  const seedDelivered = (status = "SENT") => {
    db.addOrder(
      {
        id: "ord-1",
        customerId: "cust-1",
        orderNumber: "ORD-1",
        subtotal: 90,
        tax: 0,
        shippingFee: 10,
        total: 100,
        status: "DELIVERED",
      },
      [
        fakeOrderLine({
          qty: 90,
          boxes: null,
          pieces: null,
          unitsPerBox: null,
          unitPrice: 1,
          subtotal: 90,
          invoicedQty: 90,
          product: { name: "Widget", unitsPerBox: null },
        }),
      ],
    );
    db.invoices.push({
      id: "inv-1",
      orderId: "ord-1",
      customerId: "cust-1",
      tenantId: "test-tenant",
      invoiceNumber: "INV-1",
      status,
      deliveryBatchId: null,
      depositPercent: null,
      discount: 0,
      shippingFee: 10,
      dueDate: null,
      subtotal: 90,
      taxAmount: 0,
      total: 100,
      payments: [],
      createdAt: new Date(Date.UTC(2026, 0, 1)),
    });
    db.invoiceItems.push({
      id: "ii-1",
      invoiceId: "inv-1",
      orderItemId: "oi-1",
      productId: "p-1",
      qty: 90,
      subtotal: 90,
    });
  };
  /** The edit has written the order: the line is cut by 30 (the in-tx order row the judge reads). */
  const cutThirty = () => {
    Object.assign(db.line("oi-1"), { qty: 60, subtotal: 60 });
    Object.assign(db.orders.get("ord-1")!, { subtotal: 60, total: 70 });
  };
  const cash = (amount: number, over: Record<string, unknown> = {}) => ({
    invoiceId: "inv-1",
    amount,
    method: "CASH",
    status: "PAID",
    ...over,
  });

  it("paid 100, cut 30, invoice shipping fee 10: 409 with the exact body, nothing written", async () => {
    seedDelivered();
    cutThirty();
    payments.push(cash(100));
    const err: any = await judge().catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({
      code: "ORDER_EDIT_WOULD_OVERPAY",
      invoiceId: "inv-1",
      paid: 100,
      projectedTotal: 70, // 60 of goods + the invoice's own 10 shipping fee (not the order's 60)
      excess: 30,
    });
    expect(db.invoiceUpdateCalls).toHaveLength(0); // plan mode: the judge never writes
    expect((prisma as any).auditLog.create).not.toHaveBeenCalled();
    expect(db.invoices[0].total).toBe(100);
  });

  it("locks the Order, then the order's invoices, before it reads a payment", async () => {
    seedDelivered();
    cutThirty();
    payments.push(cash(100));
    await judge().catch(() => undefined);
    expect(sql.slice(0, 2)).toEqual(["lock:Order", "lock:Invoices"]);
    expect((prisma as any).invoicePayment.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(
      (tx.$executeRaw as jest.Mock).mock.invocationCallOrder[1],
    );
  });

  it("a credit-note application (and an ADVANCE) is not external money: 200", async () => {
    seedDelivered();
    cutThirty();
    payments.push(cash(100, { method: "CREDIT_NOTE" }), cash(100, { method: "ADVANCE" }));
    await expect(judge()).resolves.toBeInstanceOf(Array);
  });

  it("a VOID payment does not count; an in-flight PENDING check does (it may still clear)", async () => {
    seedDelivered();
    cutThirty();
    payments.push(cash(100, { status: "VOID" }));
    await expect(judge()).resolves.toBeInstanceOf(Array);
    payments.push(cash(100, { method: "CHECK", status: "PENDING" }));
    await expect(judge()).rejects.toMatchObject({
      response: expect.objectContaining({ code: "ORDER_EDIT_WOULD_OVERPAY", excess: 30 }),
    });
  });

  it("paid 50 of 100 and a 20 cut: 200 (still owes); an increase is always allowed", async () => {
    seedDelivered();
    cutThirty();
    payments.push(cash(50));
    await expect(judge()).resolves.toBeInstanceOf(Array);
    // an increase after final: the line grows, the projection is above what was paid
    payments.length = 0;
    payments.push(cash(100));
    Object.assign(db.line("oi-1"), { qty: 120, subtotal: 120 });
    Object.assign(db.orders.get("ord-1")!, { subtotal: 120, total: 130 });
    await expect(judge()).resolves.toBeInstanceOf(Array);
  });

  it("nothing is restated (skipInPlaceResync, no partials): no lock, no projection, no payment read", async () => {
    seedDelivered();
    cutThirty();
    payments.push(cash(100));
    await expect(judge({ resync: false, partials: false })).resolves.toBeInstanceOf(Array);
    expect(sql).toEqual([]);
    expect((prisma as any).invoicePayment.findMany).not.toHaveBeenCalled();
  });

  it("paid exactly the projected total is fine; one cent over is an overpayment", async () => {
    seedDelivered();
    cutThirty();
    payments.push(cash(70));
    await expect(judge()).resolves.toBeInstanceOf(Array);
    payments[0].amount = 70.01; // a cent over
    await expect(judge()).rejects.toBeInstanceOf(ConflictException);
  });
  it("an UNCLEAN partition (a freeform line) on a post-delivery staff edit: the DRAFT partial that will follow the price cut is still judged (409)", async () => {
    // The re-sync bails on the freeform line (loadResyncInputs -> null), so the writer falls back to the
    // DRAFT-partial price follow. The judge must project exactly what the writer will do.
    db.addOrder(
      {
        id: "ord-1",
        customerId: "cust-1",
        orderNumber: "ORD-1",
        subtotal: 282,
        tax: 0,
        shippingFee: 0,
        total: 282,
        status: "DELIVERED",
      },
      [fakeOrderLine({ invoicedQty: 120 })], // wholly invoiced by the counter: the re-sync is not skipped
    );
    db.invoices.push({
      id: "inv-1",
      orderId: "ord-1",
      customerId: "cust-1",
      tenantId: "test-tenant",
      invoiceNumber: "INV-1",
      status: "DRAFT",
      deliveryBatchId: null,
      depositPercent: null,
      discount: 0,
      shippingFee: 0,
      dueDate: null,
      subtotal: 179.2,
      taxAmount: 0,
      total: 179.2,
      payments: [],
      createdAt: new Date(Date.UTC(2026, 0, 1)),
    });
    db.invoiceItems.push(
      {
        id: "ii-1",
        invoiceId: "inv-1",
        orderItemId: "oi-1",
        productId: "p-1",
        qty: 72,
        unitsPerBox: 12,
        unitPrice: 2.35,
        subtotal: 169.2,
      },
      {
        id: "ii-2",
        invoiceId: "inv-1",
        orderItemId: null,
        productId: null,
        description: "Freight",
        qty: 1,
        subtotal: 10,
      },
    );
    Object.assign(db.line("oi-1"), { unitPrice: 2, subtotal: 240 }); // the staff price cut
    Object.assign(db.orders.get("ord-1")!, { subtotal: 240, total: 240 });
    payments.push(cash(179.2)); // the delivery cash sits on the DRAFT partial

    const err: any = await judgeEditTail(
      { invoices: service, tenantId: "test-tenant" },
      tx,
      "ord-1",
      { heldItems: db.orderItems, postDeliveryEdit: true, role: "OPERATOR" },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    // SUPERSEDED (B1659 decision, O2 AMENDED): the reach check runs before this judge; a freeform line on a fully
    // invoiced order (skip false) is OUT_OF_STEP (the writer bails), so the same edit is still a 409 with nothing
    // written, now ORDER_INVOICES_NEED_REVIEW. The overpay figures (excess 25.2 on 154 projected) are no longer reached.
    expect(err.getResponse()).toMatchObject({
      code: "ORDER_INVOICES_NEED_REVIEW",
      invoiceId: "inv-1",
      reason: "UNLINKED_LINE",
    });
    expect(db.invoiceUpdateCalls).toHaveLength(0);
  });

  it("REG-B1593 J1: a sale edit is judged as a restatement (resync true) even when nothing was delivered", async () => {
    seedDelivered();
    cutThirty();
    payments.push(cash(100));
    const project = jest.spyOn(service, "projectEditedInvoiceTotals");
    const tail = (sale?: boolean) =>
      judgeEditTail({ invoices: service, tenantId: "test-tenant" }, tx, "ord-1", {
        heldItems: db.orderItems,
        postDeliveryEdit: false,
        role: "TENANT_ADMIN",
        ...(sale === undefined ? {} : { sale }),
      });
    // Guard: an order edit before delivery that is not a sale keeps today's scope (its SENT invoice is the revert's).
    await expect(tail()).resolves.toBe(false);
    expect(project.mock.calls[0][2]).toMatchObject({ resync: false, partials: true });
    // Red today: scope {resync: false, partials: true} for the sale too, so the paid SENT invoice is never projected (200).
    const err: any = await tail(true).catch((e) => e);
    expect(project.mock.calls[1][2]).toMatchObject({ resync: true, partials: true });
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      code: "ORDER_EDIT_WOULD_OVERPAY",
      invoiceId: "inv-1",
      paid: 100,
      projectedTotal: 70,
      excess: 30,
    });
    expect(db.invoiceUpdateCalls).toHaveLength(0);
  });

  describe("REG-B1595: the credit floor on every order-door edit (B1593 decision R2 + sequencing addendum)", () => {
    /** A live credit note on inv-1: by default one item citing 70 of ii-1's 90 units ($70). */
    const creditNote = (items: unknown[] = [{ invoiceItemId: "ii-1", qty: 70, amount: 70 }]) =>
      (prisma as any).creditNote.findMany.mockResolvedValue([{ items }]);
    /** The edit's LOCKED pre-edit lines, read before the edit writes. */
    const heldBefore = () => db.orderItems.map((l) => ({ ...l }));
    const edit = (held: unknown[], role: string, postDeliveryEdit: boolean) =>
      judgeEditTail({ invoices: service, tenantId: "test-tenant" }, tx, "ord-1", {
        heldItems: held as any,
        postDeliveryEdit,
        role,
      });
    const setLine = (qty: number) => {
      Object.assign(db.line("oi-1"), { qty, subtotal: qty });
      Object.assign(db.orders.get("ord-1")!, { subtotal: qty, total: qty + 10 });
    };

    it("REG-B1595 J2: the credit floor refuses a cut of a cited line below its credited qty and names the line, for an office, a driver and a buyer edit; an increase of the same line passes", async () => {
      seedDelivered();
      creditNote();
      const held = heldBefore();
      cutThirty(); // 90 -> 60, below the 70 already credited
      // office and driver after delivery (the re-sync's planned rows); a buyer before it, on the DRAFT mirror the
      // pre-delivery revert left (not projected: judged on its order line's own cut)
      for (const [role, post] of [
        ["TENANT_ADMIN", true],
        ["DRIVER", true],
        ["CUSTOMER", false],
      ] as const) {
        if (!post) db.invoices[0].status = "DRAFT";
        // wrong value (unfixed): the judge resolves `false` (200) for all three; nothing refuses the cut
        const err: any = await edit(held, role, post).catch((e) => e);
        expect([role, err]).toEqual([role, expect.any(ConflictException)]);
        expect(err.getResponse()).toMatchObject({
          code: "ORDER_EDIT_BELOW_CREDIT",
          invoiceId: "inv-1",
          invoiceItemId: "ii-1",
          orderItemId: "oi-1",
          by: role === "TENANT_ADMIN" ? "lowered" : "qty",
          credited: { qty: 70, amount: 70 },
          next: { qty: 60, subtotal: 60 },
        });
      }
      // the buyer's edit reaches the floor with no overpay scope: it takes the billing lock itself
      expect(sql.slice(-2)).toEqual(["lock:Order", "lock:Invoices"]);
      expect(db.invoiceUpdateCalls).toHaveLength(0);
      setLine(120); // the same line raised 90 -> 120: an increase always passes
      await expect(edit(held, "CUSTOMER", false)).resolves.toBe(false);
      db.invoices[0].status = "SENT";
      await expect(edit(held, "TENANT_ADMIN", true)).resolves.toBe(false);
      setLine(70); // a cut that stays at the credited quantity passes
      await expect(edit(held, "DRIVER", true)).resolves.toBe(false);
    });

    it("REG-B1595 J4: a credit note citing no line refuses a cut ({ uncited: true }), never an increase; no credit = no floor", async () => {
      seedDelivered();
      creditNote([{ invoiceItemId: null, qty: 0, amount: 25 }]);
      const held = heldBefore();
      cutThirty();
      // wrong value (unfixed): resolves `false` (200)
      await expect(edit(held, "TENANT_ADMIN", true)).rejects.toMatchObject({
        response: expect.objectContaining({ code: "ORDER_EDIT_BELOW_CREDIT", uncited: true }),
      });
      setLine(120);
      await expect(edit(held, "TENANT_ADMIN", true)).resolves.toBe(false);
      (prisma as any).creditNote.findMany.mockResolvedValue([]);
      cutThirty();
      await expect(edit(held, "OPERATOR", true)).resolves.toBe(false);
    });

    /** One SENT invoice (10 @ $10) on a stand-in tx, a $20 returned line: what the floor reads, nothing else. */
    const door = (over: { fee?: number; orderFee?: number; memo?: unknown[] } = {}) => ({
      $executeRaw: jest.fn(),
      order: { findFirst: async () => ({ shippingFee: over.orderFee ?? 0 }) },
      invoice: {
        findMany: async () => [
          {
            id: "inv-1",
            status: "SENT",
            shippingFee: over.fee ?? 0,
            items: [{ ...doorLine, subtotal: 100 }],
          },
        ],
      },
      creditNote: { findMany: async () => over.memo ?? [] },
      creditNoteItem: { findFirst: async () => null },
      returnItem: {
        findMany: async () => [{ sourceInvoiceItemId: "ii-1", qty: 2, subtotal: 20 }],
      },
      invoiceItem: { findMany: async () => [{ ...doorLine, product: null }] },
      orderItem: { findMany: async (): Promise<unknown[]> => [] },
      orderRevision: { findFirst: async (): Promise<unknown> => null },
    });
    const doorLine = { id: "ii-1", orderItemId: "oi-1", productId: "p", qty: 10, unitPrice: 10 };
    const judgeDoor = (
      tx: unknown,
      plan: object,
      held: Array<{ id: string; qty: number }> = [{ id: "oi-1", qty: 10 }],
    ) =>
      assertNoCutBelowCredit(tx, "t", "ord-1", {
        projected: [{ invoiceId: "inv-1", projectedTotal: 90, lines: [{ ...doorLine, ...plan }] }],
        held,
        postDelivery: true,
        locked: true,
        staffEdit: true,
      });

    it("REG-W2601: a free unit is valued at the planned price, so a price cut can't hide behind it", async () => {
      // 11 @ $9 with 1 free bills $90; at the old price the free unit would seem to make up $100
      const planned = { qty: 11, unitPrice: 9, subtotal: 90, promoFreeUnits: 1 };
      await expect(judgeDoor(door(), planned)).rejects.toMatchObject({
        response: { by: "lowered", invoiceItemId: "ii-1" },
      });
    });

    it("W-2601 guard: a partly invoiced order keeps a draft's own fee when nothing restates it", async () => {
      const tx = door({ fee: 20, memo: [{ items: [] }] });
      tx.invoice.findMany = async () => [
        {
          id: "inv-1",
          status: "DRAFT",
          shippingFee: 20,
          total: 120,
          items: [{ ...doorLine, subtotal: 100 }],
        },
      ];
      const run = (billed: number, projected: Parameters<typeof judgeDoor>[1] | null) => {
        const line = { ...doorLine, id: "oi-1", qty: billed, subtotal: 100 };
        tx.orderItem = { findMany: async () => [line] };
        return assertNoCutBelowCredit(tx, "t", "ord-1", {
          projected: projected
            ? [{ invoiceId: "inv-1", projectedTotal: 100, lines: [{ ...doorLine, ...projected }] }]
            : [],
          held: [line],
          postDelivery: true,
          locked: true,
          staffEdit: true,
        });
      };
      const lowered = { response: { uncited: true } };
      // W-2635: no planned figure means no writer rebuilds it, whatever the order bills
      await expect(run(10, null)).resolves.toBeUndefined();
      await expect(run(15, null)).resolves.toBeUndefined(); // partly invoiced: it keeps its fee
      await expect(run(15, { subtotal: 100 })).rejects.toMatchObject(lowered); // planned: the order's fee
    });

    it("REG-B1626 guard: a short delivery on that line keeps today's answer", async () => {
      seedDelivered();
      creditNote([{ invoiceItemId: "ii-1", qty: 2, amount: 2 }]);
      const held = heldBefore();
      setLine(88); // 90 -> 88 with 2 credited: still above the credit
      await expect(edit(held, "DRIVER", true)).resolves.toBe(false);
      db.invoices[0].status = "DRAFT";
      await expect(edit(held, "CUSTOMER", false)).resolves.toBe(false);
    });

    it("REG-B1626: a staff cut of a credited line is 409 whatever stays above the credit; a raise passes", async () => {
      seedDelivered();
      creditNote([{ invoiceItemId: "ii-1", qty: 2, amount: 2 }]);
      const held = heldBefore();
      setLine(88);
      await expect(edit(held, "TENANT_ADMIN", true)).rejects.toMatchObject({
        response: expect.objectContaining({
          code: "ORDER_EDIT_BELOW_CREDIT",
          invoiceItemId: "ii-1",
          by: "lowered",
          next: { qty: 88, subtotal: 88 },
        }),
      });
      expect(db.invoiceUpdateCalls).toHaveLength(0);
      setLine(92);
      await expect(edit(held, "OPERATOR", true)).resolves.toBe(false);
    });

    it("REG-B1626: a platform admin inside a business is staff too; an unchanged line (a rename) passes", async () => {
      seedDelivered();
      creditNote([{ invoiceItemId: "ii-1", qty: 2, amount: 2 }]);
      const held = heldBefore();
      await expect(edit(held, "OPERATOR", true)).resolves.toBe(false); // nothing lowered
      setLine(88);
      await expect(edit(held, "SUPER_ADMIN", true)).rejects.toMatchObject({
        response: expect.objectContaining({ code: "ORDER_EDIT_BELOW_CREDIT", by: "lowered" }),
      });
    });

    it("REG-B1626: an amount-only cut (price lowered) of the credited line is 409 for staff", async () => {
      seedDelivered();
      creditNote([{ invoiceItemId: "ii-1", qty: 2, amount: 2 }]);
      const held = heldBefore();
      Object.assign(db.line("oi-1"), { unitPrice: 0.5, subtotal: 45 });
      Object.assign(db.orders.get("ord-1")!, { subtotal: 45, total: 55 });
      await expect(edit(held, "OPERATOR", true)).rejects.toMatchObject({
        response: expect.objectContaining({ code: "ORDER_EDIT_BELOW_CREDIT", by: "lowered" }),
      });
    });

    it("REG-B1626: a live return (no credit memo) holds the line against a staff cut, in pieces", async () => {
      seedDelivered();
      (prisma as any).returnItem.findMany.mockResolvedValue([
        { sourceInvoiceItemId: "ii-1", qty: 2 },
      ]);
      const held = heldBefore();
      setLine(89); // one piece off a line of 90
      await expect(edit(held, "OPERATOR", true)).rejects.toMatchObject({
        response: expect.objectContaining({ code: "ORDER_EDIT_BELOW_CREDIT", by: "lowered" }),
      });
    });
  });
});

describe("W-1726 a1: the tail judge's scope follows a CORRECT edit's restate", () => {
  const judged = async (edit: Partial<Parameters<typeof judgeEditTail>[3]>) => {
    const projectEditedInvoiceTotals = jest.fn().mockResolvedValue([]);
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(0),
      invoice: { findMany: jest.fn().mockResolvedValue([]) },
      invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
      orderItem: { findMany: jest.fn().mockResolvedValue([]) },
      order: { findUnique: jest.fn().mockResolvedValue({ total: 0 }) },
    };
    const skip = await judgeEditTail(
      { invoices: { projectEditedInvoiceTotals }, tenantId: "test-tenant" },
      tx,
      "ord-1",
      {
        heldItems: [{ qty: 40, invoicedQty: 20 }],
        postDeliveryEdit: true,
        role: "TENANT_ADMIN",
        ...edit,
      },
    );
    return { skip, scope: projectEditedInvoiceTotals.mock.calls[0]?.[2] };
  };

  it("a CORRECT edit is judged with resync scope even when its pre-edit lines are partly invoiced", async () => {
    const { skip, scope } = await judged({ hasCorrectEntry: true, role: "OPERATOR" });
    expect(scope).toMatchObject({ resync: true, requireFullProjection: true }); // wrong value on master: resync false
    expect(skip).toBe(true); // the post-commit routing still reads the pre-edit lines
  });

  it("an edit with no CORRECT entry on partly invoiced lines keeps the skip: resync false", async () => {
    const { scope } = await judged({ role: "OPERATOR" });
    expect(scope).toMatchObject({ resync: false });
    expect(scope.requireFullProjection).toBeUndefined();
  });

  it("a CORRECT edit on lines that are not partly invoiced is judged as before: resync true", async () => {
    const { skip, scope } = await judged({
      hasCorrectEntry: true,
      heldItems: [{ qty: 40, invoicedQty: 40 }],
    });
    expect(scope).toMatchObject({ resync: true, requireFullProjection: true });
    expect(skip).toBe(false);
  });
});
