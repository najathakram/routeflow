/**
 * Row 562 S2a: the stock reset routes.
 *  - Roles (the inventory.controller.roles.spec pattern): every handler resolves to exactly [OPERATOR]; account admins
 *    pass through the role hierarchy, a DRIVER never reaches it. The permission group is CATALOG.
 *  - T12: the service refuses an OPERATOR's "All products" BEFORE it reads anything (fail closed), and a DRIVER token
 *    that somehow reached it is refused for every scope.
 *  - Parity: the API's literal copies of the shared constants equal `@routeflow/types`.
 *  - No writer: the reset preview files write nothing (no create/update/upsert/delete, no raw SQL, no stock column).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import {
  STOCK_RESET_EXCLUDE_REASONS as SHARED_REASONS,
  STOCK_RESET_LIMITS as SHARED_LIMITS,
  STOCK_RESET_SCOPE_KINDS as SHARED_KINDS,
} from "@routeflow/types";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { StockResetController } from "./stock-reset.controller";
import { StockResetService } from "./stock-reset.service";
import {
  STOCK_RESET_EXCLUDE_REASONS,
  STOCK_RESET_LIMITS,
  STOCK_RESET_SCOPE_KINDS,
} from "./stock-reset-scope";

describe("Row 562 S2a - StockResetController roles", () => {
  const reflector = new Reflector();
  const proto = StockResetController.prototype as Record<string, any>;

  it("preview resolves to exactly [OPERATOR] (no DRIVER)", () => {
    expect(typeof proto.preview).toBe("function");
    expect(
      reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [proto.preview, StockResetController]),
    ).toEqual([UserRole.OPERATOR]);
  });

  it("the class carries the CATALOG permission group", () => {
    const keys = Reflect.getMetadataKeys(StockResetController);
    const values = keys.map((k) => Reflect.getMetadata(k, StockResetController));
    expect(JSON.stringify(values)).toContain("CATALOG");
  });
});

describe("Row 562 S2a - T12 the service refuses before it reads", () => {
  const body = (kind: "all" | "chosen") => ({
    scope: kind === "all" ? { kind } : { kind, categories: ["Snacks"] },
    target: { qty: 0 },
    includeInactive: false,
  });
  const untouched = () => {
    const prisma = {
      getTenantId: jest.fn(() => "t-1"),
      forTenant: jest.fn(() => {
        throw new Error("read before the permission check");
      }),
    };
    return { prisma, svc: new StockResetService(prisma as any) };
  };
  const codeOf = (e: any) => ({ status: e?.getStatus?.(), code: e?.getResponse?.()?.code });

  it.each([
    [UserRole.OPERATOR, "all"],
    [UserRole.DRIVER, "all"],
    [UserRole.DRIVER, "chosen"],
    [UserRole.CUSTOMER, "chosen"],
    ["NOT_A_ROLE", "chosen"],
    [UserRole.SUPER_ADMIN, "all"],
    [UserRole.SUPER_ADMIN, "chosen"],
  ] as const)("%s + %s: 403 RESET_ALL_ADMIN_ONLY, nothing read", async (role, kind) => {
    const { prisma, svc } = untouched();
    const e = await svc.preview({ role, sub: "u-1" } as any, body(kind) as any).catch((x) => x);
    expect(codeOf(e)).toEqual({ status: 403, code: "RESET_ALL_ADMIN_ONLY" });
    expect(prisma.forTenant).not.toHaveBeenCalled();
  });

  it("an admin with no tenant context is refused (never a tenant-less read)", async () => {
    const prisma = { getTenantId: jest.fn(() => null), forTenant: jest.fn() };
    const svc = new StockResetService(prisma as any);
    const e = await svc
      .preview({ role: UserRole.TENANT_ADMIN, sub: "u-1" } as any, body("all") as any)
      .catch((x) => x);
    expect(e?.getStatus?.()).toBe(403);
    expect(prisma.forTenant).not.toHaveBeenCalled();
  });
});

describe("Row 562 S2a - shared constants parity", () => {
  it("the API's copies equal @routeflow/types", () => {
    expect([...STOCK_RESET_SCOPE_KINDS]).toEqual([...SHARED_KINDS]);
    expect([...STOCK_RESET_EXCLUDE_REASONS]).toEqual([...SHARED_REASONS]);
    expect(STOCK_RESET_LIMITS).toEqual(SHARED_LIMITS);
  });
});

describe("Row 562 S2a - the preview writes nothing", () => {
  const files = [
    "stock-reset.service.ts",
    "stock-reset-scope.ts",
    "stock-reset-resolver.ts",
    "stock-reset-reads.ts",
    "stock-reset.controller.ts",
    "../products/effective-category-where.ts",
  ];
  const WRITE =
    /\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(\s*\{|\$executeRaw|\$queryRaw|tenantTransaction|currentStock\s*:(?!\s*true\b)/;

  it.each(files)("%s has no write", (rel) => {
    const src = readFileSync(path.resolve(__dirname, rel), "utf8")
      .split("\n")
      .filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l))
      .join("\n");
    expect(src.match(WRITE)?.[0] ?? null).toBeNull();
  });

  it("mutation-proof: the pattern catches a write", () => {
    expect("db.product.update({".match(WRITE)).not.toBeNull();
    expect("tx.$executeRaw`x`".match(WRITE)).not.toBeNull();
    expect("data: { currentStock: 0 }".match(WRITE)).not.toBeNull();
    expect("select: { currentStock: true }".match(WRITE)).toBeNull();
    expect('createHash("sha256").update(body)'.match(WRITE)).toBeNull();
  });
});

describe("Row 562 S2b - the apply route", () => {
  const reflector = new Reflector();
  const proto = StockResetController.prototype as Record<string, any>;

  it("finish resolves to exactly [OPERATOR] too (the stored scope decides who may finish an All reset)", () => {
    expect(typeof proto.finish).toBe("function");
    expect(
      reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [proto.finish, StockResetController]),
    ).toEqual([UserRole.OPERATOR]);
  });

  it("apply resolves to exactly [OPERATOR] (no DRIVER), the CATALOG group covers it", () => {
    expect(typeof proto.apply).toBe("function");
    expect(
      reflector.getAllAndOverride<UserRole[]>(ROLES_KEY, [proto.apply, StockResetController]),
    ).toEqual([UserRole.OPERATOR]);
  });
});
