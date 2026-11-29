import { SAMPLE_HEADERS } from "../testing/synthetic-sales-file";
import { SALES_LINES_SAMPLE_ADAPTER } from "./sales-lines-sample";
import { parseQuantity } from "../parse/parse-money";

/**
 * R-402 m4: a quantity is stored in a Decimal(14,3) column, so a quantity with a fourth decimal must be REFUSED with a
 * coded issue (BAD_QUANTITY) rather than rounded silently by the database. What passes is exactly what is stored, so the
 * content hash (taken on the parsed value) is the hash of the stored value.
 */
describe("quantity scale matches the column (Decimal(14,3))", () => {
  it.each(["1.0001", "2.5555", "0.0005", "-3.1234"])("%s is refused: TOO_MANY_DECIMALS", (raw) => {
    expect(parseQuantity(raw)).toEqual({ ok: false, reason: "TOO_MANY_DECIMALS" });
  });

  it.each([
    ["1.001", 1.001],
    ["2.5", 2.5],
    ["0.125", 0.125],
    ["-3.125", -3.125],
    ["1,200", 1200],
    ["3", 3],
  ])("%s is read as %s", (raw, value) => {
    expect(parseQuantity(raw)).toEqual({ ok: true, value });
  });

  it("the sample adapter turns a 4-decimal quantity into a BAD_QUANTITY defect, not a stored value", () => {
    const base = ["1001", "ACME", "3/4/2025", "Acme Widget", "", "2.5555", "3.33", "10.00", ""];
    const { line } = SALES_LINES_SAMPLE_ADAPTER.adaptRecord({
      headers: [...SAMPLE_HEADERS],
      cells: base,
      recordNo: 2,
      physicalLine: 2,
    });
    expect(line?.quantity).toBeNull();
    expect(line?.defects).toEqual([expect.objectContaining({ code: "BAD_QUANTITY" })]);
    expect(line?.defects[0].message).toMatch(/TOO_MANY_DECIMALS/);
  });
});

/**
 * R-402 m4, range half: Decimal(14,3) holds 11 integer digits, so a quantity of 100,000,000,000 or more would be a raw
 * database error at the insert. It is refused at parse time with a coded BAD_QUANTITY instead.
 */
describe("quantity range matches the column (Decimal(14,3))", () => {
  it.each(["100000000000", "100,000,000,000", "-100000000000", "(100000000000)", "999999999999.5"])(
    "%s is refused: OUT_OF_RANGE",
    (raw) => {
      expect(parseQuantity(raw)).toEqual({ ok: false, reason: "OUT_OF_RANGE" });
    },
  );

  it.each([
    ["99999999999.999", 99999999999.999],
    ["-99999999999.999", -99999999999.999],
    ["99,999,999,999", 99999999999],
  ])("%s is the largest magnitude that is stored", (raw, value) => {
    expect(parseQuantity(raw)).toEqual({ ok: true, value });
  });

  it("the sample adapter turns an out-of-range quantity into a BAD_QUANTITY defect", () => {
    const base = [
      "1001",
      "ACME",
      "3/4/2025",
      "Acme Widget",
      "",
      "100000000000",
      "3.33",
      "10.00",
      "",
    ];
    const { line } = SALES_LINES_SAMPLE_ADAPTER.adaptRecord({
      headers: [...SAMPLE_HEADERS],
      cells: base,
      recordNo: 2,
      physicalLine: 2,
    });
    expect(line?.quantity).toBeNull();
    expect(line?.defects).toEqual([expect.objectContaining({ code: "BAD_QUANTITY" })]);
    expect(line?.defects[0].message).toMatch(/OUT_OF_RANGE/);
  });
});
