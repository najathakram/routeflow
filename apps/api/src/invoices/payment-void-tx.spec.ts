import { readFileSync } from "fs";
import { join } from "path";
import { BadRequestException, NotFoundException } from "@nestjs/common";
import { AfterCommit } from "../common/after-commit";
import { voidPaymentInTx, type PaymentVoidTxDeps } from "./payment-void-tx";

// SA-762r: voidPaymentInTx is the ONE payment-void writer; voidPayment wraps it and the counter-sale void reuses it.
const DOOR = "payment-void" as const;
const WHY = {
  reason: "STAFF_VOID" as const,
  actor: { userId: "u-1", impersonatedBy: null, via: "STAFF" as const },
};
function harness(payment: Record<string, unknown> | null, invoicePayments: unknown[] = []) {
  const tx: any = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: jest.fn().mockResolvedValue([{ tenantId: "t-1", balance: 0 }]), // W-1504 PR-3a: the advance audit reads
    invoicePayment: {
      findFirst: jest.fn().mockResolvedValue(payment),
      update: jest.fn().mockResolvedValue({}),
      count: jest.fn().mockResolvedValue(0),
    },
    advancePayment: {
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }), // W-1556: the conditional credit matched
    },
    invoice: {
      findUnique: jest.fn().mockResolvedValue({
        id: "inv-1",
        invoiceNumber: "INV-1",
        customerId: "c-1",
        total: 50,
        status: "PAID",
        dueDate: null,
        paidAt: new Date(),
        payments: invoicePayments,
        order: { routeRunId: null, routeRunStopId: null },
      }),
      update: jest.fn().mockResolvedValue({}),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) }, // W-1503 H-2: the payment.voided row
  };
  const gateway = { emitInvoiceUpdated: jest.fn() };
  const deps: PaymentVoidTxDeps = {
    reverseRunAdvancesInTx: jest.fn().mockResolvedValue(0),
    gateway,
    commissionEngine: { syncInvoiceCommissionSafe: jest.fn().mockResolvedValue(undefined) },
    tenantId: "t-1",
  };
  return { tx, gateway, deps, after: new AfterCommit() };
}

describe("voidPaymentInTx", () => {
  it("voids the payment, reopens the invoice, syncs commission and queues (not fires) the emit", async () => {
    const h = harness({
      id: "p-1",
      invoiceId: "inv-1",
      method: "CASH",
      status: "PAID",
      amount: 50,
    });
    await expect(
      voidPaymentInTx(h.deps, h.tx, h.after, "inv-1", "p-1", null, WHY, DOOR),
    ).resolves.toEqual({
      success: true,
    });
    expect(h.tx.invoicePayment.update).toHaveBeenCalledWith({
      where: { id: "p-1" },
      data: {
        status: "VOID",
        voidedAt: expect.any(Date),
        voidedById: "u-1",
        voidReason: "STAFF_VOID",
      },
    });
    // the invoice row lock comes first, the status recompute (no confirmed payment left) after the VOID write
    expect(h.tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      h.tx.invoicePayment.update.mock.invocationCallOrder[0],
    );
    expect(h.tx.invoice.update).toHaveBeenCalledWith({
      where: { id: "inv-1" },
      data: { status: expect.not.stringMatching(/^PAID$/), paidAt: null },
    });
    expect(h.deps.commissionEngine.syncInvoiceCommissionSafe).toHaveBeenCalledWith("inv-1", h.tx);
    expect(h.gateway.emitInvoiceUpdated).not.toHaveBeenCalled(); // queued until the owning tx commits
    h.after.flush();
    expect(h.gateway.emitInvoiceUpdated).toHaveBeenCalledWith(
      "t-1",
      expect.objectContaining({ invoiceId: "inv-1" }),
    );
  });

  it("an ADVANCE application hands its dollars back to the advance balance", async () => {
    const h = harness({
      id: "p-2",
      invoiceId: "inv-1",
      method: "ADVANCE",
      status: "PAID",
      amount: 30,
      advancePaymentId: "adv-1",
    });
    await voidPaymentInTx(h.deps, h.tx, h.after, "inv-1", "p-2", null, WHY, DOOR);
    // W-1556: the one conditional write, never onto a reversed advance.
    expect(h.tx.advancePayment.updateMany).toHaveBeenCalledWith({
      where: {
        id: "adv-1",
        OR: [{ reference: null }, { NOT: { reference: { endsWith: ":REVERSED" } } }],
      },
      data: { balance: { increment: 30 } },
    });
  });

  it("refuses a missing payment (404), an already-void one and an applied credit note (400); writes nothing", async () => {
    const missing = harness(null);
    await expect(
      voidPaymentInTx(missing.deps, missing.tx, missing.after, "inv-1", "p-x", null, WHY, DOOR),
    ).rejects.toBeInstanceOf(NotFoundException);
    const voided = harness({ id: "p", method: "CASH", status: "VOID", amount: 1 });
    await expect(
      voidPaymentInTx(voided.deps, voided.tx, voided.after, "inv-1", "p", null, WHY, DOOR),
    ).rejects.toBeInstanceOf(BadRequestException);
    const note = harness({ id: "p", method: "CREDIT_NOTE", status: "PAID", amount: 1 });
    await expect(
      voidPaymentInTx(note.deps, note.tx, note.after, "inv-1", "p", null, WHY, DOOR),
    ).rejects.toBeInstanceOf(BadRequestException);
    for (const h of [missing, voided, note])
      expect(h.tx.invoicePayment.update).not.toHaveBeenCalled();
  });

  it("1. refuses voiding a payment on a WRITTEN_OFF invoice (W-1797): 409 with the door and number, nothing written", async () => {
    const h = harness({
      id: "p-1",
      invoiceId: "inv-1",
      method: "CHECK",
      status: "PAID",
      amount: 40,
    });
    h.tx.invoice.findUnique.mockResolvedValue({
      id: "inv-1",
      invoiceNumber: "INV-1042",
      status: "WRITTEN_OFF",
      total: 100,
      payments: [{ id: "p-1", amount: 40, status: "PAID" }],
    });
    const err: any = await voidPaymentInTx(
      h.deps,
      h.tx,
      h.after,
      "inv-1",
      "p-1",
      null,
      WHY,
      DOOR,
    ).catch((e: unknown) => e);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({
      code: "INVOICE_WRITTEN_OFF_LOCKED",
      door: "payment-void",
      invoiceNumber: "INV-1042",
      amount: 40,
    });
    expect(h.tx.invoicePayment.update).not.toHaveBeenCalled();
    expect(h.tx.invoice.update).not.toHaveBeenCalled();
  });

  // W-1899 (B306 slice): the stop's door advance is reversed only by a voided CONFIRMED outside-money row.
  it.each([
    ["a DRAFT row", { method: "CASH", status: "DRAFT" }],
    ["an ADVANCE use", { method: "ADVANCE", status: "PAID", advancePaymentId: "ap-1" }],
  ])("voiding %s never reverses the stop's door advance", async (_name, row) => {
    const h = harness({ id: "p-1", invoiceId: "inv-1", amount: 50, ...row });
    h.tx.invoice.findUnique.mockResolvedValue({
      id: "inv-1",
      invoiceNumber: "INV-1",
      customerId: "c-1",
      total: 50,
      status: "PAID",
      dueDate: null,
      paidAt: new Date(),
      payments: [],
      order: { routeRunId: "run-1", routeRunStopId: "stop-1" },
    });
    await voidPaymentInTx(h.deps, h.tx, h.after, "inv-1", "p-1", null, WHY, DOOR);
    expect(h.deps.reverseRunAdvancesInTx).toHaveBeenCalledTimes(0);
  });

  it("a confirmed cash row that empties the stop's door rows still reverses its advance", async () => {
    const h = harness({
      id: "p-1",
      invoiceId: "inv-1",
      method: "CASH",
      status: "PAID",
      amount: 50,
    });
    h.tx.invoice.findUnique.mockResolvedValue({
      id: "inv-1",
      invoiceNumber: "INV-1",
      customerId: "c-1",
      total: 50,
      status: "PAID",
      dueDate: null,
      paidAt: new Date(),
      payments: [],
      order: { routeRunId: "run-1", routeRunStopId: "stop-1" },
    });
    await voidPaymentInTx(h.deps, h.tx, h.after, "inv-1", "p-1", null, WHY, DOOR);
    expect(h.deps.reverseRunAdvancesInTx).toHaveBeenCalledTimes(1);
  });

  it("structure: voidPayment delegates to the one staff void opener, which calls it; no other file writes a payment VOID status through this path", () => {
    const svc = readFileSync(join(__dirname, "invoices.service.ts"), "utf8");
    const at = svc.indexOf("  voidPayment(");
    const body = svc.slice(at, svc.indexOf("\n  }\n", at));
    expect(body).toMatch(/voidPayment\(this\.paymentDeps\(\), invoiceId, paymentId, user, body\)/);
    expect(body).not.toMatch(/invoicePayment\.update/);
    const opener = readFileSync(join(__dirname, "invoice-payments.ts"), "utf8");
    const from = opener.indexOf("export async function runStaffVoid");
    expect(opener.slice(from)).toMatch(
      /deps\.svc\.voidPaymentInTx\(\s*tx,\s*after,\s*invoiceId,\s*paymentId,\s*tz,\s*\{ \.\.\.payAudit\.staffVoid\(user\)/,
    );
  });
});
