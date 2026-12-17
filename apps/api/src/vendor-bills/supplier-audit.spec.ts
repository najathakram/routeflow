/**
 * W-1504 PR-4 (R8): the supplier area's thin builders over `writeAuditEvent`. They shape the snapshot (bill:
 * `{status, total, totalPaid}`; supplier credit: `{balance}`; supplier payment: `{amount, allocated, excess}`), every
 * figure through `roundMoney`, stamp the bill's number as a ref label (so a deleted bill still reads by its number), and
 * take the actor's support session from the request context. Dummy ids only.
 */
import { runWithImpersonation } from "../tenant/impersonation-context";
import {
  auditBillEvent,
  auditSupplierCreditEvent,
  auditSupplierPayment,
  billSnapshot,
  staffActor,
} from "./supplier-audit";

const T = "tenant-qa-1";

function tx() {
  const create = jest.fn().mockResolvedValue({});
  return { tx: { auditLog: { create } }, create };
}

const metaOf = (create: jest.Mock) => create.mock.calls[0][0].data;

describe("supplier-audit: snapshots and actor", () => {
  it("a bill snapshot is status, total and totalPaid, money rounded, Decimal-like values read as numbers", () => {
    expect(
      billSnapshot({
        status: "RECEIVED",
        totalOwed: { valueOf: () => "500.005" },
        totalPaid: "0.1",
      }),
    ).toEqual({ status: "RECEIVED", total: 500.01, totalPaid: 0.1 });
    expect(billSnapshot({ status: "DRAFT", totalOwed: 12 })).toEqual({
      status: "DRAFT",
      total: 12,
      totalPaid: 0,
    });
  });

  it("staffActor carries the user (null when the caller passed none) and the support session from the request", () => {
    expect(staffActor("u-1")).toEqual({ userId: "u-1", impersonatedBy: null, via: "STAFF" });
    expect(staffActor(undefined)).toEqual({ userId: null, impersonatedBy: null, via: "STAFF" });
    expect(runWithImpersonation("platform-1", () => staffActor("u-1"))).toEqual({
      userId: "u-1",
      impersonatedBy: "platform-1",
      via: "STAFF",
    });
  });
});

describe("supplier-audit: one row per event, through the one writer", () => {
  it("a bill event lands on the VendorBill with the bill number as the first ref's label", async () => {
    const { tx: t, create } = tx();
    await auditBillEvent(t, {
      tenantId: T,
      action: "supplier-bill.voided",
      bill: { id: "bill-1", billNumber: "BILL-0001" },
      actor: staffActor("u-1"),
      before: { status: "RECEIVED", totalOwed: 500, totalPaid: 0 },
      after: { status: "VOID", totalOwed: 500, totalPaid: 0 },
      refs: [{ type: "PurchaseOrder", id: "po-1" }],
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(metaOf(create)).toEqual({
      tenantId: T,
      userId: "u-1",
      impersonatedBy: null,
      action: "supplier-bill.voided",
      entityType: "VendorBill",
      entityId: "bill-1",
      meta: {
        v: 1,
        via: "STAFF",
        before: { status: "RECEIVED", total: 500, totalPaid: 0 },
        after: { status: "VOID", total: 500, totalPaid: 0 },
        reason: null,
        refs: [
          { type: "VendorBill", id: "bill-1", label: "BILL-0001" },
          { type: "PurchaseOrder", id: "po-1" },
        ],
      },
    });
  });

  it("W-1504 PR-8a: a bill void's typed reason is stored trimmed on the row", async () => {
    const { tx: t, create } = tx();
    await auditBillEvent(t, {
      tenantId: T,
      action: "supplier-bill.voided",
      bill: { id: "bill-1", billNumber: "BILL-0001" },
      actor: staffActor("u-1"),
      before: { status: "RECEIVED", totalOwed: 500, totalPaid: 0 },
      after: { status: "VOID", totalOwed: 500, totalPaid: 0 },
      reason: "  Duplicate bill  ",
    });
    expect(metaOf(create)).toMatchObject({ meta: { reason: "Duplicate bill" } });
  });

  it("an adopted bill row keeps its stored action and its old keys in `extra`", async () => {
    const { tx: t, create } = tx();
    await auditBillEvent(t, {
      tenantId: T,
      action: "vendor-bill.payment-moved-to-credit",
      bill: { id: "bill-1", billNumber: "BILL-0001" },
      actor: staffActor("u-1"),
      before: { status: "PARTIAL", totalOwed: 500, totalPaid: 200 },
      after: { status: "RECEIVED", totalOwed: 500, totalPaid: 0 },
      extra: { amount: 200, statusBefore: "PARTIAL" },
    });
    expect(metaOf(create)).toMatchObject({
      action: "vendor-bill.payment-moved-to-credit",
      meta: { extra: { amount: 200, statusBefore: "PARTIAL" } },
    });
  });

  it("a supplier-credit event lands on the SupplierCredit with before/after balance", async () => {
    const { tx: t, create } = tx();
    await auditSupplierCreditEvent(t, {
      tenantId: T,
      action: "supplier-credit.applied",
      creditId: "cr-1",
      actor: staffActor("u-1"),
      balanceBefore: 100,
      balanceAfter: 100 - 59.995,
      refs: [{ type: "VendorBill", id: "bill-1", label: "BILL-0001" }],
    });
    expect(metaOf(create)).toMatchObject({
      action: "supplier-credit.applied",
      entityType: "SupplierCredit",
      entityId: "cr-1",
      meta: { before: { balance: 100 }, after: { balance: 40.01 } },
    });
  });

  it("a supplier payment is one row on the Supplier: amount, allocated, excess", async () => {
    const { tx: t, create } = tx();
    await auditSupplierPayment(t, {
      tenantId: T,
      supplierId: "sup-1",
      actor: staffActor("u-1"),
      amount: 700,
      allocated: 600,
      refs: [{ type: "BillPayment", id: "p-1" }],
      extra: { paymentGroupId: "g-1" },
    });
    expect(metaOf(create)).toMatchObject({
      action: "supplier-payment.recorded",
      entityType: "Supplier",
      entityId: "sup-1",
      meta: {
        before: null,
        after: { amount: 700, allocated: 600, excess: 100 },
        refs: [{ type: "BillPayment", id: "p-1" }],
        extra: { paymentGroupId: "g-1" },
      },
    });
  });

  it("a missing tenant is refused by the writer (fail closed), never written as a null tenant", async () => {
    const { tx: t, create } = tx();
    await expect(
      auditBillEvent(t, {
        tenantId: null,
        action: "supplier-bill.deleted",
        bill: { id: "bill-1", billNumber: "BILL-0001" },
        actor: staffActor("u-1"),
        before: { status: "DRAFT", totalOwed: 5 },
        after: null,
      }),
    ).rejects.toThrow(/tenantId/);
    expect(create).not.toHaveBeenCalled();
  });
});
