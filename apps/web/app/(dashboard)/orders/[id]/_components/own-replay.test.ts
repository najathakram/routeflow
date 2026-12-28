import { serverHoldsWhatWasSent } from "./own-replay";

const server = (lineItems: any[], shippingFee: number | null = null) => ({
  lineItems,
  shippingFee,
});
const L = (id: string, qty: number, unitPrice = 2, extra: object = {}) => ({
  id,
  qty,
  unitPrice,
  status: "CONFIRMED",
  ...extra,
});
const base = (lines: any[], fee: number | undefined = undefined) => ({ lines, fee });
const A0 = base([L("a", 4)]);

describe("serverHoldsWhatWasSent (row 698: only a PROVEN own replay is success)", () => {
  it("true when the server is exactly baseline + the sent edit", () => {
    expect(
      serverHoldsWhatWasSent(
        [{ id: "a", action: "UPDATE", qty: 7, unitPrice: 2.5 }],
        server([L("a", 7, 2.5)]),
        A0,
      ),
    ).toBe(true);
    expect(
      serverHoldsWhatWasSent([{ id: "a", action: "UPDATE", qty: 7 }], server([L("a", 7)]), A0),
    ).toBe(true);
  });
  it("false when qty, price or a note differs (someone else's value)", () => {
    const sent = [{ id: "a", action: "UPDATE", qty: 7 }];
    expect(serverHoldsWhatWasSent(sent, server([L("a", 12)]), A0)).toBe(false);
    expect(
      serverHoldsWhatWasSent(
        [{ id: "a", action: "UPDATE", qty: 7, unitPrice: 3 }],
        server([L("a", 7, 2)]),
        A0,
      ),
    ).toBe(false);
    expect(
      serverHoldsWhatWasSent(
        [{ id: "a", action: "UPDATE", qty: 7, notes: "x" }],
        server([L("a", 7, 2, { notes: "y" })]),
        A0,
      ),
    ).toBe(false);
  });
  it("false when the same qty came with a field the edit did NOT send (price, note, name, unit label, reason)", () => {
    const sent = [{ id: "a", action: "UPDATE", qty: 7 }];
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7, 2.5)]), A0)).toBe(false);
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7, 2, { notes: "n" })]), A0)).toBe(false);
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7, 2, { name: "Renamed" })]), A0)).toBe(
      false,
    );
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7, 2, { unitLabel: "Case" })]), A0)).toBe(
      false,
    );
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7, 2, { status: "CANCELLED" })]), A0)).toBe(
      false,
    );
    // a price sent but the other user also wrote a note
    expect(
      serverHoldsWhatWasSent(
        [{ id: "a", action: "UPDATE", qty: 7, unitPrice: 3 }],
        server([L("a", 7, 3, { notes: "n" })]),
        A0,
      ),
    ).toBe(false);
  });
  it("false when another user made the same qty a box split, or changed the price type we did not send", () => {
    const sent = [{ id: "a", action: "UPDATE", qty: 7 }];
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7, 2, { boxes: 1, pieces: 1 })]), A0)).toBe(
      false,
    );
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7, 2, { priceType: "CUSTOM" })]), A0)).toBe(
      false,
    );
  });
  it("money is compared in cents: 0.01 apart is a difference", () => {
    expect(
      serverHoldsWhatWasSent(
        [{ id: "a", action: "UPDATE", qty: 7, unitPrice: 2.5 }],
        server([L("a", 7, 2.51)]),
        A0,
      ),
    ).toBe(false);
    expect(
      serverHoldsWhatWasSent(
        [{ id: "a", action: "UPDATE", qty: 7, unitPrice: 2.5 }],
        server([L("a", 7, "2.50" as any)]),
        A0,
      ),
    ).toBe(true);
  });
  it("false when another line moved, or another user added a line", () => {
    const b = base([L("a", 4), L("b", 3)]);
    const sent = [{ id: "a", action: "UPDATE", qty: 7 }];
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7), L("b", 3)]), b)).toBe(true);
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7), L("b", 9)]), b)).toBe(false);
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7)]), b)).toBe(false);
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7), L("b", 3), L("c", 1)]), b)).toBe(false);
  });
  it("CANCEL / DELETE hold when the line is cancelled or gone", () => {
    expect(
      serverHoldsWhatWasSent(
        [{ id: "a", action: "CANCEL" }],
        server([L("a", 4, 2, { status: "CANCELLED" })]),
        A0,
      ),
    ).toBe(true);
    expect(serverHoldsWhatWasSent([{ id: "a", action: "DELETE" }], server([]), A0)).toBe(true);
    expect(serverHoldsWhatWasSent([{ id: "a", action: "CANCEL" }], server([L("a", 4)]), A0)).toBe(
      false,
    );
    expect(serverHoldsWhatWasSent([{ id: "a", action: "DELETE" }], server([L("a", 4)]), A0)).toBe(
      false,
    );
  });
  it("false for anything it cannot check exactly", () => {
    const s = server([L("a", 7)]);
    expect(serverHoldsWhatWasSent([{ productId: "p", qty: 1 }], s, A0)).toBe(false); // new line
    expect(
      serverHoldsWhatWasSent(
        [{ id: "a", action: "UPDATE", qty: 7, unitLabel: "Case", productId: "p" }],
        s,
        A0,
      ),
    ).toBe(false);
    const one = [{ id: "a", action: "UPDATE", qty: 7 }];
    expect(serverHoldsWhatWasSent(one, s, A0, { unverifiable: true })).toBe(false);
    expect(serverHoldsWhatWasSent([], s, A0)).toBe(false);
    expect(serverHoldsWhatWasSent(one, undefined, A0)).toBe(false);
    expect(serverHoldsWhatWasSent(one, s, undefined)).toBe(false); // no opening baseline
  });
  it("shipping fee: a sent fee must match to the cent, an unsent one must be the opened one", () => {
    const sent = [{ id: "a", action: "UPDATE", qty: 7 }];
    const b = base([L("a", 4)], 5);
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7)], 9), b, { fee: 9 })).toBe(true);
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7)], 9.01), b, { fee: 9 })).toBe(false);
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7)], 5), b)).toBe(true);
    expect(serverHoldsWhatWasSent(sent, server([L("a", 7)], 6), b)).toBe(false);
  });
});

describe("W-2854: a lost answer after a reason-only save", () => {
  const A = base([L("a", 4, 2, { overrideReason: "old" })]);
  const sent = [{ id: "a", action: "UPDATE", overrideReason: "new" }];

  it("the person's own saved reason is recognised; another text is not", () => {
    expect(serverHoldsWhatWasSent(sent, server([L("a", 4, 2, { overrideReason: "new" })]), A)).toBe(
      true,
    );
    expect(serverHoldsWhatWasSent(sent, server([L("a", 4, 2, { overrideReason: "x" })]), A)).toBe(
      false,
    );
  });

  it("another user's count beside it is still a difference", () => {
    expect(serverHoldsWhatWasSent(sent, server([L("a", 9, 2, { overrideReason: "new" })]), A)).toBe(
      false,
    );
  });

  it("a reason sent with a new price is compared too", () => {
    const priced = [{ id: "a", action: "UPDATE", qty: 4, unitPrice: 3, overrideReason: "new" }];
    expect(
      serverHoldsWhatWasSent(priced, server([L("a", 4, 3, { overrideReason: "other" })]), A),
    ).toBe(false);
  });
});

describe("W-3175: a lost answer after a change of a delivered line", () => {
  const D = (id: string, qty: number, unitPrice = 2, extra: object = {}) =>
    L(id, qty, unitPrice, { status: "DELIVERED", deliveredQty: qty, ...extra });
  const opened = base([D("a", 10), D("b", 3)]);
  const holds = (sent: object, ...lines: object[]) =>
    serverHoldsWhatWasSent([{ id: "a", ...sent }], server(lines), opened);

  it("a corrected quantity is ours; another count, price or line beside it is not", () => {
    const sent = { action: "UPDATE", qty: 7, correctDelivered: true };
    expect(holds(sent, D("a", 7), D("b", 3))).toBe(true);
    expect(holds(sent, D("a", 6), D("b", 3))).toBe(false);
    expect(holds(sent, D("a", 7, 3), D("b", 3))).toBe(false);
    expect(holds(sent, D("a", 7), D("b", 9))).toBe(false);
  });

  it.each([
    ["a price alone", { unitPrice: 3 }, { unitPrice: 3 }, { unitPrice: 4 }],
    ["a note alone", { notes: "mine" }, { notes: "mine" }, { notes: "theirs" }],
  ])(
    "%s, sent without a quantity, is ours; another value or count is not",
    (_name, patch, mine, theirs) => {
      const sent = { action: "UPDATE", ...patch };
      expect(holds(sent, D("a", 10, 2, mine), D("b", 3))).toBe(true);
      expect(holds(sent, D("a", 10, 2, theirs), D("b", 3))).toBe(false);
      expect(holds(sent, D("a", 9, 2, mine), D("b", 3))).toBe(false);
      expect(holds(sent, D("a", 10, 2, mine), D("b", 9))).toBe(false);
    },
  );

  it.each(["DELETE", "CANCEL"])(
    "a take-off (%s) keeps the line as CANCELLED and is ours; a live line or another change is not",
    (action) => {
      const sent = { action, deliveredTo: 0 };
      const off = D("a", 0, 2, { status: "CANCELLED" });
      expect(holds(sent, off, D("b", 3))).toBe(true);
      expect(holds(sent, D("a", 10), D("b", 3))).toBe(false);
      expect(holds(sent, off, D("b", 9))).toBe(false);
    },
  );

  // opened [quantity, delivered], what A sent, what A's own save leaves, what a colleague's other answer leaves
  it.each([
    ["10 to 7, they kept the goods", [10, 10], { qty: 7 }, [7, 7], [7, 10]],
    ["7 with 10 handed over to 5, they said it never left", [7, 10], { qty: 5 }, [5, 8], [5, 5]],
    ["7 with 10 handed over to 9, they said it never left", [7, 10], { qty: 9 }, [9, 10], [9, 9]],
    ["a raise to 12, they left the delivered count", [10, 10], { qty: 12 }, [12, 12], [12, 10]],
    ["a price, they said it never left", [7, 10], { unitPrice: 3 }, [7, 10], [7, 7]],
    ["a note, they said it never left", [7, 10], { notes: "n" }, [7, 10], [7, 7]],
  ])(
    "the delivered count must be the one A's own save leaves: %s",
    (_name, was, patch, own, other) => {
      const line = ([qty, deliveredQty]: number[], extra: object = {}) =>
        D("a", qty!, 2, { ...extra, deliveredQty });
      const { qty, ...rest } = patch as { qty?: number };
      const sent = [
        { id: "a", action: "UPDATE", ...patch, ...(qty != null ? { correctDelivered: true } : {}) },
      ];
      const holdsAt = (left: number[]) =>
        serverHoldsWhatWasSent(sent, server([line(left, rest)]), base([line(was)]));
      expect(holdsAt(own)).toBe(true);
      expect(holdsAt(other)).toBe(false);
    },
  );

  // T-20: opened [quantity, delivered], the line, what A sent, the counts A's own save can leave, one it can't, the order's
  // status at opening and (for that last count) now
  const OFFICE = { correctionBasis: "OFFICE" };
  type Sent = { qty?: number; unitPrice?: number; notes?: string; overrideReason?: string };
  const T20: Array<[string, number[], object, Sent, number[], number, string?, string?]> = [
    ["12/10, a price", [12, 10], {}, { unitPrice: 3 }, [12], 11],
    ["12/10, a note", [12, 10], {}, { notes: "n" }, [12], 11],
    [
      "12/10, a reason by staff",
      [12, 10],
      { lineEditMode: "LOCKED" },
      { overrideReason: "r" },
      [12, 10],
      11,
    ],
    ["an old line 10/0, a reason", [10, 0], {}, { overrideReason: "r" }, [0, 10], 5],
    ["office 12/10, a price", [12, 10], OFFICE, { unitPrice: 3 }, [10], 12],
    ["office 12/10, to 11", [12, 10], OFFICE, { qty: 11 }, [10], 11],
    ["office 12/10, to 13", [12, 10], OFFICE, { qty: 13 }, [10], 13],
    ["office 10/10, to 12", [10, 10], OFFICE, { qty: 12 }, [10, 12], 11],
    ["office 10/10, to 7, they kept the goods", [10, 10], OFFICE, { qty: 7 }, [7], 10],
    [
      "12/10 opened Confirmed, a price, then marked Delivered",
      [12, 10],
      {},
      { unitPrice: 3 },
      [10],
      12,
      "CONFIRMED",
      "DELIVERED",
    ],
    [
      "12/10 opened Delivered, a price, then set back",
      [12, 10],
      {},
      { unitPrice: 3 },
      [12],
      12,
      "DELIVERED",
      "CONFIRMED",
    ],
  ];
  it.each(T20)(
    "T-20 %s",
    (_name, was, line, sent, own, other, opened = "DELIVERED", now = opened) => {
      const { qty, ...rest } = sent;
      const holdsAt = (count: number, status: string) =>
        serverHoldsWhatWasSent(
          [{ id: "a", action: "UPDATE", ...sent, ...(qty ? { correctDelivered: true } : {}) }],
          {
            ...server([D("a", qty ?? was[0]!, 2, { ...line, ...rest, deliveredQty: count })]),
            status,
          },
          { ...base([D("a", was[0]!, 2, { ...line, deliveredQty: was[1] })]), status: opened },
        );
      expect(own.map((count) => holdsAt(count, opened))).toEqual(own.map(() => true));
      expect(holdsAt(other, now)).toBe(false);
    },
  );

  it("still a conflict: a plain DELETE of a line found CANCELLED, a delivered figure on an UPDATE, an entry naming nothing", () => {
    const off = D("a", 0, 2, { status: "CANCELLED" });
    expect(holds({ action: "DELETE" }, off, D("b", 3))).toBe(false);
    expect(
      holds(
        { action: "UPDATE", notes: "n", deliveredTo: 8 },
        D("a", 10, 2, { notes: "n" }),
        D("b", 3),
      ),
    ).toBe(false);
    expect(holds({ action: "UPDATE" }, D("a", 10), D("b", 3))).toBe(false);
  });
});
