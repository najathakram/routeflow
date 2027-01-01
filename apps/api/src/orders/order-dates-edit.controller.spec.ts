jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import type { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { RolesGuard } from "../auth/guards/roles.guard";
import { OrdersController } from "./orders.controller";

/** W-3627 row 23: who reaches PATCH /orders/:id/dates, through the real RolesGuard and the route's own metadata. */
describe("PATCH /orders/:id/dates: who may change an order's days", () => {
  const ask = async (role: string, held: string[] = []) => {
    const guard = new RolesGuard(new Reflector(), {
      mode: () => "live",
      hasAny: async (_u: unknown, groups: string[]) => groups.some((g) => held.includes(g)),
      effective: async () => ({ groups: held, version: 1 }),
    } as never);
    return guard.canActivate({
      getHandler: () => OrdersController.prototype.changeDates,
      getClass: () => OrdersController,
      switchToHttp: () => ({
        getRequest: () => ({
          user: { sub: "u1", tenantId: "t1", role },
          method: "PATCH",
          url: "/orders/o1/dates",
        }),
      }),
    } as unknown as ExecutionContext);
  };

  it("23. a customer and a driver are refused", async () => {
    expect(await ask("CUSTOMER")).toBe(false); // Nest answers 403
    expect(await ask("DRIVER")).toBe(false);
  });

  it("23. an operator needs the Orders right; an admin may", async () => {
    await expect(ask("OPERATOR", ["FINANCE", "DISPATCH"])).rejects.toMatchObject({
      status: 403,
      response: { code: "PERMISSION_DENIED", groups: ["ORDERS"] },
    });
    expect(await ask("OPERATOR", ["ORDERS"])).toBe(true);
    expect(await ask("TENANT_ADMIN")).toBe(true);
  });
});
