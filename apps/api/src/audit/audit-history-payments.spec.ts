import { createPaymentRowInTx, type PaymentRecorder } from "../invoices/payment-row-writer";
import { pickupTenderGroupId } from "../orders/counter-sale/pickup-tender-group";
import { auditInvoiceMarkedSent } from "../invoices/invoice-audit";
import { recordInvoiceEmailed } from "../invoices/invoice-send-state";
import { paymentRequestHash, withPaymentKey } from "../invoices/payment-idempotency";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { AuditController, assertMayReadHistory } from "./audit.controller";
import { auditReadableActions, toHistoryFields } from "./audit-history-fields";
import { readAuditHistory } from "./audit-history-query";

/**
 * W-2963: History and Activity name an emailed invoice, a mark-as-sent and a recorded payment. The writers run against a
 * fake tx; the real-Postgres half (paging, the savepoint) is in `audit-history-query.db.spec.ts`.
 */
const stored = (data: Record<string, unknown>) => ({ id: "pay-1", tenantId: "t1", ...data });
function fakeTx() {
  return {
    invoicePayment: { create: jest.fn(async ({ data }: any) => stored(data)) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
    $executeRaw: jest.fn().mockResolvedValue(0),
  };
}
const staff: PaymentRecorder = { via: "STAFF", userId: "u1" };
const DATA = {
  invoiceId: "inv-1",
  amount: 40,
  method: "CHECK",
  status: "PAID",
  reference: "1042",
  checkNumber: "1042",
};
const written = (tx: ReturnType<typeof fakeTx>) =>
  tx.auditLog.create.mock.calls.map((c) => c[0].data);
const sql = (tx: ReturnType<typeof fakeTx>) =>
  tx.$executeRaw.mock.calls.map((c: any[]) => c[0].join("?"));

describe("payment recorded line", () => {
  it("one row per recorded payment: who, amount, method, reference", async () => {
    const tx = fakeTx();
    await createPaymentRowInTx(tx, DATA, staff);
    expect(written(tx)).toEqual([
      expect.objectContaining({
        action: "payment.recorded",
        entityType: "payment",
        entityId: "pay-1",
        userId: "u1",
        meta: expect.objectContaining({
          via: "STAFF",
          before: null,
          after: expect.objectContaining({ amount: 40, method: "CHECK", checkNumber: "1042" }),
          refs: [{ type: "Invoice", id: "inv-1" }],
        }),
      }),
    ]);
  });

  it.each<[string, Record<string, unknown>, PaymentRecorder]>([
    ["an applied credit memo", { method: "CREDIT_NOTE" }, staff],
    ["applied customer credit", { method: "ADVANCE" }, staff],
    ["an imported payment", { method: "OTHER" }, { via: "IMPORT", userId: "u1" }],
  ])("%s writes no line", async (_n, over, by) => {
    const tx = fakeTx();
    await createPaymentRowInTx(tx, { ...DATA, ...over }, by);
    expect(tx.invoicePayment.create).toHaveBeenCalledTimes(1);
    expect(written(tx)).toEqual([]);
  });

  it("support keeps the single support row, no second line", async () => {
    const tx = fakeTx();
    await createPaymentRowInTx(tx, DATA, { ...staff, impersonatedBy: "admin-1" });
    expect(written(tx).map((d) => d.action)).toEqual(["payment.recorded-by-support"]);
  });

  it("only a row its writer calls a later part, of a group, is left out of Activity", async () => {
    const tx = fakeTx();
    await createPaymentRowInTx(tx, { ...DATA, paymentGroupId: "g1" }, staff);
    await createPaymentRowInTx(tx, { ...DATA, paymentGroupId: "g1" }, staff, true);
    await createPaymentRowInTx(tx, DATA, staff, true); // no group: no total to join
    expect(written(tx).map((d) => d.action)).toEqual([
      "payment.recorded",
      "payment.recorded-part",
      "payment.recorded",
    ]);
  });

  it("a failed line rolls back to its savepoint and the payment stands", async () => {
    const tx = fakeTx();
    tx.auditLog.create.mockRejectedValue(new Error("boom"));
    await expect(createPaymentRowInTx(tx, DATA, staff)).resolves.toMatchObject({ id: "pay-1" });
    expect(sql(tx)).toEqual(["SAVEPOINT history_line", "ROLLBACK TO SAVEPOINT history_line"]);
  });

  it("a write conflict is rethrown so the caller's retry re-runs the whole tx", async () => {
    const tx = fakeTx();
    tx.auditLog.create.mockRejectedValue(Object.assign(new Error("conflict"), { code: "P2034" }));
    await expect(createPaymentRowInTx(tx, DATA, staff)).rejects.toThrow("conflict");
  });
});

describe("a write conflict outside a transaction", () => {
  it("is swallowed: nothing there retries it", async () => {
    const db = { ...fakeTx(), $connect: jest.fn() };
    db.auditLog.create.mockRejectedValue(Object.assign(new Error("conflict"), { code: "P2034" }));
    await expect(
      auditInvoiceMarkedSent(db, { id: "inv-1", tenantId: "t1" }),
    ).resolves.toBeUndefined();
  });
});

describe("a repeated request", () => {
  it("replays the stored result and writes no second line", async () => {
    let held: any = null;
    const tx = fakeTx();
    const deps = {
      getTenantId: () => "t1",
      forTenant: () => ({
        paymentIdempotencyKey: { findFirst: async () => held },
        invoicePayment: { findMany: async () => [] },
        invoice: { findFirst: async () => null },
      }),
    };
    const req = { invoiceId: "inv-1", amount: 40, method: "CHECK" as const };
    const send = () =>
      withPaymentKey(deps, "key-1", "INVOICE_PAYMENT", req, async () => {
        const row = await createPaymentRowInTx(tx, DATA, staff);
        held = {
          state: "COMPLETED",
          scope: "INVOICE_PAYMENT",
          requestHash: paymentRequestHash(req),
          result: { id: row.invoiceId },
        };
        return { id: row.invoiceId };
      });
    await send();
    await expect(send()).resolves.toMatchObject({ replayed: true });
    expect(written(tx)).toHaveLength(1);
  });
});

describe("who may read the new lines", () => {
  const denyingFinance = {
    user: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ deniedPermissionGroups: ["FINANCE"], permissionsVersion: 1 }),
    },
  } as never;

  it.each(["invoice", "payment"] as const)(
    "an operator without FINANCE is refused %s history",
    async (type) => {
      const user = { sub: "u2", tenantId: "t1", role: "OPERATOR" } as never;
      await expect(assertMayReadHistory(denyingFinance, user, type)).rejects.toMatchObject({
        response: { groups: ["FINANCE"] },
      });
    },
  );

  it("Activity stays tenant admin only", () => {
    expect(Reflect.getMetadata(ROLES_KEY, AuditController.prototype.activity)).toEqual([
      "TENANT_ADMIN",
    ]);
  });
});

describe("invoice issued, not emailed line", () => {
  const inv = { id: "inv-1", tenantId: "t1" };

  it("writes Draft to Sent", async () => {
    const tx = fakeTx();
    await auditInvoiceMarkedSent(tx, inv);
    expect(written(tx)).toEqual([
      expect.objectContaining({ action: "invoice.marked-sent", entityId: "inv-1" }),
    ]);
  });

  it("W-3600: says what happened", () => {
    expect(toHistoryFields(row(null, "invoice.marked-sent")).label).toBe(
      "Invoice issued, not emailed",
    );
  });

  it("a failed write never blocks the send", async () => {
    const tx = fakeTx();
    tx.auditLog.create.mockRejectedValue(new Error("boom"));
    await expect(auditInvoiceMarkedSent(tx, inv)).resolves.toBeUndefined();
    expect(sql(tx)).toContain("ROLLBACK TO SAVEPOINT history_line");
  });
});

const row = (meta: unknown, action = "invoice.emailed") => ({
  id: "a1",
  createdAt: new Date("2026-12-20T00:00:00Z"),
  userId: "u1",
  impersonatedBy: null,
  action,
  entityType: "invoice",
  entityId: "inv-1",
  meta,
});

describe("invoice emailed line", () => {
  it("names an older row and shows only the recipient", () => {
    const f = toHistoryFields(
      row({ to: "buyer@acme.invalid", fp: "v1:abc", bodyAccountRows: [{ n: 1 }] }),
    );
    expect(f).toMatchObject({ label: "Invoice emailed", area: "INVOICES" });
    expect(f.after).toEqual({ sentTo: "buyer@acme.invalid" });
    expect(auditReadableActions("INVOICES")).toContain("invoice.emailed");
  });

  it("a correction row never reads as a second email", () => {
    const f = toHistoryFields(row({ to: "buyer@acme.invalid", fp: null, note: "may not match" }));
    expect(f).toMatchObject({ label: "Emailed copy may be out of date", after: null });
  });
});

describe("support email send", () => {
  it("the send record names the support admin", async () => {
    const { runWithImpersonation } = jest.requireActual("../tenant/impersonation-context");
    const create = jest.fn().mockResolvedValue({});
    const prisma = { getTenantId: () => "t1", forTenant: () => ({ auditLog: { create } }) };
    await runWithImpersonation("admin-1", () =>
      recordInvoiceEmailed(prisma, {
        id: "i1",
        actorId: "u1",
        to: "a@b.invalid",
        fingerprint: null,
      }),
    );
    expect(create.mock.calls[0][0].data.impersonatedBy).toBe("admin-1");
  });
});

/** An in-memory book: the real writer fills it, the real reader reads it. */
function book() {
  const payments: any[] = [];
  const rows: any[] = [];
  const clock = { at: new Date("2026-12-14T10:00:00Z") };
  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([key, c]: [string, any]) => {
      if (key === "AND") return c.every((w: any) => matches(row, w));
      if (key === "OR") return c.some((w: any) => matches(row, w));
      if (key === "meta")
        return c.array_contains.every((want: any) =>
          row.meta.refs.some((r: any) => r.type === want.type && r.id === want.id),
        );
      const v = row[key];
      if (typeof c !== "object" || c instanceof Date) return v === c;
      if (c.in) return c.in.includes(v);
      if (c.notIn) return !c.notIn.includes(v);
      return (!c.gte || v >= c.gte) && (!c.lte || v <= c.lte);
    });
  const db = {
    emailDelivery: { findMany: async () => [] },
    invoicePayment: {
      create: async ({ data }: any) => {
        const row = { id: `pay-${payments.length + 1}`, tenantId: "t1", ...data };
        payments.push(row);
        return row;
      },
    },
    auditLog: {
      create: async ({ data }: any) =>
        rows.push({
          impersonatedBy: null,
          ...data,
          id: `a${String(rows.length).padStart(3, "0")}`,
          createdAt: clock.at,
        }),
      findMany: jest.fn(async ({ where, orderBy }: any) =>
        rows
          .filter((r) => matches(r, where))
          .sort(
            (a, b) =>
              (a.createdAt - b.createdAt || a.id.localeCompare(b.id)) *
              (orderBy[0].createdAt === "asc" ? 1 : -1),
          ),
      ),
    },
    user: {
      findMany: async () => ["ann", "bob", "u1"].map((id) => ({ id, username: id })),
    },
    $executeRaw: async () => 0,
    invoice: { findMany: async () => [] }, // W-3020: the feed names its lines
  } as any;
  const at = (iso: string) => (clock.at = new Date(iso));
  const pay = (
    amount: number,
    paymentGroupId: string | undefined,
    over: {
      method?: string;
      userId?: string;
      via?: "STAFF" | "BUYER_ONLINE";
      impersonatedBy?: string;
      later?: boolean;
      line?: string;
    } = {},
  ) => {
    const { method = "CASH", userId = "ann", via = "STAFF", impersonatedBy, later, line } = over;
    const data = { invoiceId: "inv-1", amount, method, status: "PAID", paymentGroupId };
    return createPaymentRowInTx(db, data, { via, userId, impersonatedBy }, later, line);
  };
  return { db, rows, payments, at, pay };
}

const feed = (db: any, over: Record<string, unknown> = {}) =>
  readAuditHistory(db, {
    tenantId: "t1",
    tenantContext: null,
    costVisible: true,
    now: new Date("2026-12-24T00:00:00Z"),
    ...over,
  });
const lines = async (db: any, over?: Record<string, unknown>) =>
  (await feed(db, over)).entries.map((e) => [
    e.actor?.name,
    e.at.slice(0, 10),
    e.after?.method,
    e.after?.amount,
  ]);

describe("Activity reader", () => {
  const group = pickupTenderGroupId("ord-1");

  it("a reopened order's second tender is its own line (one order, one hand-over group id)", async () => {
    const b = book();
    await b.pay(50, group);
    b.at("2026-12-20T10:00:00Z");
    await b.pay(30, group, { method: "CARD", userId: "bob" });
    expect(await lines(b.db)).toEqual([
      ["bob", "2026-12-20", "CARD", 30],
      ["ann", "2026-12-14", "CASH", 50],
    ]);
  });

  it("paid again five minutes later on the same group: two lines, two totals", async () => {
    const b = book();
    await b.pay(10, group);
    await b.pay(5, group, { later: true });
    b.at("2026-12-14T10:05:00Z");
    await b.pay(7, group, { userId: "bob" });
    expect((await lines(b.db)).map((l) => [l[0], l[3]])).toEqual([
      ["bob", 7],
      ["ann", 15],
    ]);
  });

  it("a counter sale over two invoices is one line with the total, and its rows stay ungrouped", async () => {
    const b = book();
    await b.pay(30, undefined, { line: "ord-9", later: false });
    await b.pay(7.25, undefined, { line: "ord-9", later: true });
    expect(await lines(b.db)).toEqual([["ann", "2026-12-14", "CASH", 37.25]]);
    expect(b.payments.map((p) => p.paymentGroupId)).toEqual([undefined, undefined]);
  });

  it("a first tender from before this release has no line, and the second still shows", async () => {
    const b = book();
    b.payments.push({ id: "old", paymentGroupId: group, status: "PAID" });
    await b.pay(30, group, { userId: "bob" });
    expect(await lines(b.db)).toEqual([["bob", "2026-12-14", "CASH", 30]]);
  });

  it("a split is one line with its own rounded total: other groups, other businesses and later strays stay out", async () => {
    const b = book();
    await b.pay(0.1, "g1");
    await b.pay(0.2, "g1", { later: true });
    await b.pay(7, "g2");
    await b.pay(1, "g2", { later: true });
    b.rows.push({ ...b.rows[1], id: "z-other", tenantId: "t2" });
    b.at("2026-12-20T10:00:00Z");
    await b.pay(5, "g1", { later: true }); // its own first row was never written
    b.at("2026-12-21T10:00:00Z");
    await b.pay(9, "g3");
    const { entries } = await feed(b.db);
    expect(entries.map((e) => e.after?.amount)).toEqual([9, 8, 0.3]);
    const lineWindow = { gte: new Date("2026-12-14T10:00:00Z") };
    expect(b.db.auditLog.findMany.mock.calls[1][0].where).toEqual({
      tenantId: "t1",
      entityType: "payment",
      action: {
        in: [
          "payment.recorded",
          "payment.recorded-by-support",
          "payment.recorded-part",
          "payment.recorded-by-support-part",
        ],
      },
      createdAt: { ...lineWindow, lte: new Date("2026-12-21T10:10:00Z") },
      OR: ["g3", "g2", "g1"].map((id) => ({
        meta: { path: ["refs"], array_contains: [{ type: "PaymentGroup", id }] },
      })),
    });
  });

  it("a split recorded by support is one line with the total, still by RouteFlow support", async () => {
    const b = book();
    await b.pay(60, "g1", { impersonatedBy: "admin-1" });
    await b.pay(40, "g1", { impersonatedBy: "admin-1", later: true });
    expect(b.rows.map((r) => r.action)).toEqual([
      "payment.recorded-by-support",
      "payment.recorded-by-support-part",
    ]);
    const { entries } = await feed(b.db);
    expect(entries.map((e) => [e.label, e.actor?.name, e.after?.amount])).toEqual([
      ["Payment recorded by RouteFlow support", "RouteFlow support", 100],
    ]);
  });

  it("only a payment line by the buyer is named Customer; support's stays support's", async () => {
    const b = book();
    await b.pay(1, undefined, { via: "BUYER_ONLINE" });
    b.at("2026-12-15T10:00:00Z");
    await b.pay(2, undefined, { via: "BUYER_ONLINE", impersonatedBy: "admin-1" });
    b.at("2026-12-16T10:00:00Z");
    await auditInvoiceMarkedSent(
      b.db,
      { id: "inv-1", tenantId: "t1" },
      {
        userId: "u1",
        impersonatedBy: null,
        via: "BUYER_ONLINE",
      },
    );
    const { entries } = await feed(b.db);
    expect(entries.map((e) => e.actor?.name)).toEqual(["u1", "RouteFlow support", "Customer"]);
  });

  it("the area filter holds", async () => {
    const b = book();
    await b.pay(1, undefined);
    await auditInvoiceMarkedSent(b.db, { id: "inv-1", tenantId: "t1" });
    const { entries } = await feed(b.db, { area: "PAYMENTS" });
    expect(entries.map((e) => e.action)).toEqual(["payment.recorded"]);
  });

  it("a record's History keeps its own part", async () => {
    const b = book();
    await b.pay(40, "g1");
    await b.pay(60, "g1", { later: true });
    const { entries } = await feed(b.db, {
      now: undefined,
      entity: { type: "payment", id: "pay-2" },
    });
    expect(entries[0]).toMatchObject({ label: "Payment recorded", after: { amount: 60 } });
    expect(b.db.auditLog.findMany).toHaveBeenCalledTimes(1);
  });
});
