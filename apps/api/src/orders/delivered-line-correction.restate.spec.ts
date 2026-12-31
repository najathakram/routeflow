/**
 * SA-1536 (ab), §8.4 item 3: `restateInvoices` restates the live invoices IN the edit transaction when the correction
 * map is not empty, and fails closed (a typed 409) when the rebuild throws or cannot restate a live invoice.
 */
import { ForbiddenException } from "@nestjs/common";
import { EDIT_TX_BUDGET_MS, deliveredLineEdit } from "./delivered-line-correction";
import { LONG_BUDGET_MS } from "../common/tx-retry";
import { deliveredLineModes } from "./delivered-line-facts";
import { projectedHeldForCut } from "./delivered-line-projection";

// W-1726: the decider's answers and the projection are driven by hand in the "projected pass" block below.
jest.mock("./delivered-line-facts", () => ({
  ...jest.requireActual("./delivered-line-facts"),
  deliveredLineModes: jest.fn(),
}));
jest.mock("./delivered-line-projection", () => ({
  ...jest.requireActual("./delivered-line-projection"),
  projectedHeldForCut: jest.fn(),
}));
jest.mock("../regulated/filing-lock", () => ({ assertOrderEditNotLocked: jest.fn() }));
jest.mock("../invoices/correction/sale-revision", () => ({
  ...jest.requireActual("../invoices/correction/sale-revision"),
  saleRevisionOf: jest.fn(() => ({})),
  saleRowsByProduct: jest.fn().mockResolvedValue(new Map()),
  stockLinesOf: jest.fn(() => []),
}));
jest.mock("../invoices/correction/sibling-group", () => ({
  ...jest.requireActual("../invoices/correction/sibling-group"),
  assertEachSiblingKeepsALine: jest.fn(),
}));
// W-3086: which invoices were behind the order before the edit is not asked here.
jest.mock("../invoices/resync-plan", () => ({
  ...jest.requireActual("../invoices/resync-plan"),
  loadResyncInputs: jest.fn().mockResolvedValue(null),
}));
jest.mock("../returns/return-customer-lock", () => ({ lockReturnCustomersOf: jest.fn() }));

const TX = { marker: "tx" };

function build(opts: {
  live: Array<{ invoiceNumber: string }>;
  resync?: jest.Mock;
  noService?: boolean;
}) {
  const resync = opts.resync ?? jest.fn().mockResolvedValue([{ id: "inv-1" }]);
  const tx = {
    ...TX,
    invoice: { findMany: jest.fn().mockResolvedValue(opts.live) },
  };
  const dl = deliveredLineEdit({
    deps: (opts.noService
      ? {}
      : { invoicesService: { resyncOrderInvoicesForEdit: resync } }) as any,
    order: { id: "order-1", status: "CONFIRMED", lineItems: [] } as any,
    dto: {},
    user: { role: "TENANT_ADMIN", sub: "user-1" },
    isDiffPayload: false,
    prisma: { forTenant: () => ({}), getTenantId: () => "tenant-1" },
  });
  return { dl, tx, resync };
}
const MAP = new Map([["line-1", 0]]);

describe("SA-1536 (ab) / SA-1544 (aq) (ar) restateInvoices", () => {
  it("restates in the given tx with an after-commit queue and the actor, and says so (restatedInTx)", async () => {
    const { dl, tx, resync } = build({ live: [{ invoiceNumber: "INV-1" }] });
    expect(dl.restatedInTx()).toBe(false);
    await dl.restateInvoices(tx, MAP);
    expect(dl.restatedInTx()).toBe(true); // wrong value: false (the tail would resync and follow prices again)
    expect(resync).toHaveBeenCalledTimes(1);
    const [orderId, , passedTx, after, actor] = resync.mock.calls[0];
    expect(orderId).toBe("order-1");
    expect(passedTx).toBe(tx);
    expect(after).toBeDefined();
    expect(actor).toBe("user-1");
  });

  it("an empty or absent map does nothing and the post-commit path stays as it was", async () => {
    const { dl, tx, resync } = build({ live: [{ invoiceNumber: "INV-1" }] });
    await dl.restateInvoices(tx, undefined);
    expect(dl.restatedInTx()).toBe(false);
    await dl.restateInvoices(tx, new Map());
    expect(dl.restatedInTx()).toBe(false);
    expect(resync).not.toHaveBeenCalled();
  });

  it("an order with no live invoice passes: nothing bills the pieces, nothing is restated", async () => {
    const { dl, tx, resync } = build({ live: [] });
    await expect(dl.restateInvoices(tx, MAP)).resolves.toBeUndefined();
    expect(dl.restatedInTx()).toBe(false);
    expect(resync).not.toHaveBeenCalled();
  });

  it("a retried attempt starts clean: the flag is per attempt", async () => {
    const { dl, tx } = build({ live: [{ invoiceNumber: "INV-1" }] });
    await dl.restateInvoices(tx, MAP);
    expect(dl.restatedInTx()).toBe(true);
    await dl.restateInvoices(tx, undefined); // the next attempt finds nothing to restate
    expect(dl.restatedInTx()).toBe(false);
  });

  it("a null answer while a live invoice exists (an unclean partition) is the typed 409 ORDER_INVOICES_NEED_REVIEW naming the invoice", async () => {
    const resync = jest.fn().mockResolvedValue(null);
    const { dl, tx } = build({ live: [{ invoiceNumber: "INV-8" }], resync });
    await expect(dl.restateInvoices(tx, MAP)).rejects.toMatchObject({
      status: 409,
      response: { code: "ORDER_INVOICES_NEED_REVIEW", message: expect.stringContaining("INV-8") },
    });
    expect(dl.restatedInTx()).toBe(false);
  });

  // SA-1544 (aq): no catch-all. The retry loop (retryStockTx) only sees an error that reaches it untouched.
  it.each([
    ["40P01 deadlock", { code: "40P01", message: "deadlock detected" }],
    ["40001 serialization", { code: "40001", message: "could not serialize access" }],
    [
      "P2034 write conflict",
      { code: "P2034", message: "Transaction failed due to a write conflict" },
    ],
    ["P2028 expired budget", { code: "P2028", message: "Transaction already closed" }],
    ["an untyped error", new Error("boom")],
  ])(
    "%s from the rebuild propagates as the SAME error, never a 409 needs-review",
    async (_n, thrown) => {
      const err = Object.assign(new Error((thrown as Error).message), thrown);
      const resync = jest.fn().mockRejectedValue(err);
      const { dl, tx } = build({ live: [{ invoiceNumber: "INV-7" }], resync });
      await expect(dl.restateInvoices(tx, MAP)).rejects.toBe(err); // wrong value: a ConflictException ORDER_INVOICES_NEED_REVIEW
      expect(dl.restatedInTx()).toBe(false);
    },
  );

  it("an HttpException from the rebuild passes through untouched", async () => {
    const forbidden = new ForbiddenException("no");
    const resync = jest.fn().mockRejectedValue(forbidden);
    const { dl, tx } = build({ live: [{ invoiceNumber: "INV-9" }], resync });
    await expect(dl.restateInvoices(tx, MAP)).rejects.toBe(forbidden);
  });
});

describe("SA-1544 (as) txOptions: EDIT_TX_BUDGET_MS by lock class", () => {
  const input = (role: string, status: string, delivered: number, tenant: string | null = "t") =>
    deliveredLineEdit({
      deps: {} as any,
      order: {
        id: "o",
        status,
        lineItems: [{ id: "l", status: "PENDING", deliveredQty: delivered }],
      } as any,
      dto: {},
      user: { role, sub: "u" },
      isDiffPayload: false,
      prisma: { forTenant: () => ({}), getTenantId: () => tenant },
    });
  it("the correction lock class gets 20 s; every other edit 15 s; both under the retry loop's long budget", () => {
    expect(input("TENANT_ADMIN", "CONFIRMED", 4).txOptions()).toEqual({ timeout: 20_000 });
    expect(input("TENANT_ADMIN", "PARTIALLY_DELIVERED", 4).txOptions()).toEqual({
      timeout: 20_000,
    });
    expect(input("TENANT_ADMIN", "CONFIRMED", 0).txOptions()).toEqual({ timeout: 15_000 }); // holds none
    expect(input("OPERATOR", "CONFIRMED", 4).txOptions()).toEqual({ timeout: 15_000 }); // not an admin
    expect(input("TENANT_ADMIN", "DELIVERED", 4).txOptions()).toEqual({ timeout: 15_000 }); // reopen first
    expect(input("TENANT_ADMIN", "CONFIRMED", 4, null).txOptions()).toEqual({ timeout: 15_000 }); // no tenant context
    expect(EDIT_TX_BUDGET_MS.correction).toBeLessThan(LONG_BUDGET_MS);
    expect(EDIT_TX_BUDGET_MS.other).toBeLessThan(EDIT_TX_BUDGET_MS.correction);
  });
});

describe("W-1726 projected pass: restateInvoices re-checks the written rows and refuses a rise", () => {
  const HELD = [
    { id: "l1", productId: "p1", qty: 40, invoicedQty: 20, deliveredQty: 40, unitPrice: 5 },
  ];
  const PROJECTED = [{ ...HELD[0], qty: 20 }];

  /** Drives the real `assertPre` / `lockFirst` / `assertLocked`, with the decider and the projection answered by hand. */
  async function attempt(o: {
    projected: unknown;
    written: Array<{ qty: number; invoicedQty: number }>;
    before: Array<Record<string, unknown>>;
    after?: Array<Record<string, unknown>>;
    rebuilt?: unknown;
    sale?: { invoiceId: string; expectedUpdatedAt: string; reason: null; dryRun: boolean };
  }) {
    (projectedHeldForCut as jest.Mock).mockResolvedValue(o.projected);
    (deliveredLineModes as jest.Mock).mockResolvedValue(
      new Map([["l1", { mode: "CORRECT", basis: "OFFICE" }]]),
    );
    const resync = jest
      .fn()
      .mockResolvedValue(o.rebuilt === undefined ? [{ id: "inv-1" }] : o.rebuilt);
    const findMany = jest.fn();
    if (o.sale) findMany.mockResolvedValueOnce(o.before.map((b) => ({ items: [], ...b }))); // what the sale's invoices billed, for the credit limit
    findMany.mockResolvedValueOnce(o.before);
    if (o.after) findMany.mockResolvedValueOnce(o.after);
    const tx = {
      order: { findUnique: jest.fn().mockResolvedValue({ status: "PARTIALLY_DELIVERED" }) },
      orderItem: { findMany: jest.fn().mockResolvedValue(o.written) },
      invoice: {
        findMany: findMany,
        findUnique: jest
          .fn()
          .mockResolvedValue({ status: "PAID", subtotal: 200, taxAmount: 0, total: 200 }),
      },
      ...(o.sale
        ? {
            orderItem: {
              findMany: jest.fn().mockResolvedValue(o.written),
              count: jest.fn().mockResolvedValue(1),
            },
            invoiceItem: { findMany: jest.fn().mockResolvedValue([]) }, // W-3802: nothing differs
          }
        : {}),
    };
    const dl = deliveredLineEdit({
      deps: { invoicesService: { resyncOrderInvoicesForEdit: resync } } as any,
      order: { id: "order-1", status: "PARTIALLY_DELIVERED", lineItems: HELD } as any,
      dto: { items: [{ id: "l1", qty: 20, correctDelivered: true }] },
      user: { role: "TENANT_ADMIN", sub: "user-1" },
      isDiffPayload: true,
      prisma: { forTenant: () => ({}), getTenantId: () => "tenant-1" },
      sale: o.sale,
    });
    await dl.assertPre();
    await dl.lockFirst(tx, null, "cust-1");
    await dl.assertLocked(tx, HELD as any);
    return { dl, tx, resync };
  }
  const MAP = new Map([["l1", 20]]);
  const issued = (total: number) => ({
    id: "inv-1",
    invoiceNumber: "INV-1",
    status: "PAID",
    total,
  });

  it("written rows that read partly invoiced are refused before the rebuild is called", async () => {
    const { dl, tx, resync } = await attempt({
      projected: PROJECTED,
      written: [{ qty: 25, invoicedQty: 20 }], // the write left a partly invoiced line
      before: [issued(100)],
    });
    await expect(dl.restateInvoices(tx, MAP)).rejects.toMatchObject({
      status: 409,
      response: {
        code: "LINE_ALREADY_DELIVERED",
        message: expect.stringContaining("another invoice"),
      },
    }); // wrong value on master: resolves and calls the rebuild
    expect(resync).not.toHaveBeenCalled();
  });

  it("written rows that no longer read partly invoiced pass the re-check", async () => {
    const { dl, tx, resync } = await attempt({
      projected: PROJECTED,
      written: [{ qty: 20, invoicedQty: 20 }],
      before: [issued(100)],
      after: [{ id: "inv-1", total: 100 }],
    });
    await expect(dl.restateInvoices(tx, MAP)).resolves.toBeUndefined();
    expect(resync).toHaveBeenCalledTimes(1);
    expect(dl.restatedInTx()).toBe(true);
  });

  it("an issued invoice whose total is higher after the rebuild is 409 ORDER_INVOICES_NEED_REVIEW", async () => {
    const { dl, tx } = await attempt({
      projected: PROJECTED,
      written: [{ qty: 20, invoicedQty: 20 }],
      before: [issued(100)],
      after: [{ id: "inv-1", total: 100.01 }],
    });
    await expect(dl.restateInvoices(tx, MAP)).rejects.toMatchObject({
      status: 409,
      response: { code: "ORDER_INVOICES_NEED_REVIEW" },
    }); // wrong value on master: resolves
    expect(dl.restatedInTx()).toBe(false);
  });

  it("the rise check fires in a dry run too: it sits before the dry-run stop, so the preview refuses what the real edit would", async () => {
    const sale = { invoiceId: "inv-1", expectedUpdatedAt: "x", reason: null, dryRun: true };
    const rises = await attempt({
      projected: PROJECTED,
      written: [{ qty: 20, invoicedQty: 20 }],
      before: [issued(100)],
      after: [{ id: "inv-1", total: 100.01 }],
      sale,
    });
    await expect(rises.dl.restateInvoices(rises.tx, MAP)).rejects.toMatchObject({
      status: 409,
      response: { code: "ORDER_INVOICES_NEED_REVIEW" }, // wrong value if the check sat after the stop: SaleEditDryRun
    });
    const holds = await attempt({
      projected: PROJECTED,
      written: [{ qty: 20, invoicedQty: 20 }],
      before: [issued(100)],
      after: [{ id: "inv-1", total: 100 }],
      sale,
    });
    await expect(holds.dl.restateInvoices(holds.tx, MAP)).rejects.toThrow("sale edit dry run"); // control: no rise, the dry run reaches its stop
  });

  it("a DRAFT that rises passes, and a lower total passes", async () => {
    const draft = { id: "inv-2", invoiceNumber: "INV-2", status: "DRAFT", total: 50 };
    const { dl, tx } = await attempt({
      projected: PROJECTED,
      written: [{ qty: 20, invoicedQty: 20 }],
      before: [issued(100), draft],
      after: [{ id: "inv-1", total: 99.99 }], // only the issued invoice is re-read; a DRAFT is never compared
    });
    await expect(dl.restateInvoices(tx, MAP)).resolves.toBeUndefined();
  });

  it("an edit the projection did not decide (null) keeps today's path: no re-check, no comparison", async () => {
    const { dl, tx, resync } = await attempt({
      projected: null,
      written: [{ qty: 25, invoicedQty: 20 }],
      before: [issued(100)],
    });
    await expect(dl.restateInvoices(tx, MAP)).resolves.toBeUndefined();
    expect(resync).toHaveBeenCalledTimes(1);
    expect(tx.orderItem.findMany).not.toHaveBeenCalled();
    expect(tx.invoice.findMany).toHaveBeenCalledTimes(1);
  });
});
