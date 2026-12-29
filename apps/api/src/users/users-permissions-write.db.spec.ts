/**
 * W-1496 T0-web, real Postgres: the permissions writer behind `PUT /users/:id/permissions`. Two PUTs at the same version
 * give one 200, one 409 and one audit row; another tenant's user id is a 404 on both verbs with nothing written; a group
 * left out of `drawn` keeps its stored state on the real row. Throwaway `qa-*` tenants. DB lane (`npm run local:test:db`).
 */
import { randomUUID } from "crypto";
import { UserRole, UserStatus } from "@prisma/client";
import { accessOf, INVOICES_AND_PAYMENTS, INVOICES_ONLY } from "../auth/access/invoices-only";
import { OperatorPermissionsWriter } from "../auth/permissions/operator-permissions-write";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { runWithImpersonation } from "../tenant/impersonation-context";
import { TenantContextService } from "../tenant/tenant-context.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "users-permissions-write.db.spec.ts";
const RUN = randomUUID().slice(0, 8);

describeDb("W-1496 T0-web: operator permissions writer (real Postgres)", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let writer: OperatorPermissionsWriter;
  const tenantIds: string[] = [];
  const adminIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    writer = new OperatorPermissionsWriter(prisma);
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await prisma.auditLog.deleteMany({ where: { tenantId } }).catch(() => undefined);
      // eslint-disable-next-line no-await-in-loop
      await prisma.user.deleteMany({ where: { tenantId } }).catch(() => undefined);
      // eslint-disable-next-line no-await-in-loop
      await prisma.tenant.deleteMany({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
  }, 120_000);

  async function seedTenant(label: string) {
    const slug = assertTestTenant(`qa-opwrite-${RUN}-${label}`, SPEC);
    const tenant = await prisma.tenant.create({ data: { slug, name: `opwrite ${slug}` } });
    tenantIds.push(tenant.id);
    const admin = await mkUser(tenant.id, "admin", UserRole.TENANT_ADMIN);
    adminIds.push(admin.id);
    return { tenantId: tenant.id, adminId: admin.id };
  }

  function mkUser(tenantId: string, name: string, role: UserRole) {
    const n = `${name}-${++seq}-${RUN}`;
    return prisma.user.create({
      data: {
        tenantId,
        username: n,
        email: `${n}@example.invalid`,
        role,
        status: UserStatus.ACTIVE,
        deniedPermissionGroups: [],
      },
    });
  }

  const asAdmin = <T>(t: { tenantId: string; adminId: string }, fn: () => Promise<T>) =>
    ctx.run(t.tenantId, () => runWithImpersonation(null, fn, t.adminId));

  const ALL = [
    "ORDERS",
    "DISPATCH",
    "CUSTOMERS",
    "CATALOG",
    "PRICING",
    "REGULATED",
    "FINANCE",
  ] as never[];
  const auditRows = (tenantId: string, userId: string) =>
    prisma.auditLog.findMany({ where: { tenantId, entityType: "User", entityId: userId } });

  it("two PUTs with the same version: one 200, one 409, the version up by one, one audit row", async () => {
    const t = await seedTenant("cas");
    const op = await mkUser(t.tenantId, "op", UserRole.OPERATOR);
    const body = (off: string) => ({
      drawn: [...ALL, "REPORTS", "BAD_DEBT"] as never[],
      granted: [...ALL, "REPORTS", "BAD_DEBT"].filter((g) => g !== off) as never[],
      expectedVersion: op.permissionsVersion,
    });
    const results = await Promise.allSettled([
      asAdmin(t, () => writer.write(op.id, body("REPORTS"))),
      asAdmin(t, () => writer.write(op.id, body("BAD_DEBT"))),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((lost.reason as { getStatus(): number }).getStatus()).toBe(409);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: op.id } });
    expect(after.permissionsVersion).toBe(op.permissionsVersion + 1);
    expect(await auditRows(t.tenantId, op.id)).toHaveLength(1);
  });

  it("another tenant's user id is a 404 on GET and PUT; the row, its version and the audit table are unchanged", async () => {
    const a = await seedTenant("a");
    const b = await seedTenant("b");
    const opB = await mkUser(b.tenantId, "opb", UserRole.OPERATOR);
    const getErr = await asAdmin(a, () => writer.read(opB.id)).catch((e) => e);
    const putErr = await asAdmin(a, () =>
      writer.write(opB.id, { drawn: ALL, granted: ALL, expectedVersion: 0 }),
    ).catch((e) => e);
    expect(getErr.getStatus()).toBe(404);
    expect(putErr.getStatus()).toBe(404);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: opB.id } });
    expect(after.deniedPermissionGroups).toEqual(opB.deniedPermissionGroups);
    expect(after.permissionsVersion).toBe(opB.permissionsVersion);
    expect(await prisma.auditLog.count({ where: { entityId: opB.id } })).toBe(0);
  });

  it("a group left out of drawn keeps its stored state on the real row", async () => {
    const t = await seedTenant("drawn");
    const op = await mkUser(t.tenantId, "op", UserRole.OPERATOR);
    const drawn = ALL.filter((g) => g !== ("CUSTOMERS" as never));
    await asAdmin(t, () =>
      writer.write(op.id, {
        drawn,
        granted: drawn.filter((g) => g !== ("PRICING" as never)),
        expectedVersion: op.permissionsVersion,
      }),
    );
    const after = await prisma.user.findUniqueOrThrow({ where: { id: op.id } });
    expect(after.deniedPermissionGroups).toEqual(["PRICING"]);
  });

  it("F18 (W-2229): Selling & orders off and Counter off are stored independently on the real row, and locked stays empty", async () => {
    const t = await seedTenant("split");
    const op = await mkUser(t.tenantId, "op", UserRole.OPERATOR);
    const drawn = [...ALL, "COUNTER"] as never[];
    const ordersOff = await asAdmin(t, () =>
      writer.write(op.id, {
        drawn,
        granted: drawn.filter((g) => g !== ("ORDERS" as never)),
        expectedVersion: op.permissionsVersion,
      }),
    );
    expect(ordersOff.locked).toEqual([]);
    const afterOrders = await prisma.user.findUniqueOrThrow({ where: { id: op.id } });
    expect(afterOrders.deniedPermissionGroups).toEqual(["ORDERS"]);
    expect(afterOrders.permissionsVersion).toBe(op.permissionsVersion + 1);
    await asAdmin(t, () =>
      writer.write(op.id, {
        drawn,
        granted: drawn.filter((g) => g !== ("COUNTER" as never)),
        expectedVersion: afterOrders.permissionsVersion,
      }),
    );
    const afterCounter = await prisma.user.findUniqueOrThrow({ where: { id: op.id } });
    expect(afterCounter.deniedPermissionGroups).toEqual(["COUNTER"]);
    expect(await auditRows(t.tenantId, op.id)).toHaveLength(2);
  });

  it("W-3531: the access goes on, over, and off; other entries stay, a stale save is a 409, no access sent changes none", async () => {
    const t = await seedTenant("access");
    const op = await mkUser(t.tenantId, "op", UserRole.OPERATOR);
    await prisma.user.update({ where: { id: op.id }, data: { deniedCapabilities: ["KEEP_ME"] } });
    let version = op.permissionsVersion;
    const save = async (access?: string) => {
      const body = { drawn: ALL, granted: ALL, expectedVersion: version, access } as never;
      const view = await asAdmin(t, () => writer.write(op.id, body));
      version = view.version;
      const row = await prisma.user.findUniqueOrThrow({ where: { id: op.id } });
      return [view.access, accessOf(row) ?? "EVERYTHING", ...row.deniedCapabilities, version];
    };
    const at = version;
    expect(await save("INVOICES_ONLY")).toEqual(["INVOICES_ONLY", "INVOICES_ONLY", "KEEP_ME", INVOICES_ONLY, at + 1]); // prettier-ignore
    const [row] = await auditRows(t.tenantId, op.id);
    expect(row).toMatchObject({
      action: "user.permissions-changed",
      meta: {
        before: { deniedCapabilities: ["KEEP_ME"] },
        after: { deniedCapabilities: [INVOICES_ONLY, "KEEP_ME"] },
      },
    });
    expect(await save("INVOICES_ONLY")).toHaveProperty("4", at + 1); // the same again writes nothing
    expect(await save()).toHaveProperty("0", "INVOICES_ONLY"); // an old web client
    expect(await save("INVOICES_AND_PAYMENTS")).toEqual(["INVOICES_AND_PAYMENTS", "INVOICES_AND_PAYMENTS", "KEEP_ME", INVOICES_AND_PAYMENTS, at + 2]); // prettier-ignore
    const stale = { drawn: ALL, granted: ALL, expectedVersion: at, access: "EVERYTHING" } as never;
    const err = await asAdmin(t, () => writer.write(op.id, stale)).catch((e) => e);
    expect(err.getStatus()).toBe(409);
    expect(await save("EVERYTHING")).toEqual(["EVERYTHING", "EVERYTHING", "KEEP_ME", at + 3]);
    expect(await auditRows(t.tenantId, op.id)).toHaveLength(3);
    expect((await asAdmin(t, () => writer.read(op.id))).access).toBe("EVERYTHING");
  });

  it("W-3599: the price switch is saved alone, kept, and cleared by Everything", async () => {
    const t = await seedTenant("prices");
    const op = await mkUser(t.tenantId, "op", UserRole.OPERATOR);
    let version = op.permissionsVersion;
    const at = version;
    const save = async (change: object) => {
      const body = { drawn: ALL, granted: ALL, expectedVersion: version, ...change } as never;
      const view = await asAdmin(t, () => writer.write(op.id, body));
      version = view.version;
      const row = await prisma.user.findUniqueOrThrow({ where: { id: op.id } });
      return [view.mayChangePrices, ...row.grantedCapabilities, version - at];
    };
    const ON = "EDIT_LINE_PRICE";
    expect(await save({ mayChangePrices: true })).toEqual([false, 0]); // no access: ignored
    expect(await save({ access: "INVOICES_ONLY" })).toEqual([false, 1]);
    expect(await save({ mayChangePrices: true })).toEqual([true, ON, 2]);
    const rows = await auditRows(t.tenantId, op.id);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.meta)).toContainEqual(
      expect.objectContaining({
        before: { grantedCapabilities: [] },
        after: { grantedCapabilities: [ON] },
      }),
    );
    expect(await save({ mayChangePrices: true })).toEqual([true, ON, 2]); // the same again
    expect(await save({})).toEqual([true, ON, 2]); // an old web client
    expect(await save({ access: "INVOICES_AND_PAYMENTS" })).toEqual([true, ON, 3]);
    expect(await save({ access: "EVERYTHING", mayChangePrices: true })).toEqual([false, 4]);
    expect(await save({ access: "INVOICES_ONLY", mayChangePrices: true })).toEqual([true, ON, 5]);
    expect(await save({ mayChangePrices: false })).toEqual([false, 6]);
    expect(await auditRows(t.tenantId, op.id)).toHaveLength(6);
  });
});
