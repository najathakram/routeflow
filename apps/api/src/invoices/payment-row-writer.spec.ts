/**
 * W-1503 K2a: the one InvoicePayment row door. It stamps `recordedById` and `recordedVia` from `by`, refuses a missing
 * or ill-formed recorder before it writes, takes no lock and opens no transaction, and under a support actor writes one
 * `payment.recorded-by-support` audit row. `recorderOf` is the one mapping from the request's user and surface.
 */
import * as fs from "fs";
import * as path from "path";
import {
  SYSTEM_RECORDER,
  assertRecorder,
  createPaymentRowInTx,
  recorderOf,
  type PaymentRecorder,
} from "./payment-row-writer";

const ROW = {
  id: "pay-1",
  invoiceId: "inv-1",
  tenantId: "t-acme",
  paymentGroupId: null,
  amount: 10,
  method: "CASH",
  status: "PAID",
};

function fakeTx() {
  return {
    invoicePayment: { create: jest.fn().mockResolvedValue({ ...ROW }) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
}
const DATA = { invoiceId: "inv-1", amount: 10, method: "CASH" };

describe("createPaymentRowInTx (K2a)", () => {
  it("the door stamps recordedById and recordedVia from by", async () => {
    const tx = fakeTx();
    const row = await createPaymentRowInTx(tx, DATA, { via: "DRIVER", userId: "u-driver" });
    expect(tx.invoicePayment.create).toHaveBeenCalledTimes(1);
    expect(tx.invoicePayment.create).toHaveBeenCalledWith({
      data: { ...DATA, recordedById: "u-driver", recordedVia: "DRIVER" },
    });
    expect(row.id).toBe("pay-1");
    const sys = fakeTx();
    await createPaymentRowInTx(sys, DATA, SYSTEM_RECORDER);
    expect(sys.invoicePayment.create).toHaveBeenCalledWith({
      data: { ...DATA, recordedById: null, recordedVia: "SYSTEM" },
    });
  });

  it("a caller's own recordedVia in data never wins over the recorder", async () => {
    const tx = fakeTx();
    await createPaymentRowInTx(
      tx,
      { ...DATA, recordedVia: "SYSTEM", recordedById: "x" },
      {
        via: "STAFF",
        userId: "u-1",
      },
    );
    expect(tx.invoicePayment.create.mock.calls[0][0].data).toMatchObject({
      recordedById: "u-1",
      recordedVia: "STAFF",
    });
  });

  it("a missing or ill-formed recorder throws and writes nothing", async () => {
    const bad: unknown[] = [
      undefined,
      null,
      { via: "STAFF", userId: null },
      { via: "STAFF", userId: "" },
      { via: "SYSTEM", userId: "u1" },
      { via: "PHONE", userId: "u1" },
      { userId: "u1" },
    ];
    for (const by of bad) {
      const tx = fakeTx();
      await expect(createPaymentRowInTx(tx, DATA, by as PaymentRecorder)).rejects.toThrow(
        "PAYMENT_RECORDER_REQUIRED",
      );
      expect(tx.invoicePayment.create).toHaveBeenCalledTimes(0);
      expect(tx.auditLog.create).toHaveBeenCalledTimes(0);
    }
  });

  it("the buyer card settle is the only recorder that may carry no user besides SYSTEM", () => {
    expect(() => assertRecorder({ via: "BUYER_ONLINE", userId: null })).not.toThrow();
    expect(() => assertRecorder({ via: "BUYER_ONLINE", userId: "u-approver" })).not.toThrow();
    for (const via of ["STAFF", "DRIVER", "COUNTER", "IMPORT"]) {
      expect(() => assertRecorder({ via, userId: null })).toThrow("PAYMENT_RECORDER_REQUIRED");
    }
  });

  it("the door module takes no lock and opens no transaction", () => {
    const src = fs.readFileSync(path.join(__dirname, "payment-row-writer.ts"), "utf8");
    // strip comments so the prose above cannot trip the scan
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const word of [
      "$transaction",
      "tenantTransaction",
      "withAfterCommit",
      "withAdvisoryLock",
      "FOR UPDATE",
      "pg_advisory",
    ]) {
      expect({ word, found: code.includes(word) }).toEqual({ word, found: false });
    }
  });

  it("impersonation writes one payment.recorded-by-support row naming impersonatedBy; a plain call writes none", async () => {
    const plain = fakeTx();
    await createPaymentRowInTx(plain, DATA, { via: "STAFF", userId: "u-1" });
    expect(plain.auditLog.create).toHaveBeenCalledTimes(0);

    const tx = fakeTx();
    await createPaymentRowInTx(tx, DATA, { via: "STAFF", userId: "u-1", impersonatedBy: "sa-1" });
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t-acme",
      userId: "u-1",
      impersonatedBy: "sa-1",
      action: "payment.recorded-by-support",
      entityType: "payment",
      entityId: "pay-1",
    });
  });

  it("a SUPER_ADMIN token that is not impersonating is stamped by its sub as STAFF and leaves a support row with no tenant user", async () => {
    const by = recorderOf({ sub: "sa-1", role: "SUPER_ADMIN" }, "STAFF");
    expect(by).toEqual({ via: "STAFF", userId: "sa-1", impersonatedBy: "sa-1" });
    const tx = fakeTx();
    await createPaymentRowInTx(tx, DATA, by);
    expect(tx.invoicePayment.create.mock.calls[0][0].data).toMatchObject({
      recordedById: "sa-1",
      recordedVia: "STAFF",
    });
    expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
      userId: null,
      impersonatedBy: "sa-1",
      action: "payment.recorded-by-support",
    });
  });
});

describe("recorderOf (K2a)", () => {
  const driver = { sub: "u-d", role: "DRIVER" };
  const operator = { sub: "u-o", role: "OPERATOR" };

  it("STOP with a DRIVER gives DRIVER, STOP with an OPERATOR gives STAFF", () => {
    expect(recorderOf(driver, "STOP")).toEqual({ via: "DRIVER", userId: "u-d" });
    expect(recorderOf(operator, "STOP")).toEqual({ via: "STAFF", userId: "u-o" });
  });

  it("COUNTER gives COUNTER, IMPORT gives IMPORT, BUYER_APPROVAL gives BUYER_ONLINE, STAFF gives STAFF", () => {
    expect(recorderOf(operator, "COUNTER")).toEqual({ via: "COUNTER", userId: "u-o" });
    expect(recorderOf(operator, "IMPORT")).toEqual({ via: "IMPORT", userId: "u-o" });
    expect(recorderOf({ sub: "u-a" }, "BUYER_APPROVAL")).toEqual({
      via: "BUYER_ONLINE",
      userId: "u-a",
    });
    expect(recorderOf(operator, "STAFF")).toEqual({ via: "STAFF", userId: "u-o" });
  });

  it("an impersonation token stamps the tenant user and carries the support admin", () => {
    expect(
      recorderOf({ sub: "u-tenant", role: "OPERATOR", impersonatedBy: "sa-1" }, "STAFF"),
    ).toEqual({ via: "STAFF", userId: "u-tenant", impersonatedBy: "sa-1" });
  });

  it("no user gives a recorder the door refuses", () => {
    expect(() => assertRecorder(recorderOf(undefined, "STAFF"))).toThrow(
      "PAYMENT_RECORDER_REQUIRED",
    );
  });
});
