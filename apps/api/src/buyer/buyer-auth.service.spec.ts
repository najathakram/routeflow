import { Test, TestingModule } from "@nestjs/testing";
import { JwtService } from "@nestjs/jwt";
import { ConfigService } from "@nestjs/config";
import { UnauthorizedException } from "@nestjs/common";
import * as bcrypt from "bcrypt";
import { BuyerAuthService } from "./buyer-auth.service";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { AppleOAuthService } from "../auth/apple-oauth.service";
import { createMockPrisma } from "../testing/prisma-mock";

jest.mock("bcrypt", () => ({
  compare: jest.fn(),
  hash: jest.fn(),
}));

const JWT_CONFIG = {
  secret: "test-secret",
  refreshSecret: "test-refresh-secret",
  expiresIn: "15m",
  refreshExpiresIn: "30d",
};

const MOCK_ACCOUNT = {
  id: "buyer-1",
  email: "buyer@example.com",
  passwordHash: "$2b$10$hash",
  passwordSet: true,
  name: "Buyer One",
  googleId: null as string | null,
  status: "ACTIVE" as const,
  emailVerified: true,
  failedLoginAttempts: 0,
  lockedUntil: null as Date | null,
  deletedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe("BuyerAuthService — account lockout", () => {
  let service: BuyerAuthService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BuyerAuthService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: JwtService,
          useValue: {
            sign: jest.fn().mockReturnValue("mock-token"),
            verify: jest.fn(),
            decode: jest.fn().mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 3600 }),
          },
        },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(JWT_CONFIG) } },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        {
          provide: AppleOAuthService,
          useValue: { revokeForBuyer: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();
    service = module.get(BuyerAuthService);
  });

  const login = () => service.login({ email: MOCK_ACCOUNT.email, password: "whatever" }, undefined);

  beforeEach(() => {
    (bcrypt.compare as jest.Mock).mockClear();
  });

  it("locked account gets the identical 'Invalid credentials' WITHOUT running bcrypt", async () => {
    prisma.buyerAccount.findUnique.mockResolvedValue({
      ...MOCK_ACCOUNT,
      lockedUntil: new Date(Date.now() + 60_000),
    });

    await expect(login()).rejects.toThrow(new UnauthorizedException("Invalid credentials"));
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(prisma.buyerAccount.update).not.toHaveBeenCalled();
  });

  it("a failed attempt increments the counter and still says 'Invalid credentials'", async () => {
    prisma.buyerAccount.findUnique.mockResolvedValue({ ...MOCK_ACCOUNT, failedLoginAttempts: 2 });
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);

    await expect(login()).rejects.toThrow(new UnauthorizedException("Invalid credentials"));
    expect(prisma.buyerAccount.update).toHaveBeenCalledWith({
      where: { id: "buyer-1" },
      data: { failedLoginAttempts: 3 },
    });
  });

  it("the Nth failure locks for 15 minutes and resets the counter", async () => {
    prisma.buyerAccount.findUnique.mockResolvedValue({
      ...MOCK_ACCOUNT,
      failedLoginAttempts: BuyerAuthService.LOCKOUT_THRESHOLD - 1,
    });
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);

    const before = Date.now();
    await expect(login()).rejects.toThrow(UnauthorizedException);

    const update = prisma.buyerAccount.update.mock.calls[0][0];
    expect(update.data.failedLoginAttempts).toBe(0);
    const lockedUntil = update.data.lockedUntil as Date;
    expect(lockedUntil.getTime()).toBeGreaterThanOrEqual(
      before + BuyerAuthService.LOCKOUT_WINDOW_MS - 1000,
    );
  });

  it("a successful login clears the counter and any expired lock", async () => {
    prisma.buyerAccount.findUnique.mockResolvedValue({
      ...MOCK_ACCOUNT,
      failedLoginAttempts: 4,
      lockedUntil: new Date(Date.now() - 60_000), // expired
    });
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);
    prisma.buyerRefreshToken.create.mockResolvedValue({});

    const result = await login();

    expect(result.buyer.id).toBe("buyer-1");
    expect(prisma.buyerAccount.update).toHaveBeenCalledWith({
      where: { id: "buyer-1" },
      data: { failedLoginAttempts: 0, lockedUntil: null },
    });
  });

  it("a failure after an expired lock restarts the streak at 1", async () => {
    prisma.buyerAccount.findUnique.mockResolvedValue({
      ...MOCK_ACCOUNT,
      failedLoginAttempts: 0,
      lockedUntil: new Date(Date.now() - 60_000), // expired
    });
    (bcrypt.compare as jest.Mock).mockResolvedValue(false);

    await expect(login()).rejects.toThrow(UnauthorizedException);
    expect(prisma.buyerAccount.update).toHaveBeenCalledWith({
      where: { id: "buyer-1" },
      data: { failedLoginAttempts: 1, lockedUntil: null },
    });
  });
});

describe("BuyerAuthService — F5-003 refresh realm discriminator", () => {
  let service: BuyerAuthService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let jwtService: { sign: jest.Mock; verify: jest.Mock; decode: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();
    jwtService = {
      sign: jest.fn().mockReturnValue("mock-token"),
      verify: jest.fn(),
      decode: jest.fn().mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 3600 }),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BuyerAuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: jwtService },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(JWT_CONFIG) } },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        {
          provide: AppleOAuthService,
          useValue: { revokeForBuyer: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();
    service = module.get(BuyerAuthService);
  });

  function primeValidStoredToken() {
    prisma.buyerRefreshToken.findUnique.mockResolvedValue({
      id: "session-1",
      buyerAccountId: "buyer-1",
      tokenHash: "h",
      expiresAt: new Date(Date.now() + 60_000),
      userAgent: null,
      ipAddress: null,
      deviceName: null,
    } as any);
    prisma.buyerRefreshToken.updateMany.mockResolvedValue({ count: 1 } as any);
    prisma.buyerAccount.findUnique.mockResolvedValue({ ...MOCK_ACCOUNT } as any);
    prisma.buyerRefreshToken.upsert.mockResolvedValue({} as any);
  }

  it("rejects a staff-typed refresh token on the buyer refresh path", async () => {
    jwtService.verify.mockReturnValue({ sub: "buyer-1", type: "staff" });

    await expect(service.refresh("staff-token", undefined)).rejects.toThrow(UnauthorizedException);
    expect(prisma.buyerRefreshToken.findUnique).not.toHaveBeenCalled();
  });

  it("allows a legacy (no-type) refresh token — grace so live sessions survive", async () => {
    jwtService.verify.mockReturnValue({ sub: "buyer-1" }); // no `type`
    primeValidStoredToken();

    const result = await service.refresh("legacy-token", undefined);

    expect(result).toHaveProperty("accessToken");
    expect(result.buyer.id).toBe("buyer-1");
  });

  it("allows a buyer-typed token and mints a buyer-typed replacement", async () => {
    jwtService.verify.mockReturnValue({ sub: "buyer-1", type: "buyer" });
    primeValidStoredToken();

    const result = await service.refresh("buyer-token", undefined);

    expect(result).toHaveProperty("accessToken");
    // calls[0] = access payload, calls[1] = rotated refresh payload
    expect(jwtService.sign.mock.calls[1]![0]).toMatchObject({ sub: "buyer-1", type: "buyer" });
  });

  it("stamps type:buyer on the refresh token minted at login", async () => {
    prisma.buyerAccount.findUnique.mockResolvedValue({ ...MOCK_ACCOUNT } as any);
    (bcrypt.compare as jest.Mock).mockResolvedValue(true);
    prisma.buyerRefreshToken.upsert.mockResolvedValue({} as any);

    await service.login({ email: MOCK_ACCOUNT.email, password: "whatever" }, undefined);

    expect(jwtService.sign.mock.calls[1]![0]).toMatchObject({ sub: "buyer-1", type: "buyer" });
  });
});

/** W-3695: over a table that behaves (real tokens, rows by hash), so a test says what a session can still do. */
describe("BuyerAuthService — W-3695 a refresh rotates its session in place", () => {
  type Row = Record<string, any> & { id: string; tokenHash: string; buyerAccountId: string };
  const DEVICE = { userAgent: "UA", ipAddress: "10.0.0.1", deviceName: "Till" };
  let rows: Row[];
  let account: Record<string, any> | null;
  let service: BuyerAuthService;
  let prisma: ReturnType<typeof createMockPrisma>;

  const matches = (row: Row, where: Record<string, unknown>) =>
    Object.entries(where).every(([k, v]) => row[k] === v);

  beforeEach(async () => {
    rows = [];
    account = { ...MOCK_ACCOUNT };
    prisma = createMockPrisma();
    const table = prisma.buyerRefreshToken as any;
    table.findUnique.mockImplementation(async ({ where }: any) => {
      const row = rows.find((r) => matches(r, where));
      return row ? { ...row } : null;
    });
    table.deleteMany.mockImplementation(async ({ where }: any) => {
      const before = rows.length;
      rows = rows.filter((r) => !matches(r, where));
      return { count: before - rows.length };
    });
    table.updateMany.mockImplementation(async ({ where, data }: any) => {
      const hit = rows.filter((r) => matches(r, where));
      for (const r of hit) for (const [k, v] of Object.entries(data)) if (v !== undefined) r[k] = v;
      return { count: hit.length };
    });
    table.upsert.mockImplementation(async ({ where, create, update }: any) => {
      const row = rows.find((r) => matches(r, where));
      if (row) Object.assign(row, update);
      else rows.push({ id: `session-${rows.length + 1}`, createdAt: new Date(), ...create });
    });
    (prisma.buyerAccount as any).findUnique.mockImplementation(async () => account);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BuyerAuthService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: new JwtService({}) },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(JWT_CONFIG) } },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        {
          provide: AppleOAuthService,
          useValue: { revokeForBuyer: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();
    service = module.get(BuyerAuthService);
  });

  const signedIn = async (device = DEVICE) =>
    (await service.issueBuyerTokenPair("buyer-1", MOCK_ACCOUNT.email, "Buyer One", device))
      .refreshToken;

  it("the session keeps its row, its age and its device; the old token is over", async () => {
    const old = await signedIn();
    const { id, createdAt } = rows[0]!;
    const { refreshToken } = await service.refresh(old);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id, createdAt, ...DEVICE });
    await expect(service.refresh(old)).rejects.toThrow("Refresh token revoked or expired");
    await expect(service.refresh(refreshToken)).resolves.toHaveProperty("accessToken");
  });

  it.each([
    ["the account can't be read", () => (prisma.buyerAccount as any).findUnique],
    ["the new token can't be stored", () => (prisma.buyerRefreshToken as any).updateMany],
  ])("%s: the same token works on the next try", async (_n, failing) => {
    const old = await signedIn();
    failing().mockRejectedValueOnce(new Error("connection lost"));
    await expect(service.refresh(old)).rejects.toThrow("connection lost");
    await expect(service.refresh(old)).resolves.toHaveProperty("refreshToken");
    expect(rows).toHaveLength(1);
  });

  it.each([
    ["suspended", { ...MOCK_ACCOUNT, status: "SUSPENDED" }],
    ["deleted", { ...MOCK_ACCOUNT, deletedAt: new Date() }],
    ["gone", null],
  ])("an account that is %s is refused, and its session ends", async (_n, now) => {
    const old = await signedIn();
    account = now;
    await expect(service.refresh(old)).rejects.toThrow(UnauthorizedException);
    expect(rows).toHaveLength(0);
  });

  it("two refreshes of one token at the same moment both succeed, as before", async () => {
    const old = await signedIn();
    const pairs = await Promise.all([service.refresh(old), service.refresh(old)]);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.deviceName)).toEqual(["Till", "Till"]);
    for (const { refreshToken } of pairs)
      await expect(service.refresh(refreshToken)).resolves.toHaveProperty("accessToken");
  });

  it("signed out while the refresh runs: refused, and no session comes back", async () => {
    const old = await signedIn();
    (prisma.buyerAccount as any).findUnique.mockImplementationOnce(async () => {
      await service.logout("buyer-1");
      return account;
    });
    await expect(service.refresh(old)).rejects.toThrow("Refresh token revoked or expired");
    expect(rows).toHaveLength(0);
  });

  it("two sessions refreshed in the same second stay two sessions", async () => {
    const [a, b] = [await signedIn(), await signedIn({ ...DEVICE, deviceName: "Phone" })];
    expect(a).not.toBe(b);
    const pairs = await Promise.all([service.refresh(a), service.refresh(b)]);
    expect(pairs[0]!.refreshToken).not.toBe(pairs[1]!.refreshToken);
    expect(new Set(rows.map((r) => r.tokenHash)).size).toBe(2);
    expect(rows.map((r) => r.deviceName).sort()).toEqual(["Phone", "Till"]);
  });
});
