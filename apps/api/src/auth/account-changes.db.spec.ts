/**
 * W-3901, real Postgres: an account change reaches an open page. Real sign-in, refresh, strategy and guard over HTTP;
 * the write is a real row. Run via `npm run local:test:db`; throwaway `qa-acctchange-<run>` tenant.
 */
import { randomUUID } from "crypto";
import * as bcrypt from "bcrypt";
import { Body, Controller, INestApplication, Param, Post, Req, UseGuards } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { PassportModule } from "@nestjs/passport";
import { Test } from "@nestjs/testing";
import { UserRole, UserStatus } from "@prisma/client";
import request from "supertest";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { UsersService } from "../users/users.service";
import { AuthService } from "./auth.service";
import { JwtAuthGuard } from "./guards/jwt-auth.guard";
import { JwtStrategy } from "./strategies/jwt.strategy";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const jwt = {
  secret: "account-changes-test-secret-0123456789",
  refreshSecret: "account-changes-test-refresh-0123456789",
  expiresIn: "15m",
  refreshExpiresIn: "30d",
};

@Controller()
class PageController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
  ) {}

  @Post("write/:key")
  @UseGuards(JwtAuthGuard)
  async write(@Req() req: any, @Param("key") key: string) {
    await this.prisma.userPreference.create({
      data: { userId: req.user.sub, key, value: "typed" },
    });
    return { role: req.user.role };
  }

  @Post("refresh")
  refresh(@Body() body: { refreshToken: string }) {
    return this.auth.refresh(body.refreshToken);
  }
}

describeDb("an account change reaches an open page", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let users: UsersService;
  let auth: AuthService;
  let tenantId: string;
  let clock: jest.SpyInstance | undefined;
  let seq = 0;

  const later = (ms: number) => {
    const now = Date.now();
    clock?.mockRestore();
    clock = jest.spyOn(Date, "now").mockImplementation(() => now + ms);
  };
  const person = async () => {
    const username = `page-${RUN}-${++seq}`;
    const { id } = await prisma.user.create({
      data: {
        tenantId,
        username,
        email: `${username}@example.invalid`,
        password: await bcrypt.hash("Typed-before-1", 4),
        role: UserRole.OPERATOR,
        status: UserStatus.ACTIVE,
      },
    });
    return { id, username };
  };
  const signIn = async (username: string, password = "Typed-before-1") => {
    const user = await auth.validateUser(username, password, tenantId);
    return user && auth.login(user);
  };
  const write = (token: string, key = "form") =>
    request(app.getHttpServer()).post(`/write/${key}`).set("Authorization", `Bearer ${token}`);
  const refresh = (refreshToken: string) =>
    request(app.getHttpServer()).post("/refresh").send({ refreshToken });
  const saved = (userId: string) => prisma.userPreference.count({ where: { userId } });
  const asTenant = <T>(fn: () => Promise<T>) => ctx.run(tenantId, fn);

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    ctx = new TenantContextService();
    prisma = new PrismaService(ctx);
    await prisma.$connect();
    const config = { get: (k: string) => (k === "jwt" ? jwt : { web: "http://localhost:3001" }) };
    const email = new Proxy(
      {},
      { get: () => async () => ({ delivered: true, transport: "test" }) },
    );
    users = new UsersService(prisma, email as never, config as never);
    const plans = { claimsFor: async () => null };
    auth = new AuthService(
      prisma,
      users,
      new JwtService({}),
      config as never,
      email as never,
      plans as never,
    );
    const mod = await Test.createTestingModule({
      imports: [PassportModule],
      controllers: [PageController],
      providers: [
        JwtStrategy,
        { provide: ConfigService, useValue: config },
        { provide: PrismaService, useValue: prisma },
        { provide: AuthService, useValue: auth },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
    await listenOnLoopback(app);
    const slug = assertTestTenant(`qa-acctchange-${RUN}`, "account-changes.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: slug } })).id;
  }, 120_000);

  afterEach(() => clock?.mockRestore());
  afterAll(async () => {
    if (tenantId) {
      await prisma.driver.deleteMany({ where: { tenantId } });
      await prisma.user.deleteMany({ where: { tenantId } });
      await prisma.tenant.deleteMany({ where: { id: tenantId } });
    }
    await app?.close();
    await prisma?.$disconnect();
  }, 120_000);

  it("off: 401 and nothing saved; on: the password lets the paused write through once", async () => {
    const p = await person();
    const open = (await signIn(p.username))!;
    expect((await write(open.accessToken, "before")).status).toBe(201);

    await asTenant(() =>
      users.changeStatus(p.id, { status: UserStatus.INACTIVE }, UserRole.TENANT_ADMIN),
    );
    later(15_000);
    expect((await write(open.accessToken)).status).toBe(401);
    expect((await refresh(open.refreshToken)).status).toBe(401);
    expect(await signIn(p.username)).toBeNull();
    expect(await saved(p.id)).toBe(1);

    await asTenant(() =>
      users.changeStatus(p.id, { status: UserStatus.ACTIVE }, UserRole.TENANT_ADMIN),
    );
    expect((await refresh(open.refreshToken)).status).toBe(401); // the old session stays over
    const again = (await signIn(p.username))!;
    expect((await write(again.accessToken)).status).toBe(201);
    expect(await saved(p.id)).toBe(2);
  });

  it("role and driver permit: 401, a quiet refresh, the new rights", async () => {
    const p = await person();
    let open: { accessToken: string; refreshToken: string } = (await signIn(p.username))!;
    expect((await write(open.accessToken, "a")).body.role).toBe("OPERATOR");

    await asTenant(() => users.toggleDriverPermit(p.id, UserRole.TENANT_ADMIN));
    later(15_000);
    expect((await write(open.accessToken, "b")).status).toBe(401);
    open = (await refresh(open.refreshToken).expect(201)).body;
    expect((await write(open.accessToken, "b")).status).toBe(201);

    await asTenant(() =>
      users.updateUser(p.id, { role: UserRole.DRIVER }, "acme-admin", UserRole.TENANT_ADMIN),
    );
    // refreshed before the kept row is old: the new token goes in at once
    open = (await refresh(open.refreshToken).expect(201)).body;
    const res = await write(open.accessToken, "c");
    expect([res.status, res.body.role]).toEqual([201, "DRIVER"]);
  });

  describe("the admin resets the password", () => {
    it("the open page keeps its pass for at most 15 s; its next request is a 401 it cannot refresh", async () => {
      const p = await person();
      const open = (await signIn(p.username))!;
      expect((await write(open.accessToken, "a")).status).toBe(201);
      const { tempPassword } = await asTenant(() =>
        users.resetPassword(p.id, UserRole.TENANT_ADMIN),
      );
      expect((await write(open.accessToken, "b")).status).toBe(201);
      later(15_000);
      expect((await write(open.accessToken, "c")).status).toBe(401);
      expect((await refresh(open.refreshToken)).status).toBe(401);
      expect(await saved(p.id)).toBe(2);

      const fresh = (await signIn(p.username, tempPassword))!;
      expect(fresh.user.forcePasswordChange).toBe(true);
      const res = await write(fresh.accessToken, "c");
      expect([res.status, res.body.message]).toEqual([
        403,
        expect.stringContaining("Password change required"),
      ]);
    });
  });
});
