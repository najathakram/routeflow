import { ExecutionContext, HttpException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PrismaService } from "../prisma/prisma.service";
import { LayoutsController } from "./layouts.controller";
import { SurfaceLayoutStore } from "./surface-layout-store";

/**
 * W-1497 PR-D: role defaults through the REAL RolesGuard and the REAL store (only the database is a stand-in). Tenants,
 * roles and people are placeholders (`acme`, `globex`).
 */
describe("PUT /layouts/dashboard/roles/:roleScopeId (W-1497 PR-D)", () => {
  let controller: LayoutsController;
  const guard = new RolesGuard(new Reflector());
  const audits: Array<Record<string, unknown>> = [];
  const created = jest.fn();
  const body = { doc: { widgets: ["pipeline", "low-stock"], hidden: [] }, expectedVersion: 0 };
  const user = (role: UserRole, over: Partial<JwtPayload> = {}) =>
    ({ sub: "u-1", role, tenantId: "acme", ...over }) as JwtPayload;

  /** Guard first (as Nest does), then the handler: "bare-403" for a guard refusal, else the outcome. */
  const put = async (roleScopeId: string, u: JwtPayload) => {
    const ctx = {
      getHandler: () => controller.saveRoleDefault,
      getClass: () => LayoutsController,
      switchToHttp: () => ({ getRequest: () => ({ user: u }) }),
    } as unknown as ExecutionContext;
    if (!(await guard.canActivate(ctx))) return "bare-403";
    try {
      return await controller.saveRoleDefault(roleScopeId, body, u);
    } catch (e) {
      const h = e as HttpException;
      return { status: h.getStatus(), body: h.getResponse() };
    }
  };

  beforeEach(async () => {
    audits.length = 0;
    created.mockClear();
    const stored = new Map<string, Record<string, unknown>>();
    const db = {
      surfaceLayout: {
        findUnique: jest.fn(
          async (a: { where: { tenantId_surface_scope_scopeId: { scopeId: string } } }) =>
            stored.get(a.where.tenantId_surface_scope_scopeId.scopeId) ?? null,
        ),
        // the personal rows of the people in the slot: one kept, one reset (a tombstone is not "their own layout")
        findMany: jest.fn(async () => [
          { doc: { widgets: ["pipeline"], hidden: [] } },
          { doc: { reset: true } },
        ]),
        createMany: jest.fn(async (a: { data: Array<Record<string, unknown>> }) => {
          created(a);
          const d = a.data[0] as { scopeId: string };
          stored.set(d.scopeId, { ...d, tenantId: "acme", updatedAt: new Date() });
          return { count: 1 };
        }),
      },
      // a StaffRole is found only in its own business
      staffRole: {
        findFirst: jest.fn(async (a: { where: { id: string; tenantId: string } }) =>
          a.where.id === "role-acme" && a.where.tenantId === "acme" ? { id: a.where.id } : null,
        ),
      },
      user: { findMany: jest.fn(async () => [{ id: "u-a" }, { id: "u-b" }, { id: "u-c" }]) },
      auditLog: {
        create: jest.fn(async (a: { data: Record<string, unknown> }) => audits.push(a.data)),
      },
      forTenant: () => db,
      tenantTransaction: <T>(fn: (tx: typeof db) => Promise<T>) => fn(db),
      getTenantId: () => "acme",
    };
    const mod = await Test.createTestingModule({
      controllers: [LayoutsController],
      providers: [SurfaceLayoutStore, { provide: PrismaService, useValue: db }],
    }).compile();
    controller = mod.get(LayoutsController);
  });

  it("an OPERATOR is refused by the guard and nothing is written", async () => {
    expect(await put("builtin:OPERATOR", user(UserRole.OPERATOR))).toBe("bare-403");
    expect(created).not.toHaveBeenCalled();
  });

  it("a StaffRole id from another business is a 404 (never a 403 that confirms it exists)", async () => {
    expect(await put("role-globex", user(UserRole.TENANT_ADMIN))).toMatchObject({ status: 404 });
    expect(created).not.toHaveBeenCalled();
    expect(audits).toHaveLength(0);
  });

  it("a TENANT_ADMIN saves builtin:OPERATOR and the business's own StaffRole, one audit row each", async () => {
    expect(await put("builtin:OPERATOR", user(UserRole.TENANT_ADMIN))).toMatchObject({
      version: 1,
    });
    expect(await put("role-acme", user(UserRole.TENANT_ADMIN))).toMatchObject({ version: 1 });
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({ userId: "u-1", impersonatedBy: null });
  });

  it("support (SUPER_ADMIN in a business) saves a role default and the audit row names the support actor", async () => {
    const support = user(UserRole.SUPER_ADMIN, { sub: "sa-support1" });
    expect(await put("builtin:OPERATOR", support)).toMatchObject({ version: 1 });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ impersonatedBy: "sa-support1" });
  });

  it("a built-in role nobody can keep a layout for, and a malformed id, are a 404", async () => {
    for (const id of ["builtin:DRIVER", "builtin:", "../x"]) {
      expect(await put(id, user(UserRole.TENANT_ADMIN))).toMatchObject({ status: 404 });
    }
  });

  it("GET names the role's saved row and how many people keep their own layout (resets not counted)", async () => {
    const got = await controller.getRoleDefault("builtin:OPERATOR", user(UserRole.TENANT_ADMIN));
    expect(got).toMatchObject({ roleScopeId: "builtin:OPERATOR", role: null, personalCount: 1 });
    await expect(
      controller.getRoleDefault("role-globex", user(UserRole.TENANT_ADMIN)),
    ).rejects.toMatchObject({ status: 404 });
  });
});
