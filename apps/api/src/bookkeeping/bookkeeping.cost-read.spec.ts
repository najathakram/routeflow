import { UserRole } from "@prisma/client";
import { BookkeepingController } from "./bookkeeping.controller";
import { principal, prismaDenying, readBody } from "../common/testing/cost-read-harness";

describe("P&L follows the Pricing permission", () => {
  it("P&L refuses a hidden caller", async () => {
    const t = readBody(
      BookkeepingController,
      "getPL",
      principal(UserRole.OPERATOR),
      prismaDenying(["PRICING"]),
      { cogs: 1 },
    );
    await expect(t.run()).rejects.toMatchObject({ status: 403 });
    expect(t.handler).not.toHaveBeenCalled();
  });

  it("P&L runs for an admin", async () => {
    const t = readBody(
      BookkeepingController,
      "getPL",
      principal(UserRole.TENANT_ADMIN),
      prismaDenying(["PRICING"]),
      { cogs: 1 },
    );
    await expect(t.run()).resolves.toEqual({ cogs: 1 });
  });
});
