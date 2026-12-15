import { invoiceListOrderBy } from "./invoice-list-query";

// W-2143: every list sort ends invoiceNumber then id; no sort means newest number first.
describe("invoiceListOrderBy (W-2143)", () => {
  it.each(["issueDate", "date", "dueDate", "total", "amount", "createdAt", "status"])(
    "%s ends invoiceNumber then id, same direction",
    (col) => {
      const [first, ...rest] = invoiceListOrderBy(col, "asc");
      expect(Object.values(first)).toEqual(["asc"]);
      expect(rest).toEqual([{ invoiceNumber: "asc" }, { id: "asc" }]);
    },
  );

  it("invoiceNumber is not repeated", () => {
    expect(invoiceListOrderBy("invoiceNumber", "desc")).toEqual([
      { invoiceNumber: "desc" },
      { id: "desc" },
    ]);
  });

  it("no sort, or an unknown or inherited one: invoiceNumber desc", () => {
    for (const by of [undefined, "nope", "constructor"]) {
      expect(invoiceListOrderBy(by, undefined)).toEqual([
        { invoiceNumber: "desc" },
        { id: "desc" },
      ]);
    }
  });
});
