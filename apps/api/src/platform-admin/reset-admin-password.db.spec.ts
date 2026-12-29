/**
 * W-2442, real Postgres: the two password resets that another person performs.
 *
 * 1. The row lock: a deactivation that commits between the super admin reset's first read and its locked re-check is
 *    refused with 409 and leaves the password, the sessions and the links as the deactivation left them.
 * 2. Sessions: both resets (the business's Users page and the super admin's) end that user's saved sessions and leave
 *    another user's session alone.
 *
 * Run via `npm run local:test:db`. Throwaway `qa-resetadmin-<run>` tenant (approved by `assertTestTenant`); afterAll
 * deletes exactly what it made.
 */
import { createHash, randomUUID } from "crypto";
import { UserRole, UserStatus } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { UsersService } from "../users/users.service";
import { PlatformAdminService } from "./platform-admin.service";
import { revokeUserLinkTokens } from "../auth/link-token-revocation";
import { API_ERROR_CODES } from "../common/api-error-codes";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "reset-admin-password.db.spec.ts";
const RUN = randomUUID().slice(0, 8);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb("the password resets another person performs, on a real database", () => {
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let users: UsersService;
  let platform: PlatformAdminService;
  let tenantId: string;
  let seq = 0;

  const mkUser = (name: string, role: UserRole) =>
    prisma.user.create({
      data: {
        tenantId,
        username: `${name}-${RUN}-${++seq}`,
        email: `${name}-${RUN}-${seq}@example.invalid`,
        role,
        status: UserStatus.ACTIVE,
        password: hash("old-password"),
        lastLoginAt: new Date(),
      },
    });
  /** A saved session for one user. */
  const saveSession = (userId: string, salt: string) =>
    prisma.refreshToken.create({
      data: {
        userId,
        tokenHash: hash(`session-${userId}-${salt}`),
        expiresAt: new Date(Date.now() + 3_600_000),
        tenantId: null,
      },
    });
  /** An unused sign-in handoff code for one user. */
  const saveHandoffCode = (userId: string, salt: string) =>
    prisma.authHandoffCode.create({
      data: {
        tokenHash: hash(`handoff-${userId}-${salt}`),
        realm: "STAFF",
        userId,
        tenantId,
        deviceId: `device-${salt}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
  const handoffCodes = (userId: string) => prisma.authHandoffCode.count({ where: { userId } });
  const sessions = (userId: string) => prisma.refreshToken.count({ where: { userId } });
  const liveResetLinks = (userId: string) =>
    prisma.passwordResetToken.count({ where: { userId, usedAt: null } });

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const email = new Proxy(
      {},
      { get: () => async () => ({ delivered: true, transport: "test" }) },
    );
    const config = { get: () => ({ web: "http://localhost:3001" }) };
    users = new UsersService(prisma, email as never, config as never);
    const none = {} as never;
    platform = new PlatformAdminService(
      prisma,
      none,
      config as never,
      email as never,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      { log: async () => undefined } as never,
      none,
      none,
      none,
      none,
      none,
    );
    const slug = assertTestTenant(`qa-resetadmin-${RUN}`, SPEC);
    tenantId = (await prisma.tenant.create({ data: { slug, name: `Reset admin ${slug}` } })).id;
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await prisma.user.deleteMany({ where: { tenantId } }); // sessions and tokens cascade
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }
    await prisma?.$disconnect();
  }, 120_000);

  it("a deactivation that commits before the locked re-check gives 409 and leaves the password and links as it left them", async () => {
    const admin = await mkUser("lockrace", UserRole.TENANT_ADMIN);
    await saveSession(admin.id, "a");
    await prisma.passwordResetToken.create({
      data: {
        userId: admin.id,
        tokenHash: hash(`reset-${admin.id}`),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const before = (await prisma.user.findUniqueOrThrow({ where: { id: admin.id } })).password;

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    // the deactivation: takes the row lock, waits, then commits INACTIVE and burns the links
    const deactivation = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${admin.id} FOR UPDATE`;
        held();
        await gate;
        await tx.user.update({ where: { id: admin.id }, data: { status: UserStatus.INACTIVE } });
        await revokeUserLinkTokens(tx, admin.id);
      },
      { timeout: 30_000 },
    );
    await holding;
    // the reset passes its first read (the row is still ACTIVE), then waits on the lock
    const reset = platform
      .resetTenantAdminPassword(tenantId, null, admin.id)
      .then(() => null)
      .catch((e: unknown) => e);
    let sawWaiting = false;
    try {
      for (let i = 0; i < 100 && !sawWaiting; i++) {
        const waiting = await prisma.$queryRaw<{ n: bigint }[]>`
          SELECT count(*)::bigint AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'
            AND query LIKE '%FOR UPDATE%' AND query LIKE '%"User"%'`;
        sawWaiting = Number(waiting[0]?.n ?? 0) >= 1;
        if (!sawWaiting) await sleep(50);
      }
    } finally {
      // always released, so a failed wait can never leave the transaction (and the test) hanging
      release();
    }
    await deactivation;
    // a query was seen waiting on the row lock before the deactivation committed: the race really happened
    expect(sawWaiting).toBe(true);
    const err = (await reset) as { getStatus(): number; getResponse(): { code: string } } | null;

    expect(err?.getStatus()).toBe(409);
    expect(err?.getResponse().code).toBe(API_ERROR_CODES.ADMIN_NOT_ACTIVE);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: admin.id } });
    expect(after.password).toBe(before);
    expect(after.status).toBe(UserStatus.INACTIVE);
    expect(await liveResetLinks(admin.id)).toBe(0);
    expect(await sessions(admin.id)).toBe(1); // the refused reset ended nothing
  }, 60_000);

  it("the Users-page reset ends that user's saved sessions, and no one else's", async () => {
    const target = await mkUser("pageuser", UserRole.OPERATOR);
    const other = await mkUser("pageother", UserRole.OPERATOR);
    await saveSession(target.id, "a");
    await saveSession(target.id, "b");
    await saveSession(other.id, "a");
    await ctx.run(tenantId, () => users.resetPassword(target.id, UserRole.TENANT_ADMIN));
    expect(await sessions(target.id)).toBe(0);
    expect(await sessions(other.id)).toBe(1);
  }, 60_000);

  it("the Users-page reset ends unused handoff codes", async () => {
    const target = await mkUser("pagehand", UserRole.OPERATOR);
    const other = await mkUser("pagehandother", UserRole.OPERATOR);
    await saveHandoffCode(target.id, "a");
    await saveHandoffCode(other.id, "a");
    await ctx.run(tenantId, () => users.resetPassword(target.id, UserRole.TENANT_ADMIN));
    expect(await handoffCodes(target.id)).toBe(0);
    expect(await handoffCodes(other.id)).toBe(1);
  }, 60_000);

  it("the super admin reset ends that user's saved sessions, and no one else's", async () => {
    const target = await mkUser("saadmin", UserRole.TENANT_ADMIN);
    const other = await mkUser("saother", UserRole.TENANT_ADMIN);
    await saveSession(target.id, "a");
    await saveSession(other.id, "a");
    const out = await platform.resetTenantAdminPassword(tenantId, null, target.id);
    expect(out.userId).toBe(target.id);
    expect(await sessions(target.id)).toBe(0);
    expect(await sessions(other.id)).toBe(1);
    expect(await liveResetLinks(target.id)).toBe(1); // exactly the new set-password link
  }, 60_000);

  it("the super admin reset ends unused handoff codes", async () => {
    const target = await mkUser("sahand", UserRole.TENANT_ADMIN);
    const other = await mkUser("sahandother", UserRole.TENANT_ADMIN);
    await saveHandoffCode(target.id, "a");
    await saveHandoffCode(other.id, "a");
    await platform.resetTenantAdminPassword(tenantId, null, target.id);
    expect(await handoffCodes(target.id)).toBe(0);
    expect(await handoffCodes(other.id)).toBe(1);
  }, 60_000);
});
