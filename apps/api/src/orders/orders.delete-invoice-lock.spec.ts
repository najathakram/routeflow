// The harness FIRST: it jest.mock()s modules that orders.service also imports.
import { readFileSync } from "fs";
import { join } from "path";
import { buildOrdersService, operatorPayload } from "./testing/orders-service-harness";
import { CreditNotesService } from "../credit-notes/credit-notes.service";

/**
 * W-1897 (moved here from the orders.service.spec.ts P21/P23 pins, which sit at the size ratchet): the delete's second lock
 * is every Invoice of the order, `FOR UPDATE NOWAIT`, taken right after the Order lock and before the money re-check, the
 * stock settle and both releases. Money, delete, order-of-locks and one-sentence pins; the real race is
 * `order-delete-payment-race.db.spec.ts`.
 */
describe("deleteOrder: the Invoice lock and the one payments sentence (W-1897)", () => {
  const deliveredOrder = (h: Awaited<ReturnType<typeof buildOrdersService>>) => {
    const order = {
      id: "ord-1",
      customerId: "cust-1",
      orderNumber: "ORD-1",
      status: "DELIVERED",
      invoices: [{ id: "d1" }],
      transaction: null,
    };
    h.prisma.order.findUnique.mockResolvedValue(order as never);
    h.prisma.order.findFirst.mockResolvedValue(order as never);
    h.prisma.creditNote.findMany.mockResolvedValue([] as never);
    return order;
  };

  /** The tx deleteOrder runs in, with spy-able raw statements; the Invoice lock answers with the mocked order's invoices. */
  const captureDeleteTx = (h: Awaited<ReturnType<typeof buildOrdersService>>) => {
    const queryRaw = jest.fn(async (s: TemplateStringsArray) =>
      /FROM "Invoice" WHERE "orderId" =/.test(s.join("?")) ? [{ id: "d1", status: "SENT" }] : [],
    );
    const seenTx: any = {
      ...h.prisma.forTenant(),
      $executeRaw: jest.fn().mockResolvedValue(0),
      $queryRaw: queryRaw,
    };
    h.prisma.tenantTransaction.mockImplementationOnce(async (fn: any) => fn(seenTx));
    return seenTx;
  };

  const lockCall = (seenTx: any) => {
    const at = seenTx.$queryRaw.mock.calls.findIndex(
      (c: any[]) => Array.isArray(c[0]) && /FROM "Invoice" WHERE "orderId" =/.test(c[0].join("?")),
    );
    return {
      sql: seenTx.$queryRaw.mock.calls[at][0].join("?") as string,
      order: seenTx.$queryRaw.mock.invocationCallOrder[at] as number,
    };
  };

  it("B1: the delete locks every invoice of the order (FOR UPDATE NOWAIT, no VOID filter) right after the Order lock, before both releases", async () => {
    const h = await buildOrdersService();
    deliveredOrder(h);
    const seenTx = captureDeleteTx(h);
    const creditNotes = h.module.get(CreditNotesService) as unknown as {
      releaseOrderCreditsInTx: jest.Mock;
    };
    const invoices = (h.service as any).invoicesService as { releaseWalletPaymentsInTx: jest.Mock };

    await h.service.deleteOrder("ord-1", operatorPayload as never);

    const { sql, order: lockAt } = lockCall(seenTx);
    expect(sql).toContain('"Invoice"');
    expect(sql).toContain('"orderId"');
    expect(sql).toContain("FOR UPDATE NOWAIT");
    expect(sql).not.toContain("VOID");
    // the Order lock is the first raw statement, the Invoice lock the second
    expect(seenTx.$queryRaw.mock.calls[0][0].join("?")).toContain('FROM "Order"');
    expect(seenTx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(lockAt);
    expect(lockAt).toBeLessThan(creditNotes.releaseOrderCreditsInTx.mock.invocationCallOrder[0]);
    expect(lockAt).toBeLessThan(invoices.releaseWalletPaymentsInTx.mock.invocationCallOrder[0]);
    // …and before the credit guard's read
    expect(lockAt).toBeLessThan(seenTx.creditNote.findMany.mock.invocationCallOrder[0]);
  });

  it("B2: neither sourced-credit guard call takes a row lock", async () => {
    const h = await buildOrdersService();
    deliveredOrder(h);
    const seenTx = captureDeleteTx(h);

    await h.service.deleteOrder("ord-1", operatorPayload as never);

    expect(seenTx.$executeRaw).toHaveBeenCalledTimes(0);
  });

  const SENTENCE =
    "This order has recorded payments ($50.00 on INV-1). Reverse or refund them first, then delete the order.";
  const withCash = [
    {
      id: "d1",
      invoiceNumber: "INV-1",
      status: "SENT",
      total: 50,
      payments: [{ method: "CASH", amount: 50, status: "PAID" }],
    },
  ];

  it("B3: the pre-check and the in-lock refusal say one sentence", async () => {
    // the pre-check path: the order's invoices already show the cash
    let h = await buildOrdersService();
    deliveredOrder(h);
    h.prisma.invoice.findMany.mockResolvedValue(withCash as never);
    await expect(h.service.deleteOrder("ord-1", operatorPayload as never)).rejects.toMatchObject({
      message: SENTENCE,
    });

    // the in-lock path: the pre-check saw a clean order, the rows read under the Invoice lock hold the cash
    h = await buildOrdersService();
    deliveredOrder(h);
    jest
      .spyOn(h.service as any, "cancelImpact")
      .mockResolvedValue({ blockingPayments: [], writtenOff: undefined } as never);
    captureDeleteTx(h);
    h.prisma.invoice.findMany.mockResolvedValue(withCash as never);
    await expect(h.service.deleteOrder("ord-1", operatorPayload as never)).rejects.toMatchObject({
      message: SENTENCE,
    });
    expect(h.prisma.order.delete).not.toHaveBeenCalled();
  });

  it("B4: order-delete-invoices.ts never calls cancelBlockers, moneyBlockers or lockOrderForCancel", () => {
    const src = readFileSync(join(__dirname, "order-delete-invoices.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    for (const name of ["cancelBlockers", "moneyBlockers", "lockOrderForCancel"])
      expect(code).not.toMatch(new RegExp(String.raw`\b${name}\b`));
  });
});
