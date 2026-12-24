import { createPaymentRowInTx, type PaymentRecorder } from "../invoices/payment-row-writer";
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
function fakeTx(earlierInGroup = 0) {
  return {
    invoicePayment: {
      create: jest.fn(async ({ data }: any) => stored(data)),
      count: jest.fn().mockResolvedValue(earlierInGroup),
    },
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

  it("a group's first row is the Activity line, later rows are invoice-only", async () => {
    const first = fakeTx(0);
    await createPaymentRowInTx(first, { ...DATA, paymentGroupId: "g1" }, staff);
    expect(written(first)[0].action).toBe("payment.recorded");
    expect(first.invoicePayment.count).toHaveBeenCalledWith({
      where: { paymentGroupId: "g1", id: { not: "pay-1" }, status: { not: "VOID" } },
    });
    const second = fakeTx(1);
    await createPaymentRowInTx(second, { ...DATA, paymentGroupId: "g1" }, staff);
    expect(written(second)[0].action).toBe("payment.recorded-part");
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

describe("invoice marked as sent line", () => {
  const inv = { id: "inv-1", tenantId: "t1" };

  it("writes Draft to Sent", async () => {
    const tx = fakeTx();
    await auditInvoiceMarkedSent(tx, inv);
    expect(written(tx)).toEqual([
      expect.objectContaining({ action: "invoice.marked-sent", entityId: "inv-1" }),
    ]);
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

/** An auditLog fake that answers the page query and the group query. */
function readDb(page: any[], group: any[] = []) {
  return {
    auditLog: {
      findMany: jest.fn().mockResolvedValueOnce(page).mockResolvedValueOnce(group),
    },
    user: { findMany: jest.fn().mockResolvedValue([{ id: "u1", username: "acme-staff" }]) },
  } as any;
}
const paymentRow = (
  id: string,
  action: string,
  amount: number,
  via = "STAFF",
  at = "2026-12-20",
) => ({
  id,
  createdAt: new Date(`${at}T00:00:00Z`),
  userId: "u1",
  impersonatedBy: null,
  action,
  entityType: "payment",
  entityId: id,
  meta: {
    v: 1,
    via,
    before: null,
    after: { amount, method: "CASH" },
    reason: null,
    refs: [{ type: "PaymentGroup", id: "g1" }],
  },
});
const feed = (db: any) =>
  readAuditHistory(db, {
    tenantId: "t1",
    tenantContext: null,
    costVisible: true,
    now: new Date("2026-12-24T00:00:00Z"),
  });

describe("Activity reader", () => {
  it("leaves the group's later rows out and totals the group on its one line", async () => {
    const db = readDb(
      [paymentRow("a", "payment.recorded", 40)],
      [
        paymentRow("a", "payment.recorded", 40),
        paymentRow("b", "payment.recorded-part", 60.1),
        // a later re-take of the same group has its own line and total
        paymentRow("c", "payment.recorded", 5, "STAFF", "2026-12-21"),
      ],
    );
    const { entries } = await feed(db);
    expect(entries).toHaveLength(1);
    expect(entries[0].after).toMatchObject({ amount: 100.1, method: "CASH" });
    const where = JSON.stringify(db.auditLog.findMany.mock.calls[0][0].where);
    expect(where).not.toContain("payment.recorded-part");
    expect(where).toContain("payment.recorded");
  });

  it("a record's History keeps its own part", async () => {
    const db = readDb([paymentRow("b", "payment.recorded-part", 60)]);
    const { entries } = await readAuditHistory(db, {
      tenantId: "t1",
      tenantContext: null,
      costVisible: true,
      entity: { type: "payment", id: "b" },
    });
    expect(entries[0]).toMatchObject({ label: "Payment recorded", after: { amount: 60 } });
    expect(db.auditLog.findMany).toHaveBeenCalledTimes(1);
  });

  it("a customer's online payment names the customer, not a staff member", async () => {
    const { entries } = await feed(
      readDb([paymentRow("a", "payment.recorded", 40, "BUYER_ONLINE")]),
    );
    expect(entries[0].actor).toEqual({ id: null, name: "Customer" });
  });
});
