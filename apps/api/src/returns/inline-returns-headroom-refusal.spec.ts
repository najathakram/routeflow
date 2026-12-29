/**
 * B1660 PR-3c (plan-w1504 ruling, lens, 2026-12-04): the memo quote shows the capture's OWN headroom refusal as a field instead of
 * letting the clerk find it at Save. ONE helper, two uses: `lineHeadroomRefusal` returns the refusal body (or null), and the
 * capture's `assertWithinLineHeadroom` throws that same body as the 409 RETURN_REFUND_OVER_LINE_HEADROOM. These cases prove the
 * two agree, to the byte, for the four ways a line runs out: partial money, money used up, qty over, and the B947 order pool.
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
    creditNote: { findMany: jest.fn().mockResolvedValue([]), findFirst: async () => null },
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
      findFirst: async () => null,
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
      name: "partial money: a 10 x $10 line with $60 credited still has 10 pieces of room, but only 4 can be taken",
      tx: () => singleInvoiceTx({ cn: [{ invoiceItemId: "a", amount: 60, qty: 6 }] }),
      chunks: [chunk("a", 10, 100)],
      expected: { productId: "pa", requested: 100, remaining: 40 },
    },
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
