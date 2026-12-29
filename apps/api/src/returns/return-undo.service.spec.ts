/**
 * B1660 PR-2a (test 16, R11): the undo deletes the memo's OrderCreditNote rows inside its transaction and emits
 * `creditNote.voided` exactly once, AFTER the commit; a transaction that fails emits nothing. The DB twin of the same case
 * is return-undo.db.spec.ts "16 (DB half)".
 */
import { ReturnUndoService } from "./return-undo";

const RETURN_ROW = {
  id: "ret-12345678",
  kind: "STANDARD",
  status: "REFUNDED",
  orderId: "ord-1",
  refundMethod: "CREDIT_NOTE",
  refundAmount: 40,
  creditNoteId: "cn-1",
};
const VOIDED = { creditNoteId: "cn-1", creditNoteNumber: "CN-1", customerId: "c-1", amount: 40 };

function harness(opts: { failAfterVoid?: boolean } = {}) {
  const order: string[] = [];
  const tx: any = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([]),
    return: {
      findFirst: jest.fn().mockResolvedValue(RETURN_ROW),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ ...RETURN_ROW, status: "CANCELLED" }),
    },
    regulatedSalesLedger: { findMany: jest.fn().mockResolvedValue([]) },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
    customerRefund: { findMany: jest.fn().mockResolvedValue([]) },
    creditNote: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ creditNoteNumber: "CN-1", amount: 40, status: "ISSUED" }),
    },
    orderCreditNote: {
      deleteMany: jest.fn().mockImplementation(async () => {
        order.push("deleteOrderCreditNote");
        if (opts.failAfterVoid) throw new Error("boom");
        return { count: 1 };
      }),
    },
  };
  const prisma: any = {
    getTenantId: () => "t-1",
    tenantTransaction: jest.fn(async (fn: (t: any) => Promise<unknown>) => {
      const out = await fn(tx);
      order.push("commit");
      return out;
    }),
  };
  const returns: any = {
    restockPiecesToUndo: jest.fn().mockResolvedValue(new Map()),
    undoReturnStockAndLedgerInTx: jest
      .fn()
      .mockResolvedValue({ amendedPeriod: null, undo: new Map() }),
  };
  const creditNotes: any = {
    cancelStandaloneInTx: jest.fn().mockResolvedValue({ restored: 0, voided: VOIDED }),
  };
  const gateway: any = { emitCreditNoteVoided: jest.fn(() => order.push("emit")) };
  return { svc: new ReturnUndoService(prisma, returns, creditNotes, gateway), tx, gateway, order };
}

describe("B1660 PR-2a: ReturnUndoService.undo", () => {
  it("deletes the memo's OrderCreditNote rows and emits creditNote.voided once, after the commit", async () => {
    const { svc, tx, gateway, order } = harness();
    await svc.undo("ret-12345678", { sub: "u-1", role: "OPERATOR", tenantId: "t-1" } as any);
    expect(tx.orderCreditNote.deleteMany).toHaveBeenCalledWith({ where: { creditNoteId: "cn-1" } });
    expect(gateway.emitCreditNoteVoided).toHaveBeenCalledTimes(1);
    expect(gateway.emitCreditNoteVoided).toHaveBeenCalledWith("t-1", VOIDED);
    expect(order).toEqual(["deleteOrderCreditNote", "commit", "emit"]);
  });

  it("a transaction that fails after the void emits nothing", async () => {
    const { svc, gateway } = harness({ failAfterVoid: true });
    await expect(
      svc.undo("ret-12345678", { sub: "u-1", role: "OPERATOR", tenantId: "t-1" } as any),
    ).rejects.toThrow("boom");
    expect(gateway.emitCreditNoteVoided).not.toHaveBeenCalled();
  });
});
