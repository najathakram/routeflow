import { invoiceListOrderBy } from "./invoice-list-query";

// W-2143 (owner 12-15): newest date, then newest made. Every sort ends createdAt then id; invoice numbers never break a
// tie (text order, mixed numbering styles).
describe("invoiceListOrderBy (W-2143)", () => {
  it.each(["issueDate", "date", "dueDate", "total", "amount", "status"])(
    "%s ends createdAt then id, same direction",
    (col) => {
      const [first, ...rest] = invoiceListOrderBy(col, "asc");
      expect(Object.values(first)).toEqual(["asc"]);
      expect(rest).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    },
  );

  it("createdAt and invoiceNumber are not repeated", () => {
    expect(invoiceListOrderBy("createdAt", "desc")).toEqual([
      { createdAt: "desc" },
      { id: "desc" },
    ]);
    expect(invoiceListOrderBy("invoiceNumber", "desc")).toEqual([
      { invoiceNumber: "desc" },
      { id: "desc" },
    ]);
  });

  it("no sort, or an unknown or inherited one: issueDate desc, createdAt desc", () => {
    for (const by of [undefined, "nope", "constructor"]) {
      expect(invoiceListOrderBy(by, undefined)).toEqual([
        { issueDate: "desc" },
        { createdAt: "desc" },
        { id: "desc" },
      ]);
    }
  });
});
