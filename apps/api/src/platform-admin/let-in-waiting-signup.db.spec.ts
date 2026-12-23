/**
 * W-2918a, real Postgres: the back office lets a waiting sign-up in (`letIn`) and sends the sign-up email again for ONE
 * business.
 *
 * Why a DB spec: the rule is read under the User row lock, the link rows are raw SQL, and the two orders of "the person
 * opens the link" and "the office lets them in" are decided by that lock. Sign-in runs through the real AuthService.
 *
 * Run via `npm run local:test:db`. Throwaway `qa-letin-<run>` tenants (approved by `assertTestTenant`); afterAll
 * deletes exactly what it made.
 */
import { randomUUID } from "crypto";
import * as bcrypt from "bcrypt";
import { JwtService } from "@nestjs/jwt";
import { Prisma, UserRole, UserStatus } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { UsersService } from "../users/users.service";
import { TenantsService } from "../tenants/tenants.service";
import { AuthService } from "../auth/auth.service";
import {
  claimSignupLink,
  hasProvenAddress,
  issueSignupLink,
  mayUseVerificationLink,
} from "../auth/verification-link-eligibility";
import { revokeUserLinkTokens } from "../auth/link-token-revocation";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { MAIL_WALL_HOLD_CODE } from "../email/recipient-wall";
import { PlatformAdminService } from "./platform-admin.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "let-in-waiting-signup.db.spec.ts";
const RUN = randomUUID().slice(0, 8);
const SECRET = "qa-letin-secret-0123456789-abcdefghijklmnop";
const OWN_PASSWORD = "their-own-password";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb("W-2918a: letting a waiting sign-up in, on a real database", () => {
  const ctx = new TenantContextService();
  let users: UsersService;
  let prisma: PrismaService;
  let tenants: TenantsService;
  let auth: AuthService;
  let platform: PlatformAdminService;
  const tenantIds: string[] = [];
  let mailed: { to: string; html: string }[] = [];
  let audits: { action: string; meta: Record<string, unknown> }[] = [];
  let sendAnswer: Record<string, unknown> = { delivered: true, transport: "test" };
  let ownHash = "";
  const invalidated: string[] = [];
  let seq = 0;

  const mkTenant = async (tag: string, over: Partial<Prisma.TenantUncheckedCreateInput> = {}) => {
    const slug = assertTestTenant(`qa-letin-${RUN}-${tag}`, SPEC) as string;
    const tenant = await prisma.tenant.create({
      data: { slug, name: slug, status: "TRIAL", ...over },
    });
    tenantIds.push(tenant.id);
    return tenant;
  };
  const mkAdmin = (tenantId: string, over: Partial<Prisma.UserUncheckedCreateInput> = {}) => {
    const n = ++seq;
    return prisma.user.create({
      data: {
        tenantId,
        username: `admin_${RUN}_${n}`,
        email: `admin-${RUN}-${n}@example.invalid`,
        role: UserRole.TENANT_ADMIN,
        status: UserStatus.INACTIVE,
        password: ownHash,
        ...over,
      },
    });
  };
  /** A sign-up that still waits: INACTIVE, never signed in, one live link row. */
  const mkWaiting = async (tenantId: string, over?: Partial<Prisma.UserUncheckedCreateInput>) => {
    const user = await mkAdmin(tenantId, over);
    await issueSignupLink(prisma, user.id, new Date(Date.now() - 3 * 60_000));
    return user;
  };
  const letIn = (tenantId: string, userId?: string) =>
    platform.resetTenantAdminPassword(tenantId, null, userId, true);
  const read = (id: string) => prisma.user.findUniqueOrThrow({ where: { id } });
  const sessions = (userId: string) => prisma.refreshToken.count({ where: { userId } });
  const liveLinks = (userId: string) =>
    prisma.userEmailVerificationToken.count({ where: { userId, usedAt: null } });
  const lastLink = () =>
    (mailed.at(-1)?.html ?? "").match(/token=([\w-]+\.[\w-]+\.[\w-]+)/)?.[1] ?? "";
  const refusal = async (p: Promise<unknown>) => {
    const e = await p.then(
      () => null,
      (err: unknown) => err,
    );
    const http = e as { getStatus?(): number; getResponse?(): { code?: string } } | null;
    return { status: http?.getStatus?.(), code: http?.getResponse?.().code };
  };

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ownHash = await bcrypt.hash(OWN_PASSWORD, 4);
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const send = async (m: { to: string; html?: string }) => {
      mailed.push({ to: m.to, html: m.html ?? "" });
      return sendAnswer;
    };
    const email = new Proxy({}, { get: () => send });
    const jwtConfig = {
      secret: SECRET,
      refreshSecret: "rs",
      expiresIn: "15m",
      refreshExpiresIn: "30d",
    };
    const config = {
      get: (k: string) =>
        k === "jwt"
          ? jwtConfig
          : k === "jwt.secret"
            ? SECRET
            : k === "WEB_URL"
              ? "https://web.test"
              : { web: "https://web.test", mobileWeb: "https://mobile.test" },
    };
    const none = {} as never;
    const jwt = new JwtService({ secret: SECRET });
    users = new UsersService(prisma, email as never, config as never);
    tenants = new TenantsService(prisma, none, none, email as never, config as never, jwt);
    auth = new AuthService(
      prisma,
      users,
      jwt,
      config as never,
      email as never,
      {
        claimsFor: async () => null,
      } as never,
    );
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
      { invalidate: (id: string) => invalidated.push(id) } as never,
      {
        log: async (row: { action: string; meta: Record<string, unknown> }) => {
          audits.push(row);
        },
      } as never,
      none,
      none,
      none,
      none,
      none,
    );
  }, 120_000);

  beforeEach(() => {
    mailed = [];
    audits = [];
    sendAnswer = { delivered: true, transport: "test" };
  });

  afterAll(async () => {
    for (const id of tenantIds) {
      await prisma.auditLog.deleteMany({ where: { tenantId: id } });
      await prisma.user.deleteMany({ where: { tenantId: id } }); // sessions and link rows cascade
      await prisma.tenant.deleteMany({ where: { id } });
    }
    await prisma?.$disconnect();
  }, 120_000);

  describe("let in", () => {
    it("the temporary password signs in and asks for a new one; no mail, no proof of the address", async () => {
      const tenant = await mkTenant("a");
      const user = await mkWaiting(tenant.id);
      const out = await letIn(tenant.id, user.id);

      expect(out).toMatchObject({
        userId: user.id,
        username: user.username,
        slug: tenant.slug,
        emailSent: false,
        emailTo: null,
        emailSkippedReason: null,
      });
      const after = await read(user.id);
      expect(after.status).toBe(UserStatus.ACTIVE);
      expect(after.emailVerifiedAt).toBeNull();
      expect(mailed).toHaveLength(0);
      expect(await prisma.passwordResetToken.count({ where: { userId: user.id } })).toBe(0);
      expect(audits.find((a) => a.action === "TENANT_ADMIN_PASSWORD_RESET")?.meta).toMatchObject({
        letIn: true,
        userId: user.id,
      });
      expect(JSON.stringify(audits)).not.toContain(out.tempPassword);

      expect(await auth.validateUser(user.username, OWN_PASSWORD, tenant.id)).toBeNull();
      const signedIn = await auth.validateUser(user.username, out.tempPassword, tenant.id);
      const session = await auth.login(signedIn!);
      expect(session.user.forcePasswordChange).toBe(true);
    }, 60_000);

    it("a link that already expired changes nothing: they are let in", async () => {
      const tenant = await mkTenant("b");
      const user = await mkWaiting(tenant.id);
      await prisma.userEmailVerificationToken.updateMany({
        where: { userId: user.id },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      await letIn(tenant.id, user.id);
      expect((await read(user.id)).status).toBe(UserStatus.ACTIVE);
    }, 60_000);

    it("a sign-up from before link rows were written, alone in its business, is let in", async () => {
      const tenant = await mkTenant("c");
      // a fixed date inside the legacy window, never the real clock (L-353)
      const user = await mkAdmin(tenant.id, { createdAt: new Date("2026-11-01T00:00:00Z") });
      await letIn(tenant.id, user.id);
      expect((await read(user.id)).status).toBe(UserStatus.ACTIVE);
    }, 60_000);

    it("an admin somebody turned off stays off: 409 ADMIN_NOT_ACTIVE, nothing written", async () => {
      const tenant = await mkTenant("d");
      await mkAdmin(tenant.id, { status: UserStatus.ACTIVE });
      const user = await mkWaiting(tenant.id);
      await revokeUserLinkTokens(prisma, user.id);
      expect(await refusal(letIn(tenant.id, user.id))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_NOT_ACTIVE,
      });
      const after = await read(user.id);
      expect(after.status).toBe(UserStatus.INACTIVE);
      expect(after.password).toBe(ownHash);
    }, 60_000);

    it("a suspended business keeps today's answer: 409 ADMIN_PENDING_SIGNUP, still waiting", async () => {
      const tenant = await mkTenant("e", { status: "SUSPENDED" });
      const user = await mkWaiting(tenant.id);
      expect(await refusal(letIn(tenant.id, user.id))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_PENDING_SIGNUP,
      });
      expect((await read(user.id)).status).toBe(UserStatus.INACTIVE);
      expect(await liveLinks(user.id)).toBe(1);
    }, 60_000);

    it("a cancelled business: refused the same, and let in once its trial is extended, as the card says", async () => {
      const tenant = await mkTenant("s", { status: "CANCELLED" });
      const user = await mkWaiting(tenant.id);
      expect(await refusal(letIn(tenant.id, user.id))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_PENDING_SIGNUP,
      });
      await platform.extendTrial(tenant.id, 14);
      const { tempPassword } = await letIn(tenant.id, user.id);
      expect(await auth.validateUser(user.username, tempPassword, tenant.id)).toBeTruthy();
    }, 60_000);

    it("without letIn a waiting admin is refused exactly as before", async () => {
      const tenant = await mkTenant("f");
      const user = await mkWaiting(tenant.id);
      expect(await refusal(platform.resetTenantAdminPassword(tenant.id, null, user.id))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_PENDING_SIGNUP,
      });
      expect((await read(user.id)).status).toBe(UserStatus.INACTIVE);
      expect(await liveLinks(user.id)).toBe(1);
    }, 60_000);
  });

  it("a let-in never makes the address look confirmed; opening the link or confirming a new address does", async () => {
    const tenant = await mkTenant("r");
    const proven = async (id: string) =>
      hasProvenAddress(prisma as unknown as Prisma.TransactionClient, await read(id));
    const [letInUser, opened] = [await mkWaiting(tenant.id), await mkWaiting(tenant.id)];
    expect(await proven(letInUser.id)).toBe(false); // still waiting
    const { tempPassword } = await letIn(tenant.id, letInUser.id);
    expect(await liveLinks(letInUser.id)).toBe(0);
    expect(await proven(letInUser.id)).toBe(false);
    await auth.login((await auth.validateUser(letInUser.username, tempPassword, tenant.id))!);
    expect(await proven(letInUser.id)).toBe(false); // signing in proves nothing about the mailbox

    expect(await tenants.sendVerificationAgain(opened.email)).toBe(true);
    await auth.verifyEmailAndLogin(lastLink());
    expect(await proven(opened.id)).toBe(true);

    // what confirming a login-email change writes
    await prisma.user.update({
      where: { id: letInUser.id },
      data: { emailVerifiedAt: new Date() },
    });
    expect(await proven(letInUser.id)).toBe(true);
  }, 60_000);

  it("a reset after a let-in shows the password and mails nothing until the address is confirmed", async () => {
    const tenant = await mkTenant("t");
    const reset = (id: string) => platform.resetTenantAdminPassword(tenant.id, null, id);
    const resetLinks = (userId: string) => prisma.passwordResetToken.count({ where: { userId } });
    const user = await mkWaiting(tenant.id);
    // ACTIVE with an unused link row and no let-in: mailed as before.
    const other = await mkWaiting(tenant.id, { status: UserStatus.ACTIVE });
    await letIn(tenant.id, user.id);
    mailed.length = 0;

    const quiet = await reset(user.id);
    expect(quiet).toMatchObject({
      emailSent: false,
      emailTo: null,
      emailSkippedReason: "unconfirmed",
    });
    expect(await auth.validateUser(user.username, quiet.tempPassword, tenant.id)).toBeTruthy();
    expect([mailed.length, await resetLinks(user.id)]).toEqual([0, 0]);

    expect((await reset(other.id)).emailTo).not.toBeNull();
    expect([mailed.length, await resetLinks(other.id)]).toEqual([1, 1]);

    await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
    expect((await reset(user.id)).emailTo).not.toBeNull();
    expect([mailed.length, await resetLinks(user.id)]).toEqual([2, 1]);
  }, 60_000);

  it("a reset by the business's own administrator says the same", async () => {
    const tenant = await mkTenant("v");
    const reset = (id: string) =>
      ctx.run(tenant.id, () => users.resetPassword(id, UserRole.TENANT_ADMIN));
    const resetLinks = (userId: string) => prisma.passwordResetToken.count({ where: { userId } });
    const user = await mkWaiting(tenant.id);
    const other = await mkWaiting(tenant.id, { status: UserStatus.ACTIVE });
    await letIn(tenant.id, user.id);
    mailed.length = 0;

    const { tempPassword, emailSkippedReason } = await reset(user.id);
    expect(await auth.validateUser(user.username, tempPassword, tenant.id)).toBeTruthy();
    expect([mailed.length, await resetLinks(user.id)]).toEqual([0, 0]);
    expect(emailSkippedReason).toBe("unconfirmed");

    expect(await reset(other.id)).toEqual({ tempPassword: expect.any(String) });
    await prisma.user.update({ where: { id: user.id }, data: { emailVerifiedAt: new Date() } });
    expect(await reset(user.id)).toEqual({ tempPassword: expect.any(String) });
    expect(mailed.map((m) => m.to)).toEqual([other.email, user.email]);
  }, 60_000);

  it("an older sign-up without a link row, let in and later turned off, stays off", async () => {
    const tenant = await mkTenant("u");
    const user = await mkAdmin(tenant.id, { createdAt: new Date("2026-11-01T00:00:00Z") });
    expect(await mayUseVerificationLink(prisma, await read(user.id))).toBe(true);
    await letIn(tenant.id, user.id);
    expect(await liveLinks(user.id)).toBe(0);
    await prisma.user.update({ where: { id: user.id }, data: { status: UserStatus.INACTIVE } });
    expect(await mayUseVerificationLink(prisma, await read(user.id))).toBe(false);
    expect(await refusal(letIn(tenant.id, user.id))).toEqual({
      status: 409,
      code: API_ERROR_CODES.ADMIN_NOT_ACTIVE,
    });
  }, 60_000);

  describe("the link and the let-in at the same moment", () => {
    it("let in first: no live link is left and the mailed one answers ALREADY_VERIFIED", async () => {
      const tenant = await mkTenant("g");
      const user = await mkWaiting(tenant.id);
      expect(await tenants.sendVerificationAgain(user.email)).toBe(true);
      const link = lastLink();
      expect(link).not.toBe("");
      const { tempPassword } = await letIn(tenant.id, user.id);
      expect(await liveLinks(user.id)).toBe(0);
      expect(await refusal(auth.verifyEmailAndLogin(link))).toEqual({
        status: 400,
        code: "ALREADY_VERIFIED",
      });
      expect(await auth.validateUser(user.username, tempPassword, tenant.id)).not.toBeNull();
    }, 60_000);

    it("link first: 409 ADMIN_ALREADY_CONFIRMED, their password and session stay", async () => {
      const tenant = await mkTenant("h");
      const user = await mkWaiting(tenant.id);
      expect(await tenants.sendVerificationAgain(user.email)).toBe(true);
      await auth.verifyEmailAndLogin(lastLink());
      expect(await refusal(letIn(tenant.id, user.id))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_ALREADY_CONFIRMED,
      });
      expect((await read(user.id)).password).toBe(ownHash);
      expect(await sessions(user.id)).toBe(1);
    }, 60_000);

    it("the link commits while the let-in waits on the row lock: same 409, password unchanged", async () => {
      const tenant = await mkTenant("i");
      const user = await mkAdmin(tenant.id);
      const jti = await issueSignupLink(prisma, user.id);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let held!: () => void;
      const holding = new Promise<void>((r) => (held = r));
      // what opening the link does: the row lock, the claim, ACTIVE
      const opening = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${user.id} FOR UPDATE`;
          held();
          await gate;
          expect(await claimSignupLink(tx, user.id, jti)).toBe(true);
          await tx.user.update({ where: { id: user.id }, data: { status: UserStatus.ACTIVE } });
        },
        { timeout: 30_000 },
      );
      await holding;
      const pressed = refusal(letIn(tenant.id, user.id));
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
        release();
      }
      await opening;
      expect(sawWaiting).toBe(true);
      expect(await pressed).toEqual({ status: 409, code: API_ERROR_CODES.ADMIN_ALREADY_CONFIRMED });
      expect((await read(user.id)).password).toBe(ownHash);
    }, 60_000);

    it("two people press at once: one password, and it works; the other gets the 409", async () => {
      const tenant = await mkTenant("j");
      const user = await mkWaiting(tenant.id);
      const both = await Promise.allSettled([letIn(tenant.id, user.id), letIn(tenant.id, user.id)]);
      const won = both.filter((r) => r.status === "fulfilled");
      const lost = both.filter((r) => r.status === "rejected");
      expect([won.length, lost.length]).toEqual([1, 1]);
      expect(await refusal(Promise.reject((lost[0] as PromiseRejectedResult).reason))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_ALREADY_LET_IN,
      });
      const { tempPassword } = (won[0] as PromiseFulfilledResult<{ tempPassword: string }>).value;
      expect(await auth.validateUser(user.username, tempPassword, tenant.id)).not.toBeNull();
    }, 60_000);
  });

  describe("the trial starts when somebody can finally sign in", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const daysFromNow = (d: Date | null) => Math.round((d!.getTime() - Date.now()) / DAY);
    const readTenant = (id: string) => prisma.tenant.findUniqueOrThrow({ where: { id } });
    const trialAudits = () => audits.filter((a) => a.action === "TENANT_TRIAL_EXTENDED");

    it("ended 3 days ago and nobody ever signed in: open again, 14 days from now, once", async () => {
      const tenant = await mkTenant("p", {
        status: "READ_ONLY",
        readOnlyReason: "trial_expired",
        trialEndsAt: new Date(Date.now() - 3 * DAY),
      });
      const user = await mkWaiting(tenant.id);
      await letIn(tenant.id, user.id);
      const after = await readTenant(tenant.id);
      expect([after.status, after.readOnlyReason]).toEqual(["TRIAL", null]);
      expect(daysFromNow(after.trialEndsAt)).toBe(14);
      expect(invalidated).toContain(tenant.id);
      expect(trialAudits()).toHaveLength(1);
      await refusal(letIn(tenant.id, user.id));
      expect(trialAudits()).toHaveLength(1);
      expect((await readTenant(tenant.id)).trialEndsAt).toEqual(after.trialEndsAt);
    }, 60_000);

    it.each([
      ["somebody had signed in", "TRIAL", null, -3, true],
      ["the trial ends later than 14 days from now", "TRIAL", null, 20, false],
      ["a paying business", "ACTIVE", null, -3, false],
      ["read-only for another reason", "READ_ONLY", "payment_overdue", -3, false],
    ] as const)(
      "%s: the trial stays as it is",
      async (_n, status, reason, days, signedIn) => {
        const tenant = await mkTenant(`q${++seq}`, {
          status,
          readOnlyReason: reason,
          trialEndsAt: new Date(Date.now() + days * DAY),
        });
        if (signedIn) {
          await mkAdmin(tenant.id, { status: UserStatus.ACTIVE, lastLoginAt: new Date() });
        }
        const user = await mkWaiting(tenant.id);
        await letIn(tenant.id, user.id);
        expect((await read(user.id)).status).toBe(UserStatus.ACTIVE);
        const after = await readTenant(tenant.id);
        expect([after.status, after.readOnlyReason, after.trialEndsAt]).toEqual([
          status,
          reason,
          tenant.trialEndsAt,
        ]);
        expect(trialAudits()).toHaveLength(0);
      },
      60_000,
    );
  });

  describe("send the sign-up email again, for one business", () => {
    it("two businesses wait on one address: the mail is for the one on screen, at the stored address", async () => {
      const one = await mkTenant("k");
      const two = await mkTenant("l");
      const address = `Owner-${RUN}@Example.invalid`;
      const first = await mkWaiting(one.id, { email: address });
      const second = await mkWaiting(two.id, { email: address });
      expect(await tenants.resendSignupEmail(two.id, second.id)).toEqual({
        sent: true,
        emailTo: "O***@Example.invalid",
      });
      expect(mailed.map((m) => m.to)).toEqual([address]);
      expect(mailed[0]!.html).toContain(two.slug);
      expect(mailed[0]!.html).not.toContain(one.slug);
      await expect(auth.verifyEmailAndLogin(lastLink())).resolves.toHaveProperty("accessToken");
      expect((await read(first.id)).status).toBe(UserStatus.INACTIVE);
    }, 60_000);

    it("a user id of another business: 404, no mail, their link stays", async () => {
      const mine = await mkTenant("m");
      const other = await mkTenant("n");
      const user = await mkWaiting(other.id);
      expect(await refusal(tenants.resendSignupEmail(mine.id, user.id))).toEqual({
        status: 404,
        code: API_ERROR_CODES.TENANT_ADMIN_NOT_FOUND,
      });
      expect(mailed).toHaveLength(0);
      expect(await liveLinks(user.id)).toBe(1);
    }, 60_000);

    it("says what happened: not delivered, a test business, confirmed meanwhile, turned off", async () => {
      const tenant = await mkTenant("o");
      const user = await mkWaiting(tenant.id);
      sendAnswer = { delivered: false, transport: "none" };
      expect(await tenants.resendSignupEmail(tenant.id, user.id)).toEqual({
        sent: false,
        reason: "not-delivered",
      });
      sendAnswer = { delivered: false, transport: "none", holdCode: MAIL_WALL_HOLD_CODE };
      expect(await tenants.resendSignupEmail(tenant.id, user.id)).toEqual({
        sent: false,
        reason: "test-business",
      });
      mailed = [];
      await letIn(tenant.id, user.id);
      expect(await tenants.resendSignupEmail(tenant.id, user.id)).toEqual({
        sent: false,
        reason: "confirmed",
      });
      const off = await mkWaiting(tenant.id);
      await revokeUserLinkTokens(prisma, off.id);
      expect(await refusal(tenants.resendSignupEmail(tenant.id, off.id))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_NOT_ACTIVE,
      });
      expect(mailed).toHaveLength(0);
    }, 60_000);
  });
});
