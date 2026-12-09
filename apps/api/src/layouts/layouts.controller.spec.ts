import { HttpException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { LayoutsController } from "./layouts.controller";
import { SurfaceLayoutStore } from "./surface-layout-store";

/** W-1497 PR-A: the two routes, who may call them, and the coded refusals. The store is a stand-in (its own spec). */
describe("LayoutsController (W-1497 PR-A)", () => {
  let controller: LayoutsController;
  let store: { readDashboard: jest.Mock; saveOwnDashboard: jest.Mock };
  let tenant: string | null;
  const user = (role: UserRole, over: Partial<JwtPayload> = {}) =>
    ({ sub: "u-1", role, tenantId: tenant, ...over }) as JwtPayload;
  const body = { doc: { widgets: ["pipeline"], hidden: [] }, expectedVersion: 0 };
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
      return "resolved";
    } catch (e) {
      return { status: (e as HttpException).getStatus(), body: (e as HttpException).getResponse() };
    }
  };

  beforeEach(async () => {
    tenant = "acme";
    store = {
      readDashboard: jest.fn().mockResolvedValue({ surface: "DASHBOARD" }),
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
  });

  it("a super admin with no business: 403 LAYOUT_NO_TENANT on both routes, nothing read or written", async () => {
    tenant = null;
    const admin = user(UserRole.SUPER_ADMIN, { tenantId: null });
    expect(await refusal(controller.saveDashboardMe(body, admin))).toMatchObject({
      status: 403,
      body: { code: "LAYOUT_NO_TENANT" },
    });
    expect(await refusal(controller.getDashboard(admin))).toMatchObject({
      status: 403,
      body: { code: "LAYOUT_NO_TENANT" },
    });
    expect(store.saveOwnDashboard).not.toHaveBeenCalled();
    expect(store.readDashboard).not.toHaveBeenCalled();
  });

  it.each([UserRole.DRIVER, UserRole.CUSTOMER, UserRole.SUPER_ADMIN])(
    "%s saving a layout: 403 LAYOUT_ROLE_NOT_ALLOWED, nothing written",
    async (role) => {
      expect(await refusal(controller.saveDashboardMe(body, user(role)))).toMatchObject({
        status: 403,
        body: { code: "LAYOUT_ROLE_NOT_ALLOWED" },
      });
      expect(store.saveOwnDashboard).not.toHaveBeenCalled();
    },
  );

  it.each([UserRole.OPERATOR, UserRole.TENANT_ADMIN])(
    "%s saves their own row; the support actor rides along under impersonation",
    async (role) => {
      await controller.saveDashboardMe(body, user(role));
      expect(store.saveOwnDashboard).toHaveBeenLastCalledWith(
        { tenantId: "acme", userId: "u-1", role, impersonatedBy: null },
        body,
      );
      await controller.saveDashboardMe(body, user(role, { impersonatedBy: "sa-1" }));
      expect(store.saveOwnDashboard).toHaveBeenLastCalledWith(
        { tenantId: "acme", userId: "u-1", role, impersonatedBy: "sa-1" },
        body,
      );
    },
  );

  it("every role in a business may READ its layout (a driver gets the built-in default)", async () => {
    await controller.getDashboard(user(UserRole.DRIVER));
    expect(store.readDashboard).toHaveBeenCalledWith({
      tenantId: "acme",
      userId: "u-1",
      role: UserRole.DRIVER,
    });
  });
});
