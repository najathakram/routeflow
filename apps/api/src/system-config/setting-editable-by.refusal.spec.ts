/**
 * W-1962 W1b: `assertTenantWritable`, the one helper every customer writer of a setting store calls, and its
 * SystemConfig call site. Nothing here changes what a customer can do today: no customer-written key is platform.
 */
import { ForbiddenException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { EncryptionService } from "../common/encryption.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { PLATFORM_ONLY_SETTING_KEYS, assertTenantWritable } from "./setting-editable-by";
import { SystemConfigService } from "./system-config.service";

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as ForbiddenException).getResponse?.();
  }
  return null;
};

describe("assertTenantWritable", () => {
  const onlyWe = [...PLATFORM_ONLY_SETTING_KEYS][0];

  it("refuses a customer write of a platform-only key, naming the key", () => {
    expect(codeOf(() => assertTenantWritable([onlyWe], "customer"))).toMatchObject({
      statusCode: 403,
      code: API_ERROR_CODES.SETTING_PLATFORM_ONLY,
    });
  });

  it("lets a platform write of a platform-only key through, and a customer write of a tenant key", () => {
    expect(() => assertTenantWritable([onlyWe], "platform")).not.toThrow();
    expect(() => assertTenantWritable(["settings.taxRate", "timezone"], "customer")).not.toThrow();
  });

  it("refuses a write that names no kind (or an unknown one), for any key", () => {
    for (const kind of [undefined, null, "", "staff"] as unknown[]) {
      expect(codeOf(() => assertTenantWritable(["settings.taxRate"], kind as never))).toMatchObject(
        {
          code: API_ERROR_CODES.SETTING_PLATFORM_ONLY,
        },
      );
    }
  });

  it("checks every key, so one only-we key refuses the whole batch", () => {
    expect(() => assertTenantWritable(["settings.taxRate", onlyWe], "customer")).toThrow(
      ForbiddenException,
    );
  });

  it("takes the row's marker from the caller for stores with their own copy (policy, feature config)", () => {
    expect(() => assertTenantWritable(["x"], "customer", () => true)).toThrow(ForbiddenException);
    expect(() => assertTenantWritable(["x"], "platform", () => true)).not.toThrow();
  });
});

describe("SystemConfigService write refuses a customer write of a platform-only key", () => {
  async function build() {
    const prisma = createMockPrisma();
    prisma.systemConfig.findFirst.mockResolvedValue(null);
    const moduleRef = await Test.createTestingModule({
      providers: [
        SystemConfigService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: EncryptionService,
          useValue: { encrypt: jest.fn((v) => v), decrypt: jest.fn() },
        },
      ],
    }).compile();
    return { svc: moduleRef.get(SystemConfigService), prisma };
  }

  it("a customer set of credit_limit.enforce_new_orders is refused and writes nothing", async () => {
    const { svc, prisma } = await build();
    await expect(
      svc.set("credit_limit.enforce_new_orders", "true", "customer"),
    ).rejects.toMatchObject({ response: { code: API_ERROR_CODES.SETTING_PLATFORM_ONLY } });
    expect(prisma.systemConfig.create).not.toHaveBeenCalled();
  });

  it("a customer batch holding one only-we key writes none of it", async () => {
    const { svc, prisma } = await build();
    await expect(
      svc.setMany(
        [
          ["settings.taxRate", "8"],
          ["units.orderUnit", "case"],
        ],
        "customer",
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.systemConfig.create).not.toHaveBeenCalled();
  });

  it("a customer set of a tenant key still writes", async () => {
    const { svc, prisma } = await build();
    await svc.set("settings.taxRate", "8.25", "customer");
    expect(prisma.systemConfig.create).toHaveBeenCalledTimes(1);
  });
});
