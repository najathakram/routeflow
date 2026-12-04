import { oneToOneLinks, stampOrderItemLinks } from "./invoice-line-relink";

describe("oneToOneLinks (B1659, L-426)", () => {
  it("keeps one-to-one pairs and drops an order line named by two invoice lines", () => {
    const out = oneToOneLinks([
      { invoiceItemId: "i1", orderItemId: "o1" },
      { invoiceItemId: "i2", orderItemId: "o2" },
      { invoiceItemId: "i3", orderItemId: "o2" },
    ]);
    expect(out).toEqual([{ invoiceItemId: "i1", orderItemId: "o1" }]);
  });
  it("drops an invoice line named twice", () => {
    expect(
      oneToOneLinks([
        { invoiceItemId: "i1", orderItemId: "o1" },
        { invoiceItemId: "i1", orderItemId: "o2" },
      ]),
    ).toEqual([]);
  });
});

describe("stampOrderItemLinks (B1659)", () => {
  const txWith = (orderLines: string[]) => {
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    return {
      updateMany,
      tx: {
        invoice: { findUnique: jest.fn().mockResolvedValue({ orderId: "ord" }) },
        orderItem: {
          findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
            where.id.in.filter((id) => orderLines.includes(id)).map((id) => ({ id })),
          ),
        },
        invoiceItem: { updateMany },
      },
    };
  };

  it("fills only a null link on the invoice's own line, and moves no amount", async () => {
    const { tx, updateMany } = txWith(["o1"]);
    await expect(
      stampOrderItemLinks(tx, "inv", [{ invoiceItemId: "i1", orderItemId: "o1" }]),
    ).resolves.toBe(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "i1", invoiceId: "inv", orderItemId: null },
      data: { orderItemId: "o1" },
    });
  });

  it("throws before writing when a link names another order's line", async () => {
    const { tx, updateMany } = txWith([]);
    await expect(
      stampOrderItemLinks(tx, "inv", [{ invoiceItemId: "i1", orderItemId: "elsewhere" }]),
    ).rejects.toThrow("another order");
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("writes nothing for an empty or ambiguous set", async () => {
    const { tx, updateMany } = txWith(["o1"]);
    await expect(
      stampOrderItemLinks(tx, "inv", [
        { invoiceItemId: "i1", orderItemId: "o1" },
        { invoiceItemId: "i2", orderItemId: "o1" },
      ]),
    ).resolves.toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
  });
});
