import { Test } from "@nestjs/testing";
import { JwtService } from "@nestjs/jwt";
import { ConfigService } from "@nestjs/config";
import { BadRequestException } from "@nestjs/common";
import { AuthService } from "./auth.service";
import { TenantsService } from "../tenants/tenants.service";
import { UsersService } from "../users/users.service";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { OwnerAlertService } from "../email/owner-alert.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EncryptionService } from "../common/encryption.service";
import { StorageService } from "../storage/storage.service";
import { createMockPrisma } from "../testing/prisma-mock";

const JWT_CONFIG = {
  secret: "test-jwt-secret-0123456789-abcdefghijklmnop",
  refreshSecret: "test-refresh-secret",
  expiresIn: "15m",
  refreshExpiresIn: "7d",
};

const base = {
  id: "user-1",
  email: "owner@acme.example",
  username: "acme_admin",
  password: "hashed",
  role: "TENANT_ADMIN",
  status: "INACTIVE",
  forcePasswordChange: false,
  tenantId: "tenant-1",
  deletedAt: null as Date | null,
  lastLoginAt: null as Date | null,
  createdAt: new Date("2026-10-01T00:00:00Z"),
  tenant: { id: "tenant-1", name: "Acme", slug: "acme" },
};

/** One row per refused class. */
const REFUSED: Array<[string, Record<string, unknown>, number]> = [
  ["already active", { status: "ACTIVE" }, 0],
  ["signed in before", { lastLoginAt: new Date("2026-10-02T00:00:00Z") }, 0],
  ["holding a session row", {}, 1],
  ["created before the cut-off", { createdAt: new Date("2026-09-28T23:59:59Z") }, 0],
  ["operator role", { role: "OPERATOR" }, 0],
  ["driver role", { role: "DRIVER" }, 0],
];

describe("verification link lifecycle", () => {
  let auth: AuthService;
  let tenants: TenantsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let jwt: { sign: jest.Mock; verify: jest.Mock; decode: jest.Mock };
  let email: { send: jest.Mock };
  let ownerAlerts: { trialVerified: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();
    jwt = {
      sign: jest.fn().mockReturnValue("mock-token"),
      verify: jest.fn().mockReturnValue({
        sub: "user-1",
        type: "email_verify",
        tenantId: "t",
        jti: "link-1",
      }),
      decode: jest.fn().mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    };
    email = { send: jest.fn().mockResolvedValue({ delivered: true, transport: "resend" }) };
    ownerAlerts = { trialVerified: jest.fn().mockResolvedValue(undefined) };
    (prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.tenant.findUnique as jest.Mock).mockResolvedValue({ slug: "acme" });
    (prisma.refreshToken.count as jest.Mock).mockResolvedValue(0);
    (prisma.refreshToken.upsert as jest.Mock).mockResolvedValue({});
    // B448: by default the account holds one live sign-up link row, not a recent one, and the claim of it wins.
    (prisma.userEmailVerificationToken.count as jest.Mock).mockImplementation(async ({ where }) =>
      where.createdAt ? 0 : 1,
    );
    prisma.txExecuteRaw.mockResolvedValue(1);
    const mod = await Test.createTestingModule({
      providers: [
        AuthService,
        TenantsService,
        { provide: PrismaService, useValue: prisma },
        { provide: UsersService, useValue: {} },
        { provide: JwtService, useValue: jwt },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((k: string) =>
              k === "jwt"
                ? JWT_CONFIG
                : k === "jwt.secret"
                  ? "test-jwt-secret-0123456789-abcdefghijklmnop"
                  : "https://app.test",
            ),
          },
        },
        { provide: EmailService, useValue: email },
        { provide: OwnerAlertService, useValue: ownerAlerts },
        {
          provide: EntitlementsService,
          useValue: { claimsFor: jest.fn().mockResolvedValue(null) },
        },
        { provide: EncryptionService, useValue: {} },
        { provide: StorageService, useValue: {} },
      ],
    }).compile();
    auth = mod.get(AuthService);
    tenants = mod.get(TenantsService);
  });

  const statusWrites = () =>
    [
      ...(prisma.user.update as jest.Mock).mock.calls,
      ...(prisma.user.updateMany as jest.Mock).mock.calls,
    ].filter((c) => "status" in c[0].data);

  it("verifies a signup admin who never signed in, once: active and a session", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
    const res: any = await auth.verifyEmailAndLogin("t");
    expect(res).toHaveProperty("accessToken");
    expect(statusWrites()).toHaveLength(1);
    expect(statusWrites()[0][0].data).toEqual({ status: "ACTIVE" });
  });

  it("W1 (COPY 2q): a verified trial tells the owner once, after the activation committed", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
    await auth.verifyEmailAndLogin("t");
    expect(ownerAlerts.trialVerified).toHaveBeenCalledTimes(1);
    expect(ownerAlerts.trialVerified).toHaveBeenCalledWith("tenant-1", base.email);
  });

  it("W1: a failed alert never fails the sign-in", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
    ownerAlerts.trialVerified.mockRejectedValue(new Error("mail down"));
    await expect(auth.verifyEmailAndLogin("t")).resolves.toHaveProperty("accessToken");
  });

  it("W1: a refused link, a lost race and a rolled-back activation tell nobody", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...base,
      status: "ACTIVE",
      lastLoginAt: new Date(),
    });
    await auth.verifyEmailAndLogin("t").catch(() => undefined);
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
    (prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    await auth.verifyEmailAndLogin("t").catch(() => undefined);
    (prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 1 });
    (prisma.auditLog.create as jest.Mock).mockRejectedValue(new Error("audit write failed"));
    await auth.verifyEmailAndLogin("t").catch(() => undefined);
    expect(ownerAlerts.trialVerified).not.toHaveBeenCalled();
  });

  it("writes an audit row for the activation, actor is the user", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
    await auth.verifyEmailAndLogin("t");
    expect(prisma.auditLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: "user-1",
        tenantId: "tenant-1",
        entityType: "User",
        entityId: "user-1",
        meta: { reason: "email_verify" },
      }),
    });
  });

  it("activation and its audit record commit together", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
    (prisma.auditLog.create as jest.Mock).mockRejectedValue(new Error("audit write failed"));
    await expect(auth.verifyEmailAndLogin("t")).rejects.toThrow("audit write failed");
    // Both writes ran inside one transaction, so the failed audit write rolls the activation back.
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(prisma.refreshToken.upsert).not.toHaveBeenCalled();
    expect(jwt.sign).not.toHaveBeenCalled();
  });

  it("refuses the same link when used again", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      ...base,
      status: "ACTIVE",
      lastLoginAt: new Date(),
    });
    await expect(auth.verifyEmailAndLogin("t")).rejects.toBeInstanceOf(BadRequestException);
  });

  it("refuses when a concurrent use already claimed the activation", async () => {
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
    (prisma.user.updateMany as jest.Mock).mockResolvedValue({ count: 0 });
    await expect(auth.verifyEmailAndLogin("t")).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
  });

  describe.each(REFUSED)("%s", (_name, patch, sessions) => {
    beforeEach(() => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue({ ...base, ...patch });
      (prisma.user.findMany as jest.Mock).mockResolvedValue([{ ...base, ...patch }]);
      (prisma.refreshToken.count as jest.Mock).mockResolvedValue(sessions);
    });

    it("link is refused with a coded 400 and no session or status change", async () => {
      const err: any = await auth.verifyEmailAndLogin("t").catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toEqual(
        expect.objectContaining({
          code: "ALREADY_VERIFIED",
          message: "Already verified — please sign in",
        }),
      );
      expect(statusWrites()).toHaveLength(0);
      expect(prisma.auditLog.create).not.toHaveBeenCalled();
      expect(prisma.refreshToken.upsert).not.toHaveBeenCalled();
    });

    it("resend sends nothing", async () => {
      const sent = await tenants.sendVerificationAgain("owner@acme.example");
      expect(sent).toBe(false);
      expect(email.send).not.toHaveBeenCalled();
      expect(jwt.sign).not.toHaveBeenCalled();
    });
  });

  it("resend still sends for a signup admin who never signed in", async () => {
    (prisma.user.findMany as jest.Mock).mockResolvedValue([base]);
    (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
    expect(await tenants.sendVerificationAgain("owner@acme.example")).toBe(true);
    expect(email.send).toHaveBeenCalledTimes(1);
  });

  /**
   * B448: an admin another admin deactivated is INACTIVE + TENANT_ADMIN + never signed in, exactly like a sign-up
   * waiting to verify. The deactivation burned their link rows (SA-1096), so they hold rows but none live.
   */
  describe("B448: a deactivated admin who never signed in", () => {
    const linkRows = (live: number, ever: number) =>
      (prisma.userEmailVerificationToken.count as jest.Mock).mockImplementation(
        async (args: { where: { usedAt?: null } }) => ("usedAt" in args.where ? live : ever),
      );

    beforeEach(() => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
      (prisma.user.findMany as jest.Mock).mockResolvedValue([base]);
      linkRows(0, 1);
    });

    it("REG-B448: resend sends no new link", async () => {
      const sent = await tenants.sendVerificationAgain("owner@acme.example");
      expect(sent).toBe(false);
      expect(email.send).not.toHaveBeenCalled();
      expect(jwt.sign).not.toHaveBeenCalled();
    });

    it("REG-B448: a link minted before the deactivation is refused, no activation", async () => {
      const err: any = await auth.verifyEmailAndLogin("t").catch((e) => e);
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toEqual(expect.objectContaining({ code: "ALREADY_VERIFIED" }));
      expect(statusWrites()).toHaveLength(0);
      expect(prisma.refreshToken.upsert).not.toHaveBeenCalled();
    });

    it("REG-B448: a pre-row account that is not alone in its business gets no link", async () => {
      linkRows(0, 0);
      (prisma.user.count as jest.Mock).mockResolvedValue(2);
      expect(await tenants.sendVerificationAgain("owner@acme.example")).toBe(false);
      expect(email.send).not.toHaveBeenCalled();
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
      jwt.verify.mockReturnValue({ sub: "user-1", type: "email_verify", tenantId: "t" });
      await expect(auth.verifyEmailAndLogin("t")).rejects.toBeInstanceOf(BadRequestException);
      expect(statusWrites()).toHaveLength(0);
    });
  });

  describe("B448 pins: the live sign-up link", () => {
    const rawSql = () =>
      prisma.txExecuteRaw.mock.calls.map((c: [TemplateStringsArray]) => c[0].join("?"));

    it("resend locks the account, then writes one more link and burns none, the JWT carries its id", async () => {
      (prisma.user.findMany as jest.Mock).mockResolvedValue([base]);
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
      expect(await tenants.sendVerificationAgain("owner@acme.example")).toBe(true);
      const sql = rawSql();
      expect(sql[0]).toBe(`SELECT 1 FROM "User" WHERE id = ? FOR UPDATE`);
      expect(sql).toHaveLength(2);
      expect(sql[1]).toMatch(/^INSERT INTO "UserEmailVerificationToken"/);
      const claims = jwt.sign.mock.calls[0][0];
      expect(claims).toEqual(
        expect.objectContaining({ sub: "user-1", type: "email_verify", jti: expect.any(String) }),
      );
      // only the hash of the link id is stored
      expect(prisma.txExecuteRaw.mock.calls[1]).not.toContain(claims.jti);
    });

    it("a link whose row is spent or expired is refused, nothing activated", async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
      prisma.txExecuteRaw.mockResolvedValue(0);
      const err: any = await auth.verifyEmailAndLogin("t").catch((e) => e);
      expect(err.getResponse()).toEqual(expect.objectContaining({ code: "ALREADY_VERIFIED" }));
      expect(statusWrites()).toHaveLength(0);
    });

    it("a JWT with no link id is refused while the account holds a live row", async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
      jwt.verify.mockReturnValue({ sub: "user-1", type: "email_verify", tenantId: "t" });
      await expect(auth.verifyEmailAndLogin("t")).rejects.toBeInstanceOf(BadRequestException);
      expect(statusWrites()).toHaveLength(0);
    });

    it("the claim and the activation run in one transaction: User row lock, then the claim (same order as resend)", async () => {
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
      await auth.verifyEmailAndLogin("t");
      expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
      expect(rawSql()[0]).toBe(`SELECT 1 FROM "User" WHERE id = ? FOR UPDATE`);
      expect(rawSql()[1]).toMatch(/^UPDATE "UserEmailVerificationToken" SET "usedAt"/);
      expect(rawSql()[1]).toContain(`"tokenHash" = ? AND "usedAt" IS NULL AND "expiresAt" > ?`);
      // opening one link ends the account's others, in the same transaction
      expect(rawSql()[2]).toBe(
        `UPDATE "UserEmailVerificationToken" SET "usedAt" = ? WHERE "userId" = ? AND "usedAt" IS NULL`,
      );
      expect(statusWrites()).toHaveLength(1);
    });

    it("legacy: a pre-row sign-up alone in its business can resend and use a JWT with no link id", async () => {
      (prisma.userEmailVerificationToken.count as jest.Mock).mockResolvedValue(0);
      (prisma.user.count as jest.Mock).mockResolvedValue(1);
      (prisma.user.findMany as jest.Mock).mockResolvedValue([base]);
      (prisma.user.findUnique as jest.Mock).mockResolvedValue(base);
      expect(await tenants.sendVerificationAgain("owner@acme.example")).toBe(true);
      jwt.verify.mockReturnValue({ sub: "user-1", type: "email_verify", tenantId: "t" });
      await expect(auth.verifyEmailAndLogin("t")).resolves.toHaveProperty("accessToken");
    });
  });
});
