/**
 * W-1870 PR-1 (A5): what order create books does not change. The three `getCustomerPriceHistory` calls
 * inside orders.service.ts (the booking paths) pass the customer id and nothing else; only the staff
 * read endpoint passes an invoice to leave out. A guard: it cannot be red on master.
 */
import { readFileSync } from "fs";
import { join } from "path";

describe("order-create booking reads pass no exclusion", () => {
  const source = readFileSync(join(__dirname, "orders.service.ts"), "utf8");

  it("every call to getCustomerPriceHistory in the service passes only the customer id", () => {
    const calls = [...source.matchAll(/this\.getCustomerPriceHistory\(([^)]*)\)/g)].map((m) =>
      m[1]!.trim(),
    );
    expect(calls).toHaveLength(3);
    for (const args of calls) expect(args).toMatch(/^[\w.]+$/);
    expect(calls.sort()).toEqual(["customerId", "order.customerId", "order.customerId"]);
  });

  it("the controller read is the only caller that passes the second argument", () => {
    const controller = readFileSync(join(__dirname, "orders.controller.ts"), "utf8");
    expect(controller).toContain(
      "this.ordersService.getCustomerPriceHistory(customerId, excludeInvoiceId)",
    );
    expect(source).not.toMatch(/this\.getCustomerPriceHistory\([^)]*,/);
  });
});
