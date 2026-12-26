/**
 * W-2918b, real Postgres: "Forgot password" and "Send it again" reach the person, whatever capitals they typed, for the
 * business they mean, and an account signs in right after a completed reset.
 *
 * Why a DB spec: the address compare is Postgres' own pattern match, the links are raw SQL under the User row lock, and
 * several businesses share one address. The queued job runs through the real processor.
 *
 * Run via `npm run local:test:db`. Throwaway `qa-reach-<run>` tenants (approved by `assertTestTenant`); afterAll deletes
 * exactly what it made.
 */
import { randomUUID } from "crypto";
import * as bcrypt from "bcrypt";
import { JwtService } from "@nestjs/jwt";
import { Prisma, UserRole, UserStatus } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { UsersService } from "../users/users.service";
import { DriversService } from "../drivers/drivers.service";
import { CustomersService } from "../customers/customers.service";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { TenantsService } from "../tenants/tenants.service";
import { SignupMailProcessor } from "../tenants/signup-mail.processor";
import { AuthService } from "./auth.service";
import { GoogleOAuthService } from "./google-oauth.service";
import { revokeUserLinkTokens } from "./link-token-revocation";
import { issueSignupLink } from "./verification-link-eligibility";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "account-mail-reach.db.spec.ts";
const RUN = randomUUID().slice(0, 8);
const SECRET = "qa-reach-secret-0123456789-abcdefghijklmnop";
const PASSWORD = "Their-own-pass1";
const MINUTE = 60_000;

type Mail = { to: string; subject: string; html: string; text: string };

describeDb("W-2918b: account mails reach the person, on a real database", () => {
  const ctx = new TenantContextService();
  let prisma: PrismaService;
  let users: UsersService;
  let tenants: TenantsService;
  let auth: AuthService;
  let google: GoogleOAuthService;
  let processor: SignupMailProcessor;
  let drivers: DriversService;
  let customers: CustomersService;
  let platform: PlatformAdminService;
  const tenantIds: string[] = [];
  const platformIds: string[] = [];
  let mails: Mail[] = [];
  let jobs: Record<string, unknown>[] = [];
  let failSendTo: (m: Mail) => boolean = () => false;
  let ownHash = "";
  let seq = 0;

  const mkTenant = async (over: Partial<Prisma.TenantUncheckedCreateInput> = {}) => {
    const slug = assertTestTenant(`qa-reach-${RUN}-${++seq}`, SPEC) as string;
    const tenant = await prisma.tenant.create({
      data: { slug, name: `Acme ${seq}`, status: "TRIAL", ...over },
    });
    tenantIds.push(tenant.id);
    return tenant;
  };
  /** `Owner@acme-<n>.example`-shaped addresses, unique per run so no other spec's rows match. */
  const address = (local: string) => `${local}@acme-${RUN}-${++seq}.example`;
  const mkUser = (
    tenantId: string | null,
    email: string,
    over: Partial<Prisma.UserUncheckedCreateInput> = {},
  ) =>
    prisma.user.create({
      data: {
        tenantId,
        email,
        username: `admin_${RUN}_${++seq}`,
        role: UserRole.TENANT_ADMIN,
        status: UserStatus.ACTIVE,
        password: ownHash,
        ...over,
      },
    });
  /** A sign-up that still waits, whose first link went out `minutes` ago. */
  const mkWaiting = async (
    tenantId: string,
    email: string,
    over: Partial<Prisma.UserUncheckedCreateInput> = {},
    minutes = 10,
  ) => {
    const user = await mkUser(tenantId, email, { status: UserStatus.INACTIVE, ...over });
    await issueSignupLink(prisma, user.id, new Date(Date.now() - minutes * MINUTE));
    return user;
  };
  /** What the queue does with the jobs a request left. */
  const runJobs = async () => {
    for (const data of jobs.splice(0)) await processor.resendVerification({ id: 1, data } as never);
  };
  const forgot = async (email: string, tenantId?: string) => {
    await auth.issuePasswordResets(email, "web", tenantId);
    await runJobs();
  };
  const resend = (email: string) => tenants.sendVerificationAgain(email);
  const isReset = (m: Mail) => m.text.includes("/reset-password?token=");
  const isConfirm = (m: Mail) => m.text.includes("/verify-email?token=");
  const tokenOf = (m: Mail) => m.text.match(/token=([\w.-]+)/)?.[1] ?? "";
  const liveLinks = (userId: string) =>
    prisma.userEmailVerificationToken.count({ where: { userId, usedAt: null } });
  const age = (userId: string, minutes: number) =>
    prisma.userEmailVerificationToken.updateMany({
      where: { userId },
      data: { createdAt: new Date(Date.now() - minutes * MINUTE) },
    });
  const codeOf = (p: Promise<unknown>) =>
    p.then(
      () => "accepted",
      (e: { getResponse?(): { code?: string } }) => e.getResponse?.().code ?? String(e),
    );

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ownHash = await bcrypt.hash(PASSWORD, 4);
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const email = {
      send: async (m: Mail) => {
        if (failSendTo(m)) throw new Error("mail server down");
        mails.push(m);
        return { delivered: true, transport: "test" };
      },
      sendSetPasswordEmail: async () => ({ delivered: true, transport: "test" }),
    };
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
    } as never;
    const queue = {
      add: async (_job: string, data: Record<string, unknown>) => void jobs.push(data),
    } as never;
    const none = {} as never;
    const entitlements = { claimsFor: async () => null } as never;
    const jwt = new JwtService({ secret: SECRET });
    users = new UsersService(prisma, email as never, config);
    tenants = new TenantsService(prisma, none, none, email as never, config, jwt);
    auth = new AuthService(
      prisma,
      users,
      jwt,
      config,
      email as never,
      entitlements,
      undefined,
      undefined,
      queue,
    );
    google = new GoogleOAuthService(prisma, jwt, config, email as never, entitlements);
    processor = new SignupMailProcessor(tenants);
    drivers = new DriversService(prisma, config);
    customers = new CustomersService(
      prisma,
      config,
      none,
      none, // no meter: the customer cap fails open
      none,
      none,
      none,
      none,
      email as never,
    );
    const log = { log: async () => undefined } as never;
    platform = new PlatformAdminService(
      prisma,
      none,
      config,
      email as never,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      none,
      log,
      none,
      none,
      none,
      none,
      none,
    );
  }, 120_000);

  beforeEach(() => {
    mails = [];
    jobs = [];
    failSendTo = () => false;
  });

  afterAll(async () => {
    const mine = { OR: [{ tenantId: { in: tenantIds } }, { id: { in: platformIds } }] };
    await prisma.refreshToken.deleteMany({ where: { user: mine } });
    await prisma.auditLog.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.customer.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.driver.deleteMany({ where: { tenantId: { in: tenantIds } } });
    await prisma.user.deleteMany({ where: mine }); // link rows cascade
    await prisma.buyerAccount.deleteMany({ where: { email: { contains: `@acme-${RUN}-` } } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await prisma?.$disconnect();
  }, 120_000);

  describe("adding a person saves as before, whatever capitals the business already holds", () => {
    const small = (e: string) => e.toLowerCase();
    const stored = async (tenantId: string) =>
      (await prisma.user.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } })).map(
        (u) => u.email,
      );
    const named = (email: string) => ({ email, username: `added_${RUN}_${++seq}` });

    it("an office user", async () => {
      const t = await mkTenant();
      const held = await mkUser(t.id, small(address("office")));
      const typed = held.email.replace("office", "Office");
      const add = () => ctx.run(t.id, () => users.createOperator(named(typed) as never));
      await add();
      expect(await stored(t.id)).toEqual([held.email, typed]);
      await expect(add()).rejects.toThrow("Email already in use"); // the same spelling, as before
    });

    it("a driver", async () => {
      const t = await mkTenant();
      const held = await mkUser(t.id, small(address("dana")));
      const typed = held.email.replace("dana", "Dana");
      const dto = { ...named(typed), contactName: "Dana Example", phone: "5550100" };
      await ctx.run(t.id, () => drivers.create(dto as never));
      expect(await stored(t.id)).toEqual([held.email, typed]);
    });

    it("a second admin, after the first was turned off", async () => {
      const t = await mkTenant();
      const off = { status: UserStatus.INACTIVE };
      const held = await mkUser(t.id, small(address("owner")), off);
      const typed = held.email.replace("owner", "Owner");
      await platform.createTenantAdmin(t.id, named(typed) as never);
      expect(await stored(t.id)).toEqual([held.email, typed]);
    });

    it("a customer in small letters, after a colleague was added with a capital", async () => {
      const t = await mkTenant();
      const typed = address("Sam");
      await ctx.run(t.id, () => users.createOperator(named(typed) as never));
      const dto = { ...named(small(typed)), businessName: "Acme Shop", contactName: "Sam" };
      await ctx.run(t.id, () => customers.create(dto as never));
      expect(await stored(t.id)).toEqual([typed, small(typed)]);
    });
  });

  describe("the address", () => {
    it("stored with capitals, typed without: one reset mail, to the stored address", async () => {
      const t = await mkTenant();
      const user = await mkUser(t.id, address("Owner"));
      await forgot(user.email.toLowerCase());
      expect(mails.map((m) => m.to)).toEqual([user.email]);
      expect(isReset(mails[0]!)).toBe(true);
    });

    it("stored with capitals, typed without: Send it again mails the stored address", async () => {
      const t = await mkTenant();
      const user = await mkWaiting(t.id, address("Owner"));
      expect(await resend(` ${user.email.toLowerCase()} `)).toBe(true);
      expect(mails.map((m) => m.to)).toEqual([user.email]);
    });

    it.each([
      ["an underscore", (e: string) => e.replace("john", "jo_n")],
      ["a percent sign", (e: string) => e.replace("john", "j%")],
    ])("%s in what was typed stands for itself: nobody is found", async (_l, typedAs) => {
      const t = await mkTenant();
      const active = await mkUser(t.id, address("john"));
      const waiting = await mkWaiting(t.id, address("john"));
      const other = await mkTenant();
      expect(await auth.validateUser(typedAs(active.email), PASSWORD, t.id)).toBeNull();
      expect(await auth.validateUser(typedAs(active.email), PASSWORD, other.id)).toBeNull();
      for (const user of [active, waiting]) {
        await forgot(typedAs(user.email), t.id);
        await forgot(typedAs(user.email));
        await resend(typedAs(user.email));
      }
      expect(mails).toHaveLength(0);
      expect((await auth.validateUser(active.email, PASSWORD, t.id))?.id).toBe(active.id);
    });

    it("an address that has an underscore itself is still found", async () => {
      const t = await mkTenant();
      const user = await mkUser(t.id, address("Jo_Admin"));
      expect((await auth.validateUser(user.email.toLowerCase(), PASSWORD, t.id))?.id).toBe(user.id);
      await forgot(user.email.toLowerCase(), t.id);
      expect(mails.map((m) => m.to)).toEqual([user.email]);
    });

    const withGoogle = async (slug: string, email: string, context?: string) =>
      (await google.findOrCreateUser({
        type: "tenant",
        tenantSlug: slug,
        googleId: `google-${RUN}-${++seq}`,
        email,
        name: "Acme Owner",
        context,
      } as never)) as { kind: string; user: { id: string } };

    it("Google with small letters finds the staff member stored with capitals", async () => {
      const t = await mkTenant();
      const user = await mkUser(t.id, address("Owner"));
      const result = await withGoogle(t.slug, user.email.toLowerCase());
      expect(result).toMatchObject({ kind: "staff", user: { id: user.id } });
    });

    it("the same person on the customer portal's own page still gets in there, as today", async () => {
      const t = await mkTenant();
      const user = await mkUser(t.id, address("Owner"));
      const result = await withGoogle(t.slug, user.email.toLowerCase(), "portal");
      expect(result.kind).toBe("buyer");
    });
  });

  describe("signing in with an old workspace cookie", () => {
    it("two accounts that differ only in capitals: typed exactly, each signs in as today", async () => {
      const [a, b, cookie] = [await mkTenant(), await mkTenant(), await mkTenant()];
      const upper = await mkUser(a.id, address("Owner"));
      const lower = await mkUser(b.id, upper.email.toLowerCase());
      expect((await auth.validateUser(upper.email, PASSWORD, cookie.id))?.id).toBe(upper.id);
      expect((await auth.validateUser(lower.email, PASSWORD, cookie.id))?.id).toBe(lower.id);
    });

    it("stored with capitals, typed without: signs in", async () => {
      const [t, cookie] = [await mkTenant(), await mkTenant()];
      const user = await mkUser(t.id, address("Owner"));
      const signedIn = await auth.validateUser(user.email.toLowerCase(), PASSWORD, cookie.id);
      expect(signedIn?.id).toBe(user.id);
    });

    it("a deleted business on the same address doesn't stand in the way", async () => {
      const [live, gone, cookie] = [
        await mkTenant(),
        await mkTenant({ status: "CANCELLED", deletedAt: new Date() }),
        await mkTenant(),
      ];
      const user = await mkUser(live.id, address("owner"));
      await mkUser(gone.id, user.email);
      expect((await auth.validateUser(user.email, PASSWORD, cookie.id))?.id).toBe(user.id);
    });

    it("RouteFlow's own admin signs in as today", async () => {
      const cookie = await mkTenant();
      const admin = await mkUser(null, address("admin"), { role: UserRole.SUPER_ADMIN });
      platformIds.push(admin.id);
      expect((await auth.validateUser(admin.email, PASSWORD, cookie.id))?.id).toBe(admin.id);
    });
  });

  describe("Send it again", () => {
    it("two waiting sign-ups, one business deleted: one mail, for the live one", async () => {
      const [live, gone] = [
        await mkTenant(),
        await mkTenant({ status: "CANCELLED", deletedAt: new Date() }),
      ];
      const user = await mkWaiting(live.id, address("owner"));
      const dead = await mkWaiting(gone.id, user.email);
      await resend(user.email);
      expect(mails).toHaveLength(1);
      expect(mails[0]!.text).toContain(`Workspace ID: ${live.slug}`);
      // the same when the deleted one is the newest or the oldest
      await prisma.user.update({ where: { id: dead.id }, data: { createdAt: new Date() } });
      await age(user.id, 10);
      mails = [];
      await resend(user.email);
      expect(mails.map((m) => m.text.includes(live.slug))).toEqual([true]);
    });

    it("three waiting, the second send fails: the other two get theirs, newest first", async () => {
      const email = address("owner");
      const slugs: string[] = [];
      for (const day of [1, 2, 3]) {
        const t = await mkTenant();
        slugs.push(t.slug);
        await mkWaiting(t.id, email, { createdAt: new Date(`2026-12-0${day}T00:00:00Z`) });
      }
      failSendTo = (m) => m.text.includes(slugs[1]!);
      expect(await resend(email)).toBe(true);
      expect(mails.map((m) => slugs.findIndex((s) => m.text.includes(s)))).toEqual([2, 0]);
    });

    it("seven waiting: the five newest", async () => {
      const email = address("owner");
      for (let i = 0; i < 7; i++) await mkWaiting((await mkTenant()).id, email);
      await resend(email);
      expect(mails).toHaveLength(5);
    });

    it("link 1, again after 3 minutes, open link 1: confirmed; link 2 says already confirmed", async () => {
      const t = await mkTenant();
      const user = await mkWaiting(t.id, address("owner"));
      await resend(user.email);
      await age(user.id, 3);
      await resend(user.email);
      expect(mails).toHaveLength(2);
      const [first, second] = mails.map(tokenOf);
      expect(await codeOf(auth.verifyEmailAndLogin(first!))).toBe("accepted");
      expect(await liveLinks(user.id)).toBe(0);
      expect(await codeOf(auth.verifyEmailAndLogin(second!))).toBe("ALREADY_VERIFIED");
    });

    it("three presses at once, then one more: one mail, and its link works", async () => {
      const t = await mkTenant();
      const user = await mkWaiting(t.id, address("owner"));
      await Promise.all([resend(user.email), resend(user.email), resend(user.email)]);
      await resend(user.email);
      expect(mails).toHaveLength(1);
      expect(await codeOf(auth.verifyEmailAndLogin(tokenOf(mails[0]!)))).toBe("accepted");
    });

    it("a mail that didn't go out doesn't hold the next press back", async () => {
      const t = await mkTenant();
      const user = await mkWaiting(t.id, address("owner"));
      failSendTo = () => true;
      expect(await resend(user.email)).toBe(false);
      failSendTo = () => false;
      expect(await resend(user.email)).toBe(true);
      expect(mails).toHaveLength(1);
    });

    it("the back office's own press always sends", async () => {
      const t = await mkTenant();
      const user = await mkWaiting(t.id, address("owner"), {}, 0);
      expect(await tenants.resendSignupEmail(t.id, user.id)).toMatchObject({ sent: true });
      expect(await tenants.resendSignupEmail(t.id, user.id)).toMatchObject({ sent: true });
      expect(mails).toHaveLength(2);
    });
  });

  describe("Forgot password", () => {
    it("two accounts that differ only in capitals in one business: each gets its own link", async () => {
      const t = await mkTenant();
      const upper = await mkUser(t.id, address("Owner"));
      const lower = await mkUser(t.id, upper.email.toLowerCase());
      await forgot(lower.email, t.id);
      expect(mails.map((m) => m.to).sort()).toEqual([upper.email, lower.email].sort());
      expect(new Set(mails.map(tokenOf)).size).toBe(2);
    });

    it("business 1 active, business 2 waiting: both get their mail, with its Workspace ID or without one", async () => {
      const [one, two] = [await mkTenant(), await mkTenant()];
      const active = await mkUser(one.id, address("owner"));
      const waiting = await mkWaiting(two.id, active.email);

      await forgot(active.email, two.id);
      expect(mails.map((m) => [isReset(m), isConfirm(m)])).toEqual([
        [true, false],
        [false, true],
      ]);
      expect(mails[0]!.text).toContain(`at ${one.name}.`);
      expect(mails[1]!.text).toContain(`Workspace ID: ${two.slug}`);
      expect(mails[1]!.text).toContain(`This only counts if you signed up for ${two.name}.`);
      expect(mails[1]!.text).toContain("If you don't remember your password, choose Forgot");

      mails = [];
      await forgot(active.email, two.id); // the confirmation just went out; the reset still goes
      expect(mails.map(isReset)).toEqual([true]);

      mails = [];
      await forgot(active.email, one.id);
      expect(mails.map(isReset)).toEqual([true]);

      mails = [];
      await age(waiting.id, 10);
      await forgot(active.email);
      expect(mails.map((m) => [isReset(m), isConfirm(m)])).toEqual([
        [true, false],
        [false, true],
      ]);
    });

    it("the Workspace ID of a business without this address: every business on it, as today", async () => {
      const [one, two] = [await mkTenant(), await mkTenant()];
      const active = await mkUser(one.id, address("owner"));
      await forgot(active.email, two.id);
      expect(mails.map(isReset)).toEqual([true]);
    });

    it("four active and three waiting: five mails, the active ones first", async () => {
      const email = address("owner");
      for (let i = 0; i < 4; i++) await mkUser((await mkTenant()).id, email);
      for (let i = 0; i < 3; i++) await mkWaiting((await mkTenant()).id, email);
      await forgot(email);
      expect(mails.map(isReset)).toEqual([true, true, true, true, false]);
      expect(isConfirm(mails[4]!)).toBe(true);
    });

    it("five active and one waiting: five reset mails, and the confirmation still goes", async () => {
      const email = address("owner");
      for (let i = 0; i < 5; i++) await mkUser((await mkTenant()).id, email);
      await mkWaiting((await mkTenant()).id, email);
      await forgot(email);
      expect([mails.filter(isReset).length, mails.filter(isConfirm).length]).toEqual([5, 1]);
    });

    it("an admin somebody turned off gets nothing, from here or from Send it again", async () => {
      const t = await mkTenant();
      const user = await mkWaiting(t.id, address("owner"));
      await revokeUserLinkTokens(prisma, user.id); // what turning an account off does
      await forgot(user.email, t.id);
      await forgot(user.email);
      await resend(user.email);
      expect(mails).toHaveLength(0);
    });

    it("locked after wrong tries, completes a reset: signs in at once, older sessions are over", async () => {
      const t = await mkTenant();
      const user = await mkUser(t.id, address("owner"), {
        failedLoginAttempts: 4,
        lockedUntil: new Date(Date.now() + 10 * MINUTE),
      });
      await prisma.refreshToken.create({
        data: { userId: user.id, tokenHash: `h-${RUN}`, expiresAt: new Date(Date.now() + MINUTE) },
      });
      expect(await auth.validateUser(user.email, PASSWORD, t.id)).toBeNull();
      await forgot(user.email, t.id);
      await auth.resetPassword(tokenOf(mails[0]!), "A-new-password1");
      expect((await auth.validateUser(user.email, "A-new-password1", t.id))?.id).toBe(user.id);
      const after = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
      expect([after.failedLoginAttempts, after.lockedUntil]).toEqual([0, null]);
      expect(await prisma.refreshToken.count({ where: { userId: user.id } })).toBe(0);
    });
  });
});
