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

describe("W-3175: a lost answer after a corrected delivery", () => {
  const off = server([L("a", 4, 2, { status: "CANCELLED" })]);

  it("recognises the person's own cut, take-off, price alone and note alone", () => {
    const cut = [{ id: "a", action: "UPDATE", qty: 3, correctDelivered: true }];
    expect(serverHoldsWhatWasSent(cut, server([L("a", 3)]), A0)).toBe(true);
    const gone = [{ id: "a", action: "DELETE", deliveredTo: 0 }];
    expect(serverHoldsWhatWasSent(gone, off, A0)).toBe(true);
    const price = [{ id: "a", action: "UPDATE", unitPrice: 3 }];
    expect(serverHoldsWhatWasSent(price, server([L("a", 4, 3)]), A0)).toBe(true);
    const note = [{ id: "a", action: "UPDATE", notes: "x" }];
    expect(serverHoldsWhatWasSent(note, server([L("a", 4, 2, { notes: "x" })]), A0)).toBe(true);
  });

  it("anything else on the line is still a difference", () => {
    const price = [{ id: "a", action: "UPDATE", unitPrice: 3 }];
    expect(serverHoldsWhatWasSent(price, server([L("a", 9, 3)]), A0)).toBe(false);
    expect(serverHoldsWhatWasSent([{ id: "a", action: "DELETE" }], off, A0)).toBe(false);
    const answer = [{ id: "a", action: "UPDATE", deliveredTo: 4 }];
    expect(serverHoldsWhatWasSent(answer, server([L("a", 4)]), A0)).toBe(false);
    expect(serverHoldsWhatWasSent([{ id: "a", action: "UPDATE" }], server([L("a", 4)]), A0)).toBe(
      false,
    );
  });
});

describe("W-3965: the same price typed again, and the answer of that save was lost", () => {
  const two = base([L("a", 1, 12.6), L("b", 3)]);
  const typed = { id: "a", action: "UPDATE", priceTyped: true };
  const held = (sent: object[], a: object, b: object = {}) =>
    serverHoldsWhatWasSent(
      sent,
      server([
        { ...L("a", 1, 12.6), ...a },
        { ...L("b", 3), ...b },
      ]),
      two,
    );

  it.each([
    ["alone", [typed], {}, {}],
    ["with a count", [{ ...typed, qty: 2 }], { qty: 2 }, {}],
    ["with a note", [{ ...typed, notes: "x" }], { notes: "x" }, {}],
    ["with a reason", [{ ...typed, overrideReason: "x" }], { overrideReason: "x" }, {}],
    ["and a count on b", [typed, { id: "b", action: "UPDATE", qty: 4 }], {}, { qty: 4 }],
  ])("%s: it is this person's own save", (_name, sent, a, b) => {
    expect(held(sent, a, b)).toBe(true);
    // a colleague's price on the same line stays a conflict
    expect(held(sent, { ...a, unitPrice: 12.5 }, b)).toBe(false);
  });
});

describe("W-3985: a new price on a loose line counted in pieces, and the answer of that save was lost", () => {
  const opened = base([L("a", 24, 3.5, { unitsPerBox: 1 })]);
  const sent = [{ id: "a", action: "UPDATE", qty: 24, unitPrice: 3.4 }];
  const held = (unitsPerBox: number | null) =>
    serverHoldsWhatWasSent(sent, server([L("a", 24, 3.4, { unitsPerBox })]), opened);

  it("the line no longer names its own 1: it is this person's own save", () => {
    expect(held(null)).toBe(true);
  });

  it("a size a colleague's invoice save copied onto the line is still a difference", () => {
    expect(held(4)).toBe(false);
  });
});
