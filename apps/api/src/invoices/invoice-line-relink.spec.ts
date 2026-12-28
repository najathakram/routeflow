import { relinkExactPairs, relinkFromNonLiveLines, stampBacksyncLink } from "./invoice-line-relink";

type OL = {
  id: string;
  productId?: string | null;
  name?: string | null;
  status?: string;
  qty?: number;
  subtotal?: number;
  unitsPerBox?: number;
};
type II = {
  id: string;
  productId?: string | null;
  description?: string;
  orderItemId?: string | null;
  qty?: number;
  subtotal?: number;
  unitsPerBox?: number;
  systemKind?: string | null;
};

/** A tenant client over one order with one invoice: the reads relinkExactPairs makes, and the one write. */
function world(orderLines: OL[], items: II[]) {
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const lines = orderLines.map((l) => ({
    productId: "p1",
    name: null,
    status: "PENDING",
    qty: 10,
    subtotal: 280,
    unitsPerBox: 0,
    ...l,
  }));
  const invItems = items.map((i) => ({
    productId: "p1",
    description: "Thing",
    orderItemId: null,
    qty: 10,
    subtotal: 280,
    unitsPerBox: 0,
    systemKind: null,
    ...i,
  }));
  const tx = {
    orderItem: {
      findMany: jest.fn(async (a: { where: { id?: { in: string[] } } }) =>
        a.where.id ? lines.filter((l) => a.where.id!.in.includes(l.id)) : lines,
      ),
    },
    invoice: {
      findMany: jest.fn().mockResolvedValue([{ id: "inv", items: invItems }]),
      findUnique: jest.fn().mockResolvedValue({ orderId: "ord" }),
    },
    invoiceItem: { updateMany, findMany: jest.fn().mockResolvedValue(invItems) },
  };
  const written = () =>
    updateMany.mock.calls.map((c) => [c[0].where.id, c[0].data.orderItemId] as const);
  return { tx, written };
}

describe("relinkExactPairs (B1659 B-6 to B-9)", () => {
  it("B-6: a pair that disagrees in amount is not linked (a link would let the restate rewrite 360.00 to 280.00)", async () => {
    const w = world([{ id: "o1" }], [{ id: "i1", qty: 12, subtotal: 360 }]);
    await expect(relinkExactPairs(w.tx, "ord")).resolves.toBe(0);
    expect(w.written()).toEqual([]);
  });

  it("B-7: two invoice lines for one order line: neither is linked", async () => {
    const w = world(
      [{ id: "o1", qty: 12, subtotal: 300 }],
      [
        { id: "i1", qty: 10, subtotal: 300 },
        { id: "i2", qty: 2, subtotal: 0 },
      ],
    );
    await expect(relinkExactPairs(w.tx, "ord")).resolves.toBe(0);
    expect(w.written()).toEqual([]);
  });

  it.each([
    [
      "one cancelled + one live line that agree: the live one",
      [{ id: "o0", status: "CANCELLED" }, { id: "o1" }],
      {},
      [["i1", "o1"]],
    ],
    ["only a cancelled line", [{ id: "o0", status: "CANCELLED" }], {}, []],
    ["two live lines", [{ id: "o1" }, { id: "o2" }], {}, []],
    ["a different pack", [{ id: "o1", unitsPerBox: 24 }], { unitsPerBox: 12 }, []],
  ] as Array<[string, OL[], Partial<II>, string[][]]>)(
    "B-8: only one live candidate, same pack: %s",
    async (_name, orderLines, item, expected) => {
      const w = world(orderLines, [{ id: "i1", ...item }]);
      await relinkExactPairs(w.tx, "ord");
      expect(w.written()).toEqual(expected);
    },
  );

  it("B-9: a custom line links by name only when one name matches and the amounts agree; a fee line is never touched", async () => {
    const custom = { id: "i1", productId: null, description: "Custom tray", subtotal: 50 };
    const named = (id: string, subtotal = 50): OL => ({
      id,
      productId: null,
      name: "Custom tray",
      subtotal,
    });
    const one = world([named("o1")], [custom]);
    await relinkExactPairs(one.tx, "ord");
    expect(one.written()).toEqual([["i1", "o1"]]);
    const two = world([named("o1"), named("o2")], [custom]);
    await relinkExactPairs(two.tx, "ord");
    expect(two.written()).toEqual([]);
    const diff = world([named("o1", 40)], [custom]);
    await relinkExactPairs(diff.tx, "ord");
    expect(diff.written()).toEqual([]);
    const fee = world(
      [named("o1")],
      [{ id: "i9", productId: null, description: "Delivery surcharge" }],
    );
    await relinkExactPairs(fee.tx, "ord");
    expect(fee.written()).toEqual([]);
  });
});

describe("relinkExactPairs after a full list with one product on two lines (W-2667)", () => {
  const half = { qty: 5, subtotal: 140 };
  it.each<[string, OL[], II[], string[]]>([
    [
      "the line with its own figures",
      [{ id: "o1", ...half }, { id: "o2" }],
      [{ id: "i1" }],
      ["o2"],
    ],
    [
      "none when no line has them",
      [
        { id: "o1", ...half },
        { id: "o2", ...half },
      ],
      [{ id: "i1" }],
      [],
    ],
    ["none when both lines have them", [{ id: "o1" }, { id: "o2" }], [{ id: "i1" }], []],
    [
      "none when two rows want the same line",
      [{ id: "o1", ...half }, { id: "o2" }],
      [{ id: "i1" }, { id: "i2" }],
      [],
    ],
  ])("takes %s", async (_n, orderLines, items, links) => {
    const w = world(orderLines, items);
    await relinkExactPairs(w.tx, "ord");
    expect(w.written()).toEqual([]);
    await relinkExactPairs(
      w.tx,
      "ord",
      items.map((i) => i.id),
    );
    expect(w.written().map(([, to]) => to)).toEqual(links);
  });
});

describe("relinkFromNonLiveLines (C1's cancelled-line replacement, B1659)", () => {
  it("replaces a link to a CANCELLED line of the order with its live line, only while the old link still stands", async () => {
    const w = world(
      [{ id: "o0", status: "CANCELLED" }, { id: "o1" }],
      [{ id: "i1", orderItemId: "o0" }],
    );
    await expect(
      relinkFromNonLiveLines(w.tx, "inv", "ord", [{ invoiceItemId: "i1", orderItemId: "o1" }]),
    ).resolves.toBe(1);
    expect(w.tx.invoiceItem.updateMany).toHaveBeenCalledWith({
      where: { id: "i1", invoiceId: "inv", orderItemId: "o0" },
      data: { orderItemId: "o1" },
    });
  });

  it.each([
    ["the old link is a live line", [{ id: "o0" }, { id: "o1" }], "o0"],
    [
      "the new line is cancelled",
      [
        { id: "o0", status: "CANCELLED" },
        { id: "o1", status: "CANCELLED" },
      ],
      "o0",
    ],
    ["the new line is not of this order", [{ id: "o0", status: "CANCELLED" }], "o0"],
    ["the line had no link", [{ id: "o1" }], null],
  ] as Array<[string, OL[], string | null]>)(
    "throws before writing when %s",
    async (_n, lines, was) => {
      const w = world(lines, [{ id: "i1", orderItemId: was }]);
      await expect(
        relinkFromNonLiveLines(w.tx, "inv", "ord", [{ invoiceItemId: "i1", orderItemId: "o1" }]),
      ).rejects.toThrow(/not a cancelled-to-live pair/);
      expect(w.tx.invoiceItem.updateMany).not.toHaveBeenCalled();
    },
  );
});

describe("stampBacksyncLink (B1659 B-2, B-3, B-4)", () => {
  const stampTx = () => world([{ id: "o1" }], [{ id: "i1" }]).tx;
  it("stamps the one contributing, unlinked invoice line with the order line it was written to", async () => {
    const tx = stampTx();
    await expect(
      stampBacksyncLink(tx, { itemIds: ["i1"], sample: { invoiceId: "inv" } }, "o1"),
    ).resolves.toBe(1);
    expect(tx.invoiceItem.updateMany).toHaveBeenCalledWith({
      where: { id: "i1", invoiceId: "inv", orderItemId: null },
      data: { orderItemId: "o1" },
    });
  });

  it("B-4: two invoice lines on one order line are not stamped (L-426)", async () => {
    const tx = stampTx();
    await expect(
      stampBacksyncLink(tx, { itemIds: ["i1", "i2"], sample: { invoiceId: "inv" } }, "o1"),
    ).resolves.toBe(0);
    expect(tx.invoiceItem.updateMany).not.toHaveBeenCalled();
  });

  it("a line that already has a link is left alone", async () => {
    const tx = stampTx();
    await expect(
      stampBacksyncLink(
        tx,
        { itemIds: ["i1"], sample: { invoiceId: "inv", orderItemId: "o9" } },
        "o1",
      ),
    ).resolves.toBe(0);
    expect(tx.invoiceItem.updateMany).not.toHaveBeenCalled();
  });
});
