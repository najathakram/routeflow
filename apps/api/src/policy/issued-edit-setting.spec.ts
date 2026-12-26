/**
 * IF-2c (PR 12c): the tenant setting `invoicing.issuedEditBy` (who may edit an issued invoice). Only a tenant admin
 * changes it, through the policy store's one writer (`PUT /policies/:key`, `PolicyService.set`), and every change
 * writes one `policy.set` audit row carrying the value before and after.
 */
import { Reflector } from "@nestjs/core";
import type { ExecutionContext } from "@nestjs/common";
import { RolesGuard } from "../auth/guards/roles.guard";
import { PolicyController } from "./policy.controller";
import { PolicyService } from "./policy.service";
import { POLICY_REGISTRY, type PolicyEntry } from "./policy-registry";

jest.mock("../common/db-locks", () => {
  const actual = jest.requireActual("../common/db-locks");
  return {
    ...actual,
    withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => Promise<unknown>) => ({
      acquired: true,
      value: await fn(),
    })),
  };
});

const KEY = "invoicing.issuedEditBy";
const T = "tenant-1";

/** A request for `PUT /policies/:key` by `role`, as the roles guard sees it. */
const putAs = (role: string): ExecutionContext =>
  ({
    getHandler: () => PolicyController.prototype.set,
    getClass: () => PolicyController,
    switchToHttp: () => ({ getRequest: () => ({ user: { sub: "u1", role, tenantId: T } }) }),
  }) as unknown as ExecutionContext;

describe("IF-2c: the issuedEditBy setting", () => {
  it("is a TENANT-only, account-admin, server-side enum defaulting to staff (W-2915)", () => {
    const e = (POLICY_REGISTRY as readonly PolicyEntry<unknown>[]).find((x) => x.key === KEY);
    expect(e).toMatchObject({
      group: "ADMIN",
      kind: "enum",
      default: "staff",
      scopes: ["TENANT"],
      clientVisible: false,
    });
    expect(e!.schema.safeParse("admins-and-finance").success).toBe(true);
    expect(e!.schema.safeParse("admins").success).toBe(true);
    expect(e!.schema.safeParse("everyone").success).toBe(false);
  });

  it("an operator changes the setting: 403 (the roles guard refuses PUT /policies/:key)", () => {
    const guard = new RolesGuard(new Reflector());
    expect(guard.canActivate(putAs("OPERATOR"))).toBe(false);
    expect(guard.canActivate(putAs("DRIVER"))).toBe(false);
    expect(guard.canActivate(putAs("TENANT_ADMIN"))).toBe(true);
  });

  it("an admin changes it: one audit row with before and after", async () => {
    const previous = {
      id: "old-row",
      key: KEY,
      scopeType: "TENANT",
      scopeId: null,
      value: "admins",
    };
    const tx = {
      policyValue: {
        findMany: jest.fn().mockResolvedValue([previous]),
        create: jest.fn(async ({ data }: any) => ({ id: "new-row", ...data })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      auditLog: { create: jest.fn().mockResolvedValue({}) },
    };
    const prisma = {
      policyValue: { findMany: jest.fn().mockResolvedValue([]) },
      tenantTransaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
      getTenantId: jest.fn().mockReturnValue(T),
    };
    await new PolicyService(prisma as never).set({
      actorKind: "customer",
      tenantId: T,
      key: KEY,
      scopeType: "TENANT",
      scopeId: null,
      value: "admins-and-finance",
      reason: "Finance staff correct invoices",
      actor: { id: "admin-1", name: "admin", impersonatedBy: null },
    });
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: T,
      userId: "admin-1",
      action: "policy.set",
      meta: { key: KEY, old: "admins", new: "admins-and-finance" },
    });
  });
});
