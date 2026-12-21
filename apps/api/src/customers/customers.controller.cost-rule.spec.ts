import { UserRole } from "@prisma/client";
import { principal, prismaDenying, readBody } from "../common/testing/cost-read-harness";
import { CustomerOrderSuggestionsController } from "./customer-order-suggestions.controller";
import { CustomersController } from "./customers.controller";

/** W-2210: customer prices and order suggestions follow the shared cost rule, nulls never zeros. */
const prices = () => [
  {
    id: "cp1",
    pricingTier: 2,
    product: { id: "p1", pricePerUnit: "9.00", unitsPerBox: 12, msrp: "11.00", averageCost: "4.5" },
  },
];
const suggestions = () => ({
  customerId: "c1",
  usuallyBuys: [{ productId: "p1", orderLineCount: 3 }],
  recentOrders: [],
  products: { p1: { id: "p1", pricePerUnit: 9, unitsPerBox: 12, averageCost: 4.5 } },
});

const cases: [string, new (...a: never[]) => unknown, string, () => unknown, UserRole[]][] = [
  ["prices", CustomersController, "getCustomerPrices", prices, [UserRole.DRIVER]],
  ["suggestions", CustomerOrderSuggestionsController, "getSuggestions", suggestions, []],
];

describe.each(cases)("customer %s and the cost rule", (name, ctl, method, body, extra) => {
  const through = (role: UserRole, denied: string[] | Error) => {
    const prisma =
      denied instanceof Error
        ? { user: { findFirst: jest.fn().mockRejectedValue(denied) } }
        : prismaDenying(denied);
    return readBody(ctl as never, method, principal(role), prisma, body()).run() as Promise<never>;
  };
  const costOf = (out: unknown): unknown =>
    name === "prices"
      ? (out as ReturnType<typeof prices>)[0].product.averageCost
      : (out as ReturnType<typeof suggestions>).products.p1.averageCost;
  const priceOf = (out: unknown): unknown =>
    name === "prices"
      ? (out as ReturnType<typeof prices>)[0].product.pricePerUnit
      : (out as ReturnType<typeof suggestions>).products.p1.pricePerUnit;

  it.each([["operator with PRICING denied", UserRole.OPERATOR, ["PRICING"]]])(
    "%s gets null cost; price stays",
    async (_n, role, denied) => {
      const out = await through(role, denied);
      expect(costOf(out)).toBeNull();
      expect(priceOf(out)).not.toBeNull();
    },
  );

  // a route that admits DRIVER (RolesGuard) must give it null cost too
  it("a driver gets null cost where the route allows one", async () => {
    for (const role of extra) expect(costOf(await through(role, []))).toBeNull();
  });

  it("fails closed when the deny list cannot be read", async () => {
    expect(costOf(await through(UserRole.OPERATOR, new Error("db down")))).toBeNull();
  });

  it.each([
    ["admin", UserRole.TENANT_ADMIN, []],
    ["operator with PRICING", UserRole.OPERATOR, []],
  ])("%s keeps the cost", async (_n, role, denied) => {
    expect(costOf(await through(role, denied))).not.toBeNull();
  });
});
