import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { INVOICE_NUMBER_CONFLICT, splitInvoiceRetry } from "../invoices/split-invoice-retry";
import { keepOrderOnInvoiceFailure } from "./sale-replay-guard";
import { settleOrderInvoice } from "./order-status-invoicing";

/** W-2934: what a failed invoice step answers once the order (or its status) is committed. */
describe("the order is saved, its invoice is not (W-2934)", () => {
  const failed = (p: Promise<unknown>) => p.then(() => null as any).catch((e: any) => e);

  function selfWith(invoices: unknown[], failure: Error) {
    return {
      prisma: {
        getTenantId: () => "t1",
        forTenant: () => ({
          order: { findFirst: async () => ({ orderNumber: "ORD-1", invoices, lineItems: [] }) },
          invoice: { findMany: async () => [] },
          orderItem: { findMany: async () => [] },
        }),
      },
      invoicesService: {
        findOpenOrderDraft: async () => null,
        createInvoiceFromOrderWithTenant: jest.fn().mockRejectedValue(failure),
      },
    } as never;
  }
  const settle = (invoices: unknown[], failure: Error) =>
    settleOrderInvoice(selfWith(invoices, failure), "o1", new Logger("t"), "delivered");

  it("Mark delivered cut off: says delivered, carries the fact, quotes no 'nothing was saved'", async () => {
    const out = (await settle([], splitInvoiceRetry()))!.getResponse() as any;
    expect(out.message).toMatch(/marked delivered/);
    expect(out.message).not.toMatch(/nothing was saved/i);
    expect(out).toMatchObject({
      code: "ORDER_INVOICE_SETTLE_FAILED",
      saved: { orderId: "o1", orderNumber: "ORD-1", status: "delivered" },
      missing: "invoice",
    });
  });

  it("does not claim the invoice is missing when the order already has one", async () => {
    const out = (await settle([{ id: "i1" }], splitInvoiceRetry()))!.getResponse() as any;
    expect(out.missing).toBeUndefined();
  });

  it("the number race is a cut-off too: status 409 kept, the fact added", async () => {
    const err = await failed(
      keepOrderOnInvoiceFailure(
        "o1",
        Promise.reject(new ConflictException(INVOICE_NUMBER_CONFLICT)),
      ),
    );
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({ orderId: "o1", missing: "invoice" });
  });

  it("a coded refusal keeps its code and words and claims nothing", async () => {
    const err = await failed(
      keepOrderOnInvoiceFailure(
        "o1",
        Promise.reject(new BadRequestException({ code: "X", message: "fix this" })),
      ),
    );
    expect(err.getResponse()).toEqual({ code: "X", message: "fix this", orderId: "o1" });
  });

  it("an order that already had a draft invoice is sent to it, not told it is missing", async () => {
    const err = await failed(
      keepOrderOnInvoiceFailure("o1", Promise.reject(splitInvoiceRetry()), { draftId: "i9" }),
    );
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({
      code: "INVOICE_SEND_AFTER_CREATE_FAILED",
      invoiceId: "i9",
      orderId: "o1",
    });
    expect(err.getResponse().message).not.toMatch(/nothing was saved/i);
    expect(err.getResponse().missing).toBeUndefined();
  });
});
