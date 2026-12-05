import "reflect-metadata";
import { ROUTE_ARGS_METADATA } from "@nestjs/common/constants";
import { CustomersController } from "./customers.controller";

/**
 * IF-5a (R-1322 L1): the customers list and its CSV show a balance only to a caller who may open the statement, so both
 * handlers must hand the REQUEST user to the service. Unwired, every caller reads as "no viewer" and sees a dash. Pinned
 * twice: the handler forwards its user argument, and that argument is the request's user (the @CurrentUser factory run
 * against a request, read from the route's own parameter metadata).
 */
describe("CustomersController hands the request user to the list reads (IF-5a)", () => {
  const requestUser = { sub: "u-admin", tenantId: "t-1", role: "TENANT_ADMIN" };
  const ctx = {
    switchToHttp: () => ({ getRequest: () => ({ user: requestUser }) }),
  };

  /** What the handler's parameter `index` resolves to for a request whose user is `requestUser`. */
  function resolvedParam(handler: string, index: number): unknown {
    const args: Record<string, { index: number; data?: unknown; factory?: Function }> =
      Reflect.getMetadata(ROUTE_ARGS_METADATA, CustomersController, handler) ?? {};
    const entry = Object.values(args).find((a) => a.index === index && a.factory);
    if (!entry?.factory) throw new Error(`${handler}: no custom parameter at index ${index}`);
    return entry.factory(entry.data, ctx);
  }

  it("findAll: parameter 1 is the request user, and it reaches customersService.findAll", () => {
    expect(resolvedParam("findAll", 1)).toBe(requestUser);
    const controller = Object.create(CustomersController.prototype) as any;
    controller.customersService = { findAll: jest.fn().mockReturnValue("rows") };
    const query = { page: 1 };
    expect(controller.findAll(query, requestUser)).toBe("rows");
    expect(controller.customersService.findAll).toHaveBeenCalledWith(query, requestUser);
  });

  it("exportCsv: parameter 1 is the request user, and it reaches customersService.exportCustomers", async () => {
    expect(resolvedParam("exportCsv", 1)).toBe(requestUser);
    const controller = Object.create(CustomersController.prototype) as any;
    controller.customersService = { exportCustomers: jest.fn().mockResolvedValue("csv") };
    const res = { set: jest.fn(), send: jest.fn() };
    const query = { page: 1 };
    await controller.exportCsv(query, requestUser, res);
    expect(controller.customersService.exportCustomers).toHaveBeenCalledWith(query, requestUser);
    expect(res.send).toHaveBeenCalledWith("csv");
  });
});
