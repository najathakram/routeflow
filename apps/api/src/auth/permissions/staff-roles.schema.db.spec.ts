/**
 * W-1496 T3a-1 (T2-T6), real Postgres: the staff-role and saved-layout tables as migration 20261201000100 leaves them. Nothing in the
 * app reads or writes these tables yet; this proves the database alone refuses a bad row.
 *
 * Runs only under `npm run local:test:db` (a fresh database, every migration applied). Throwaway `qa-*` tenants, acme names.
 */
import { spawnSync } from "child_process";
import * as path from "path";
import { randomUUID } from "crypto";
import { UserRole } from "@prisma/client";
import { PrismaService } from "../../prisma/prisma.service";
import { TenantContextService } from "../../tenant/tenant-context.service";
import { describeDb, requireLocalDatabaseUrl } from "../../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN_SUFFIX = randomUUID().slice(0, 8);
const CHECK_FAILED = /capabilities_disjoint|check constraint/i;

describeDb(
  "StaffRole / SurfaceLayout / User capability columns — real Postgres (W-1496 T3a)",
  () => {
    let prisma: PrismaService;
    let tenantId: string;

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      prisma = new PrismaService(new TenantContextService());
      await prisma.$connect();
      const slug = assertTestTenant(`qa-roles-${RUN_SUFFIX}`, "staff-roles.schema.db.spec.ts");
      const tenant = await prisma.tenant.create({ data: { slug, name: `Acme roles ${slug}` } });
      tenantId = tenant.id;
    });

    afterAll(async () => {
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.staffRole.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.surfaceLayout.deleteMany({ where: { tenantId } }).catch(() => undefined);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
      await prisma?.$disconnect();
    });

    const role = (name: string, over: Record<string, unknown> = {}) =>
      prisma.staffRole.create({ data: { tenantId, name, ...over } as never });
    // A user is created unlinked (the trigger refuses an INSERT that carries a link); a link in `over` is written afterwards as the
    // scalar staffRoleId, the only shape the app may use.
    const operator = async (tag: string, over: Record<string, unknown> = {}) => {
      const { staffRoleId, ...rest } = over as { staffRoleId?: string };
      const u = await prisma.user.create({
        data: {
          tenantId,
          role: UserRole.OPERATOR,
          username: `roles-${tag}-${RUN_SUFFIX}`,
          email: `roles-${tag}-${RUN_SUFFIX}@example.test`,
          ...rest,
        } as never,
      });
      if (staffRoleId === undefined) return u;
      return prisma.user.update({ where: { id: u.id }, data: { staffRoleId } });
    };

    it("T2: two roles with one name in one tenant are refused (unique); overlapping capability lists are refused (CHECK)", async () => {
      await role("Warehouse");
      await expect(role("Warehouse")).rejects.toMatchObject({ code: "P2002" });
      await expect(
        role("Overlap", { deniedCapabilities: ["a", "b"], grantedCapabilities: ["b"] }),
      ).rejects.toThrow(CHECK_FAILED);
      // disjoint lists are fine
      await expect(
        role("Disjoint", { deniedCapabilities: ["a"], grantedCapabilities: ["b"] }),
      ).resolves.toMatchObject({ name: "Disjoint" });
    });

    it("T3: a user with one capability both denied and granted is refused (CHECK)", async () => {
      await expect(
        operator("both", { deniedCapabilities: ["a"], grantedCapabilities: ["a"] }),
      ).rejects.toThrow(CHECK_FAILED);
      const u = await operator("ok", { deniedCapabilities: ["a"], grantedCapabilities: ["b"] });
      await expect(
        prisma.user.update({ where: { id: u.id }, data: { grantedCapabilities: ["a"] } }),
      ).rejects.toThrow(CHECK_FAILED);
    });

    it("T4: deleting a role a user is linked to is REFUSED (FK), and nothing on the user changes; unlinked, it deletes", async () => {
      const r = await role("Counter clerks");
      const u = await operator("linked", {
        staffRoleId: r.id,
        staffRoleBasisName: "Counter clerks",
        deniedCapabilities: ["x"],
        grantedCapabilities: ["y"],
        deniedPermissionGroups: ["BAD_DEBT", "FINANCE"],
      });
      expect(u.staffRoleId).toBe(r.id);
      await expect(prisma.staffRole.delete({ where: { id: r.id } })).rejects.toThrow(
        /foreign key|violat|Foreign key/i,
      );
      const after = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
      expect(after.staffRoleId).toBe(r.id);
      expect(after.tenantId).toBe(tenantId);
      expect(after.deniedCapabilities).toEqual(["x"]);
      expect(after.deniedPermissionGroups).toEqual(["BAD_DEBT", "FINANCE"]);
      // T3c's shape: clear the link (writing the basis name), then the role can go
      await prisma.user.update({ where: { id: u.id }, data: { staffRoleId: null } });
      await expect(prisma.staffRole.delete({ where: { id: r.id } })).resolves.toBeDefined();
    });

    it("changing a linked role's tenantId is refused (ON UPDATE RESTRICT) and never moves the user to another business", async () => {
      const slug = assertTestTenant(`qa-roles-c-${RUN_SUFFIX}`, "staff-roles.schema.db.spec.ts");
      const other = await prisma.tenant.create({ data: { slug, name: `Acme third ${slug}` } });
      try {
        const r = await role("Pinned");
        const u = await operator("pinned", { staffRoleId: r.id });
        await expect(
          prisma.staffRole.update({ where: { id: r.id }, data: { tenantId: other.id } }),
        ).rejects.toThrow(/foreign key|violat|Foreign key/i);
        const after = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
        expect(after.tenantId).toBe(tenantId);
        expect(after.staffRoleId).toBe(r.id);
        await prisma.user.update({ where: { id: u.id }, data: { staffRoleId: null } });
      } finally {
        await prisma.tenant.delete({ where: { id: other.id } }).catch(() => undefined);
      }
    });

    it("a user can never link a role of another business (composite FK on tenantId + id)", async () => {
      const slug = assertTestTenant(`qa-roles-b-${RUN_SUFFIX}`, "staff-roles.schema.db.spec.ts");
      const other = await prisma.tenant.create({ data: { slug, name: `Acme other ${slug}` } });
      try {
        const foreign = await prisma.staffRole.create({
          data: { tenantId: other.id, name: "Foreign" },
        });
        await expect(operator("cross", { staffRoleId: foreign.id })).rejects.toThrow(
          /foreign key|violat|Foreign key/i,
        );
        await prisma.staffRole.delete({ where: { id: foreign.id } });
      } finally {
        await prisma.tenant.delete({ where: { id: other.id } }).catch(() => undefined);
      }
    });

    describe("a user's business never changes through the role link (trigger User_staffRole_tenant_lock)", () => {
      const LOCKED = /user_staff_role_tenant_lock/;
      let otherId: string;
      let foreignRoleId: string;

      beforeAll(async () => {
        const slug = assertTestTenant(`qa-roles-d-${RUN_SUFFIX}`, "staff-roles.schema.db.spec.ts");
        otherId = (await prisma.tenant.create({ data: { slug, name: `Acme fourth ${slug}` } })).id;
        foreignRoleId = (
          await prisma.staffRole.create({ data: { tenantId: otherId, name: "Foreign link" } })
        ).id;
      });

      afterAll(async () => {
        await prisma.user.deleteMany({ where: { tenantId: otherId } }).catch(() => undefined);
        await prisma.staffRole.deleteMany({ where: { tenantId: otherId } }).catch(() => undefined);
        await prisma.tenant.delete({ where: { id: otherId } }).catch(() => undefined);
      });

      const unchanged = async (id: string, staffRoleId: string | null) => {
        const after = await prisma.user.findUniqueOrThrow({ where: { id } });
        expect(after.tenantId).toBe(tenantId);
        expect(after.staffRoleId).toBe(staffRoleId);
      };

      it("a relation connect to another business's role is refused, for an unlinked and a linked user", async () => {
        const free = await operator("connect-free");
        await expect(
          prisma.user.update({
            where: { id: free.id },
            data: { staffRole: { connect: { id: foreignRoleId } } },
          }),
        ).rejects.toThrow(LOCKED);
        await unchanged(free.id, null);

        const own = await role("Own link");
        const linked = await operator("connect-linked", { staffRoleId: own.id });
        await expect(
          prisma.user.update({
            where: { id: linked.id },
            data: { staffRole: { connect: { id: foreignRoleId } } },
          }),
        ).rejects.toThrow(LOCKED);
        await unchanged(linked.id, own.id);
        await prisma.user.update({ where: { id: linked.id }, data: { staffRoleId: null } });
      });

      it("a relation connect from the role side is refused the same way", async () => {
        const u = await operator("connect-from-role");
        await expect(
          prisma.staffRole.update({
            where: { id: foreignRoleId },
            data: { users: { connect: { id: u.id } } },
          }),
        ).rejects.toThrow(LOCKED);
        await unchanged(u.id, null);
      });

      it("a relation disconnect on a linked user is refused (it would clear the tenant too); the scalar clear works", async () => {
        const own = await role("Disconnect");
        const u = await operator("disconnect", { staffRoleId: own.id });
        await expect(
          prisma.user.update({ where: { id: u.id }, data: { staffRole: { disconnect: true } } }),
        ).rejects.toThrow(LOCKED);
        await unchanged(u.id, own.id);
        await prisma.user.update({ where: { id: u.id }, data: { staffRoleId: null } });
        await unchanged(u.id, null);
      });

      it("a relation disconnect on an UNLINKED user is refused too (it would clear the tenant), as is any direct tenantId = NULL", async () => {
        const u = await operator("disconnect-free");
        await expect(
          prisma.user.update({ where: { id: u.id }, data: { staffRole: { disconnect: true } } }),
        ).rejects.toThrow(LOCKED);
        await unchanged(u.id, null);
        await expect(
          prisma.$executeRaw`UPDATE "User" SET "tenantId" = NULL WHERE "id" = ${u.id}`,
        ).rejects.toThrow(LOCKED);
        await unchanged(u.id, null);
      });

      it("a create that carries a link is refused, however it is written (a relation connect takes the role's business)", async () => {
        const own = await role("Create link");
        const shapes: Record<string, Record<string, unknown>> = {
          // without the lock this lands the user in the ROLE's business, not the one it connects
          "tenant connect + foreign role connect": {
            tenant: { connect: { id: tenantId } },
            staffRole: { connect: { id: foreignRoleId } },
          },
          "foreign role connect alone": { staffRole: { connect: { id: foreignRoleId } } },
          "own role as the scalar": { tenantId, staffRoleId: own.id },
        };
        for (const [shape, extra] of Object.entries(shapes)) {
          const username = `roles-create-${shape.replace(/\W+/g, "-")}-${RUN_SUFFIX}`;
          await expect(
            prisma.user.create({
              data: {
                role: UserRole.OPERATOR,
                username,
                email: `${username}@example.test`,
                ...extra,
              } as never,
            }),
          ).rejects.toThrow(LOCKED);
          expect(await prisma.user.count({ where: { username } })).toBe(0);
        }
      });

      it("a tenant hard delete still clears its users' tenantId (the ON DELETE SET NULL cascade passes the lock)", async () => {
        const slug = assertTestTenant(`qa-roles-e-${RUN_SUFFIX}`, "staff-roles.schema.db.spec.ts");
        const gone = await prisma.tenant.create({ data: { slug, name: `Acme fifth ${slug}` } });
        const u = await prisma.user.create({
          data: {
            tenantId: gone.id,
            role: UserRole.OPERATOR,
            username: `roles-cascade-${RUN_SUFFIX}`,
            email: `roles-cascade-${RUN_SUFFIX}@example.test`,
          } as never,
        });
        try {
          await prisma.tenant.delete({ where: { id: gone.id } });
          const after = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
          expect(after.tenantId).toBeNull();
          expect(after.staffRoleId).toBeNull();
        } finally {
          await prisma.user.delete({ where: { id: u.id } }).catch(() => undefined);
          await prisma.tenant.delete({ where: { id: gone.id } }).catch(() => undefined);
        }
      });

      it("scalar writes: a foreign role id is refused (FK), moving a linked user is refused, an own role links", async () => {
        const u = await operator("scalar");
        await expect(
          prisma.user.update({ where: { id: u.id }, data: { staffRoleId: foreignRoleId } }),
        ).rejects.toThrow(/foreign key|violat|Foreign key/i);
        await expect(
          prisma.user.update({
            where: { id: u.id },
            data: { tenantId: otherId, staffRoleId: foreignRoleId },
          }),
        ).rejects.toThrow(LOCKED);
        await unchanged(u.id, null);
        const own = await role("Scalar own");
        await prisma.user.update({ where: { id: u.id }, data: { staffRoleId: own.id } });
        await unchanged(u.id, own.id);
        await expect(
          prisma.$executeRaw`UPDATE "User" SET "tenantId" = NULL WHERE "id" = ${u.id}`,
        ).rejects.toThrow(LOCKED);
        await unchanged(u.id, own.id);
        await prisma.user.update({ where: { id: u.id }, data: { staffRoleId: null } });
      });

      it("an unlinked user's tenantId still changes as before (the lock is about the link only)", async () => {
        const u = await operator("unlinked-move");
        await prisma.user.update({ where: { id: u.id }, data: { tenantId: otherId } });
        const after = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
        expect(after.tenantId).toBe(otherId);
        expect(after.staffRoleId).toBeNull();
      });
    });

    it("a user with a role link but no tenant is refused (the lock refuses any linked INSERT; the CHECK stands behind it, since a NULL tenantId would skip the composite FK)", async () => {
      const r = await role("Tenantless");
      await expect(
        prisma.$executeRaw`INSERT INTO "User" ("id","email","username","role","staffRoleId","updatedAt")
        VALUES (${randomUUID()}, ${`nt-${RUN_SUFFIX}@example.test`}, ${`nt-${RUN_SUFFIX}`}, 'OPERATOR', ${r.id}, now())`,
      ).rejects.toThrow(
        /user_staff_role_tenant_lock|staffRoleId_tenant_chk|check constraint|foreign key/i,
      );
    });

    it("UPDATE a tenantless user's staffRoleId -> refused by User_staffRoleId_tenant_chk", async () => {
      // the CHECK is the only guard on this path: the lock passes (tenantId stays NULL) and the MATCH SIMPLE key skips a NULL
      const r = await role("Tenantless update");
      const tenantless = await prisma.user.create({
        data: {
          role: UserRole.OPERATOR,
          username: `nt-upd-${RUN_SUFFIX}`,
          email: `nt-upd-${RUN_SUFFIX}@example.test`,
        } as never,
      });
      try {
        await expect(
          prisma.user.update({ where: { id: tenantless.id }, data: { staffRoleId: r.id } }),
        ).rejects.toThrow(/staffRoleId_tenant_chk/);
        const after = await prisma.user.findUniqueOrThrow({ where: { id: tenantless.id } });
        expect(after.staffRoleId).toBeNull();
      } finally {
        await prisma.user.delete({ where: { id: tenantless.id } }).catch(() => undefined);
      }
    });

    it("a TENANT layout whose scopeId is not its own tenantId is refused (CHECK); ROLE and USER rows take any text", async () => {
      await expect(
        prisma.surfaceLayout.create({
          data: { tenantId, surface: "NAV", scope: "TENANT", scopeId: "someone-else", doc: {} },
        }),
      ).rejects.toThrow(/tenant_scope_chk|check constraint/i);
      await expect(
        prisma.surfaceLayout.create({
          data: { tenantId, surface: "NAV", scope: "ROLE", scopeId: "builtin:OPERATOR", doc: {} },
        }),
      ).resolves.toBeDefined();
    });

    it("T5: a new role defaults to deniedGroups {BAD_DEBT}, empty capability lists and version 0", async () => {
      const r = await role("Defaults");
      expect(r.deniedGroups).toEqual(["BAD_DEBT"]);
      expect(r.deniedCapabilities).toEqual([]);
      expect(r.grantedCapabilities).toEqual([]);
      expect(r.version).toBe(0);
      const u = await operator("defaults");
      expect(u.staffRoleId).toBeNull();
      expect(u.deniedCapabilities).toEqual([]);
      expect(u.grantedCapabilities).toEqual([]);
    });

    it("T6: two TENANT layouts for one (tenant, NAV) with scopeId = tenantId are refused (unique)", async () => {
      const layout = () =>
        prisma.surfaceLayout.create({
          data: { tenantId, surface: "NAV", scope: "TENANT", scopeId: tenantId, doc: { v: 1 } },
        });
      const first = await layout();
      expect(first.version).toBe(0);
      await expect(layout()).rejects.toMatchObject({ code: "P2002" });
      // a different surface, or a different scope id, is a different key
      await expect(
        prisma.surfaceLayout.create({
          data: { tenantId, surface: "DASHBOARD", scope: "TENANT", scopeId: tenantId, doc: {} },
        }),
      ).resolves.toBeDefined();
    });

    it("COUNTER is a stored value of OperatorPermissionGroup", async () => {
      const u = await operator("counter", { deniedPermissionGroups: ["COUNTER"] });
      expect(u.deniedPermissionGroups).toEqual(["COUNTER"]);
    });

    it("the census script's SQL runs read-only against this schema and prints counts by class", async () => {
      await operator("census", { deniedPermissionGroups: ["ORDERS", "FINANCE"] });
      const res = spawnSync(
        process.execPath,
        [path.resolve(__dirname, "../../../scripts/census-operator-deny-lists-w1496.mjs")],
        { encoding: "utf8", env: process.env },
      );
      expect(res.status).toBe(0);
      const out = JSON.parse(res.stdout);
      const testOps = out.q1.find((r: any) => r.tenant_class === "test" && r.role === "OPERATOR");
      expect(Number(testOps.orders_denied)).toBeGreaterThanOrEqual(1);
      expect(
        out.q2.some((r: any) => r.tenant_class === "test" && r.shape === "FINANCE,ORDERS"),
      ).toBe(true);
      expect(out.q1.some((r: any) => r.tenant_class === "live")).toBe(false);
      expect(Array.isArray(out.q4) && Array.isArray(out.q5)).toBe(true);
      expect(res.stdout).not.toMatch(new RegExp(RUN_SUFFIX));
    });
  },
);
