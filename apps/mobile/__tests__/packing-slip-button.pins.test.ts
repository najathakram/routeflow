import * as fs from "fs";
import * as path from "path";

// IF-6a: mobile mirrors web. Both detail screens mount the packing-slip action, and the action is
// hidden (renders nothing) unless the shared rule says the user may print.
const read = (p: string) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

describe("packing slip action (IF-6a)", () => {
  it("both detail screens mount it", () => {
    expect(read("app/(operator)/(tabs)/invoices/[id].tsx")).toMatch(
      /<PackingSlipButton invoiceId=\{invoice\.id\} \/>/,
    );
    expect(read("app/(operator)/(tabs)/orders/[id].tsx")).toMatch(
      /<PackingSlipButton orderId=\{order\.id\} \/>/,
    );
  });

  it("is hidden, not disabled, for a user without ORDERS or DISPATCH", () => {
    const src = read("components/PackingSlipButton.tsx");
    expect(src).toMatch(/if \(!mayPrintPackingSlip\(perms\.data\)[^)]*\)\) return null;/);
    expect(src).not.toMatch(/shipped/i);
  });
});
