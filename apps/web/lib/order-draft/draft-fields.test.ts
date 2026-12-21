import { draftFieldsOf } from "./draft-fields";

describe("draftFieldsOf", () => {
  it("defaults every absent field and keeps the fulfil path it is given", () => {
    expect(draftFieldsOf({} as never, "SHIP")).toEqual({
      customer: null,
      lineItems: [],
      orderDiscount: "",
      shippingFee: "",
      requestedDeliveryDate: "",
      orderDate: "",
      notes: "",
      urgent: false,
      floorAcked: [],
      commissionRatePct: null,
      fulfillPath: "SHIP",
    });
  });

  it("passes stored values through and treats a non-array lineItems as empty", () => {
    const p = {
      customer: { id: "c1" },
      lineItems: [{ tempId: "t1" }],
      orderDiscount: "5",
      notes: "n",
      urgent: true,
      floorAcked: ["t1"],
      commissionRatePct: 3,
    } as never;
    const out = draftFieldsOf(p, "PICKUP");
    expect(out.lineItems).toEqual([{ tempId: "t1" }]);
    expect(out).toMatchObject({
      orderDiscount: "5",
      urgent: true,
      floorAcked: ["t1"],
      commissionRatePct: 3,
    });
    expect(draftFieldsOf({ lineItems: "x" } as never, "SHIP").lineItems).toEqual([]);
  });
});
