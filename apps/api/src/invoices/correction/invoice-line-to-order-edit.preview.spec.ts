/**
 * IF-1S.4 PR 4a: the read-only answer of an invoice-led sale edit. The order engine is a stand-in that rolls back the way
 * the real one does (it throws `SaleEditDryRun`); the real engine seam is in invoice-first-stock.db.spec.ts.
 */
jest.mock("../../orders/orders.service", () => ({ OrdersService: class {} }));
jest.mock("../invoices.service", () => ({ InvoicesService: class {} }));
jest.mock("../../billing/feature-config.service", () => ({ FeatureConfigService: class {} }));
jest.mock("../invoice-led", () => ({ isSaleEdit: jest.fn() }));
jest.mock("../issued-edit-permission", () => ({ mayEditIssuedInvoice: jest.fn() }));
jest.mock("../resync-plan", () => ({ loadResyncInputs: jest.fn() }));
jest.mock("../../orders/merge-idempotency", () => ({ shouldSkipInPlaceResync: jest.fn() }));

import { ConflictException } from "@nestjs/common";
import { isSaleEdit } from "../invoice-led";
import { mayEditIssuedInvoice } from "../issued-edit-permission";
import { loadResyncInputs } from "../resync-plan";
import { shouldSkipInPlaceResync } from "../../orders/merge-idempotency";
import * as fs from "fs";
import * as path from "path";
import { SHIPPED_LINE_ANSWERS } from "../dto/update-invoice.dto";
import { previewSaleEdit, shippedCutsOf, toOrderEdit } from "./invoice-line-to-order-edit";
import { SaleEditDryRun } from "./sale-revision";

const TOKEN = new Date("2026-12-01T10:00:00.000Z");
const stored = [
  {
    id: "r1",
    orderItemId: "l1",
    productId: "pA",
    qty: 10,
    unitPrice: 5,
    description: "Acme crate",
  },
  { id: "r2", orderItemId: "l2", productId: "pB", qty: 4, unitPrice: 3, description: "Acme tray" },
];
const lines = [
  { id: "l1", productId: "pA", qty: 10, deliveredQty: 10 },
  { id: "l2", productId: "pB", qty: 4, deliveredQty: 0 },
];
const item = (
  id: string,
  qty: number,
  productId: string,
  unitPrice: number,
  description: string,
) => ({
  id,
  productId,
  qty,
  unitPrice,
  description,
});
const keepB = item("r2", 4, "pB", 3, "Acme tray");

describe("shippedCutsOf", () => {
  it("names a shipped line the edit cuts, with before and after", () => {
    expect(shippedCutsOf(stored, lines, [item("r1", 8, "pA", 5, "Acme crate"), keepB])).toEqual([
      { orderItemId: "l1", description: "Acme crate", delivered: 10, qtyBefore: 10, qtyAfter: 8 },
    ]);
  });
  it("a shipped line left out of the payload is cut to 0; a product change is a removal", () => {
    expect(shippedCutsOf(stored, lines, [keepB])[0]).toMatchObject({
      orderItemId: "l1",
      qtyAfter: 0,
    });
    expect(
      shippedCutsOf(stored, lines, [item("r1", 10, "pZ", 5, "Acme crate"), keepB])[0],
    ).toMatchObject({ orderItemId: "l1", qtyAfter: 0 });
  });
  it("a raise, a price change, or a cut of a line that never shipped is no cut", () => {
    expect(
      shippedCutsOf(stored, lines, [
        item("r1", 12, "pA", 6, "Acme crate"),
        item("r2", 1, "pB", 3, "Acme tray"),
      ]),
    ).toEqual([]);
  });
});

describe("one rule for a cut that needs an answer (preview == save)", () => {
  // ordered 10, delivered 5: a cut to 8 stays above what left, so the save corrects the delivered figure and asks nothing
  const partial = [{ id: "l1", productId: "pA", qty: 10, deliveredQty: 5 }];
  const row = [stored[0]];
  it("10 ordered, 5 delivered, invoice cut to 8: no shipped cut, and the save needs no answer", () => {
    const items = [item("r1", 8, "pA", 5, "Acme crate")];
    expect(shippedCutsOf(row, partial, items)).toEqual([]);
    const [entry] = toOrderEdit(row, partial, items, new Map());
    expect(entry).toMatchObject({ id: "l1", correctDelivered: true });
    expect(entry.billOnly).toBeUndefined();
  });
  it("cut to 5 (not above what left): a shipped cut, and the save marks nothing without an answer", () => {
    const items = [item("r1", 5, "pA", 5, "Acme crate")];
    expect(shippedCutsOf(row, partial, items)).toHaveLength(1);
    const [entry] = toOrderEdit(row, partial, items, new Map());
    expect(entry.billOnly).toBeUndefined();
    expect(entry.correctDelivered).toBeUndefined();
  });
});

describe("W-2606: a delivered charge has nothing to come back", () => {
  const row = [
    { id: "r9", orderItemId: "l9", productId: null, qty: 2, unitPrice: 15, description: "Pallet" },
  ];
  const fee = [{ id: "l9", productId: null, qty: 2, deliveredQty: 2 }];
  const cut = [{ id: "r9", qty: 1, unitPrice: 15, description: "Pallet" }];
  it("taking it off sets its delivered figure to 0, with no answer", () => {
    expect(toOrderEdit(row, fee, [], new Map())).toEqual([
      { id: "l9", action: "CANCEL", deliveredTo: 0 },
    ]);
    expect(shippedCutsOf(row, fee, [])).toEqual([]);
  });
  it("cutting it takes the delivered figure down with it and is not a shipped cut", () => {
    const [entry] = toOrderEdit(row, fee, cut, new Map());
    expect(entry).toMatchObject({ id: "l9", qty: 1, correctDelivered: true });
    expect(entry.billOnly).toBeUndefined();
    expect(shippedCutsOf(row, fee, cut)).toEqual([]);
  });
  it("a new price alone bills only", () => {
    const [entry] = toOrderEdit(row, fee, [{ ...cut[0], qty: 2, unitPrice: 9 }], new Map());
    expect(entry).toMatchObject({ id: "l9", unitPrice: 9, billOnly: true });
    expect(entry.correctDelivered).toBeUndefined();
  });
  it("an undelivered charge is taken off with no mark", () => {
    expect(toOrderEdit(row, [{ ...fee[0], deliveredQty: 0 }], [], new Map())).toEqual([
      { id: "l9", action: "CANCEL" },
    ]);
  });
});

describe("SHIPPED_LINE_ANSWER_VALUES parity (the API never value-imports @routeflow/types)", () => {
  it("equals the DTO's answers", () => {
    const shared = fs.readFileSync(
      path.resolve(__dirname, "../../../../../packages/types/api/invoices.ts"),
      "utf8",
    );
    const m = new RegExp("SHIPPED_LINE_ANSWER_VALUES = " + "\\[([^\\]]*)\\]" + " as const").exec(
      shared,
    );
    expect(m).not.toBeNull();
    expect([...SHIPPED_LINE_ANSWERS]).toEqual(
      m![1].split(",").map((v) => v.trim().replace(/"/g, "")),
    );
  });
});

describe("previewSaleEdit", () => {
  const figures = (stock: Array<{ productId: string; pieces: number }>) =>
    new SaleEditDryRun({ status: "SENT", subtotal: 52, tax: 0, total: 52, balance: 52, stock });
  function setup(updateOrderItems: jest.Mock, opts: { on?: boolean } = {}) {
    (isSaleEdit as jest.Mock).mockResolvedValue(opts.on !== false);
    (mayEditIssuedInvoice as jest.Mock).mockResolvedValue(true);
    (loadResyncInputs as jest.Mock).mockResolvedValue({ order: { lineItems: [] } });
    (shouldSkipInPlaceResync as jest.Mock).mockReturnValue(false);
    const db = {
      invoice: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: "inv1",
            invoiceNumber: "INV-1",
            invoiceGroupId: null,
            status: "SENT",
            deliveryBatchId: null,
            updatedAt: TOKEN,
          },
        ]),
      },
      order: { findUniqueOrThrow: jest.fn().mockResolvedValue({ status: "PARTIALLY_DELIVERED" }) },
      orderItem: { findMany: jest.fn().mockResolvedValue(lines) },
      invoiceItem: { findMany: jest.fn().mockResolvedValue(stored) },
    };
    const deps: any = {
      prisma: { forTenant: () => db, getTenantId: () => "t1" },
      featureConfig: {},
      orders: { updateOrderItems },
      invoices: {},
    };
    const inv = {
      id: "inv1",
      orderId: "o1",
      status: "SENT",
      updatedAt: TOKEN,
      order: { orderNumber: "ORD-1" },
    };
    return { deps, inv, db };
  }
  const cut = { items: [item("r1", 8, "pA", 5, "Acme crate"), keepB] } as any;

  // W-2583: after someone else's save the screen's line ids can be gone: that is stale, not a bad request.
  const OLD = "2026-11-30T10:00:00.000Z";
  const gone = { items: [item("r1-old", 8, "pA", 5, "Acme crate"), keepB] } as any;

  it("W-2583: a missing line id on an old token is 409 INVOICE_STALE, the engine never run", async () => {
    const update = jest.fn();
    const { deps, inv } = setup(update);
    await expect(
      previewSaleEdit(deps, inv, { ...gone, expectedUpdatedAt: OLD }, {} as any),
    ).rejects.toMatchObject({ status: 409, response: { code: "INVOICE_STALE" } });
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ["the current token", TOKEN.toISOString()],
    ["no token", undefined],
  ])("W-2583: a missing line id with %s stays the 400", async (_name, expectedUpdatedAt) => {
    const { deps, inv } = setup(jest.fn());
    await expect(
      previewSaleEdit(deps, inv, { ...gone, expectedUpdatedAt }, {} as any),
    ).rejects.toMatchObject({
      status: 400,
      message: "A line on this save is not on the invoice. Reload the invoice.",
    });
  });

  it("W-2583: an old token whose line ids all exist is answered as before", async () => {
    const { deps, inv } = setup(jest.fn().mockRejectedValue(figures([])));
    const out = await previewSaleEdit(deps, inv, { ...cut, expectedUpdatedAt: OLD }, {} as any);
    expect(out?.byAnswer.KEPT.figures).toMatchObject({ total: 52 });
  });

  it("runs the order edit once per answer as a dry run and returns the engine's figures for both", async () => {
    const update = jest.fn().mockImplementation(async (_o, dto) => {
      const kept = dto.items[0].billOnly === true;
      throw figures(kept ? [] : [{ productId: "pA", pieces: 2 }]);
    });
    const { deps, inv } = setup(update);
    const out = await previewSaleEdit(deps, inv, cut, { role: "TENANT_ADMIN" } as any);
    expect(update).toHaveBeenCalledTimes(2);
    for (const call of update.mock.calls) expect(call[3].sale.dryRun).toBe(true);
    expect(call0Token(update)).toBe(TOKEN.toISOString());
    expect(out?.byAnswer.KEPT.figures).toMatchObject({ total: 52, status: "SENT", stock: [] });
    expect(out?.byAnswer.CAME_BACK.figures?.stock).toEqual([{ productId: "pA", pieces: 2 }]);
    expect(out?.byAnswer.KEPT.wouldRefuse).toBeNull();
    expect(out?.shippedCuts).toHaveLength(1);
  });

  it("runs once when no shipped line is cut", async () => {
    const update = jest.fn().mockRejectedValue(figures([]));
    const { deps, inv } = setup(update);
    const out = await previewSaleEdit(
      deps,
      inv,
      { items: [stored[0], item("r2", 2, "pB", 3, "Acme tray")] } as any,
      {} as any,
    );
    expect(update).toHaveBeenCalledTimes(1);
    expect(out?.shippedCuts).toEqual([]);
  });

  it("names the code the save would answer instead of throwing", async () => {
    const update = jest
      .fn()
      .mockRejectedValue(new ConflictException({ code: "ORDER_EDIT_WOULD_OVERPAY", message: "x" }));
    const { deps, inv } = setup(update);
    const out = await previewSaleEdit(deps, inv, cut, {} as any);
    for (const a of ["KEPT", "CAME_BACK"] as const) {
      expect(out?.byAnswer[a].figures).toBeNull();
      expect(out?.byAnswer[a].wouldRefuse).toBe("ORDER_EDIT_WOULD_OVERPAY");
    }
  });

  const refusing = (answer: "KEPT" | "CAME_BACK") =>
    jest.fn().mockImplementation(async (_o, dto) => {
      const kept = dto.items[0].billOnly === true;
      if ((answer === "KEPT") === kept)
        throw new ConflictException({ code: "ORDER_EDIT_WOULD_OVERPAY", message: "x" });
      throw figures([]);
    });

  it("mixed: KEPT passes and CAME_BACK is refused, each answer on its own", async () => {
    const { deps, inv } = setup(refusing("CAME_BACK"));
    const out = await previewSaleEdit(deps, inv, cut, {} as any);
    expect(out?.byAnswer.KEPT).toMatchObject({ wouldRefuse: null, figures: { total: 52 } });
    expect(out?.byAnswer.CAME_BACK).toMatchObject({
      wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY",
      figures: null,
    });
  });

  it("mixed: CAME_BACK passes and KEPT is refused, each answer on its own", async () => {
    const { deps, inv } = setup(refusing("KEPT"));
    const out = await previewSaleEdit(deps, inv, cut, {} as any);
    expect(out?.byAnswer.KEPT).toMatchObject({
      wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY",
      figures: null,
    });
    expect(out?.byAnswer.CAME_BACK).toMatchObject({ wouldRefuse: null, figures: { total: 52 } });
  });

  it("W-2581: the lines' own answers are one run, read as the save reads them", async () => {
    const update = jest.fn().mockRejectedValue(figures([{ productId: "pA", pieces: 2 }]));
    const { deps, inv } = setup(update);
    const dto = { ...cut, shippedLines: [{ orderItemId: "l1", answer: "CAME_BACK" }] };
    const out = await previewSaleEdit(deps, inv, dto, {} as any);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][1].items[0]).toMatchObject({ id: "l1", correctDelivered: true });
    expect(out?.byAnswer.KEPT).toBe(out?.byAnswer.CAME_BACK);
  });

  it("W-2581: a refusal carries what holds it and its reason, and neither when the save gives none", async () => {
    const body = { code: "ORDER_EDIT_WOULD_OVERPAY", heldBy: "WALK_IN", reason: "PAID" };
    const { deps, inv } = setup(jest.fn().mockRejectedValue(new ConflictException(body)));
    const out = await previewSaleEdit(deps, inv, cut, {} as any);
    expect(out?.byAnswer.KEPT).toEqual({
      figures: null,
      wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY",
      heldBy: "WALK_IN",
      reason: "PAID",
      retryable: false,
    });
    const bare = setup(jest.fn().mockRejectedValue(new ConflictException({ code: "X" })));
    const plain = await previewSaleEdit(bare.deps, bare.inv, cut, {} as any);
    expect(plain?.byAnswer.KEPT).toEqual({ figures: null, wouldRefuse: "X", retryable: false });
  });

  it("W-2582: a below-credit refusal carries the line's name and its memo, no other code does", async () => {
    const floor = { by: "lowered", productName: "Gum", creditNoteId: null };
    const run = (code: string) => {
      const body = { code, ...floor };
      const { deps, inv } = setup(jest.fn().mockRejectedValue(new ConflictException(body)));
      return previewSaleEdit(deps, inv, cut, {} as any);
    };
    expect((await run("ORDER_EDIT_BELOW_CREDIT"))?.byAnswer.KEPT.floor).toEqual(floor);
    expect((await run("ORDER_EDIT_WOULD_OVERPAY"))?.byAnswer.KEPT.floor).toBeUndefined();
  });
  it("a lock or busy error is retryable, never a refusal", async () => {
    for (const code of ["LOCK_UNAVAILABLE", "INVOICE_BUSY", "INVOICE_STALE"]) {
      const update = jest.fn().mockRejectedValue(new ConflictException({ code, message: "x" }));
      const { deps, inv } = setup(update);
      const out = await previewSaleEdit(deps, inv, cut, {} as any);
      expect(out?.byAnswer.KEPT).toMatchObject({
        wouldRefuse: null,
        retryable: true,
        figures: null,
      });
    }
  });

  it("an edit the engine did not roll back is a bug, never a quiet success", async () => {
    const update = jest.fn().mockResolvedValue({ id: "o1" });
    const { deps, inv } = setup(update);
    await expect(previewSaleEdit(deps, inv, cut, {} as any)).rejects.toThrow(/not rolled back/);
  });

  it("an error with no code is not swallowed", async () => {
    const update = jest.fn().mockRejectedValue(new Error("connection reset"));
    const { deps, inv } = setup(update);
    await expect(previewSaleEdit(deps, inv, cut, {} as any)).rejects.toThrow("connection reset");
  });

  it("switch off: null; nothing changed, with or without the lines (W-2580): the invoice's own figures; no engine call", async () => {
    const update = jest.fn();
    const off = setup(update, { on: false });
    expect(await previewSaleEdit(off.deps, off.inv, cut, {} as any)).toBeNull();
    const on = setup(update);
    const payments = [{ amount: "20", status: "PAID" }];
    const inv = { ...on.inv, subtotal: "60", taxAmount: "2.5", total: "62.5" };
    Object.assign(on.db.invoice, { findUnique: jest.fn().mockResolvedValue({ ...inv, payments }) });
    const own = {
      figures: { status: "SENT", subtotal: 60, tax: 2.5, total: 62.5, balance: 42.5, stock: [] }, // W-2591: 20.00 is paid
      wouldRefuse: null,
      retryable: false,
    };
    const asIs = { shippedCuts: [], byAnswer: { KEPT: own, CAME_BACK: own } };
    for (const dto of [{}, { items: stored.map((r) => ({ ...r })) }])
      // eslint-disable-next-line no-await-in-loop
      expect(await previewSaleEdit(on.deps, inv, dto as any, {} as any)).toEqual(asIs);
    expect(update).not.toHaveBeenCalled();
  });

  it("a non-admin gets the save's own NOT_ADMIN refusal, with no engine call", async () => {
    const update = jest.fn();
    const { deps, inv } = setup(update);
    (mayEditIssuedInvoice as jest.Mock).mockResolvedValue(false);
    await expect(previewSaleEdit(deps, inv, cut, {} as any)).rejects.toMatchObject({ status: 409 });
    expect(update).not.toHaveBeenCalled();
  });

  it("reads only through the tenant-scoped client", async () => {
    const update = jest.fn().mockRejectedValue(figures([]));
    const { deps, inv, db } = setup(update);
    const spy = jest.spyOn(deps.prisma, "forTenant");
    await previewSaleEdit(deps, inv, cut, {} as any);
    expect(spy).toHaveBeenCalled();
    expect(db.orderItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { orderId: "o1" } }),
    );
  });
});

function call0Token(update: jest.Mock): string {
  return update.mock.calls[0][3].sale.expectedUpdatedAt;
}
