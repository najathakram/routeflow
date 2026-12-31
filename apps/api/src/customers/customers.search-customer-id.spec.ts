import { CustomersService } from "./customers.service";

/** W-3739: the one customer search (list, statements, export) also finds a customer by their Customer ID. */
describe("customer search by Customer ID", () => {
  const where = (search: string) => (CustomersService.prototype as any).buildListWhere({ search });
  const idClause = (value: string) => ({
    zohoContactId: { contains: value, mode: "insensitive" },
  });

  it.each([
    ["whole", "ACME-1001", "ACME-1001"],
    ["part", "1001", "1001"],
    ["with #", "#ACME-1001", "ACME-1001"],
    ["a name", "acme", "acme"],
  ])("%s: %s matches the ID on %s", (_case, typed, matched) => {
    expect(JSON.stringify(where(typed))).toContain(JSON.stringify(idClause(matched)));
    // the older searches still get the text exactly as typed
    expect(JSON.stringify(where(typed))).toContain(
      JSON.stringify({ businessName: { contains: typed, mode: "insensitive" } }),
    );
  });

  it("the same words also search the customer number (W-3827)", () => {
    for (const typed of ["1001", "#1001"])
      expect(JSON.stringify(where(typed))).toContain(
        JSON.stringify({ customerNumber: { contains: "1001", mode: "insensitive" } }),
      );
  });

  it('"#" alone never matches every customer that has an ID', () => {
    expect(JSON.stringify(where("#"))).not.toContain("zohoContactId");
  });
});
