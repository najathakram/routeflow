import { SAMPLE_HEADERS } from "../testing/synthetic-sales-file";
import { parseMoney } from "../parse/parse-money";
import { SALES_LINES_SAMPLE_ADAPTER } from "./sales-lines-sample";

/**
 * R-402 m4, money half: a line's total is stored in Decimal(12,2) (10 integer digits) and its unit price in
 * Decimal(12,4) (8 integer digits). A cell above what the column holds would be a raw database error at the insert, so it
 * is refused at parse time with the money issue code (BAD_MONEY, reason OUT_OF_RANGE).
 */
describe("money range matches the columns", () => {
  it.each([
    "10000000000",
    "10,000,000,000.00",
    "-10000000000",
    "(10000000000.00)",
    "99999999999.99",
  ])("total %s is refused: OUT_OF_RANGE", (raw) => {
    expect(parseMoney(raw)).toEqual({ ok: false, reason: "OUT_OF_RANGE" });
  });

  it.each([
    ["9999999999.99", 9999999999.99],
    ["-9999999999.99", -9999999999.99],
    ["9,999,999,999", 9999999999],
  ])("total %s is the largest magnitude that is stored", (raw, value) => {
    expect(parseMoney(raw)).toEqual({ ok: true, value });
  });

  it("the sample adapter refuses an out-of-range total and an out-of-range unit price with BAD_MONEY", () => {
    const adapt = (price: string, total: string) =>
      SALES_LINES_SAMPLE_ADAPTER.adaptRecord({
        headers: [...SAMPLE_HEADERS],
        cells: ["1001", "ACME", "3/4/2025", "Acme Widget", "", "1", price, total, ""],
        recordNo: 2,
        physicalLine: 2,
      }).line;

    const bigTotal = adapt("5.00", "10000000000.00");
    expect(bigTotal?.total).toBeNull();
    expect(bigTotal?.defects).toEqual([expect.objectContaining({ code: "BAD_MONEY" })]);
    expect(bigTotal?.defects[0].message).toMatch(/OUT_OF_RANGE/);

    // a unit price has 8 integer digits: 100,000,000.00 is out, 99,999,999.99 is in
    const bigPrice = adapt("100000000.00", "10.00");
    expect(bigPrice?.unitPrice).toBeNull();
    expect(bigPrice?.defects).toEqual([expect.objectContaining({ code: "BAD_MONEY" })]);
    expect(bigPrice?.defects[0].message).toMatch(/OUT_OF_RANGE/);

    const edge = adapt("99999999.99", "10.00");
    expect(edge?.unitPrice).toBe(99999999.99);
    expect(edge?.defects).toEqual([]);
  });
});
