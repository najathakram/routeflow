import { ForbiddenException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import {
  AUDIT_ENTITY_TYPE_VALUES,
  AUDIT_EVENT_REGISTRY,
  type AuditEventRule,
} from "./audit-event-registry";
import {
  AUDIT_READ_ACCESS_BY_ENTITY,
  AuditController,
  assertMayReadHistory,
} from "./audit.controller";
import { validate } from "class-validator";
import { AuditHistoryQueryDto } from "./dto/audit-history-query.dto";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";

/**
 * W-1504 PR-7a-2 (R13; T32 unit half): History's read access comes from the registry and is enforced in the handler,
 * whatever the global permissions mode. The DB half (`audit.controller.db.spec.ts`) drives the real guards over HTTP.
 */
const user = (role: UserRole, tenantId: string | null = "t1") =>
  ({ sub: "u1", tenantId, role }) as never;
/** A PrismaService stand-in whose operator row denies `denied`. */
const prismaDenying = (...denied: string[]) =>
  ({
    user: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ deniedPermissionGroups: denied, permissionsVersion: 1 }),
    },
  }) as never;

describe("audit history read access (R13)", () => {
  it("every entity type has exactly one read access across its registry rows", () => {
    const seen = new Map<string, string>();
    for (const r of Object.values(AUDIT_EVENT_REGISTRY as Record<string, AuditEventRule>)) {
      const key = JSON.stringify(r.readAccess);
      expect([r.entityType, seen.get(r.entityType) ?? key]).toEqual([r.entityType, key]);
      seen.set(r.entityType, key);
    }
    expect(Object.keys(AUDIT_READ_ACCESS_BY_ENTITY).sort()).toEqual(
      [...AUDIT_ENTITY_TYPE_VALUES].sort(),
    );
  });

  it("GET /audit/history takes no Order: no screen shows an order's own history", async () => {
    const problems = (entityType: string) =>
      validate(Object.assign(new AuditHistoryQueryDto(), { entityType, entityId: "x" }));
    expect(await problems("invoice")).toEqual([]);
    expect((await problems("Order")).map((p) => p.property)).toEqual(["entityType"]);
  });

  it("a tenant admin reads every record type with no permissions read", async () => {
    const prisma = prismaDenying("FINANCE", "CATALOG");
    for (const t of AUDIT_ENTITY_TYPE_VALUES)
      await expect(
        assertMayReadHistory(prisma, user(UserRole.TENANT_ADMIN), t),
      ).resolves.toBeUndefined();
    expect((prisma as any).user.findFirst).not.toHaveBeenCalled();
  });

  it("an operator with FINANCE on reads an invoice; with FINANCE off gets 403 naming FINANCE", async () => {
    await expect(
      assertMayReadHistory(prismaDenying("BAD_DEBT"), user(UserRole.OPERATOR), "invoice"),
    ).resolves.toBeUndefined();
    const denied = assertMayReadHistory(
      prismaDenying("FINANCE"),
      user(UserRole.OPERATOR),
      "invoice",
    );
    await expect(denied).rejects.toBeInstanceOf(ForbiddenException);
    await expect(denied).rejects.toMatchObject({ response: { groups: ["FINANCE"] } });
  });

  it("an operator with CATALOG off cannot read a product's history, but still reads an invoice", async () => {
    const prisma = prismaDenying("CATALOG");
    await expect(
      assertMayReadHistory(prisma, user(UserRole.OPERATOR), "Product"),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      assertMayReadHistory(prisma, user(UserRole.OPERATOR), "invoice"),
    ).resolves.toBeUndefined();
  });

  it("a customer's History opens for whoever may open customers, with or without price access", async () => {
    const noPrices = prismaDenying("CATALOG", "FINANCE");
    await expect(
      assertMayReadHistory(noPrices, user(UserRole.OPERATOR), "Customer"),
    ).resolves.toBeUndefined();
    // the price lines keep their rule
    await expect(
      assertMayReadHistory(noPrices, user(UserRole.OPERATOR), "Product"),
    ).rejects.toMatchObject({ response: { groups: ["CATALOG"] } });
    await expect(
      assertMayReadHistory(prismaDenying("CUSTOMERS"), user(UserRole.OPERATOR), "Customer"),
    ).rejects.toMatchObject({ response: { groups: ["CUSTOMERS"] } });
    // the route's own guard lets the group through
    expect(Reflect.getMetadata(PERMISSION_KEY, AuditController.prototype.history)).toContain(
      "CUSTOMERS",
    );
  });

  it.each(["User", "SystemConfig", "tenant", "StaffRole"] as const)(
    "an operator never reads %s history (tenant admin only)",
    async (t) => {
      await expect(
        assertMayReadHistory(prismaDenying(), user(UserRole.OPERATOR), t),
      ).rejects.toBeInstanceOf(ForbiddenException);
    },
  );

  it.each([UserRole.CUSTOMER, UserRole.DRIVER])("a %s is refused before any read", async (role) => {
    const prisma = prismaDenying();
    await expect(assertMayReadHistory(prisma, user(role), "invoice")).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect((prisma as any).user.findFirst).not.toHaveBeenCalled();
  });

  it("a token with no tenant is refused", async () => {
    await expect(
      assertMayReadHistory(prismaDenying(), user(UserRole.SUPER_ADMIN, null), "invoice"),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
