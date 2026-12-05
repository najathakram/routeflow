import * as fs from "fs";
import * as path from "path";

/**
 * W-1470 PR-2, R-356 F4: the order page's invoice card renders its status through `OrderInvoiceStatusLine` with the
 * page's own staff flag, never a raw `<Badge status={inv.status}>` (that is master's amber Sent for everyone).
 */
const src = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");

describe("order page invoice card status (F4)", () => {
  it("uses OrderInvoiceStatusLine with the shared staff rule", () => {
    expect(src).toMatch(
      /<OrderInvoiceStatusLine\b[^>]*\bstaff=\{seesStaffControls\(user\?\.role\)\}/,
    );
  });

  it("no longer renders the invoice status with a raw Badge", () => {
    expect(src).not.toMatch(/<Badge\s+status=\{inv\.status/);
  });
});
