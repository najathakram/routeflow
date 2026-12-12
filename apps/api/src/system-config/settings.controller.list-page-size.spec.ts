import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import {
  LIST_DEFAULT_PAGE_SIZE_CONFIG_KEY as SHARED_KEY,
  LIST_PAGE_SIZES as SHARED_SIZES,
} from "@routeflow/types";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";
import { LIST_DEFAULT_PAGE_SIZE_CONFIG_KEY, LIST_PAGE_SIZES } from "./list-page-size";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";

/**
 * IF-9b: the business default rows per page rides GET/PATCH /settings as `listDefaultPageSize`, stored in
 * SystemConfig `lists.defaultPageSize`. Only 10, 20, 50 or 100 are stored (checked before any write); a stored
 * value off that list reads as null, so the lists fall back to 20.
 */
describe("SettingsController: listDefaultPageSize (IF-9b)", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };
  let prisma: ReturnType<typeof createMockPrisma>;
  let stored: Record<string, string>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    stored = {};
    svc = {
      get: jest.fn(async (k: string) => stored[k] ?? null),
      set: jest.fn(async (k: string, v: string) => {
        stored[k] = v;
      }),
      getAll: jest.fn(async () => ({})),
    };
    const mod = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { send: jest.fn() } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    controller = mod.get(SettingsController);
  });

  it("the api's key and sizes are the shared ones", () => {
    expect(LIST_DEFAULT_PAGE_SIZE_CONFIG_KEY).toBe(SHARED_KEY);
    expect([...LIST_PAGE_SIZES]).toEqual([...SHARED_SIZES]);
  });

  it("GET is null when the business has not chosen one", async () => {
    expect((await controller.getSettings()).listDefaultPageSize).toBeNull();
  });

  it("PATCH 100 stores it under lists.defaultPageSize and GET returns 100", async () => {
    const res = await controller.updateSettings({ listDefaultPageSize: 100 });
    expect(svc.set).toHaveBeenCalledWith("lists.defaultPageSize", "100", "customer");
    expect(res.listDefaultPageSize).toBe(100);
  });

  it.each([37, "37", 0, "100.0", null, "abc", 1000])(
    "PATCH %p is a 400 and writes nothing, not even the other fields",
    async (bad) => {
      await expect(
        controller.updateSettings({ listDefaultPageSize: bad, taxRate: 5 }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(svc.set).not.toHaveBeenCalled();
    },
  );

  it("PATCH with no business selected is a 403 and writes nothing", async () => {
    prisma.getTenantId.mockReturnValue(null);
    await expect(controller.updateSettings({ listDefaultPageSize: 50 })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(svc.set).not.toHaveBeenCalled();
  });

  it("a stored value off the list reads as null", async () => {
    stored["lists.defaultPageSize"] = "37";
    expect((await controller.getSettings()).listDefaultPageSize).toBeNull();
  });
});
