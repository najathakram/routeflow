import { ExecutionContext, HttpException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { LayoutsController } from "./layouts.controller";
import { SurfaceLayoutStore } from "./surface-layout-store";

/**
 * W-1497 fix: the REAL RolesGuard and Reflector in front of the controller. The controller once declared no @Roles, and
 * the guard fails closed without them, so every role got a bare 403 on both routes. The coded refusals belong to the store.
 */
describe("LayoutsController through the real RolesGuard (W-1497)", () => {
  let controller: LayoutsController;
  let guard: RolesGuard;
  let store: { readDashboard: jest.Mock; saveOwnDashboard: jest.Mock };
  let tenant: string | null;
  const body = { doc: { widgets: ["pipeline"], hidden: [] }, expectedVersion: 0 };
  const user = (role: UserRole, tenantId: string | null = tenant) =>
    ({ sub: "u-1", role, tenantId }) as JwtPayload;

  const ctxFor = (handler: (...a: never[]) => unknown, u: JwtPayload): ExecutionContext =>
    ({
      getHandler: () => handler,
      getClass: () => LayoutsController,
      switchToHttp: () => ({ getRequest: () => ({ user: u }) }),
    }) as unknown as ExecutionContext;

  /** Guard first (as Nest does), then the handler; returns "bare-403" for a guard refusal, else the outcome. */
  const call = async (route: "get" | "put", u: JwtPayload) => {
    const handler = route === "get" ? controller.getDashboard : controller.saveDashboardMe;
    if (!(await guard.canActivate(ctxFor(handler as never, u)))) return "bare-403";
    try {
      return route === "get"
        ? await controller.getDashboard(u)
        : await controller.saveDashboardMe(body, u);
    } catch (e) {
      const h = e as HttpException;
      return { status: h.getStatus(), body: h.getResponse() };
    }
  };

  beforeEach(async () => {
    tenant = "acme";
    store = {
      readDashboard: jest.fn().mockResolvedValue({ surface: "DASHBOARD", source: "BUILT_IN" }),
      saveOwnDashboard: jest.fn().mockResolvedValue({ version: 1 }),
    };
    const prisma = createMockPrisma();
    prisma.getTenantId.mockImplementation(() => tenant);
    const mod = await Test.createTestingModule({
      controllers: [LayoutsController],
      providers: [
        { provide: SurfaceLayoutStore, useValue: store },
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    controller = mod.get(LayoutsController);
    guard = new RolesGuard(new Reflector());
  });

  it.each([
    UserRole.OPERATOR,
    UserRole.TENANT_ADMIN,
    UserRole.DRIVER,
    UserRole.CUSTOMER,
    UserRole.SUPER_ADMIN,
  ])("%s in a business: GET passes the guard and reads", async (role) => {
    expect(await call("get", user(role))).toEqual({ surface: "DASHBOARD", source: "BUILT_IN" });
    expect(store.readDashboard).toHaveBeenCalledWith({ tenantId: "acme", userId: "u-1", role });
  });

  it.each([UserRole.OPERATOR, UserRole.TENANT_ADMIN])(
    "%s: PUT /me passes the guard and reaches the store",
    async (role) => {
      expect(await call("put", user(role))).toEqual({ version: 1 });
      expect(store.saveOwnDashboard).toHaveBeenCalledTimes(1);
    },
  );

  it.each([UserRole.DRIVER, UserRole.CUSTOMER])(
    "%s: PUT /me is refused by the guard (plain 403) and nothing is written",
    async (role) => {
      expect(await call("put", user(role))).toBe("bare-403");
      expect(store.saveOwnDashboard).not.toHaveBeenCalled();
    },
  );

  it("SUPER_ADMIN in a business: PUT /me passes the guard and the store's own rule decides", async () => {
    expect(await call("put", user(UserRole.SUPER_ADMIN))).toMatchObject({
      status: 403,
      body: { code: "LAYOUT_ROLE_NOT_ALLOWED" },
    });
    expect(store.saveOwnDashboard).not.toHaveBeenCalled();
  });

  it("a platform admin with no business: coded LAYOUT_NO_TENANT on both routes, not a bare 403", async () => {
    tenant = null;
    const admin = user(UserRole.SUPER_ADMIN, null);
    for (const route of ["get", "put"] as const) {
      expect(await call(route, admin)).toMatchObject({
        status: 403,
        body: { code: "LAYOUT_NO_TENANT" },
      });
    }
    expect(store.readDashboard).not.toHaveBeenCalled();
    expect(store.saveOwnDashboard).not.toHaveBeenCalled();
  });
});
