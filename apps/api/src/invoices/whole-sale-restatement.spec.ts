import { isWholeSaleRestatement } from "./order-backsync-aggregate";

/** B1659 T9: the pure predicate behind R1 (lens 10:30Z). */
describe("isWholeSaleRestatement (B1659 T9)", () => {
  const line = (qty: number, invoicedQty: number, status = "PENDING") => ({
    qty,
    invoicedQty,
    status,
  });
  const live = { status: "DRAFT" };

  it("is true for one live invoice when every active line counter is at least its qty", () => {
    expect(isWholeSaleRestatement([line(5, 5), line(1, 1)], [live])).toBe(true);
    expect(isWholeSaleRestatement([line(0.3 + 0.7, 1)], [live])).toBe(true); // within the epsilon
  });

  it("is false when a line is short", () => {
    expect(isWholeSaleRestatement([line(5, 5), line(10, 6)], [live])).toBe(false);
  });

  it("is false with two live invoices", () => {
    expect(isWholeSaleRestatement([line(5, 5)], [live, { status: "SENT" }])).toBe(false);
  });

  it("ignores a VOID invoice (the only 'second' invoice)", () => {
    expect(isWholeSaleRestatement([line(5, 5)], [live, { status: "VOID" }])).toBe(true);
  });

  it("is false with no live invoice", () => {
    expect(isWholeSaleRestatement([line(5, 5)], [{ status: "VOID" }])).toBe(false);
  });

  it("ignores CANCELLED and zero-qty lines", () => {
    expect(isWholeSaleRestatement([line(5, 5), line(7, 0, "CANCELLED"), line(0, 0)], [live])).toBe(
      true,
    );
  });

  it("is false when no line is active", () => {
    expect(isWholeSaleRestatement([line(7, 0, "CANCELLED")], [live])).toBe(false);
  });
});
