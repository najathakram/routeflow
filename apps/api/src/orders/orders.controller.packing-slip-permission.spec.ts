import { ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { OrdersController } from "./orders.controller";

/**
 * IF-6b (box 6 = A): the packing slip is for anyone who can open the document. An invoice opens for FINANCE or
 * ORDERS, an order for ORDERS; DISPATCH keeps the slip it has today. So a FINANCE-only operator may print an
 * INVOICE's slip and may not print an ORDER's. Customers and drivers stay out (@Roles is unchanged).
 */
describe("POST /orders/packing-slips: who may print (IF-6b)", () => {
  const groupsOf = (fn: unknown) =>
    [...(new Reflector().get<string[]>(PERMISSION_KEY, fn as never) ?? [])].sort();

  function build(held: string[] | "ADMIN") {
    const slips = { generate: jest.fn(async () => ({ url: null, included: [], skipped: [] })) };
    const permissions = {
      hasAny: jest.fn(async (_u: unknown, groups: string[]) =>
        held === "ADMIN" ? true : groups.some((g) => held.includes(g)),
      ),
    } as unknown as OperatorPermissionsService;
    const c = new OrdersController(
      {} as never,
      {} as never,
      {} as never,
      slips as never,
      {} as never,
      undefined,
      permissions,
    );
    return { c, slips, permissions };
  }
  const user = (role: UserRole = UserRole.OPERATOR) =>
    ({ sub: "u1", role, tenantId: "t1" }) as never;

  it("the route is open to ORDERS, DISPATCH or FINANCE (the shadow guard and the pinned map read this)", () => {
    expect(groupsOf(OrdersController.prototype.packingSlips)).toEqual([
      "DISPATCH",
      "FINANCE",
      "ORDERS",
    ]);
  });

  it("a FINANCE-only operator prints an invoice's slip", async () => {
    const { c, slips } = build(["FINANCE"]);
    await c.packingSlips({ invoiceIds: ["i1"] } as never, user());
    expect(slips.generate).toHaveBeenCalledWith(undefined, ["i1"]);
  });

  it("a FINANCE-only operator is refused an order's slip, and a mixed request, with nothing generated", async () => {
    const { c, slips } = build(["FINANCE"]);
    await expect(c.packingSlips({ orderIds: ["o1"] } as never, user())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    await expect(
      c.packingSlips({ orderIds: ["o1"], invoiceIds: ["i1"] } as never, user()),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(slips.generate).not.toHaveBeenCalled();
  });

  it.each([["ORDERS"], ["DISPATCH"]])(
    "today's holders of %s still print an order's slip (guard)",
    async (g) => {
      const { c, slips } = build([g]);
      await c.packingSlips({ orderIds: ["o1"] } as never, user());
      expect(slips.generate).toHaveBeenCalledWith(["o1"], undefined);
    },
  );

  it("an admin prints both", async () => {
    const { c, slips } = build("ADMIN");
    await c.packingSlips(
      { orderIds: ["o1"], invoiceIds: ["i1"] } as never,
      user(UserRole.TENANT_ADMIN),
    );
    expect(slips.generate).toHaveBeenCalledWith(["o1"], ["i1"]);
  });

  it("an operator holding none of the three is refused an invoice's slip too", async () => {
    const { c, slips } = build(["CATALOG"]);
    await expect(c.packingSlips({ invoiceIds: ["i1"] } as never, user())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(slips.generate).not.toHaveBeenCalled();
  });
});
