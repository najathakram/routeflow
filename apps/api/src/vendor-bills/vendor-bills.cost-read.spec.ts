import { UserRole } from "@prisma/client";
import { principal, prismaDenying, readBody } from "../common/testing/cost-read-harness";
import { VendorBillsController } from "./vendor-bills.controller";

/** W-3053: GET /vendor-bills/last-prices follows the shared cost rule, as the product read does. */
describe("last prices follow the shared cost rule", () => {
  const prices = [{ productId: "p1", packSize: 12, unitCost: 10, billedOn: "2026-12-03" }];
  const read = (role: UserRole, denied: string[]) =>
    readBody(
      VendorBillsController,
      "lastBilledPrices",
      principal(role),
      prismaDenying(denied),
      prices,
    ).run();

  it.each([
    ["an operator without PRICING", UserRole.OPERATOR, ["PRICING"], []],
    ["an operator with it", UserRole.OPERATOR, [], prices],
    ["an admin", UserRole.TENANT_ADMIN, ["PRICING"], prices],
  ])("%s", async (_who, role, denied, answer) => {
    await expect(read(role, denied)).resolves.toEqual(answer);
  });
});
