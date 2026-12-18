import { UserRole } from "@prisma/client";
import { AnalyticsController } from "./analytics.controller";
import { principal, prismaDenying, readBody } from "../common/testing/cost-read-harness";

describe("analytics cost reads follow the Pricing permission", () => {
  it.each(["getMarginAlerts", "getGrossMargin", "getCostHistory"])(
    "%s refuses a hidden caller and runs for one with cost",
    async (method) => {
      const hidden = readBody(
        AnalyticsController,
        method,
        principal(UserRole.OPERATOR),
        prismaDenying(["PRICING"]),
        [{ cost: 1 }],
      );
      await expect(hidden.run()).rejects.toMatchObject({ status: 403 });
      expect(hidden.handler).not.toHaveBeenCalled();
      const ok = readBody(
        AnalyticsController,
        method,
        principal(UserRole.OPERATOR),
        prismaDenying([]),
        [{ cost: 1 }],
      );
      await expect(ok.run()).resolves.toEqual([{ cost: 1 }]);
    },
  );

  it("sales reads carry no cost rule", async () => {
    const t = readBody(
      AnalyticsController,
      "getRevenue",
      principal(UserRole.OPERATOR),
      prismaDenying(["PRICING"]),
      [1],
    );
    await expect(t.run()).resolves.toEqual([1]);
  });
});
