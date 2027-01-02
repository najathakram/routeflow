import { Logger } from "@nestjs/common";
import { InvoiceStatus, UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import {
  EDITABLE_ISSUED_STATUSES,
  INVOICE_EDIT_REFUSAL_MESSAGES,
  creditRefusalOf,
  creditByLineOf,
  creditedLineIdsOf,
  creditedOrderLineIdsOf,
  cutsOf,
  invoiceEditDecision,
  wasReopenedAfterDelivery,
  invoiceStaffDetailFields,
  loadInvoiceEditInputs,
  readCorrectIssued,
  type InvoiceEditChange,
  type InvoiceEditInputs,
} from "./invoice-edit-policy";
import { INVOICE_EDIT_BLOCK_REASONS } from "@routeflow/types";

// the send state is its own module's concern (and its own specs); here it is a stub
jest.mock("./invoice-send-state", () => ({
  sendFieldsFor: jest.fn().mockResolvedValue({ sendState: "unchanged", sendLocked: null }),
}));

/**
 * SA-1508 commit 4 (policy). Red on master: the module does not exist. Every cell of the SA-1508 section 6 state
 * table for a standalone and an order-linked invoice, the A2-6 precedence, admin vs operator, and the tenantless
 * caller that never reaches the loader.
 */
const base = (over: Partial<InvoiceEditInputs> = {}): InvoiceEditInputs => ({
  admin: true,
  status: InvoiceStatus.SENT,
  orderId: null,
  payments: { live: 0, confirmed: 0 },
  creditAgainst: false,
  hasUnitLine: false,
  ...over,
});
const reasonOf = (i: InvoiceEditInputs, change?: Parameters<typeof invoiceEditDecision>[1]) =>
  invoiceEditDecision(i, change).blocked?.reason ?? null;

describe("invoiceEditDecision: the state table (SA-1508 section 6)", () => {
  it.each([InvoiceStatus.SENT, InvoiceStatus.VIEWED, InvoiceStatus.OVERDUE])(
    "an admin may edit a standalone %s invoice nobody has paid",
    (status) => {
      expect(invoiceEditDecision(base({ status }))).toEqual({ action: "EDIT", blocked: null });
    },
  );

  it.each([InvoiceStatus.PARTIAL, InvoiceStatus.PAID])(
    "a %s standalone invoice is refused PAID (PR-3), even for a figure-free save",
    (status) => {
      expect(reasonOf(base({ status }))).toBe("PAID");
      expect(reasonOf(base({ status }), { money: false })).toBe("PAID");
    },
  );

  it("VOID and WRITTEN_OFF are refused for everyone, ahead of NOT_ADMIN", () => {
    for (const admin of [true, false]) {
      expect(reasonOf(base({ status: InvoiceStatus.VOID, admin }))).toBe("VOID");
      expect(reasonOf(base({ status: InvoiceStatus.WRITTEN_OFF, admin }))).toBe("WRITTEN_OFF");
    }
  });

  it("an operator is NOT_ADMIN and nothing else is judged (the loader inputs are not even read)", () => {
    const boom = new Proxy(
      {},
      {
        get: () => {
          throw new Error("read");
        },
      },
    ) as never;
    expect(
      reasonOf({
        ...base({ admin: false }),
        payments: boom,
        creditAgainst: undefined,
      }),
    ).toBe("NOT_ADMIN");
  });

  it("NOT_ADMIN carries the order for the 'Edit order' button", () => {
    const d = invoiceEditDecision(base({ admin: false, orderId: "o1", orderNumber: "1001" }));
    expect(d).toEqual({
      action: null,
      blocked: { reason: "NOT_ADMIN", orderId: "o1", orderNumber: "1001" },
    });
  });

  it("an order-linked issued invoice edits on the order (EDIT_ORDER) with the order named", () => {
    const d = invoiceEditDecision(
      base({ orderId: "o1", orderNumber: "1001", orderReach: "REACHES" }),
    );
    expect(d.action).toBe("EDIT_ORDER");
    expect(d.blocked).toEqual({ reason: "ORDER_LINKED", orderId: "o1", orderNumber: "1001" });
  });

  it("an order edit that cannot reach the invoice is PART_OF_ORDER, with no action", () => {
    expect(
      invoiceEditDecision(base({ orderId: "o1", orderNumber: "1001", orderReach: "PART" })),
    ).toEqual({
      action: null,
      blocked: { reason: "PART_OF_ORDER", orderId: "o1", orderNumber: "1001" },
    });
  });

  it("a DRAFT is today's rule: edit, or edit the order while it is the order's pending mirror", () => {
    expect(invoiceEditDecision(base({ status: InvoiceStatus.DRAFT, admin: false }))).toEqual({
      action: "EDIT",
      blocked: null,
    });
    expect(
      invoiceEditDecision(
        base({ status: InvoiceStatus.DRAFT, orderId: "o1", pendingMirror: true }),
      ),
    ).toEqual({ action: "EDIT_ORDER", blocked: null });
    expect(
      invoiceEditDecision(
        base({ status: InvoiceStatus.DRAFT, orderId: "o1", pendingMirror: false }),
      ).action,
    ).toBe("EDIT");
  });
});

describe("invoiceEditDecision: money gates and precedence (A2-6)", () => {
  it.each<[string, Partial<InvoiceEditInputs>, string]>([
    ["filed month", { filedBlocked: true }, "FILED"],
    ["a confirmed payment", { payments: { live: 1, confirmed: 1 } }, "PAID"],
    ["a credit note or return", { creditAgainst: true }, "CREDIT"],
    ["a unit line", { hasUnitLine: true }, "UNIT_LINE"],
    ["a stored total no line explains", { totalNotFromLines: true }, "TOTAL_NOT_FROM_LINES"],
  ])("a money edit with %s is refused %s", (_what, over, reason) => {
    expect(reasonOf(base(over), { money: true })).toBe(reason);
    expect(reasonOf(base(over))).toBe(reason); // the detail read judges the screen's money edit
  });

  it("a figure-free save passes every money gate", () => {
    const all = base({
      filedBlocked: true,
      payments: { live: 2, confirmed: 1 },
      creditAgainst: true,
      hasUnitLine: true,
      totalNotFromLines: true,
    });
    expect(invoiceEditDecision(all, { money: false })).toEqual({ action: "EDIT", blocked: null });
  });

  it("W-3638: a payment not yet confirmed stops only a total below all live payments", () => {
    const waiting = base({ payments: { live: 1, confirmed: 0 } });
    expect(reasonOf(waiting)).toBeNull(); // the detail read: the screen opens
    expect(reasonOf(waiting, { money: true })).toBeNull();
    expect(reasonOf(waiting, { money: true, belowLivePayments: true })).toBe("PENDING_PAYMENT");
  });

  it("precedence, first hit wins: FILED, PENDING_PAYMENT, PAID, CREDIT, UNIT_LINE, TOTAL_NOT_FROM_LINES", () => {
    let i = base({
      filedBlocked: true,
      payments: { live: 2, confirmed: 1 },
      creditAgainst: true,
      hasUnitLine: true,
      totalNotFromLines: true,
    });
    const seen: string[] = [];
    seen.push(reasonOf(i)!);
    i = { ...i, filedBlocked: false };
    seen.push(reasonOf(i, { money: true, belowLivePayments: true })!); // live 2 > confirmed 1: pending first
    i = { ...i, payments: { live: 1, confirmed: 1 } };
    seen.push(reasonOf(i)!);
    i = { ...i, payments: { live: 0, confirmed: 0 } };
    seen.push(reasonOf(i)!);
    i = { ...i, creditAgainst: false };
    seen.push(reasonOf(i)!);
    i = { ...i, hasUnitLine: false };
    seen.push(reasonOf(i)!);
    expect(seen).toEqual([
      "FILED",
      "PENDING_PAYMENT",
      "PAID",
      "CREDIT",
      "UNIT_LINE",
      "TOTAL_NOT_FROM_LINES",
    ]);
  });

  it("order and field rules come ahead of the money gates", () => {
    const money = { payments: { live: 1, confirmed: 1 } };
    expect(reasonOf(base({ ...money, orderId: "o1", orderReach: "PART" }))).toBe("PART_OF_ORDER");
    expect(reasonOf(base(money), { money: true, issueDateChanged: true })).toBe("ISSUE_DATE");
    expect(reasonOf(base(money), { money: true, depositChanged: true })).toBe("DEPOSIT");
  });

  it("a figure-free save may still be refused for the date and deposit fields", () => {
    expect(reasonOf(base(), { money: false, issueDateChanged: true })).toBe("ISSUE_DATE");
    expect(reasonOf(base(), { money: false, depositChanged: true })).toBe("DEPOSIT");
  });

  it("a total of zero or less is ZERO_TOTAL on a money edit; a positive one passes", () => {
    expect(reasonOf(base(), { money: true, newTotal: 0 })).toBe("ZERO_TOTAL");
    expect(reasonOf(base(), { money: true, newTotal: -5 })).toBe("ZERO_TOTAL");
    expect(reasonOf(base(), { money: true, newTotal: 0.01 })).toBeNull();
    expect(reasonOf(base(), { money: false, newTotal: 0 })).toBeNull();
  });

  it("every refusal reason has words, and every reason the policy returns is a declared reason", () => {
    expect(Object.keys(INVOICE_EDIT_REFUSAL_MESSAGES).sort()).toEqual(
      [...INVOICE_EDIT_BLOCK_REASONS].sort(),
    );
    expect([...EDITABLE_ISSUED_STATUSES].sort()).toEqual(["OVERDUE", "SENT", "VIEWED"]);
  });
});

describe("loadInvoiceEditInputs and invoiceStaffDetailFields", () => {
  const dbOf = (over: Record<string, any> = {}) => ({
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
    buyerPaymentRequest: { findMany: jest.fn().mockResolvedValue([]) },
    creditNote: { count: jest.fn().mockResolvedValue(0) },
    returnItem: { count: jest.fn().mockResolvedValue(0) },
    order: { findUnique: jest.fn() },
    orderItem: { findMany: jest.fn().mockResolvedValue([]) },
    customer: { findFirst: jest.fn().mockResolvedValue({ isTaxExempt: false }) },
    systemConfig: { findFirst: jest.fn().mockResolvedValue(null) },
    ...over,
  });
  const inv = (over: Record<string, any> = {}) => ({
    id: "inv-1",
    customerId: "cust-1",
    orderId: null,
    status: InvoiceStatus.SENT,
    sentAt: new Date("2026-01-01"),
    deliveryBatchId: null,
    subtotal: 200,
    taxAmount: 0,
    discount: 0,
    shippingFee: 0,
    total: 200,
    items: [
      { id: "l1", subtotal: 100, taxRate: 0 },
      { id: "l2", subtotal: 100, taxRate: 0 },
    ],
    ...over,
  });

  it("reads payments, open requests by kind, credit notes and returns through the client it is given", async () => {
    const db = dbOf({
      invoicePayment: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ status: "PAID" }, { status: "VOID" }, { status: "DRAFT" }]),
      },
      creditNote: { count: jest.fn().mockResolvedValue(1) },
    });
    const r = await loadInvoiceEditInputs(db, inv());
    expect(r.payments).toEqual({ live: 2, confirmed: 1 }); // the VOID row carries no money and never blocks
    expect(r.creditAgainst).toBe(true);
    expect(db.creditNote.count).toHaveBeenCalledWith({
      where: { invoiceId: "inv-1", status: { not: "VOID" } },
    });
  });

  it("a return that cites one of the lines counts as credit; none cited reads nothing", async () => {
    const db = dbOf({ returnItem: { count: jest.fn().mockResolvedValue(2) } });
    expect((await loadInvoiceEditInputs(db, inv())).creditAgainst).toBe(true);
    expect(db.returnItem.count).toHaveBeenCalledWith({
      where: {
        sourceInvoiceItemId: { in: ["l1", "l2"] },
        return: { status: { notIn: ["REJECTED", "CANCELLED"] } },
      },
    });
    const none = dbOf();
    await loadInvoiceEditInputs(none, inv({ items: [] }));
    expect(none.returnItem.count).not.toHaveBeenCalled();
  });

  it("reuses the payment rows the lock already read instead of reading them again", async () => {
    const db = dbOf();
    const r = await loadInvoiceEditInputs(db, inv(), { payments: [{ status: "PAID" }] });
    expect(r.payments).toEqual({ live: 1, confirmed: 1 });
    expect(db.invoicePayment.findMany).not.toHaveBeenCalled();
  });

  it("a line sold by a unit is flagged", async () => {
    const r = await loadInvoiceEditInputs(
      dbOf(),
      inv({ items: [{ id: "l1", unitLabel: "Case" }] }),
    );
    expect(r.hasUnitLine).toBe(true);
  });
  it.each<[string, string, Array<Record<string, unknown>>, boolean]>([
    [
      "reopened: back at CONFIRMED, delivered in full",
      "CONFIRMED",
      [{ qty: 5, deliveredQty: 5 }],
      true,
    ],
    ["reopened then demoted to PENDING", "PENDING", [{ qty: 5, deliveredQty: 5 }], true],
    ["part delivered, never reopened", "PARTIALLY_DELIVERED", [{ qty: 5, deliveredQty: 2 }], false],
    [
      "part delivered, the rest struck off",
      "PARTIALLY_DELIVERED",
      [
        { qty: 4, deliveredQty: 4 },
        { qty: 6, deliveredQty: 0, status: "CANCELLED" },
      ],
      false,
    ],
    ["every line at qty 0", "CONFIRMED", [{ qty: 0, deliveredQty: 0 }], false],
    ["nothing delivered", "CONFIRMED", [{ qty: 5, deliveredQty: 0 }], false],
    [
      "a line short of its qty",
      "CONFIRMED",
      [
        { qty: 5, deliveredQty: 5 },
        { qty: 3, deliveredQty: 1 },
      ],
      false,
    ],
  ])("wasReopenedAfterDelivery: %s", (_n, status, lines, expected) => {
    expect(wasReopenedAfterDelivery(status, lines)).toBe(expected);
  });

  it("before delivery an order edit reaches the invoice only while it has no live payment row", async () => {
    const order = {
      findUnique: jest.fn().mockResolvedValue({ orderNumber: "1001", deliveredAt: null }),
    };
    const free = await loadInvoiceEditInputs(dbOf({ order }), inv({ orderId: "o1" }));
    expect(free.orderReach).toBe("REACHES");
    expect(free.orderNumber).toBe("1001");
    const paid = await loadInvoiceEditInputs(
      dbOf({
        order,
        invoicePayment: { findMany: jest.fn().mockResolvedValue([{ status: "DRAFT" }]) },
      }),
      inv({ orderId: "o1" }),
    );
    expect(paid.orderReach).toBe("PART");
    // W-1761: the reopen rule is wasReopenedAfterDelivery (below); here, the loader asks it with the order's status
    const reopenedOrder = {
      findUnique: jest
        .fn()
        .mockResolvedValue({ orderNumber: "1001", deliveredAt: null, status: "CONFIRMED" }),
    };
    const reopened = await loadInvoiceEditInputs(
      dbOf({
        order: reopenedOrder,
        orderItem: {
          findMany: jest.fn().mockResolvedValue([{ qty: "5.000", deliveredQty: "5.000" }]),
        },
        invoicePayment: { findMany: jest.fn().mockResolvedValue([{ status: "DRAFT" }]) },
      }),
      inv({ orderId: "o1" }),
    );
    expect(reopened.orderReach).toBe("REOPENED");
    expect(
      invoiceEditDecision({
        ...(inv({ orderId: "o1" }) as any),
        admin: true,
        orderReach: "REOPENED",
      }).blocked?.reason,
    ).toBe("ORDER_REOPENED_AFTER_PAYMENT");
  });

  const fieldsFor = (
    actor: Partial<JwtPayload>,
    tenantId: string | null,
    db = dbOf(),
    over = {},
  ) => {
    const prisma = { getTenantId: () => tenantId, forTenant: jest.fn(() => db) };
    const featureConfig = {};
    return {
      prisma,
      run: () =>
        invoiceStaffDetailFields(prisma, featureConfig, actor as JwtPayload, inv(over) as any),
    };
  };

  it("staff detail carries issuedEditOn = the correctIssued switch", async () => {
    const on = dbOf({
      systemConfig: { findFirst: jest.fn().mockResolvedValue({ value: "true" }) },
    });
    expect((await fieldsFor({ role: UserRole.TENANT_ADMIN }, "t1", on).run()).issuedEditOn).toBe(
      true,
    );
    const off = dbOf({
      systemConfig: { findFirst: jest.fn().mockResolvedValue({ value: "false" }) },
    });
    expect((await fieldsFor({ role: UserRole.TENANT_ADMIN }, "t1", off).run()).issuedEditOn).toBe(
      false,
    );
    const absent = dbOf({ systemConfig: { findFirst: jest.fn().mockResolvedValue(null) } });
    expect(
      (await fieldsFor({ role: UserRole.TENANT_ADMIN }, "t1", absent).run()).issuedEditOn,
    ).toBe(true);
  });

  describe('readCorrectIssued: on when absent or "true"; any other stored value is off (fail closed)', () => {
    const dbWith = (value: string | null) => ({
      systemConfig: { findFirst: jest.fn().mockResolvedValue(value === null ? null : { value }) },
    });
    let warn: jest.SpyInstance;
    beforeEach(() => {
      warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it.each([
      [null, true],
      ["true", true],
      ["TRUE", true],
      ["false", false],
      ["FALSE", false],
      [" false ", false],
      ["0", false],
      ["", false],
      ["garbage", false],
    ])("stored %p reads %p", async (stored, expected) => {
      expect(await readCorrectIssued(dbWith(stored) as any, "t1")).toBe(expected);
    });

    it("warns once with the tenant id and the raw value for an unrecognised value, and not for absent, true or false", async () => {
      for (const ok of [null, "true", "TRUE", "false", " FALSE "])
        await readCorrectIssued(dbWith(ok) as any, "t1");
      expect(warn).not.toHaveBeenCalled();
      await readCorrectIssued(dbWith("garbage") as any, "t9");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls[0])).toContain("t9");
      expect(JSON.stringify(warn.mock.calls[0])).toContain("garbage");
    });
  });

  it("a non-admin operator still gets issuedEditOn = true, so the disabled item can show", async () => {
    const on = dbOf({
      systemConfig: { findFirst: jest.fn().mockResolvedValue({ value: "true" }) },
    });
    const out = await fieldsFor({ role: UserRole.OPERATOR }, "t1", on).run();
    expect(out.issuedEditOn).toBe(true);
    expect(out.editAction).toBeNull();
  });

  it("a tenantless super admin is refused NOT_ADMIN before any read", async () => {
    const db = dbOf();
    const f = fieldsFor({ role: UserRole.SUPER_ADMIN }, null, db);
    const out = await f.run();
    expect(out.editAction).toBeNull();
    expect(out.editBlocked).toEqual({ reason: "NOT_ADMIN" });
    expect(f.prisma.forTenant).not.toHaveBeenCalled(); // the policy loader never ran
    expect(db.invoicePayment.findMany).not.toHaveBeenCalled();
  });

  it("a tenant admin with a tenant reads the loader once and may edit an unpaid sent invoice", async () => {
    const db = dbOf();
    const f = fieldsFor({ role: UserRole.TENANT_ADMIN }, "t1", db);
    const out = await f.run();
    expect(out.editAction).toBe("EDIT");
    expect(out.editBlocked).toBeNull();
    expect(db.invoicePayment.findMany).toHaveBeenCalledTimes(1);
  });

  it("restampRate (A3-M1): null when the lines reproduce the stored tax, null on a DRAFT, the verified rate on a stale legacy invoice", async () => {
    const admin = { role: UserRole.TENANT_ADMIN };
    expect((await fieldsFor(admin, "t1").run()).restampRate).toBeNull();
    const stale = { subtotal: 200, taxAmount: 16.5, total: 216.5 };
    expect((await fieldsFor(admin, "t1", dbOf(), stale).run()).restampRate).toBe(0.0825);
    const draft = await fieldsFor(admin, "t1", dbOf(), {
      ...stale,
      status: InvoiceStatus.DRAFT,
    }).run();
    expect(draft.restampRate).toBeNull();
    const op = await fieldsFor({ role: UserRole.OPERATOR }, "t1", dbOf(), stale).run();
    expect(op.restampRate).toBeNull();
  });

  it("an operator reads nothing and is NOT_ADMIN; a DRAFT reads nothing and is EDIT", async () => {
    const db = dbOf();
    const op = fieldsFor({ role: UserRole.OPERATOR }, "t1", db);
    expect((await op.run()).editBlocked).toEqual({ reason: "NOT_ADMIN" });
    const draft = fieldsFor({ role: UserRole.TENANT_ADMIN }, "t1", db, {
      status: InvoiceStatus.DRAFT,
    });
    expect((await draft.run()).editAction).toBe("EDIT");
    expect(db.invoicePayment.findMany).not.toHaveBeenCalled();
  });

  it("REG-B1593 P2: the detail read of a sale invoice with the switch on answers what the PATCH answers (EDIT; PAID with correctIssued off)", async () => {
    const saleRead = (correctIssued: boolean, editMovesStock = "on") => {
      const db = dbOf({
        invoicePayment: { findMany: jest.fn().mockResolvedValue([{ status: "PAID" }]) },
        order: {
          findUnique: jest.fn().mockResolvedValue({ orderNumber: "1001", deliveredAt: null }),
        },
        // the Void sale flag reads the sale through the route's own acceptance (not judged here)
        invoice: { findMany: jest.fn().mockResolvedValue([]) },
        orderItem: { findMany: jest.fn().mockResolvedValue([]) },
        invoiceItem: { findMany: jest.fn().mockResolvedValue([]) },
        return: { findFirst: jest.fn().mockResolvedValue(null) },
        returnItem: {
          count: jest.fn().mockResolvedValue(0),
          findFirst: jest.fn().mockResolvedValue(null),
        },
        deliveryMutation: { findMany: jest.fn().mockResolvedValue([]) },
        systemConfig: {
          findFirst: jest
            .fn()
            .mockResolvedValue(correctIssued ? { value: "true" } : { value: "false" }),
        },
      });
      const featureConfig = {
        getEffectiveMode: jest.fn(async (_t: string, key: string) =>
          key === "invoice_edit_moves_stock" ? editMovesStock : "unset",
        ),
      };
      const prisma = { getTenantId: () => "t1", forTenant: jest.fn(() => db) };
      return invoiceStaffDetailFields(
        prisma,
        featureConfig,
        { role: UserRole.TENANT_ADMIN } as JwtPayload,
        inv({ orderId: "o1", status: InvoiceStatus.PARTIAL }) as any,
      ).then((o) => ({ editAction: o.editAction, editBlocked: o.editBlocked }));
    };
    // Red (base, code read): PART_OF_ORDER for both (a live payment, not delivered); the read never set `saleEdit`.
    expect(await saleRead(true)).toEqual({ editAction: "EDIT", editBlocked: null });
    expect(await saleRead(false)).toEqual({ editAction: null, editBlocked: { reason: "PAID" } });
    // Guard: the switch off is today's answer (a paid invoice before delivery: the order edit cannot reach it).
    expect(await saleRead(true, "off")).toEqual({
      editAction: null,
      editBlocked: { reason: "PART_OF_ORDER", orderId: "o1", orderNumber: "1001" },
    });
  });

  it("the wire carries the send state beside the edit fields", async () => {
    const out = await fieldsFor({ role: UserRole.TENANT_ADMIN }, "t1", dbOf(), {
      status: InvoiceStatus.DRAFT,
    }).run();
    expect(Object.keys(out)).toEqual(
      expect.arrayContaining(["sendState", "sendLocked", "editAction", "editBlocked"]),
    );
  });
});

describe("REG-B1536: the DRAFT branch refuses a cut below credit, never an increase", () => {
  const stored = [
    { id: "l1", qty: 15, subtotal: 150 },
    { id: "l2", qty: 5, subtotal: 50 },
  ];
  const credited = {
    creditByLine: { l1: { qty: 15, amount: 150, items: 1 } },
    uncitedCredit: false,
  };

  it("cutsOf keeps only lowered, dropped or re-producted lines", () => {
    expect(
      cutsOf(stored, {
        l1: { qty: 0, subtotal: 0 },
        l2: { qty: 6, subtotal: 60 },
      }),
    ).toEqual({ l1: { qty: 0, subtotal: 0 } });
    expect(cutsOf(stored, { l2: { qty: 5, subtotal: 50, productChanged: true } })).toEqual({
      l2: { qty: 5, subtotal: 50, productChanged: true },
    });
  });

  it("removing the credited line of a DRAFT is CREDIT (today: EDIT, the total drops to 50.00)", () => {
    const d = invoiceEditDecision(base({ status: InvoiceStatus.DRAFT, ...credited }), {
      money: true,
      lineChanges: cutsOf(stored, { l1: { qty: 0, subtotal: 0 } }),
    });
    expect(d.blocked).toMatchObject({ reason: "CREDIT" });
  });

  it("raising the credited line, or cutting an uncredited one, is still EDIT", () => {
    const changes: Array<Parameters<typeof cutsOf>[1]> = [
      { l1: { qty: 20, subtotal: 200 } },
      { l2: { qty: 1, subtotal: 10 } },
    ];
    for (const change of changes)
      expect(
        invoiceEditDecision(base({ status: InvoiceStatus.DRAFT, ...credited }), {
          money: true,
          lineChanges: cutsOf(stored, change),
        }),
      ).toEqual({ action: "EDIT", blocked: null });
  });

  // B1595 M2 (R-1781, T-policy): a unit change on a cited line is a cut whatever the qty, refused as by "unit"
  it("a unit change on a credited line is a cut even when the qty and money rise, refused by unit", () => {
    const next = { l1: { qty: 20, subtotal: 200, unitChanged: true } };
    expect(cutsOf(stored, next)).toEqual(next);
    expect(creditRefusalOf(credited, { money: true, lineChanges: next }, true)).toEqual({
      lineId: "l1",
      by: "unit",
    });
    // no credit on the line: nothing cites it, so the same change is not refused
    expect(
      creditRefusalOf(
        { creditByLine: {}, uncitedCredit: false },
        { money: true, lineChanges: { l2: { qty: 20, subtotal: 200, unitChanged: true } } },
        true,
      ),
    ).toBeNull();
  });
});

describe("REG-B1626: a staff edit never lowers a credited line", () => {
  const stored = [
    { id: "l1", qty: 10, subtotal: 100 },
    { id: "l2", qty: 5, subtotal: 50 },
  ];
  const credited = {
    creditByLine: { l1: { qty: 2, amount: 20, items: 1 } },
    uncitedCredit: false,
  };
  const draft = (next: Parameters<typeof cutsOf>[1]) =>
    invoiceEditDecision(base({ status: InvoiceStatus.DRAFT, ...credited }), {
      money: true,
      lineChanges: cutsOf(stored, next),
    }).blocked?.reason ?? null;

  it("a line of 10 with 2 credited can't be cut to 8", () => {
    expect(draft({ l1: { qty: 8, subtotal: 80 } })).toBe("CREDIT");
  });

  it("an amount-only cut of the credited line refuses; a raise and a cut of another line pass", () => {
    expect(draft({ l1: { qty: 10, subtotal: 90 } })).toBe("CREDIT");
    expect(draft({ l1: { qty: 12, subtotal: 120 } })).toBeNull();
    expect(draft({ l2: { qty: 1, subtotal: 10 } })).toBeNull();
  });

  it("an issued invoice's staff cut of a credited line refuses (the verdict hands in the cuts)", () => {
    const lineChanges = { l1: { qty: 8, subtotal: 80 }, l2: { qty: 5, subtotal: 50 } };
    const d = invoiceEditDecision(
      base({ status: InvoiceStatus.PARTIAL, correctIssued: true, ...credited }),
      { money: true, lineChanges: cutsOf(stored, lineChanges) },
    );
    expect(d.blocked).toMatchObject({ reason: "CREDIT" });
  });

  it("W-3138: names the lines credited or returned on, by line or by the sale's return of the product", async () => {
    const db = {
      creditNote: {
        findMany: jest.fn(async () => [
          { amount: 5, items: [{ invoiceItemId: "l1", qty: 1, amount: 5 }] },
        ]),
      },
      returnItem: {
        findMany: jest.fn(async ({ where }: any) =>
          where.sourceInvoiceItemId
            ? [{ sourceInvoiceItemId: "l2", qty: 6 }]
            : [{ productId: "p3", qty: 1 }],
        ),
      },
      return: { findMany: jest.fn(async () => [{ items: [{ productId: "p4", qty: 1 }] }]) },
      invoiceItem: { findMany: async () => [] },
    };
    const items = [1, 2, 3, 4, 5].map((n) => ({
      id: `l${n}`,
      productId: `p${n}`,
      product: {
        id: `p${n}`,
        name: `Flavor ${n}`,
        parentProductId: "fam",
        parent: { name: "Cola" },
      },
    }));
    expect(await creditedLineIdsOf(db, { id: "inv-1", orderId: "o1", items })).toEqual([
      "l1",
      "l2",
      "l3",
      "l4",
    ]);
    expect(await creditedLineIdsOf(db, { id: "inv-1", items })).toEqual(["l1", "l2"]);
    // W-3657: alone, or beside a flavor known only by its name
    expect(await creditedLineIdsOf(db, { id: "inv-1", items: items.slice(0, 1) })).toEqual(["l1"]);
    db.creditNote.findMany.mockClear();
    const typedByHand = items.map(({ id }) => ({ id, productId: null }));
    expect(await creditedLineIdsOf(db, { id: "inv-1", items: typedByHand })).toEqual([]);
    expect(db.creditNote.findMany).not.toHaveBeenCalled();
  });

  it("W-3138: names an order's lines credited on any of its invoices, or returned", async () => {
    const credit: Record<string, string> = { "inv-1": "i1", "inv-2": "i2", "inv-3": "i3" };
    const invoiceItem = {
      findMany: jest.fn(async ({ where }: any) =>
        where.OR
          ? [
              { id: "i1", invoiceId: "inv-1", orderItemId: "l1", productId: "p1" },
              { id: "i2", invoiceId: "inv-2", orderItemId: "l2", productId: "p2" },
              { id: "i3", invoiceId: "inv-3", orderItemId: null, productId: "p3" }, // an old row, no line named
              { id: "i5", invoiceId: "inv-1", orderItemId: "l5", productId: "p5" },
            ]
          : [],
      ),
    };
    const db = {
      invoiceItem,
      creditNote: {
        findMany: async ({ where }: any) => [
          { amount: 5, items: [{ invoiceItemId: credit[where.invoiceId], qty: 1, amount: 5 }] },
        ],
      },
      returnItem: { findMany: async () => [] },
      return: { findMany: async () => [{ items: [{ productId: "p4", qty: 1 }] }] },
    };
    const line = (n: number, parentProductId: string | null = "fam") => ({
      id: `l${n}`,
      productId: `p${n}`,
      product: { id: `p${n}`, name: `F${n}`, parentProductId, parent: { name: "Cola" } },
    });
    const lineItems = [1, 2, 3, 4, 5].map((n) => line(n));
    expect(await creditedOrderLineIdsOf(db, { id: "o1", lineItems })).toEqual([
      "l1",
      "l2",
      "l3",
      "l4",
    ]);
    invoiceItem.findMany.mockClear();
    expect(
      await creditedOrderLineIdsOf(db, { id: "o1", lineItems: [line(1), line(2, "other")] }),
    ).toEqual(["l1", "l2"]);
    expect(await creditedOrderLineIdsOf(db, { id: "o1", lineItems: [line(1)] })).toEqual(["l1"]);
    invoiceItem.findMany.mockClear();
    const typedByHand = [{ id: "l1", productId: null }];
    expect(await creditedOrderLineIdsOf(db, { id: "o1", lineItems: typedByHand })).toEqual([]);
    expect(invoiceItem.findMany).not.toHaveBeenCalled();
  });

  it("a boxed line is compared in pieces: 2 x 12 with 6 pieces back can't drop to 23", async () => {
    const line = { id: "l1", qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12, subtotal: 240 };
    const db = {
      creditNote: { findMany: async () => [] },
      returnItem: { findMany: async () => [{ sourceInvoiceItemId: "l1", qty: 6 }] },
      invoiceItem: { findMany: async () => [line] },
    };
    const held = await creditByLineOf(db, "inv-1", ["l1"]);
    expect(held.creditByLine?.l1.qty).toBe(6);
    const cut = cutsOf([line], { l1: { qty: 23, subtotal: 230 } });
    expect(creditRefusalOf(held, { money: true, lineChanges: cut }, true)).toEqual({
      lineId: "l1",
      by: "lowered",
    });
  });

  it("the judge's two floors: a staff cut refuses, a delivery keeps the credited quantity", () => {
    const change = { money: true, lineChanges: { l1: { qty: 8, subtotal: 80 } } };
    expect(creditRefusalOf(credited, change, true)).toEqual({ lineId: "l1", by: "lowered" });
    expect(creditRefusalOf(credited, change, false)).toBeNull();
  });
});

describe("REG-B1593: the sale profile (R3)", () => {
  const sale = (over: Partial<InvoiceEditInputs> = {}) =>
    base({ orderId: "o1", saleEdit: true, ...over });
  const seam = (newTotal = 60) => ({ money: true, newTotal });
  const paid = { status: InvoiceStatus.PARTIAL, payments: { live: 1, confirmed: 1 } };

  it("REG-B1593 P1: the sale profile judges status with correctIssued and ZERO_TOTAL, and leaves PENDING_PAYMENT, CREDIT, UNIT_LINE and TOTAL_NOT_FROM_LINES to the engine", () => {
    const credit = {
      creditAgainst: true,
      creditByLine: { l1: { qty: 4, amount: 20, items: 1 } },
    };
    const cut = { ...seam(), lineChanges: { l1: { qty: 2, subtotal: 10 } } };
    const rows: Array<
      [string, Partial<InvoiceEditInputs>, InvoiceEditChange, string | null, string | null]
    > = [
      // [name, inputs, change, sale must, order-less (unchanged)]
      ["PARTIAL + off", paid, seam(), "PAID", "PAID"], // red today: EDIT (the sale returned EDIT before any check)
      ["PARTIAL + on", { ...paid, correctIssued: true }, seam(), null, null],
      ["newTotal 0", {}, seam(0), "ZERO_TOTAL", "ZERO_TOTAL"], // red today: EDIT
      [
        "live 2 / confirmed 1 + on",
        { ...paid, payments: { live: 2, confirmed: 1 }, correctIssued: true },
        { ...seam(), belowLivePayments: true },
        null,
        "PENDING_PAYMENT",
      ],
      ["per-line credit cut + on", { ...credit, correctIssued: true }, cut, null, "CREDIT"],
      ["any credit + off", credit, seam(), null, "CREDIT"],
      ["uncited credit + on", { uncitedCredit: true, correctIssued: true }, cut, null, "CREDIT"],
      ["unit line", { hasUnitLine: true }, seam(), null, "UNIT_LINE"],
      ["total not from lines", { totalNotFromLines: true }, seam(), null, "TOTAL_NOT_FROM_LINES"],
      ["filed month", { filedBlocked: true }, seam(), "FILED", "FILED"],
    ];
    for (const [name, over, change, mustSale, orderless] of rows) {
      expect({ name, reason: reasonOf(sale(over), change) }).toEqual({ name, reason: mustSale });
      expect({ name, reason: reasonOf(base(over), change) }).toEqual({ name, reason: orderless });
    }
  });

  it("REG-B1593 guard: the translator's door check (money: false, no switch read) judges only who may", () => {
    expect(invoiceEditDecision(sale(paid), { money: false })).toEqual({
      action: "EDIT",
      blocked: null,
    });
    expect(reasonOf(sale({ status: InvoiceStatus.VOID }), { money: false })).toBe("VOID");
    expect(reasonOf(sale({ admin: false }), { money: false })).toBe("NOT_ADMIN");
    // an order-linked invoice that is not a sale edit is today's ORDER_LINKED
    expect(reasonOf(base({ orderId: "o1" }), seam())).toBe("ORDER_LINKED");
  });

  it("20. WRITTEN_OFF copy promises no exit (W-1797)", () => {
    expect(INVOICE_EDIT_REFUSAL_MESSAGES.WRITTEN_OFF).toBe(
      "This invoice was written off, so it can't be changed. To change that, take the write-off back on the invoice first.",
    );
  });
});
