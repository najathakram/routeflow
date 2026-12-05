/**
 * W-1504 PR-5b (R10; T21, T22), real Postgres: every staff-account writer in `UsersService` writes one `AuditLog` row
 * per event in its own transaction, with before/after of the changed fields only and the acting user from the request
 * context. A password reset's row carries no secret: no deny-listed key and no hash-shaped value. Red on the base:
 * none of these writers wrote a row. Throwaway `qa-*` tenant. DB lane (`npm run local:test:db`).
 */
import { randomUUID } from "crypto";
import { UserRole, UserStatus } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { runWithImpersonation } from "../tenant/impersonation-context";
import { UsersService } from "./users.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "people-audit.db.spec.ts";
const RUN = randomUUID().slice(0, 8);

describeDb("W-1504 PR-5b: staff-account changes write their audit rows (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let users: UsersService;
  let tenantId: string;
  let adminId: string;
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    // Invite mail is best-effort and swallowed; no transport is needed here.
    users = new UsersService(prisma, {} as never, { get: () => ({}) } as never);
    const slug = assertTestTenant(`qa-people-audit-${RUN}`, SPEC);
    tenantId = (await prisma.tenant.create({ data: { slug, name: `People audit ${slug}` } })).id;
    adminId = (await mkUser("admin", UserRole.TENANT_ADMIN)).id;
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await prisma.passwordResetToken.deleteMany({ where: { user: { tenantId } } });
      await prisma.auditLog.deleteMany({ where: { tenantId } });
      await prisma.driver.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }
    await prisma?.$disconnect();
  }, 120_000);

  function mkUser(name: string, role: UserRole, extra: Record<string, unknown> = {}) {
    const n = `${name}-${++seq}-${RUN}`;
    return prisma.user.create({
      data: {
        tenantId,
        username: n,
        email: `${n}@example.invalid`,
        role,
        status: UserStatus.ACTIVE,
        ...extra,
      },
    });
  }

  /** As the tenant admin, in a request: the interceptor's two contexts. */
  const asAdmin = <T>(fn: () => Promise<T>) =>
    ctx.run(tenantId, () => runWithImpersonation(null, fn, adminId));

  const rowsFor = (userId: string) =>
    prisma.auditLog.findMany({
      where: { tenantId, entityType: "User", entityId: userId },
      orderBy: { createdAt: "asc" },
    });

  it("T21: a role change into OPERATOR writes role-changed and permissions-changed (both arrays, version in refs)", async () => {
    const u = await mkUser("drv", UserRole.DRIVER, { deniedPermissionGroups: [] });
    await asAdmin(() =>
      users.updateUser(u.id, { role: UserRole.OPERATOR } as never, "admin", UserRole.TENANT_ADMIN),
    );
    const rows = await rowsFor(u.id);
    expect(rows.map((r) => r.action)).toEqual(["user.role-changed", "user.permissions-changed"]);
    for (const r of rows) {
      expect(r.userId).toBe(adminId);
      expect(r.impersonatedBy).toBeNull();
      expect(r.meta).toMatchObject({ v: 1, via: "STAFF", reason: null });
    }
    expect(rows[0].meta).toMatchObject({
      before: { role: "DRIVER" },
      after: { role: "OPERATOR" },
      refs: [],
    });
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    const perm = rows[1].meta as any;
    expect(perm.before).toEqual({ deniedPermissionGroups: [] });
    expect(perm.after).toEqual({
      deniedPermissionGroups: [...stored.deniedPermissionGroups].sort(),
    });
    expect(perm.after.deniedPermissionGroups.length).toBeGreaterThan(0);
    expect(perm.refs).toEqual([
      { type: "permissionsVersion", id: String(stored.permissionsVersion) },
    ]);
  });

  it("T21: status, admin flag and driver permit each write one row of their own field; an unchanged save writes none", async () => {
    const u = await mkUser("op", UserRole.OPERATOR);
    await asAdmin(() =>
      users.changeStatus(
        u.id,
        { status: UserStatus.SUSPENDED } as never,
        UserRole.TENANT_ADMIN,
        adminId,
      ),
    );
    await asAdmin(() =>
      users.changeStatus(
        u.id,
        { status: UserStatus.SUSPENDED } as never,
        UserRole.TENANT_ADMIN,
        adminId,
      ),
    );
    await asAdmin(() => users.toggleAdmin(u.id, true));
    await asAdmin(() => users.toggleDriverPermit(u.id, UserRole.TENANT_ADMIN));
    const rows = await rowsFor(u.id);
    expect(rows.map((r) => [r.action, (r.meta as any).before, (r.meta as any).after])).toEqual([
      ["user.status-changed", { status: "ACTIVE" }, { status: "SUSPENDED" }],
      ["user.admin-changed", { isAdmin: false }, { isAdmin: true }],
      ["user.driver-permit-changed", { canActAsDriver: false }, { canActAsDriver: true }],
    ]);
  });

  it("T21: an unlock writes user.unlocked with the counter and the lock time it cleared", async () => {
    const until = new Date(Date.now() + 15 * 60_000);
    const u = await mkUser("locked", UserRole.OPERATOR, {
      failedLoginAttempts: 10,
      lockedUntil: until,
    });
    await asAdmin(() => users.unlockUser(u.id, UserRole.TENANT_ADMIN));
    const [row, ...rest] = await rowsFor(u.id);
    expect(rest).toEqual([]);
    expect(row.action).toBe("user.unlocked");
    expect(row.meta).toMatchObject({
      before: { failedLoginAttempts: 10, lockedUntil: until.toISOString() },
      after: { failedLoginAttempts: 0, lockedUntil: null },
    });
  });

  it("T22: a password reset writes user.password-reset with no secret key and no hash-shaped value", async () => {
    const u = await mkUser("reset", UserRole.OPERATOR, {
      password: "$2b$10$abcdefghijklmnopqrstuv",
    });
    const { tempPassword } = await asAdmin(() => users.resetPassword(u.id, UserRole.TENANT_ADMIN));
    const [row, ...rest] = await rowsFor(u.id);
    expect(rest).toEqual([]);
    expect(row.action).toBe("user.password-reset");
    expect(row.meta).toMatchObject({
      before: { mustResetCredential: false },
      after: { mustResetCredential: true },
    });
    const values: string[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (v && typeof v === "object") return Object.values(v).forEach(walk);
      if (typeof v === "string") values.push(v);
    };
    walk(row.meta);
    // the row exists, so #4697's scanner in writeAuditEvent passed it; the check is repeated on the stored row
    expect(JSON.stringify(row.meta)).not.toMatch(/password|secret|token/i);
    const stored = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    for (const v of values) {
      expect(v).not.toMatch(/^\$2[aby]?\$/); // bcrypt
      expect(v).not.toMatch(/^[a-f0-9]{32,}$/i); // a hex digest or token
      expect(v).not.toBe(tempPassword);
      expect(v).not.toBe(stored.password);
    }
  });

  it("T21: a platform admin's support session is recorded as the impersonator, the account as the actor", async () => {
    const u = await mkUser("imp", UserRole.OPERATOR);
    const platformAdmin = randomUUID();
    await ctx.run(tenantId, () =>
      runWithImpersonation(platformAdmin, () => users.toggleAdmin(u.id, true), adminId),
    );
    const [row] = await rowsFor(u.id);
    expect(row).toMatchObject({
      userId: adminId,
      impersonatedBy: platformAdmin,
      action: "user.admin-changed",
    });
  });

  it("R-597: a platform admin's own token (not impersonating) on a status change is recorded as support: userId null, impersonatedBy the admin", async () => {
    const u = await mkUser("pa-status", UserRole.OPERATOR);
    const platformAdmin = randomUUID();
    await ctx.run(tenantId, () =>
      runWithImpersonation(
        null,
        () =>
          users.changeStatus(
            u.id,
            { status: UserStatus.SUSPENDED } as never,
            UserRole.SUPER_ADMIN,
            platformAdmin,
          ),
        platformAdmin,
        UserRole.SUPER_ADMIN,
      ),
    );
    const [row, ...rest] = await rowsFor(u.id);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      action: "user.status-changed",
      userId: null,
      impersonatedBy: platformAdmin,
    });
  });
});
