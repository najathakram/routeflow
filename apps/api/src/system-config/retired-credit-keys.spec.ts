/**
 * W-1963 C1a: `credit_limit.enforce_new_orders` and `credit_limit.enforce_delivery` are retired (never read) and left the
 * platform-only list, so nothing a tenant can call may write them. They were never on a tenant route; this pins the two
 * routes a tenant could try: PUT /policies/:key (not a registered policy key) and PATCH /settings (explicit fields only).
 */
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { BadRequestException } from "@nestjs/common";
import { PolicyService } from "../policy/policy.service";
import { PolicyController } from "../policy/policy.controller";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";
import { createMockPrisma } from "../testing/prisma-mock";
import type { JwtPayload } from "../auth/jwt-payload.interface";

jest.mock("../common/db-locks", () => {
  const actual = jest.requireActual("../common/db-locks");
  return {
    ...actual,
    withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => Promise<unknown>) => ({
      acquired: true,
      value: await fn(),
    })),
  };
});

const RETIRED = ["credit_limit.enforce_new_orders", "credit_limit.enforce_delivery"] as const;
const admin = { sub: "u1", username: "admin", tenantId: "t1" } as unknown as JwtPayload;

describe("retired credit_limit keys stay unwritable by a tenant (W-1963 C1a)", () => {
  it.each(RETIRED)(
    "PUT /policies/%s is refused as an unknown policy key, nothing stored",
    async (key) => {
      const tx = {
        policyValue: { findMany: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
        auditLog: { create: jest.fn() },
      };
      const prisma = {
        tenantTransaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
        getTenantId: jest.fn().mockReturnValue(null),
      };
      const err = await new PolicyController(new PolicyService(prisma as never))
        .set(admin, key, { scopeType: "TENANT", value: "true", reason: "why" } as any)
        .then(
          () => null,
          (e) => e,
        );
      expect(err).toBeInstanceOf(BadRequestException);
      expect((err as BadRequestException).getResponse()).toMatchObject({
        code: "POLICY_KEY_UNKNOWN",
      });
      expect(prisma.tenantTransaction).not.toHaveBeenCalled();
      expect(tx.policyValue.create).not.toHaveBeenCalled();
    },
  );

  it.each(RETIRED)(
    "PATCH /settings with %s in the body writes nothing under that key",
    async (key) => {
      const prisma = createMockPrisma();
      const svc = {
        get: jest.fn().mockResolvedValue(null),
        set: jest.fn().mockResolvedValue(undefined),
        setMany: jest.fn().mockResolvedValue(undefined),
        getAll: jest.fn().mockResolvedValue({}),
      };
      const moduleRef = await Test.createTestingModule({
        controllers: [SettingsController],
        providers: [
          { provide: SystemConfigService, useValue: svc },
          { provide: ConfigService, useValue: { get: jest.fn() } },
          { provide: PrismaService, useValue: prisma },
          { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
          quickKeysSettingsStubProvider,
        ],
      }).compile();
      const controller = moduleRef.get(SettingsController);
      await controller.updateSettings({ [key]: "true", taxRate: "8" });
      const written = [
        ...svc.set.mock.calls.map((c) => c[0]),
        ...svc.setMany.mock.calls.flatMap((c) => (c[0] as [string, string][]).map(([k]) => k)),
      ];
      expect(written).not.toContain(key);
      expect(written).toContain("settings.taxRate"); // the same body still saves what the endpoint does take
    },
  );
});
