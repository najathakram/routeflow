import { Test, TestingModule } from "@nestjs/testing";
import { JwtService } from "@nestjs/jwt";
import { ConfigService } from "@nestjs/config";
import { getQueueToken } from "@nestjs/bull";
import { BadRequestException } from "@nestjs/common";
import * as bcrypt from "bcrypt";
import * as crypto from "crypto";
import { BuyerAuthService } from "./buyer-auth.service";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { AppleOAuthService } from "../auth/apple-oauth.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { mockClaimTransaction } from "../testing/link-claim-tx";

jest.mock("bcrypt", () => ({ compare: jest.fn(), hash: jest.fn() }));

/**
 * Buyer forgot/reset-password flow — mirrors the staff RF-018 flow
 * (auth/password-reset.spec.ts). Also the supported "claim a password" path
 * for buyer accounts auto-created via Google before passwordSet existed.
 */

const JWT_CONFIG = {
  secret: "test-secret",
  refreshSecret: "test-refresh-secret",
  expiresIn: "15m",
  refreshExpiresIn: "30d",
};

const URLS_CONFIG = { web: "https://web.test", mobileWeb: "https://mobile.test" };

const ACTIVE_BUYER = {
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

describe("BuyerAuthService — password reset", () => {
  let service: BuyerAuthService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let emailService: { send: jest.Mock };
  let queue: { add: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();
    emailService = { send: jest.fn().mockResolvedValue({ delivered: true, transport: "resend" }) };
    queue = { add: jest.fn().mockResolvedValue({}) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BuyerAuthService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: JwtService,
          useValue: {
            sign: jest.fn().mockReturnValue("tok"),
            verify: jest.fn(),
            decode: jest.fn().mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 3600 }),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => (key === "urls" ? URLS_CONFIG : JWT_CONFIG)),
          },
        },
        { provide: EmailService, useValue: emailService },
        { provide: getQueueToken("buyer-account-mail"), useValue: queue },
        {
          provide: AppleOAuthService,
          useValue: { revokeForBuyer: jest.fn().mockResolvedValue(undefined) },
        },
      ],
    }).compile();

    service = module.get(BuyerAuthService);
  });

  // ── the request path: queued, no database call ─────────────────────────────

  describe("requestPasswordReset (queued so the reply is the same for every request)", () => {
    const FIXED = "If that address is registered you will receive a reset link shortly.";
    const prismaCalls = () =>
      [prisma.buyerAccount, prisma.buyerPasswordResetToken].flatMap((model) =>
        Object.values(model as unknown as Record<string, jest.Mock>).flatMap(
          (fn) => fn.mock?.calls ?? [],
        ),
      );

    it.each([
      ["an unknown address", null],
      ["a known address", ACTIVE_BUYER],
    ])("R9-2 %s: one password-reset job and no database call", async (_label, account) => {
      prisma.buyerAccount.findUnique.mockResolvedValue(account as any);

      const result = await service.requestPasswordReset("buyer@example.com");

      expect(result).toEqual({ message: FIXED });
      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(queue.add.mock.calls[0]![0]).toBe("password-reset");
      expect(queue.add.mock.calls[0]![2]).toEqual({
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      });
      expect(prismaCalls()).toHaveLength(0);
      expect(emailService.send).not.toHaveBeenCalled();
    });

    it("R9-5 the job data holds exactly the request's email and no token-shaped field", async () => {
      await service.requestPasswordReset("Buyer@Example.com");

      expect(queue.add.mock.calls[0]![1]).toEqual({ email: "Buyer@Example.com" });
    });

    it("R9-4 a queue error still returns the fixed reply, with one log line and no address", async () => {
      queue.add.mockRejectedValue(new Error("redis down for buyer@example.com"));
      const errorSpy = jest.spyOn((service as any).logger, "error");

      const result = await service.requestPasswordReset("buyer@example.com");

      expect(result).toEqual({ message: FIXED });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(String(errorSpy.mock.calls[0]![0])).not.toContain("buyer@example.com");
    });
  });

  // ── the worker: today's behaviour, called directly ─────────────────────────

  describe("issuePasswordReset", () => {
    it("creates a token row and emails a /buyer/reset-password link", async () => {
      prisma.buyerAccount.findUnique.mockResolvedValue(ACTIVE_BUYER as any);
      prisma.buyerPasswordResetToken.deleteMany.mockResolvedValue({ count: 0 } as any);
      prisma.buyerPasswordResetToken.create.mockResolvedValue({} as any);

      const result = await service.issuePasswordReset("buyer@example.com");

      expect(result.message).toContain("If that address is registered");
      expect(prisma.buyerPasswordResetToken.create).toHaveBeenCalledTimes(1);

      const createArg = prisma.buyerPasswordResetToken.create.mock.calls[0]![0];
      expect(createArg.data.buyerAccountId).toBe("buyer-1");
      expect(createArg.data.tokenHash).toBeDefined();
      expect(createArg.data.expiresAt).toBeInstanceOf(Date);

      await Promise.resolve(); // email is fire-and-forget
      const sendArg = emailService.send.mock.calls[0]![0];
      expect(sendArg.to).toBe("buyer@example.com");
      expect(sendArg.html).toContain("https://web.test/buyer/reset-password?token=");
      expect(sendArg.senderClass).toBe("platform");
    });

    it("cleans up previous unexpired unused tokens", async () => {
      prisma.buyerAccount.findUnique.mockResolvedValue(ACTIVE_BUYER as any);

      await service.issuePasswordReset("buyer@example.com");

      expect(prisma.buyerPasswordResetToken.deleteMany).toHaveBeenCalledWith({
        where: {
          buyerAccountId: "buyer-1",
          usedAt: null,
          expiresAt: { gt: expect.any(Date) },
        },
      });
    });

    it.each([
      ["missing account", null],
      ["deleted account", { ...ACTIVE_BUYER, deletedAt: new Date() }],
      ["suspended account", { ...ACTIVE_BUYER, status: "SUSPENDED" }],
    ])("returns the same message for %s (no enumeration)", async (_label, account) => {
      prisma.buyerAccount.findUnique.mockResolvedValue(account as any);

      const result = await service.issuePasswordReset("buyer@example.com");

      expect(result.message).toContain("If that address is registered");
      expect(prisma.buyerPasswordResetToken.create).not.toHaveBeenCalled();
      expect(emailService.send).not.toHaveBeenCalled();
    });
  });

  // ── resetPassword ──────────────────────────────────────────────────────────

  describe("resetPassword", () => {
    const rawToken = "a".repeat(64);
    const fakeHash = crypto.createHash("sha256").update(rawToken).digest("hex");

    // B791: built PER TEST. Built at collection time, its 60 s expiry would start when Jest
    // COLLECTS the file, so a slow run (a loaded host, CI) executed the tests after their own
    // fixture had expired.
    const makeBaseRecord = () => ({
      id: "bprt-1",
      buyerAccountId: "buyer-1",
      tokenHash: fakeHash,
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
      createdAt: new Date(),
    });
    let baseRecord: ReturnType<typeof makeBaseRecord>;
    beforeEach(() => {
      baseRecord = makeBaseRecord();
    });

    beforeEach(() => {
      mockClaimTransaction(prisma);
      prisma.buyerPasswordResetToken.updateMany.mockResolvedValue({ count: 1 } as any);
      (bcrypt.hash as jest.Mock).mockResolvedValue("$2b$10$newhash");
    });

    it("a lost claim (count 0) writes no password and revokes no session", async () => {
      prisma.buyerPasswordResetToken.findUnique.mockResolvedValue(baseRecord as any);
      prisma.buyerPasswordResetToken.updateMany.mockResolvedValue({ count: 0 } as any);

      await expect(service.resetPassword(rawToken, "NewPass1!")).rejects.toThrow(
        "Reset link is invalid or has already been used.",
      );
      expect(prisma.buyerAccount.update).not.toHaveBeenCalled();
      expect(prisma.buyerRefreshToken.deleteMany).not.toHaveBeenCalled();
    });

    it("updates the password, flips passwordSet, and revokes refresh tokens", async () => {
      prisma.buyerPasswordResetToken.findUnique.mockResolvedValue(baseRecord as any);

      const result = await service.resetPassword(rawToken, "NewPass1!");

      expect(result.message).toContain("Password reset successfully");
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.buyerPasswordResetToken.updateMany).toHaveBeenCalledWith({
        where: { tokenHash: fakeHash, usedAt: null, expiresAt: { gt: expect.any(Date) } },
        data: { usedAt: expect.any(Date) },
      });
      expect(prisma.buyerAccount.update).toHaveBeenCalledWith({
        where: { id: "buyer-1" },
        data: { passwordHash: "$2b$10$newhash", passwordSet: true },
      });
      expect(prisma.buyerRefreshToken.deleteMany).toHaveBeenCalledWith({
        where: { buyerAccountId: "buyer-1" },
      });
    });

    it("throws 400 when the token is not found", async () => {
      prisma.buyerPasswordResetToken.findUnique.mockResolvedValue(null);

      await expect(service.resetPassword("badtoken", "NewPass1!")).rejects.toThrow(
        BadRequestException,
      );
    });

    it("throws 400 when the token has already been used", async () => {
      prisma.buyerPasswordResetToken.findUnique.mockResolvedValue({
        ...baseRecord,
        usedAt: new Date(Date.now() - 60_000),
      } as any);

      await expect(service.resetPassword(rawToken, "NewPass1!")).rejects.toThrow(
        BadRequestException,
      );
    });

    it("throws 400 when the token has expired", async () => {
      prisma.buyerPasswordResetToken.findUnique.mockResolvedValue({
        ...baseRecord,
        expiresAt: new Date(Date.now() - 60_000),
      } as any);

      await expect(service.resetPassword(rawToken, "NewPass1!")).rejects.toThrow(
        BadRequestException,
      );
    });
  });
});
