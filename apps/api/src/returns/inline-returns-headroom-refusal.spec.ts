/**
 * B1660 PR-3c (plan-w1504 ruling, lens, 2026-12-04): the memo quote shows the capture's OWN headroom refusal as a field instead of
 * letting the clerk find it at Save. ONE helper, two uses: `lineHeadroomRefusal` returns the refusal body (or null), and the
 * capture's `assertWithinLineHeadroom` throws that same body as the 409 RETURN_REFUND_OVER_LINE_HEADROOM. These cases prove the
 * two agree, to the byte, for the ways a line runs out: money used up, qty over, and the B947 order pool. Money that is only
 * partly used up refuses nothing since W-3008: both cut the credit to what is left.
 */
import { ConflictException } from "@nestjs/common";
import { InlineReturnsService } from "./inline-returns.service";

const svc: any = Object.assign(Object.create(InlineReturnsService.prototype), {
  prisma: { getTenantId: () => "t1" },
});

type Line = {
  id: string;
  productId: string;
  subtotal: number;
  qty: number;
  boxes?: null;
  unitsPerBox?: null;
};
const line = (over: Partial<Line> = {}): Line => ({
  id: "a",
  productId: "pa",
  subtotal: 100,
  qty: 10,
  boxes: null,
  unitsPerBox: null,
  ...over,
});
const chunk = (id: string | null, pieces: number, subtotal: number) => ({
  sourceInvoiceItemId: id,
  pieces,
  subtotal,
});

/** One invoice (no order pool: a lone creditable invoice), with the credits the case needs. */
function singleInvoiceTx(over: { cn?: any[]; inline?: any[]; items?: Line[] } = {}) {
  const items = over.items ?? [line()];
  return {
    $executeRaw: jest.fn().mockResolvedValue(1),
    invoiceItem: {
      findMany: jest.fn(async (args: any) =>
        args.where.id ? items.map((i) => ({ id: i.id, invoiceId: "inv-1" })) : items,
      ),
    },
    invoice: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(1) },
    creditNoteItem: { findMany: jest.fn().mockResolvedValue(over.cn ?? []) },
    creditNote: { findMany: jest.fn().mockResolvedValue([]) },
    return: { findMany: jest.fn().mockResolvedValue([]) },
    returnItem: { findMany: jest.fn().mockResolvedValue(over.inline ?? []) },
  };
}

/** B947: ord-1 has two creditable invoices; an itemless refund lump of product pa sits on the LATEST one (inv-y). */
function poolTx() {
  const row = (id: string, productId: string) => ({
    id,
    productId,
    subtotal: 100,
    qty: 1,
    boxes: null,
    unitsPerBox: null,
    pieces: null,
    product: { unitsPerBox: null },
  });
  const invoices = [
    { id: "inv-x", items: [row("x-a", "pa")] },
    { id: "inv-y", items: [row("y-c", "pc")] },
  ];
  return {
    $executeRaw: jest.fn().mockResolvedValue(1),
    invoiceItem: {
      findMany: jest.fn(async (args: any) =>
        args.where?.id
          ? [{ id: "x-a", invoiceId: "inv-x" }]
          : (invoices.find((i) => i.id === args.where.invoiceId)?.items ?? []),
      ),
    },
    invoice: {
      count: jest.fn(async () => invoices.length),
      findMany: jest.fn(async (args: any) =>
        args.where?.id
          ? invoices
              .filter((i) => args.where.id.in.includes(i.id))
              .map((i) => ({ id: i.id, orderId: "ord-1" }))
          : invoices,
      ),
    },
    creditNoteItem: { findMany: jest.fn().mockResolvedValue([]) },
    returnItem: { findMany: jest.fn().mockResolvedValue([]) },
    creditNote: {
      findMany: jest.fn(async (args: any) =>
        args.where.invoiceId !== undefined ? [] : [{ id: "cn-lump" }],
      ),
    },
    return: { findMany: jest.fn().mockResolvedValue([{ items: [{ productId: "pa", qty: 1 }] }]) },
  };
}

/** The quote's read and the capture's throw, on the same rows. */
async function bothWays(tx: any, chunks: any[]) {
  const refusal = await svc.lineHeadroomRefusal(tx, chunks, { readOnly: true });
  const err: any = await svc.assertWithinLineHeadroom(tx, chunks).catch((e: unknown) => e);
  return { refusal, err };
}

describe("B1660 PR-3c: the quote's headroomRefusal and the capture's 409 are one helper", () => {
  const cases: Array<{
    name: string;
    tx: () => any;
    chunks: any[];
    expected: Record<string, unknown>;
  }> = [
    {
      name: "money used up: all $100 credited while qty room is left (a $10-per-piece line credited by amount)",
      tx: () => singleInvoiceTx({ cn: [{ invoiceItemId: "a", amount: 100, qty: 5 }] }),
      chunks: [chunk("a", 1, 10)],
      expected: { productId: "pa", requested: 10, remaining: 0 },
    },
    {
      name: "qty over: an earlier inline return took 10 of 10 pieces, then 1 more piece with money to spare",
      tx: () => singleInvoiceTx({ inline: [{ sourceInvoiceItemId: "a", qty: 10, subtotal: 90 }] }),
      chunks: [chunk("a", 1, 10)],
      expected: { productId: "pa", requestedQty: 1, remainingQty: 0 },
    },
    {
      name: "the B947 order pool: a refund lump of the product on the latest invoice, a take on the older invoice's line",
      tx: () => poolTx(),
      chunks: [chunk("x-a", 1, 100)],
      expected: { productId: "pa" },
    },
  ];

  it.each(cases)("$name", async ({ tx, chunks, expected }) => {
    const { refusal, err } = await bothWays(tx(), chunks);
    expect(refusal).toMatchObject({ code: "RETURN_REFUND_OVER_LINE_HEADROOM", ...expected });
    expect(err).toBeInstanceOf(ConflictException);
    // one helper, two uses: the 409's body IS the quote's field, same keys, same numbers, same text
    expect(err.getResponse()).toEqual(refusal);
  });

  it("partial money (W-3008): $60 of a 10 x $10 line credited by a memo, all 10 back: both cut the credit to $40", async () => {
    const cn = [{ invoiceItemId: "a", creditNoteId: "cn-1", amount: 60, qty: 6 }];
    for (const readOnly of [true, false]) {
      const chunks = [{ ...chunk("a", 10, 100), unitPrice: 10, taxAmount: 0, categoryTax: 0 }];
      const tx = singleInvoiceTx({ cn });
      await expect(svc.lineHeadroomRefusal(tx, chunks, { readOnly })).resolves.toBeNull();
      expect(chunks).toEqual([expect.objectContaining({ pieces: 10, subtotal: 40, unitPrice: 4 })]);
    }
  });

  it("the same $60 on 6 pieces a RETURN brought back: 10 more pieces stay refused", async () => {
    const tx = singleInvoiceTx({
      cn: [{ invoiceItemId: "a", creditNoteId: "cn-1", amount: 60, qty: 6 }],
    });
    tx.return.findMany.mockResolvedValue([{ creditNoteId: "cn-1", items: [] }]);
    const refusal = await svc.lineHeadroomRefusal(tx, [chunk("a", 10, 100)], { readOnly: true });
    expect(refusal).toMatchObject({ requestedQty: 10, remainingQty: 4 });
  });

  it("a hair over in units with money left: the plain refusal, the credit is never raised to what is left", async () => {
    const inline = [{ sourceInvoiceItemId: "a", qty: 6, subtotal: 10 }];
    const chunks = [{ ...chunk("a", 4.0014, 10), unitPrice: 2.5, taxAmount: 0, categoryTax: 0 }];
    const { refusal, err } = await bothWays(singleInvoiceTx({ inline }), chunks);
    expect(refusal).toMatchObject({ requested: 10, remaining: 90 });
    expect(err.getResponse()).toEqual(refusal);
    expect(chunks[0].subtotal).toBe(10);
  });

  it("what is left moves at every read: it stops after 3 cuts, with the plain refusal", async () => {
    const tx = singleInvoiceTx();
    let amount = 50;
    tx.creditNoteItem.findMany.mockImplementation(async () => [
      { invoiceItemId: "a", creditNoteId: "cn-1", amount: ++amount, qty: 0 },
    ]);
    const chunks = [{ ...chunk("a", 10, 100), unitPrice: 10, taxAmount: 0, categoryTax: 0 }];
    const rounds = jest.spyOn(svc, "lineHeadroomRefusal");
    const refusal = await svc.lineHeadroomRefusal(tx, chunks, { readOnly: true });
    expect(refusal).toMatchObject({ code: "RETURN_REFUND_OVER_LINE_HEADROOM" });
    expect(rounds).toHaveBeenCalledTimes(4);
    rounds.mockRestore();
  });

  it("a take that fits is null in the quote and passes the capture", async () => {
    const tx = singleInvoiceTx({ cn: [{ invoiceItemId: "a", amount: 60, qty: 6 }] });
    const chunks = [chunk("a", 4, 40)];
    await expect(svc.lineHeadroomRefusal(tx, chunks, { readOnly: true })).resolves.toBeNull();
    await expect(svc.assertWithinLineHeadroom(tx, chunks)).resolves.toBeUndefined();
  });

  it("the read-only read writes nothing (no Invoice row update), the capture's check still locks", async () => {
    const quoteTx = singleInvoiceTx();
    await svc.lineHeadroomRefusal(quoteTx, [chunk("a", 1, 10)], { readOnly: true });
    expect(quoteTx.$executeRaw).not.toHaveBeenCalled();
    const captureTx = singleInvoiceTx();
    await svc.assertWithinLineHeadroom(captureTx, [chunk("a", 1, 10)]);
    expect(captureTx.$executeRaw).toHaveBeenCalledTimes(1);
  });
});
