import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative, sep } from "path";
import { OperatorPermissionGroup, UserRole } from "@prisma/client";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { createMockPrisma } from "../../testing/prisma-mock";
import {
  ALL_PERMISSION_GROUPS,
  OperatorPermissionsService,
  PERMISSIONS_MODE,
  groupsFromDenied,
} from "./operator-permissions.service";
import {
  permissionDeniedException,
  permissionsVersionConflictException,
} from "./permission-errors";
import { costVisibleFor } from "../../common/cost-read-viewer";
import { operatorDeniedGroups } from "./operator-denied-groups";
import { priceEditAllowedFor } from "./price-edit";
import {
  OPERATOR_DEFAULT_DENIED_GROUPS,
  OPERATOR_GRANT_REQUIRED_GROUPS,
  operatorEntryStamp,
} from "./operator-default-denied";

const ALL = Object.values(OperatorPermissionGroup);
/** What an operator with no deny entries holds: every group but the grant-required PAYMENT_SPLIT (no record = denied). */
const HELD = ALL.filter((g) => g !== "PAYMENT_SPLIT");

describe("groupsFromDenied", () => {
  it("an empty, null or undefined deny list means every group but the grant-required ones", () => {
    expect(groupsFromDenied([])).toEqual(HELD);
    expect(groupsFromDenied(null)).toEqual(HELD);
    expect(groupsFromDenied(undefined)).toEqual(HELD);
    expect(ALL).toHaveLength(12); // SA-1050 added BAD_DEBT, W-1496 T3a COUNTER, W-1469 H-4a PAYMENT_SPLIT
  });

  it("removes exactly the denied groups and keeps the display order", () => {
    expect(groupsFromDenied(["FINANCE", "ORDERS"])).toEqual([
      "DISPATCH",
      "CUSTOMERS",
      "CATALOG",
      "PRICING",
      "REGULATED",
      "NOTIFICATIONS",
      "REPORTS",
      "BAD_DEBT",
      "COUNTER",
    ]);
  });

  it("denying every group leaves none", () => {
    expect(groupsFromDenied(ALL)).toEqual([]);
  });

  it("ignores a duplicate and an unknown value in the deny list", () => {
    expect(groupsFromDenied(["ORDERS", "ORDERS"]).length).toBe(10);
    expect(groupsFromDenied(["NOT_A_GROUP" as OperatorPermissionGroup])).toEqual(HELD);
  });

  it("does not mutate its input and returns a fresh array", () => {
    const denied: OperatorPermissionGroup[] = ["PRICING"];
    const out = groupsFromDenied(denied);
    expect(denied).toEqual(["PRICING"]);
    out.pop();
    expect(groupsFromDenied(denied)).toHaveLength(10);
    expect(ALL_PERMISSION_GROUPS).toHaveLength(12);
  });
});

describe("OperatorPermissionsService.effective", () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: OperatorPermissionsService;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new OperatorPermissionsService(prisma as any);
  });

  it.each([UserRole.TENANT_ADMIN, UserRole.SUPER_ADMIN])(
    "%s holds every group at version 0 with no database read",
    async (role) => {
      const out = await service.effective({ sub: "u1", tenantId: "t1", role });
      expect(out).toEqual({ groups: ALL, version: 0 });
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.forTenant).not.toHaveBeenCalled();
    },
  );

  it("an admin's groups are a copy: mutating them never changes the shared list", async () => {
    const a = await service.effective({ sub: "u1", tenantId: "t1", role: UserRole.TENANT_ADMIN });
    a.groups.length = 0;
    expect(ALL_PERMISSION_GROUPS).toHaveLength(12);
  });

  it("an operator with an empty deny list holds every group but PAYMENT_SPLIT and reports the stored version", async () => {
    prisma.user.findFirst.mockResolvedValue({ deniedPermissionGroups: [], permissionsVersion: 3 });
    const out = await service.effective({ sub: "op1", tenantId: "t1", role: UserRole.OPERATOR });
    expect(out).toEqual({ groups: HELD, version: 3 });
  });

  it("an operator holds every group minus the denied ones", async () => {
    prisma.user.findFirst.mockResolvedValue({
      deniedPermissionGroups: ["PRICING", "FINANCE"],
      permissionsVersion: 7,
    });
    const out = await service.effective({ sub: "op1", tenantId: "t1", role: UserRole.OPERATOR });
    expect(out.version).toBe(7);
    expect(out.groups).toEqual(HELD.filter((g) => g !== "PRICING" && g !== "FINANCE"));
  });

  it("an operator whose row is missing (deleted, or another tenant's id) holds no groups", async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    const out = await service.effective({ sub: "ghost", tenantId: "t1", role: UserRole.OPERATOR });
    expect(out).toEqual({ groups: [], version: 0 });
  });

  it("reads the row on the BASE client, scoped by id + tenantId + not-deleted, selecting only the four columns", async () => {
    prisma.user.findFirst.mockResolvedValue({ deniedPermissionGroups: [], permissionsVersion: 0 });
    await service.effective({ sub: "op1", tenantId: "t9", role: UserRole.OPERATOR });
    expect(prisma.user.findFirst).toHaveBeenCalledTimes(1);
    expect(prisma.user.findFirst).toHaveBeenCalledWith({
      where: { id: "op1", tenantId: "t9", deletedAt: null },
      select: {
        deniedPermissionGroups: true,
        permissionsVersion: true,
        deniedCapabilities: true,
        grantedCapabilities: true,
      },
    });
    // The tenant-scoped client shares its model mocks with the base client, so assert it was never asked for.
    expect(prisma.forTenant).not.toHaveBeenCalled();
  });

  it("does not rely on the tenant context: it runs, with the tenantId from the principal, when no tenant ALS store is set", async () => {
    const ctx = new TenantContextService();
    expect(ctx.getOrNull()).toBeNull(); // nothing initialised on this async chain
    prisma.user.findFirst.mockResolvedValue({
      deniedPermissionGroups: ["REPORTS"],
      permissionsVersion: 1,
    });
    const out = await service.effective({ sub: "op1", tenantId: "t1", role: UserRole.OPERATOR });
    expect(out.groups).not.toContain("REPORTS");
    const call = prisma.user.findFirst.mock.calls[0][0] as { where: { tenantId: string } };
    expect(call.where.tenantId).toBe("t1");
  });

  it("an operator token with no tenant holds no groups and reads nothing", async () => {
    const out = await service.effective({ sub: "op1", tenantId: null, role: UserRole.OPERATOR });
    expect(out).toEqual({ groups: [], version: 0 });
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it.each([UserRole.DRIVER, UserRole.CUSTOMER])(
    "%s holds no groups and reads nothing",
    async (role) => {
      const out = await service.effective({ sub: "u1", tenantId: "t1", role });
      expect(out).toEqual({ groups: [], version: 0 });
      expect(prisma.user.findFirst).not.toHaveBeenCalled();
    },
  );

  it("an unknown role holds no groups", async () => {
    const out = await service.effective({
      sub: "u1",
      tenantId: "t1",
      role: "AGENT" as unknown as UserRole,
    });
    expect(out).toEqual({ groups: [], version: 0 });
  });
});

describe("OperatorPermissionsService.mine (the /me payload)", () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: OperatorPermissionsService;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new OperatorPermissionsService(prisma as any);
  });

  it("always reports shadow mode in this release", async () => {
    expect(PERMISSIONS_MODE).toBe("shadow");
    const out = await service.mine({ sub: "u1", tenantId: "t1", role: UserRole.TENANT_ADMIN });
    expect(out.mode).toBe("shadow");
  });

  it("account admin: every group, isAccountAdmin true, version 0", async () => {
    const out = await service.mine({ sub: "u1", tenantId: "t1", role: UserRole.TENANT_ADMIN });
    expect(out).toEqual({
      role: "TENANT_ADMIN",
      isAccountAdmin: true,
      groups: ALL,
      version: 0,
      mode: "shadow",
      priceEditAllowed: true,
    });
  });

  it("operator: groups from the row, isAccountAdmin false", async () => {
    prisma.user.findFirst.mockResolvedValue({
      deniedPermissionGroups: ["DISPATCH"],
      permissionsVersion: 2,
    });
    const out = await service.mine({ sub: "op1", tenantId: "t1", role: UserRole.OPERATOR });
    expect(out.isAccountAdmin).toBe(false);
    expect(out.version).toBe(2);
    expect(out.groups).toEqual(HELD.filter((g) => g !== "DISPATCH"));
  });

  it.each([
    ["INVOICES_ONLY", "ALL_EXCEPT_INVOICING"],
    ["INVOICES_AND_PAYMENTS", "ALL_EXCEPT_INVOICING_AND_PAYMENTS"],
  ])(
    "%s: no group, whatever the deny list says, and mine() names it (W-3531)",
    async (access, v) => {
      prisma.user.findFirst.mockResolvedValue({
        deniedPermissionGroups: [],
        permissionsVersion: 5,
        deniedCapabilities: [v],
      });
      const op = { sub: "op1", tenantId: "t1", role: UserRole.OPERATOR };
      expect(await service.effective(op)).toEqual({
        groups: [],
        version: 5,
        access,
        priceEditAllowed: false,
      });
      expect(await service.mine(op)).toMatchObject({ groups: [], version: 5, access });
    },
  );

  it("the price switch counts only with a ready-made access (W-3599)", async () => {
    const op = { sub: "op1", tenantId: "t1", role: UserRole.OPERATOR };
    const asks = async (deniedCapabilities: string[], grantedCapabilities: string[]) => {
      const row = { deniedPermissionGroups: ["PRICING"], permissionsVersion: 5 };
      prisma.user.findFirst.mockResolvedValue({ ...row, deniedCapabilities, grantedCapabilities });
      const { priceEditAllowed, groups } = await service.mine(op);
      const server = await priceEditAllowedFor(prisma as any, op, "spec");
      return [priceEditAllowed, server, await costVisibleFor(prisma as any, op), groups.length];
    };
    for (const access of ["ALL_EXCEPT_INVOICING", "ALL_EXCEPT_INVOICING_AND_PAYMENTS"]) {
      expect(await asks([access], ["EDIT_LINE_PRICE"])).toEqual([true, true, false, 0]); // eslint-disable-line no-await-in-loop
      expect(await asks([access], [])).toEqual([false, false, false, 0]); // eslint-disable-line no-await-in-loop
    }
    expect((await asks([], ["EDIT_LINE_PRICE"])).slice(0, 2)).toEqual([false, false]);
  });

  it("nobody else's answer names an access: the payload is the same JSON as before", async () => {
    prisma.user.findFirst.mockResolvedValue({
      deniedPermissionGroups: [],
      permissionsVersion: 1,
      deniedCapabilities: [],
    });
    const mine = await service.mine({ sub: "op1", tenantId: "t1", role: UserRole.OPERATOR });
    expect(JSON.stringify(mine)).not.toContain("access");
  });

  it("driver: no groups, isAccountAdmin false", async () => {
    const out = await service.mine({ sub: "d1", tenantId: "t1", role: UserRole.DRIVER });
    expect(out).toEqual({
      role: "DRIVER",
      isAccountAdmin: false,
      groups: [],
      version: 0,
      mode: "shadow",
      priceEditAllowed: false,
    });
  });
});

describe("permission error helpers", () => {
  it("permissionDeniedException is a 403 carrying the code and the groups that would have opened it", () => {
    const err = permissionDeniedException(["FINANCE", "ORDERS"]);
    expect(err.getStatus()).toBe(403);
    expect(err.getResponse()).toMatchObject({
      code: API_ERROR_CODES.PERMISSION_DENIED,
      groups: ["FINANCE", "ORDERS"],
    });
  });

  it("permissionsVersionConflictException is a 409 carrying the code and the current version", () => {
    const err = permissionsVersionConflictException(5);
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({
      code: API_ERROR_CODES.PERMISSIONS_VERSION_CONFLICT,
      version: 5,
    });
  });
});

describe("OperatorPermissionsService.hasAny (the guard's any-of)", () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: OperatorPermissionsService;
  const op = { sub: "op1", tenantId: "t1", role: UserRole.OPERATOR };

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new OperatorPermissionsService(prisma as any);
  });

  it("an operator holding any one of the named groups passes", async () => {
    prisma.user.findFirst.mockResolvedValue({
      deniedPermissionGroups: ["ORDERS"],
      permissionsVersion: 1,
    });
    await expect(service.hasAny(op, ["ORDERS", "FINANCE"])).resolves.toBe(true);
  });

  it("an operator denied every named group does not pass", async () => {
    prisma.user.findFirst.mockResolvedValue({
      deniedPermissionGroups: ["ORDERS", "FINANCE"],
      permissionsVersion: 1,
    });
    await expect(service.hasAny(op, ["ORDERS", "FINANCE"])).resolves.toBe(false);
  });

  it("a stale session (row missing) holds none, and an empty group list is never satisfied", async () => {
    prisma.user.findFirst.mockResolvedValue(null);
    await expect(service.hasAny(op, ["ORDERS"])).resolves.toBe(false);
    prisma.user.findFirst.mockResolvedValue({ deniedPermissionGroups: [], permissionsVersion: 1 });
    await expect(service.hasAny(op, [])).resolves.toBe(false);
  });

  it("an admin passes every group with no database read", async () => {
    await expect(
      service.hasAny({ sub: "a", tenantId: "t1", role: UserRole.TENANT_ADMIN }, ["REGULATED"]),
    ).resolves.toBe(true);
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });

  it("a lookup error propagates (the guard decides what a failure means)", async () => {
    prisma.user.findFirst.mockRejectedValue(new Error("db down"));
    await expect(service.hasAny(op, ["ORDERS"])).rejects.toThrow("db down");
  });
});

describe("PAYMENT_SPLIT: no grant record = denied, at the check (R-554, R-559)", () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: OperatorPermissionsService;
  const op = { sub: "op1", tenantId: "t1", role: UserRole.OPERATOR };

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new OperatorPermissionsService(prisma as any);
  });

  it("an EXISTING operator whose row has no record for it (empty deny list, never stamped) does not hold it", async () => {
    prisma.user.findFirst.mockResolvedValue({ deniedPermissionGroups: [], permissionsVersion: 4 });
    const out = await service.effective(op);
    expect(out.groups).not.toContain("PAYMENT_SPLIT");
    expect(out.groups).toEqual(ALL.filter((g) => g !== "PAYMENT_SPLIT"));
    await expect(service.hasAny(op, ["PAYMENT_SPLIT"])).resolves.toBe(false);
  });

  it("an operator stamped before the group existed (deny list [BAD_DEBT]) does not hold it either", async () => {
    prisma.user.findFirst.mockResolvedValue({
      deniedPermissionGroups: ["BAD_DEBT"],
      permissionsVersion: 1,
    });
    const out = await service.mine(op);
    expect(out.groups).not.toContain("PAYMENT_SPLIT");
    expect(out.groups).toContain("FINANCE");
  });

  it("the deny-list helper the till and price edit read reports it denied for that operator", async () => {
    prisma.user.findFirst.mockResolvedValue({ deniedPermissionGroups: [], permissionsVersion: 0 });
    await expect(operatorDeniedGroups(prisma as any, op)).resolves.toEqual(["PAYMENT_SPLIT"]);
  });

  it("the account admin still holds it (the admin path never reads a record)", async () => {
    const out = await service.effective({ ...op, role: UserRole.TENANT_ADMIN });
    expect(out.groups).toContain("PAYMENT_SPLIT");
  });

  it("no API source names it outside operator-default-denied.ts: readers use the held-groups check, not the raw deny list", () => {
    // A raw read of `deniedPermissionGroups` for it would treat an existing operator with no record as allowed.
    const SRC = join(__dirname, "..", "..");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (name.endsWith(".ts") && !name.endsWith(".spec.ts")) files.push(p);
      }
    };
    walk(SRC);
    const naming = files
      .filter((p) => readFileSync(p, "utf8").includes("PAYMENT_SPLIT"))
      .map((p) => relative(SRC, p).split(sep).join("/"));
    expect(naming).toEqual(["auth/permissions/operator-default-denied.ts"]);
  });

  it("is in the default-denied list and in the grant-required list the check applies", () => {
    expect([...OPERATOR_DEFAULT_DENIED_GROUPS]).toContain("PAYMENT_SPLIT");
    expect([...OPERATOR_GRANT_REQUIRED_GROUPS]).toEqual(["PAYMENT_SPLIT"]);
  });
});

describe("operatorEntryStamp: what a row entering OPERATOR gets pushed onto its deny list (SA-1050 A-5)", () => {
  it("an empty list gets BAD_DEBT only: a grant-required group is never stamped, the check denies it (R-559)", () => {
    expect(operatorEntryStamp([])).toEqual(["BAD_DEBT"]);
  });

  it("a list that already denies BAD_DEBT gets nothing, so the version does not move", () => {
    expect(operatorEntryStamp(["BAD_DEBT"])).toEqual([]);
    expect(operatorEntryStamp(["ORDERS", "BAD_DEBT"])).toEqual([]);
  });

  it("no stamp ever carries a grant-required group, whatever the row denies", () => {
    for (const denied of [[], ["ORDERS"], ["BAD_DEBT"], ALL] as OperatorPermissionGroup[][]) {
      for (const g of OPERATOR_GRANT_REQUIRED_GROUPS)
        expect(operatorEntryStamp(denied)).not.toContain(g);
    }
  });
});
