/**
 * W-2587 G1 (decision 2026-12-22, ruling 11 and row G1): the plain invoice form never takes stock, so an invoice-led
 * business may not bill NEW product lines through its three doors (create, edit, duplicate). Driven through the
 * controller: the doors are what is guarded, not the service (repeating runs, import and from-order never pass here).
 */
import { BadRequestException } from "@nestjs/common";
import { InvoicesController } from "./invoices.controller";

const SENTENCE =
  "Nothing was saved. Open New invoice to bill products, so your stock count goes down.";
const readOf = (id: string) => ({
  where: { id },
  select: { orderId: true, items: { select: { productId: true } } },
});
const user = { sub: "u1", role: "OPERATOR" } as never;
const product = (productId = "p1", extra: object = {}) => ({
  description: "Acme cola",
  productId,
  qty: 5,
  unitPrice: 10,
  ...extra,
});
const fee = { description: "Delivery fee", qty: 1, unitPrice: 4 };

/** `mode`: the stored switch (null = no row, an Error = the read fails). `stored`: the invoice the edit/copy reads. */
function door(
  mode: string | null | Error = "on",
  stored: { orderId: string | null; items: { productId: string | null }[] } | null = null,
) {
  const service = { create: jest.fn(), update: jest.fn(), duplicate: jest.fn() };
  const findSwitch = jest.fn(async () => {
    if (mode instanceof Error) throw mode;
    return mode === null ? null : { mode };
  });
  const findInvoice = jest.fn(async () => stored);
  const prisma = {
    getTenantId: () => "t1",
    forTenant: () => ({
      invoice: { findUnique: findInvoice },
      invoiceItem: { findMany: async () => [] },
    }),
    tenantFeatureConfig: { findUnique: findSwitch },
  };
  const c = new InvoicesController(
    service as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    prisma as never,
  );
  const create = async (items: object[]) =>
    c.create({ customerId: "c1", items } as never, user, undefined);
  const update = async (body: object) => c.update("inv-1", body as never, user);
  const duplicate = async () => c.duplicate("inv-1", {} as never, user);
  return { service, findSwitch, findInvoice, create, update, duplicate };
}

const refused = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(BadRequestException);
  expect((err as BadRequestException).getResponse()).toEqual({
    code: "INVOICE_PRODUCT_LINE_NEEDS_SALE",
    message: SENTENCE,
  });
};

describe("invoice-led: product on the plain form", () => {
  it("create with a product line is refused, the same twice, and nothing is written", async () => {
    const d = door();
    await refused(d.create([product()]));
    await refused(d.create([product()]));
    await refused(d.create([fee, product()]));
    expect(d.service.create).not.toHaveBeenCalled();
    expect(d.findSwitch).toHaveBeenCalledWith({
      where: { tenantId_featureKey: { tenantId: "t1", featureKey: "invoice_edit_moves_stock" } },
      select: { mode: true },
    });
  });

  it("create with fee lines only still saves", async () => {
    const d = door();
    await d.create([fee]);
    expect(d.service.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["adds a product line", [], [product()]],
    ["adds a second line of a stored product", [{ productId: "p1" }], [product(), product()]],
    [
      "swaps a stored line to another product",
      [{ productId: "p1" }],
      [product("p2", { id: "l1" })],
    ],
  ])("an edit that %s is refused", async (_name, items, sent) => {
    const d = door("on", { orderId: null, items });
    await refused(d.update({ items: sent }));
    expect(d.findInvoice).toHaveBeenCalledWith(readOf("inv-1"));
    expect(d.service.update).not.toHaveBeenCalled();
  });

  it.each([
    ["lowers a stored line", { items: [product("p1", { qty: 1 })] }],
    ["removes a stored line", { items: [fee] }],
    ["keeps both and adds a fee", { items: [product(), product("p2"), fee] }],
    ["sends no lines", { notes: "hello" }],
  ])("an edit that %s still saves", async (_name, body) => {
    const d = door("on", { orderId: null, items: [{ productId: "p1" }, { productId: "p2" }] });
    await d.update(body);
    expect(d.service.update).toHaveBeenCalledTimes(1);
    expect(d.findSwitch).not.toHaveBeenCalled(); // no new line: the switch is not read
  });

  it("an edit of an invoice with an order passes", async () => {
    const d = door("on", { orderId: "o1", items: [] });
    await d.update({ items: [product()] });
    expect(d.service.update).toHaveBeenCalledTimes(1);
  });

  it("duplicate with a product line is refused; with fee lines only it still copies", async () => {
    const withProduct = door("on", { orderId: null, items: [{ productId: "p1" }] });
    await refused(withProduct.duplicate());
    expect(withProduct.findInvoice).toHaveBeenCalledWith(readOf("inv-1"));
    expect(withProduct.service.duplicate).not.toHaveBeenCalled();
    const feeOnly = door("on", { orderId: null, items: [{ productId: null }] });
    await feeOnly.duplicate();
    expect(feeOnly.service.duplicate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an order-linked invoice", { orderId: "o1", items: [{ productId: "p1" }] }],
    ["a missing invoice", null],
  ])("duplicate of %s is left to the service's own answer", async (_name, stored) => {
    const d = door("on", stored);
    await d.duplicate();
    expect(d.service.duplicate).toHaveBeenCalledTimes(1);
  });

  it.each(["off", null])("switch off (%s): still saves through all three doors", async (mode) => {
    const d = door(mode, { orderId: null, items: [{ productId: "p1" }] });
    await d.create([product()]);
    await d.update({ items: [product(), product("p2")] });
    await d.duplicate();
    expect(d.service.create).toHaveBeenCalledTimes(1);
    expect(d.service.update).toHaveBeenCalledTimes(1);
    expect(d.service.duplicate).toHaveBeenCalledTimes(1);
  });

  it.each([new Error("db down"), "On"])(
    "an unreadable switch (%s) is an error, never a product line with no stock",
    async (mode) => {
      const d = door(mode, { orderId: null, items: [{ productId: "p1" }] });
      await expect(d.create([product()])).rejects.toMatchObject({
        status: 503,
        response: { code: "INVOICE_SWITCH_UNREADABLE" },
      });
      await expect(d.update({ items: [product(), product("p2")] })).rejects.toThrow();
      await expect(d.duplicate()).rejects.toThrow();
      expect(d.service.create).not.toHaveBeenCalled();
      expect(d.service.update).not.toHaveBeenCalled();
      expect(d.service.duplicate).not.toHaveBeenCalled();
    },
  );
});
