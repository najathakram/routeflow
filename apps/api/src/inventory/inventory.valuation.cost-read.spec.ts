import { UserRole } from "@prisma/client";
import { InventoryController } from "./inventory.controller";
import { principal, prismaDenying, readBody } from "../common/testing/cost-read-harness";

describe("GET /inventory/valuation follows the Pricing permission", () => {
  const as = (role: UserRole, denied: string[]) =>
    readBody(InventoryController, "getValuation", principal(role), prismaDenying(denied), {
      totalValue: 7,
    });

  it("a Reports-only operator is refused with the PRICING 403; the handler never runs", async () => {
    const t = as(UserRole.OPERATOR, ["PRICING"]);
    await expect(t.run()).rejects.toMatchObject({ status: 403, response: { groups: ["PRICING"] } });
    expect(t.handler).not.toHaveBeenCalled();
  });

  it("a Pricing holder and an admin read it", async () => {
    await expect(as(UserRole.OPERATOR, ["REPORTS"]).run()).resolves.toEqual({ totalValue: 7 });
    await expect(as(UserRole.TENANT_ADMIN, []).run()).resolves.toEqual({ totalValue: 7 });
  });
});
