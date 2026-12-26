import { readFileSync } from "fs";
import { join } from "path";
import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { INVOICE_NUMBER_CONFLICT, splitInvoiceRetry } from "../invoices/split-invoice-retry";
import { keepOrderOnInvoiceFailure } from "./sale-replay-guard";
import { billedMeanwhile, keptStampFailure, lookForInvoice } from "../invoices/billed-meanwhile";
import { settleOrderInvoice } from "./order-status-invoicing";

jest.mock("../invoices/delivered-basis-by-line", () => ({
  ...jest.requireActual("../invoices/delivered-basis-by-line"),
  deliveredBasisByLine: async () => new Map(),
}));

/** W-2934: what a failed invoice step answers once the order (or its status) is committed. */
describe("the order is saved, its invoice is not (W-2934)", () => {
  const failed = (p: Promise<unknown>) => p.then(() => null as any).catch((e: any) => e);

  /** The invoices and lines show up only once the create has run, as when it (or somebody else) billed. */
  function selfWith(invoices: unknown[], failure: Error, lines: unknown[] = []) {
    const create = jest.fn().mockRejectedValue(failure);
    const after = async (rows: unknown[]) => (create.mock.calls.length ? rows : []);
    return {
      prisma: {
        getTenantId: () => "t1",
        forTenant: () => ({
          order: { findFirst: async () => ({ orderNumber: "ORD-1", lineItems: [] }) },
          invoice: { findMany: () => after(invoices) },
          orderItem: { findMany: () => after(lines) },
        }),
      },
      invoicesService: {
        findOpenOrderDraft: async () => null,
        createInvoiceFromOrderWithTenant: create,
      },
    } as never;
  }
  const settle = (invoices: unknown[], failure: Error, lines?: unknown[]) =>
    settleOrderInvoice(selfWith(invoices, failure, lines), "o1", new Logger("t"), "delivered");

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

  it("Mark delivered names the invoice the order has, whole or part", async () => {
    const invoice = [{ id: "i1", invoiceNumber: "INV-1" }];
    const whole = (await settle(invoice, splitInvoiceRetry()))!.getResponse() as any;
    expect(whole).toMatchObject({ missing: "nothing", invoices: [{ id: "i1", number: "INV-1" }] });
    const part = await settle(invoice, splitInvoiceRetry(), [{ id: "l1", qty: 2, invoicedQty: 1 }]);
    expect((part!.getResponse() as any).missing).toBe("rest");
  });

  it("the number race is a cut-off too: status 409 kept, the fact added", async () => {
    const err = await failed(
      keepOrderOnInvoiceFailure(
        "o1",
        Promise.reject(new ConflictException(INVOICE_NUMBER_CONFLICT)),
      ),
    );
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({ orderId: "o1", missing: "unchecked" });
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

  it("a sent-off invoice that exists is never called missing", async () => {
    const err = await failed(
      keepOrderOnInvoiceFailure(
        "o1",
        Promise.reject(new ServiceUnavailableException({ message: "m", invoiceId: "i1" })),
      ),
    );
    expect(err.getResponse()).toEqual({ message: "m", invoiceId: "i1", orderId: "o1" });
  });

  it("a 503 with its own code keeps it", async () => {
    const err = await failed(
      keepOrderOnInvoiceFailure(
        "o1",
        Promise.reject(new ServiceUnavailableException({ code: "BUSY", message: "m" })),
      ),
    );
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({ code: "BUSY", message: "m", missing: "unchecked" });
  });

  it("a look that fails or hangs claims nothing and changes no status", async () => {
    const hangs = { invoice: { findMany: () => new Promise(() => undefined) } };
    const err = await failed(
      keepOrderOnInvoiceFailure("o1", Promise.reject(splitInvoiceRetry()), {
        db: hangs,
        order: { orderNumber: "ORD-1" },
      }),
    );
    expect(err.getStatus()).toBe(503);
    expect(err.getResponse()).toMatchObject({
      saved: { orderId: "o1", orderNumber: "ORD-1" },
      missing: "unchecked",
    });
  }, 10_000);

  it("logs the failed step with the order id", async () => {
    const log = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    await failed(keepOrderOnInvoiceFailure("order-77", Promise.reject(splitInvoiceRetry())));
    expect(log.mock.calls.join()).toMatch(/invoice step failed after order order-77/);
    log.mockRestore();
  });

  const two = [
    { id: "old", invoiceNumber: "INV-1" },
    { id: "new", invoiceNumber: "INV-2" },
  ];
  const dbWith = (invoices: unknown[], lines: unknown[] = []) => ({
    invoice: { findMany: async () => invoices },
    orderItem: { findMany: async () => lines },
  });
  const read = { id: "o1", orderNumber: "ORD-1", lineItems: [{ id: "l1", invoicedQty: 0 }] };

  it("links the newest of the invoices", async () => {
    await expect(lookForInvoice(dbWith(two), read)).resolves.toMatchObject({ invoiceId: "new" });
  });

  it("a lost press takes no fact when no invoice is found", async () => {
    const lost = new ConflictException({ code: "ORDER_LINE_CHANGED", message: "lost" });
    await billedMeanwhile(dbWith([], [{ id: "l1", qty: 2, invoicedQty: 1 }]), read, lost);
    expect(lost.getResponse()).toEqual({ code: "ORDER_LINE_CHANGED", message: "lost" });
  });

  it("a replay's failed delivery stamp passes as it is", async () => {
    const lost = new Error("connection lost");
    await expect(keptStampFailure(dbWith([]), lost, read, true)).rejects.toBe(lost);
  });

  it("the create still throws the number-race text the cut-off check compares", () => {
    const source = readFileSync(join(__dirname, "../invoices/invoices.service.ts"), "utf8");
    const thrown = [...source.matchAll(/"P2002"\)\s*throw new ConflictException\("([^"]*)"\)/g)];
    expect(thrown.length).toBeGreaterThan(0);
    for (const [, text] of thrown) expect(text).toBe(INVOICE_NUMBER_CONFLICT);
  });
});
