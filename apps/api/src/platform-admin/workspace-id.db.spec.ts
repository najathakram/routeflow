/**
 * W-2916, real Postgres: the back office changes the Workspace ID of an unused business.
 *
 * Run via `npm run local:test:db`. Throwaway `qa-ws-<run>-*` tenants (approved by `assertTestTenant`, so every
 * rename here is test name to test name); afterAll deletes exactly what it made.
 */
import { randomUUID } from "crypto";
import * as bcrypt from "bcrypt";
import { UserRole, UserStatus } from "@prisma/client";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { TenantResolutionMiddleware } from "../tenant/tenant-resolution.middleware";
import { AuthService } from "../auth/auth.service";
import { UsersService } from "../users/users.service";
import { TenantsService } from "../tenants/tenants.service";
import { TenantsController } from "../tenants/tenants.controller";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { admitWaitingSignup } from "../auth/verification-link-eligibility";
import { WorkspaceIdService } from "./workspace-id.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const SPEC = "workspace-id.db.spec.ts";
const RUN = randomUUID().slice(0, 8);
const PASSWORD = "Acme-pass-1";

describeDb("changing a Workspace ID, on a real database", () => {
  let prisma: PrismaService;
  let users: UsersService;
  let svc: WorkspaceIdService;
  let tenants: TenantsController;
  const made: string[] = [];
  const mails: { to: string; subject: string }[] = [];
  const audits: any[] = [];
  let seq = 0;

  const name = (label: string) => assertTestTenant(`qa-ws-${RUN}-${label}`, SPEC) as string;

  /** A business with one confirmed admin. */
  const mkBusiness = async (label: string, data: { deletedAt?: Date } = {}) => {
    const tenant = await prisma.tenant.create({
      data: { slug: name(label), name: `Acme ${label}`, ...data },
    });
    made.push(tenant.id);
    const admin = await mkAdmin(tenant.id);
    return { id: tenant.id, slug: tenant.slug, admin };
  };
  const mkAdmin = async (tenantId: string, status: UserStatus = UserStatus.ACTIVE) => {
    const n = `ws-${RUN}-${++seq}`;
    return prisma.user.create({
      data: {
        tenantId,
        username: n,
        email: `${n}@example.invalid`,
        role: UserRole.TENANT_ADMIN,
        status,
        password: await bcrypt.hash(PASSWORD, 4),
      },
    });
  };
  const mkCustomer = async (tenantId: string, isWalkIn = false) => {
    const user = await mkAdmin(tenantId);
    await prisma.user.update({ where: { id: user.id }, data: { role: UserRole.CUSTOMER } });
    return prisma.customer.create({
      data: {
        tenantId,
        userId: user.id,
        businessName: "Acme buyer",
        contactName: "Buyer",
        ...(isWalkIn ? { isWalkIn: true } : {}),
      },
    });
  };
  const slugOf = async (id: string) =>
    (await prisma.tenant.findUniqueOrThrow({ where: { id } })).slug;
  const codeOf = (p: Promise<unknown>) =>
    p.then(
      () => "saved",
      (e) => e.response?.code ?? String(e),
    );

  /** Sign-in as the web sends it: the typed Workspace ID resolves the business, then the password is checked. */
  const signIn = async (slug: string, username: string, password: string) => {
    const req: any = { headers: { "x-tenant-slug": slug } };
    await new TenantResolutionMiddleware(prisma).use(req, {} as never, () => undefined);
    return AuthService.prototype.validateUser.call(
      { usersService: users, recordFailedLogin: async () => undefined } as never,
      username,
      password,
      req.resolvedTenantId ?? null,
    );
  };

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    prisma = new PrismaService(new TenantContextService());
    await prisma.$connect();
    const email = {
      sendPlatform: async (m: { to: string; subject: string }) => {
        mails.push(m);
        return { delivered: true, transport: "test" };
      },
    };
    const config = {
      get: (k: string) =>
        k === "urls" ? { web: "http://localhost:3001" } : "a-test-only-secret-of-32-characters!",
    };
    users = new UsersService(prisma, email as never, config as never);
    svc = new WorkspaceIdService(
      prisma,
      { log: async (row: unknown) => void audits.push(row) } as never,
      email as never,
      config as never,
    );
    const none = {} as never;
    tenants = new TenantsController(
      new TenantsService(prisma, none, none, email as never, config as never, none),
      none,
      none,
      none,
      none,
      none,
      none,
    );
  }, 120_000);

  afterAll(async () => {
    const where = { tenantId: { in: made } };
    await prisma.customerLink.deleteMany({ where });
    await prisma.invoice.deleteMany({ where });
    await prisma.order.deleteMany({ where });
    await prisma.customer.deleteMany({ where });
    await prisma.user.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: { in: made } } });
    await prisma?.$disconnect();
  }, 120_000);

  it("renames an unused business: same password signs in with the new ID, the old one answers as any wrong ID", async () => {
    const b = await mkBusiness("old");
    await mkCustomer(b.id, true); // the walk-in customer does not count
    const pending = await mkAdmin(b.id);
    await prisma.userEmailVerificationToken.create({
      data: { userId: pending.id, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 1e6) },
    });
    await mkAdmin(b.id, UserStatus.INACTIVE);
    // Let in by hand: ACTIVE with the link burned, but nobody proved the address.
    const letIn = await mkAdmin(b.id, UserStatus.INACTIVE);
    await prisma.userEmailVerificationToken.create({
      data: { userId: letIn.id, tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 1e6) },
    });
    expect(await prisma.$transaction((tx) => admitWaitingSignup(tx, letIn))).toBe(true);
    mails.length = 0;
    const next = name("new");

    const res = await svc.change(b.id, `  ${next.toUpperCase()} `, "super-1");

    expect(res).toEqual({ slug: next, changed: true, emailedTo: [expect.stringContaining("***")] });
    expect(await slugOf(b.id)).toBe(next);
    expect(await signIn(next, b.admin.username, PASSWORD)).toMatchObject({ id: b.admin.id });
    expect(await signIn(b.slug, b.admin.username, PASSWORD)).toBeNull();
    expect(mails.map((m) => [m.to, m.subject])).toEqual([
      [b.admin.email, `Your Workspace ID is now ${next}`],
    ]);
    expect(audits.at(-1)).toMatchObject({
      tenantId: b.id,
      userId: "super-1",
      action: "TENANT_WORKSPACE_ID_CHANGED",
      meta: { from: b.slug, to: next },
    });
  });

  it("a session opened before the rename still loads branding", async () => {
    const b = await mkBusiness("sess");
    const next = name("sess2");
    await svc.change(b.id, next, null);
    const stale = { tenantId: b.id, tenantSlug: b.slug } as never;
    const req = { protocol: "http", get: () => "localhost" } as never;
    expect(await tenants.getBranding(stale, req)).toMatchObject({ slug: next });
  });

  /** The real refresh path with stand-in signing: a stored token is `<userId>:<random>`, hashed as itself. */
  const renew = (token: string) =>
    AuthService.prototype.refresh.call(
      Object.assign(Object.create(AuthService.prototype), {
        prisma,
        configService: { get: () => ({}) },
        jwtService: { sign: () => randomUUID(), decode: () => ({ exp: Date.now() / 1000 + 600 }) },
        entitlements: { claimsFor: async () => undefined },
        verifyRefreshToken: (t: string) => ({ sub: t.split(":")[0] }),
        hashToken: (t: string) => t,
      }),
      token,
    );
  const mkSession = async (userId: string) => {
    const tokenHash = `${userId}:${randomUUID()}`;
    await prisma.refreshToken.create({
      data: { userId, tokenHash, expiresAt: new Date(Date.now() + 1e6) },
    });
    return tokenHash;
  };

  it("a session from before the rename refreshes and carries the new ID", async () => {
    const b = await mkBusiness("sessions");
    const token = await mkSession(b.admin.id);
    const next = name("sessions2");

    await svc.change(b.id, next, null);

    await expect(renew(token)).resolves.toMatchObject({
      user: { id: b.admin.id, tenantSlug: next },
    });
  });

  it.each(["customer", "order", "invoice", "buyer link"])(
    "one %s: refused, the ID stays",
    async (kind) => {
      const label = kind.replace(" ", "");
      const b = await mkBusiness(`u-${label}`);
      // Order, invoice and link each need a customer row; the walk-in one does not count on its own.
      const c = await mkCustomer(b.id, kind !== "customer");
      if (kind === "order")
        await prisma.order.create({ data: { tenantId: b.id, customerId: c.id } });
      if (kind === "invoice")
        await prisma.invoice.create({
          data: {
            tenantId: b.id,
            customerId: c.id,
            invoiceNumber: `T-${RUN}`,
            subtotal: 1,
            total: 1,
          },
        });
      if (kind === "buyer link")
        await prisma.customerLink.create({ data: { tenantId: b.id, customerId: c.id } });

      expect(await codeOf(svc.change(b.id, name(`v-${label}`), null))).toBe(
        API_ERROR_CODES.WORKSPACE_ID_BUSINESS_IN_USE,
      );
      expect(await slugOf(b.id)).toBe(b.slug);
    },
  );

  it("refuses a reserved word, a wrong shape and a change of test class; a dry run writes nothing", async () => {
    const b = await mkBusiness("rules");
    for (const bad of ["support", "health", "ab", "-acme", "acme widgets", `acme-${RUN}`]) {
      expect(await codeOf(svc.change(b.id, bad, null))).toBe(API_ERROR_CODES.WORKSPACE_ID_INVALID);
    }
    await expect(svc.change(b.id, "-acme", null)).rejects.toMatchObject({
      response: { reason: "shape" },
    });
    mails.length = 0;
    expect(await svc.change(b.id, name("free"), null, true)).toMatchObject({ changed: false });
    expect(await svc.change(b.id, b.slug, null)).toMatchObject({ changed: false });
    expect(await slugOf(b.id)).toBe(b.slug);
    expect(mails).toEqual([]);
  });

  it("an ID held by a live business is taken", async () => {
    const holder = await mkBusiness("live");
    const b = await mkBusiness("wants-live");
    expect(await codeOf(svc.change(b.id, holder.slug, null, true))).toBe(
      API_ERROR_CODES.WORKSPACE_ID_TAKEN,
    );
    expect(await codeOf(svc.change(b.id, holder.slug, null))).toBe(
      API_ERROR_CODES.WORKSPACE_ID_TAKEN,
    );
  });

  it("frees an ID held by a deleted unused business, not by a deleted used one", async () => {
    const empty = await mkBusiness("gone", { deletedAt: new Date() });
    const used = await mkBusiness("gone-used", { deletedAt: new Date() });
    await mkCustomer(used.id);
    const b = await mkBusiness("wants-gone");

    expect(await codeOf(svc.change(b.id, used.slug, null))).toBe(
      API_ERROR_CODES.WORKSPACE_ID_TAKEN,
    );
    await svc.change(b.id, empty.slug, null);

    expect(await slugOf(b.id)).toBe(empty.slug);
    const retired = `qa-retired-${empty.id.slice(0, 8)}`;
    expect(await slugOf(empty.id)).toBe(retired);
    expect(assertTestTenant(retired, SPEC)).toBe(retired);
    expect(audits.at(-1)).toMatchObject({
      tenantId: empty.id,
      meta: { from: empty.slug, to: retired, why: expect.stringContaining("freed") },
    });
    expect(await slugOf(used.id)).toBe(used.slug);
  });

  it.each([
    ["a free ID", false],
    ["an ID a deleted unused business holds", true],
  ])("two renames to %s at once: one saves, one is told it is taken", async (_what, held) => {
    const tag = held ? "h" : "f";
    const wanted = held
      ? (await mkBusiness(`race-${tag}`, { deletedAt: new Date() })).slug
      : name(`race-${tag}`);
    const a = await mkBusiness(`ra-${tag}`);
    const b = await mkBusiness(`rb-${tag}`);

    const out = await Promise.all([
      codeOf(svc.change(a.id, wanted, null)),
      codeOf(svc.change(b.id, wanted, null)),
    ]);

    expect(out.sort()).toEqual([API_ERROR_CODES.WORKSPACE_ID_TAKEN, "saved"].sort());
  });
});
