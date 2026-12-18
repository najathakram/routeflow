import { UserRole } from "@prisma/client";
import { principal, prismaDenying, readBody } from "../common/testing/cost-read-harness";
import { OrdersController } from "./orders.controller";

/** W-2210: the order read (and the create that returns it) follow the shared cost rule, nulls never zeros. */
const order = () => ({
  id: "o1",
  total: "90.00",
  lineItems: [
    {
      id: "l1",
      unitPrice: "9.00",
      product: {
        id: "p1",
        pricePerUnit: "9.00",
        unitsPerBox: 12,
        category: "Snacks",
        averageCost: "4.5000",
        parent: { name: "Parent", averageCost: "4.0000" },
      },
    },
    { id: "l2", unitPrice: "3.00", product: null },
  ],
});

const through = (method: "findOne" | "create", role: UserRole, denied: string[] | Error) => {
  const prisma =
    denied instanceof Error
      ? { user: { findFirst: jest.fn().mockRejectedValue(denied) } }
      : prismaDenying(denied);
  return readBody(OrdersController, method, principal(role), prisma, order()).run() as Promise<
    ReturnType<typeof order>
  >;
};

/** R-3849/R-3850: reopen returns the order with whole `product: true` rows (averageCost and standardCost). */
describe("OrdersController.reopenOrder and the cost rule", () => {
  const reopened = () => ({
    id: "o1",
    lineItems: [{ id: "l1", product: { id: "p1", averageCost: "4.5", standardCost: "4.0" } }],
  });
  const reopen = (role: UserRole, prisma: unknown) =>
    readBody(OrdersController, "reopenOrder", principal(role), prisma, reopened()).run() as Promise<
      ReturnType<typeof reopened>
    >;

  it("an operator with PRICING denied gets null averageCost and standardCost", async () => {
    const p = (await reopen(UserRole.OPERATOR, prismaDenying(["PRICING"]))).lineItems[0].product;
    expect(p.averageCost).toBeNull();
    expect(p.standardCost).toBeNull();
  });

  it("an unreadable deny list fails closed", async () => {
    const prisma = { user: { findFirst: jest.fn().mockRejectedValue(new Error("db down")) } };
    const p = (await reopen(UserRole.OPERATOR, prisma)).lineItems[0].product;
    expect(p.averageCost).toBeNull();
    expect(p.standardCost).toBeNull();
  });

  it("an admin keeps the cost", async () => {
    const p = (await reopen(UserRole.TENANT_ADMIN, prismaDenying([]))).lineItems[0].product;
    expect(p.averageCost).toBe("4.5");
    expect(p.standardCost).toBe("4.0");
  });
});

describe.each(["findOne", "create"] as const)("OrdersController.%s and the cost rule", (method) => {
  it.each([
    ["driver", UserRole.DRIVER, []],
    ["operator with PRICING denied", UserRole.OPERATOR, ["PRICING"]],
  ])("%s gets null line cost; price and pack size stay", async (_n, role, denied) => {
    const o = await through(method, role, denied);
    const p = o.lineItems[0].product!;
    expect(p.averageCost).toBeNull();
    expect(p.parent.averageCost).toBeNull();
    expect(p.pricePerUnit).toBe("9.00");
    expect(p.unitsPerBox).toBe(12);
    expect(o.lineItems[1].product).toBeNull();
  });

  it("fails closed when the deny list cannot be read", async () => {
    const o = await through(method, UserRole.OPERATOR, new Error("db down"));
    expect(o.lineItems[0].product!.averageCost).toBeNull();
  });

  it.each([
    ["admin", UserRole.TENANT_ADMIN, []],
    ["operator with PRICING", UserRole.OPERATOR, []],
  ])("%s keeps the cost", async (_n, role, denied) => {
    const o = await through(method, role, denied);
    expect(o.lineItems[0].product!.averageCost).toBe("4.5000");
  });
});
