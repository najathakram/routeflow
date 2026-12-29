import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { RolesGuard } from "../auth/guards/roles.guard";
import { CustomerOrderSuggestionsController } from "./customer-order-suggestions.controller";

describe("CustomerOrderSuggestionsController", () => {
  const reflector = new Reflector();
  const handler = CustomerOrderSuggestionsController.prototype.getSuggestions;

  it("is staff-only: OPERATOR (TENANT_ADMIN passes the hierarchy); never DRIVER or CUSTOMER", () => {
    const roles = reflector.get<UserRole[]>(ROLES_KEY, handler);
    expect(roles).toEqual([UserRole.OPERATOR]);
    expect(roles).not.toContain(UserRole.DRIVER);
    expect(roles).not.toContain(UserRole.CUSTOMER);
  });

  it("refuses DRIVER and CUSTOMER and admits OPERATOR and TENANT_ADMIN through the RolesGuard", () => {
    const guard = new RolesGuard(reflector);
    const ctx = (role: UserRole) =>
      ({
        getHandler: () => handler,
        getClass: () => CustomerOrderSuggestionsController,
        switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
      }) as any;
    const allowed = (role: UserRole) => {
      try {
        return guard.canActivate(ctx(role)) === true;
      } catch {
        return false;
      }
    };
    expect(allowed(UserRole.OPERATOR)).toBe(true);
    expect(allowed(UserRole.TENANT_ADMIN)).toBe(true);
    expect(allowed(UserRole.DRIVER)).toBe(false);
    expect(allowed(UserRole.CUSTOMER)).toBe(false);
  });

  it("serves GET customers/:customerId/order-suggestions", () => {
    expect(Reflect.getMetadata("path", CustomerOrderSuggestionsController)).toBe("customers");
    expect(Reflect.getMetadata("path", handler)).toBe(":customerId/order-suggestions");
  });

  it("passes the customer id to the service", async () => {
    const service = { getSuggestions: jest.fn().mockResolvedValue({ usuallyBuys: [] }) };
    const controller = new CustomerOrderSuggestionsController(service as any);
    expect(await controller.getSuggestions("c1")).toEqual({ usuallyBuys: [] });
    expect(service.getSuggestions).toHaveBeenCalledWith("c1", undefined);
  });

  it("asks for the sale's own right to name an order: staff without either get 403", async () => {
    const service = { getSuggestions: jest.fn().mockResolvedValue({}) };
    const permissions = {
      mode: () => "enforce",
      hasAny: jest.fn().mockResolvedValue(false),
      effective: async () => ({ groups: [], version: 1 }),
    };
    const controller = new CustomerOrderSuggestionsController(service as any, permissions as any);
    const user = { role: UserRole.OPERATOR, tenantId: "t1", sub: "u1" } as any;

    await expect(controller.getSuggestions("c1", "o9", user)).rejects.toMatchObject({
      status: 403,
    });
    expect(service.getSuggestions).not.toHaveBeenCalled();

    await controller.getSuggestions("c1", undefined, user); // the order builder's read is unchanged
    permissions.hasAny.mockResolvedValue(true);
    await controller.getSuggestions("c1", "o9", user);
    expect(service.getSuggestions.mock.calls).toEqual([
      ["c1", undefined],
      ["c1", "o9"],
    ]);
  });

  it("passes one named order id, and ignores a repeated one", async () => {
    const service = { getSuggestions: jest.fn().mockResolvedValue({}) };
    const controller = new CustomerOrderSuggestionsController(service as any);
    await controller.getSuggestions("c1", "o9");
    await controller.getSuggestions("c1", ["o9", "o8"] as any);
    expect(service.getSuggestions.mock.calls).toEqual([
      ["c1", "o9"],
      ["c1", undefined],
    ]);
  });
});
