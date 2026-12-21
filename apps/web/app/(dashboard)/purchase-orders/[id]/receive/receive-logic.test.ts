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

  it("holds Confirm when arriving is more than is still outstanding", () => {
    const l = line({ qtyReceived: 4 });
    expect(outstandingOf(l)).toBe(6);
    expect(lineStatus(l, { arriving: 7, damaged: 0 }).hold).toMatch(/more than/);
  });

  it("values damaged pieces through the pricing helper (a case line prorates its stored total)", () => {
    const l = line({ qtyOrdered: 12, totalCost: 60, unitCost: 5.0001, packSize: 12 });
    expect(lineStatus(l, { arriving: 12, damaged: 2 }).damagedValue).toBe(10);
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
    expect(confirmBlock([l], [{ arriving: 12, damaged: 0 }])).toMatch(/more than/);
    expect(confirmBlock([l], [{ arriving: 2, damaged: 3 }])).toMatch(/damaged/);
  });

  it("the body carries expiryDate only when typed (W-2481)", () => {
    const body = buildReceiveBody(
      [line({ id: "a" }), line({ id: "b" })],
      [
        { arriving: 2, damaged: 0, expiryDate: "2027-01-15" },
        { arriving: 3, damaged: 0, expiryDate: "" },
      ],
      {},
    );
    expect(body.items).toEqual([
      { id: "a", receivedQty: 2, expiryDate: "2027-01-15" },
      { id: "b", receivedQty: 3 },
    ]);
  });
});
