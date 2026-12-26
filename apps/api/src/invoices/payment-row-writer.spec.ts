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
  lowerPaymentAmountInTx,
  recorderOf,
  recorderActor,
  releasePaymentRowInTx,
  type PaymentRecorder,
} from "./payment-row-writer";
import { createAdvanceInTx } from "../customers/advance-balance-write";
import { teardownOrderInvoicesInTx } from "../orders/order-delete-invoices";
import type { InvoicesService } from "./invoices.service";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { ImportService } from "../import/import.service";
import type { RecordInvoicePaymentDto, StandalonePaymentDto } from "./dto/create-invoice.dto";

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
    expect(plain.auditLog.create.mock.calls.map((c: any) => c[0].data.action)).toEqual([
      "payment.recorded", // W-2963: the ordinary line, never the support one too
    ]);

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

describe("the bypass fails at compile time and at run time (K2a)", () => {
  // Never called: each line below must NOT compile. If one compiles, check-types fails on the unused directive.
  function neverCalled(
    inv: InvoicesService,
    cn: CreditNotesService,
    imp: ImportService,
    tx: any,
    dto: RecordInvoicePaymentDto,
    sdto: StandalonePaymentDto,
  ) {
    // @ts-expect-error recordPayment needs opts with a recorder
    inv.recordPayment("inv-1", dto);
    // @ts-expect-error the standalone opts need a recorder
    inv.recordStandalonePayment(sdto, {
      source: "STAFF_ALLOCATION",
      allocationCheck: "SEEN_MATCHES",
    });
    // @ts-expect-error the delivery writer needs a recorder
    inv.recordDeliveryPaymentInTx(tx, {} as any, ["o-1"], 5, "CASH", null, null);
    // @ts-expect-error the advance door needs a recorder
    createAdvanceInTx(tx, {}, { refs: [] });
    // @ts-expect-error a credit apply needs a recorder
    cn.applyToInvoice("cn-1", "inv-1");
    // @ts-expect-error the order settle needs a recorder
    cn.settleOrderCreditsInTx(tx, "o-1");
    // @ts-expect-error an import needs a recorder
    imp.importPayments(Buffer.from(""), "u-1");
  }
  void neverCalled;

  it("a JS caller that skips the recorder is refused by the door and the advance writer", async () => {
    const tx = fakeTx();
    await expect(createPaymentRowInTx(tx, DATA, undefined as any)).rejects.toThrow(
      "PAYMENT_RECORDER_REQUIRED",
    );
    await expect(
      createAdvanceInTx({ advancePayment: { create: jest.fn() } }, {}, undefined as any, {
        refs: [],
      }),
    ).rejects.toThrow("PAYMENT_RECORDER_REQUIRED");
  });
});

// W-1900: the amount-only door of the order cut. One row, one audit row; nothing else is writable through it.
describe("lowerPaymentAmountInTx (W-1900)", () => {
  const actor = { userId: "u-1", impersonatedBy: null, via: "STAFF" } as const;
  const stored = { id: "pay-1", invoiceId: "inv-1", status: "PAID", amount: 100, method: "CASH" };
  const lowerTx = () => ({
    invoicePayment: { update: jest.fn().mockResolvedValue({}) },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  });

  it("refuses a status key, a non-PAID row and an amount that is not lower", () => {
    const refuse = (row: any, amount: number) => {
      const tx = lowerTx();
      expect(() => lowerPaymentAmountInTx(tx, "t-acme", actor as any, row, amount)).toThrow(
        "PAYMENT_LOWER_REFUSED",
      );
      expect(tx.invoicePayment.update).not.toHaveBeenCalled();
    };
    refuse({ ...stored, status: "VOID" }, 80); // a VOID row
    refuse({ ...stored, status: "PENDING" }, 80); // an unconfirmed row
    refuse(stored, 120); // a raise
    refuse(stored, 100); // the same amount
    refuse(stored, 0); // nothing left of the payment
    refuse(stored, 0.004); // rounds to 0.00
  });

  it("writes { amount } only and one payment.edited row", async () => {
    const tx = lowerTx();
    await lowerPaymentAmountInTx(tx, "t-acme", actor as any, stored, 80);
    expect(tx.invoicePayment.update).toHaveBeenCalledTimes(1);
    expect(tx.invoicePayment.update).toHaveBeenCalledWith({
      where: { id: "pay-1" },
      data: { amount: 80 },
    });
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({ action: "payment.edited" });
  });
});

// W-1503 K3: the release door. One payment.released row, then the delete, on the caller's transaction.
describe("releasePaymentRowInTx (W-1503 K3)", () => {
  const actor = { userId: "u-1", impersonatedBy: null, via: "STAFF" } as const;
  const stored = { ...ROW, paymentGroupId: "grp-1", reference: "r-1" };
  const releaseTx = () => {
    const order: string[] = [];
    return {
      order,
      invoicePayment: {
        delete: jest.fn().mockImplementation(async () => order.push("delete")),
      },
      auditLog: { create: jest.fn().mockImplementation(async () => order.push("audit")) },
      invoice: { findUnique: jest.fn().mockResolvedValue({ customerId: "cust-1" }) },
    };
  };

  it("writes one payment.released row (amount, method, status, invoice and group refs, actor), then deletes the row", async () => {
    const tx = releaseTx();
    await releasePaymentRowInTx(tx, "t-acme", actor as any, stored);
    expect(tx.order).toEqual(["audit", "delete"]);
    expect(tx.invoicePayment.delete).toHaveBeenCalledWith({ where: { id: "pay-1" } });
    const data = tx.auditLog.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ action: "payment.released", entityId: "pay-1", userId: "u-1" });
    const text = JSON.stringify(data.meta);
    expect(text).toMatch(/"before":\{"amount":10,"method":"CASH","status":"PAID"\}/);
    expect(text).toContain("inv-1");
    expect(text).toContain("grp-1");
    // K4: the customer is named, so the history still finds the row after an order delete removes the invoice
    expect(data.meta.refs).toContainEqual({ type: "Customer", id: "cust-1" });
  });

  it("an order delete with no business in context (a platform admin) files the row under the payment's own tenant", async () => {
    const tx = {
      ...releaseTx(),
      creditNote: { findMany: jest.fn().mockResolvedValue([]) },
      invoiceItem: { deleteMany: jest.fn() },
    };
    tx.invoicePayment = {
      ...tx.invoicePayment,
      findMany: jest.fn().mockResolvedValue([stored]),
    } as any;
    const stop = new Error("stop after the release"); // the rest of the teardown has its own specs
    await expect(
      teardownOrderInvoicesInTx(tx, [{ id: "inv-1" }], {
        invoicesService: { releaseWalletPaymentsInTx: jest.fn() },
        ledger: { settleRegulatedLedger: jest.fn() },
        commissionEngine: { removeInvoiceCommission: jest.fn().mockRejectedValue(stop) },
        getTenantId: () => null,
      } as any),
    ).rejects.toBe(stop);
    expect(tx.order).toEqual(["audit", "delete"]);
    expect(tx.auditLog.create.mock.calls[0][0].data.tenantId).toBe("t-acme");
    // K4: an order delete releases before it deletes the invoice, and the row names the customer then
    expect(tx.auditLog.create.mock.calls[0][0].data.meta.refs).toContainEqual({
      type: "Customer",
      id: "cust-1",
    });
  });

  it("recorderActor: a platform admin acting directly is the support admin, never also the tenant user", () => {
    expect(recorderActor({ via: "IMPORT", userId: "sa-1", impersonatedBy: "sa-1" })).toEqual({
      userId: null,
      impersonatedBy: "sa-1",
      via: "IMPORT",
    });
    expect(recorderActor({ via: "IMPORT", userId: "u-1" })).toEqual({
      userId: "u-1",
      impersonatedBy: null,
      via: "IMPORT",
    });
  });

  it("an audit refusal deletes nothing", async () => {
    const tx = releaseTx();
    tx.auditLog.create.mockRejectedValueOnce(new Error("audit down"));
    await expect(releasePaymentRowInTx(tx, "t-acme", actor as any, stored)).rejects.toThrow();
    expect(tx.invoicePayment.delete).not.toHaveBeenCalled();
  });
});
