import { UserRole } from "@prisma/client";
import { CustomerPriceHistoryController } from "./customer-price-history.controller";
import { prismaDenying } from "../common/testing/cost-read-harness";

/** W-2210: the price history decides cost visibility with the shared rule (PRICING denial and a failed read included). */
async function costVisibleSentFor(role: UserRole, prisma: unknown) {
  const service = { getHistory: jest.fn().mockResolvedValue({}) };
  const ctl = new CustomerPriceHistoryController(service as never, prisma as never);
  const user = { role, sub: "u1", tenantId: "t1" } as never;
  await ctl.getPriceHistory("c1", "p1", undefined, undefined, user);
  return service.getHistory.mock.calls[0][2].costVisible;
}

describe("price history and the cost rule", () => {
  it("an operator with PRICING denied is sent costVisible false", async () => {
    expect(await costVisibleSentFor(UserRole.OPERATOR, prismaDenying(["PRICING"]))).toBe(false);
  });

  it("an unreadable deny list fails closed", async () => {
    const prisma = { user: { findFirst: jest.fn().mockRejectedValue(new Error("db down")) } };
    expect(await costVisibleSentFor(UserRole.OPERATOR, prisma)).toBe(false);
  });

  it.each([
    ["admin", UserRole.TENANT_ADMIN, ["PRICING"]],
    ["operator with PRICING", UserRole.OPERATOR, []],
  ])("%s keeps cost", async (_n, role, denied) => {
    expect(await costVisibleSentFor(role, prismaDenying(denied))).toBe(true);
  });
});
