import {
  buildReceiveBody,
  canConfirm,
  confirmBlock,
  lineStatus,
  outstandingOf,
  type ReceiveLine,
} from "./receive-logic";

const line = (over: Partial<ReceiveLine> = {}): ReceiveLine => ({
  id: "i1",
  qtyOrdered: 10,
  qtyReceived: 0,
  unitCost: 2,
  totalCost: 20,
  packSize: null,
  unitsPerBox: 0,
  ...over,
});

describe("receive-logic", () => {
  it("accepted = arriving - damaged and damaged above arriving holds Confirm", () => {
    const l = line();
    const ok = lineStatus(l, { arriving: 10, damaged: 2 });
    expect(ok.accepted).toBe(8);
    expect(ok.hold).toBeNull();
    expect(canConfirm([l], [{ arriving: 10, damaged: 2 }])).toBe(true);

    // 11 damaged of 10 arriving: Confirm is held, and accepted never shows a negative.
    const bad = lineStatus(l, { arriving: 10, damaged: 11 });
    expect(bad.hold).toMatch(/damaged/i);
    expect(bad.accepted).toBe(0);
    expect(canConfirm([l], [{ arriving: 10, damaged: 11 }])).toBe(false);
  });

  it("W-3632: more than ordered is said, counted over all receipts, and does not hold Confirm", () => {
    const l = line({ qtyReceived: 4 });
    expect(outstandingOf(l)).toBe(6);
    expect(lineStatus(l, { arriving: 6, damaged: 0 }).more).toBeNull();
    const over = lineStatus(l, { arriving: 8, damaged: 0 });
    expect([over.more, over.hold]).toEqual(["2 more than ordered", null]);
    expect(canConfirm([l], [{ arriving: 8, damaged: 0 }])).toBe(true);
    // damaged above arriving still holds, and then nothing else is said
    const bad = lineStatus(l, { arriving: 8, damaged: 9 });
    expect([bad.more, bad.hold]).toEqual([null, expect.stringMatching(/damaged/)]);
    // a fully received order with nothing entered says nothing
    expect(lineStatus(line({ qtyReceived: 12 }), { arriving: 0, damaged: 0 }).more).toBeNull();
  });

  it("W-3632: only a line above its order says what the page showed as received", () => {
    const lines = [line({ id: "a", qtyReceived: "4.000" }), line({ id: "b" })];
    const both = [7, 10].map((arriving) => ({ arriving, damaged: 0 }));
    expect(buildReceiveBody(lines, both, {}).items).toEqual([
      { id: "a", receivedQty: 7, receivedBefore: 4 },
      { id: "b", receivedQty: 10 },
    ]);
  });

  it("W-3632: a line the server takes no more on, and a total too large to store, still hold Confirm", () => {
    const l = line({ unitsPerBox: 24, unitUnknown: true });
    const held = lineStatus(l, { arriving: 120, damaged: 0 });
    expect([held.hold, held.more]).toEqual(["5 boxes is more than the 10 pcs ordered.", null]);
    expect(lineStatus(l, { arriving: 10, damaged: 0 }).hold).toBeNull();
    // already above its order and nothing entered: it must not hold the other lines
    expect(lineStatus({ ...l, qtyReceived: 12 }, { arriving: 0, damaged: 0 }).hold).toBeNull();
    // any other line of a boxed product takes more
    expect(lineStatus({ ...l, unitUnknown: false }, { arriving: 240, damaged: 0 }).hold).toBeNull();
    expect(lineStatus(line(), { arriving: 10_000_000, damaged: 0 }).hold).toMatch(/more than/);
  });

  it("values damaged pieces through the pricing helper (a case line prorates its stored total)", () => {
    const l = line({ qtyOrdered: 12, totalCost: 60, unitCost: 5.0001, packSize: 12 });
    expect(lineStatus(l, { arriving: 12, damaged: 2 }).damagedValue).toBe(10);
  });

  it.each([
    ["10 boxes of 24 set to 50.00", 240, 2.0833, 500],
    ["1,000 boxes of 12 set to 11.00", 12000, 0.9167, 11000],
  ])("W-3632: %s without a pack, all damaged: the line's own total", (_n, qty, unitCost, total) => {
    const l = line({ qtyOrdered: qty, totalCost: total, unitCost, unitsPerBox: 24 });
    expect(lineStatus(l, { arriving: qty, damaged: qty }).damagedValue).toBe(total);
  });

  it("builds the body: damaged only when set, blank notes and reference left out", () => {
    const body = buildReceiveBody(
      [line({ id: "a" }), line({ id: "b" })],
      [
        { arriving: 5, damaged: 1 },
        { arriving: 3, damaged: 0 },
      ],
      { notes: "  ", vendorReference: " DN-1 " },
    );
    expect(body).toEqual({
      items: [
        { id: "a", receivedQty: 5, damagedQty: 1 },
        { id: "b", receivedQty: 3 },
      ],
      vendorReference: "DN-1",
    });
  });

  it("holds Confirm when every line is at 0", () => {
    expect(canConfirm([line()], [{ arriving: 0, damaged: 0 }])).toBe(false);
    expect(
      canConfirm(
        [line({ id: "a" }), line({ id: "b" })],
        [
          { arriving: 0, damaged: 0 },
          { arriving: 2, damaged: 0 },
        ],
      ),
    ).toBe(true);
  });

  it("confirmBlock names the first reason, or null when Confirm is open", () => {
    const l = line();
    expect(confirmBlock([l], [{ arriving: 10, damaged: 0 }])).toBeNull();
    expect(confirmBlock([l], [{ arriving: 0, damaged: 0 }])).toMatch(/at least one/);
    expect(confirmBlock([l], [{ arriving: 12, damaged: 0 }])).toBeNull(); // W-3632
    expect(confirmBlock([l], [{ arriving: 2, damaged: 3 }])).toMatch(/damaged/);
  });
});
