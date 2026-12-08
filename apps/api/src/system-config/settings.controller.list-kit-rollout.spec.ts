import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import {
  LIST_KIT_ROLLOUT_CONFIG_KEY as SHARED_KEY,
  listKitEntryFor,
  parseListKitRollout,
} from "@routeflow/types";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";
import { LIST_KIT_ROLLOUT_CONFIG_KEY } from "./list-kit-rollout";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";

/**
 * W-1374 P-61d: GET /settings returns the business's list kit rollout map as `listKitRollout`, the RAW
 * stored string of SystemConfig `rollout.listKit` (null when unset). The api does not parse it: the
 * one parser is in @routeflow/types, which api runtime code may not import.
 */
const KEY = "settings.listKitRollout";

describe("SettingsController: listKitRollout (W-1374 P-61d)", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };
  let prisma: ReturnType<typeof createMockPrisma>;
  let currentTenant: string;
  // one store per tenant: the service reads only the current tenant's rows (forTenant()).
  let stores: Record<string, Record<string, string>>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    currentTenant = "tenant-a";
    stores = { "tenant-a": {}, "tenant-b": {} };
    prisma.getTenantId.mockImplementation(() => currentTenant);
    svc = {
      get: jest.fn(async (k: string) => stores[currentTenant][k] ?? null),
      set: jest.fn(),
      getAll: jest.fn(async (prefix: string) =>
        Object.fromEntries(
          Object.entries(stores[currentTenant]).filter(([k]) => k.startsWith(prefix)),
        ),
      ),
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

  it("the api's key is the shared one", () => {
    expect(LIST_KIT_ROLLOUT_CONFIG_KEY).toBe(SHARED_KEY);
    expect(LIST_KIT_ROLLOUT_CONFIG_KEY).toBe("settings.listKitRollout");
  });

  it("GET is null when the business has no map", async () => {
    expect((await controller.getSettings()).listKitRollout).toBeNull();
  });

  it("GET returns the stored string untouched, even a value the web will read as unreadable", async () => {
    for (const raw of ['{"invoices":"on"}', "{broken", '["on"]', ""]) {
      stores["tenant-a"][KEY] = raw;
      expect((await controller.getSettings()).listKitRollout).toBe(raw);
    }
  });

  it("reads the key from the settings.* batch, not a second read", async () => {
    await controller.getSettings();
    expect(svc.getAll).toHaveBeenCalledWith("settings.");
    expect(svc.get).not.toHaveBeenCalledWith(KEY);
  });

  it("a stored empty string reaches the web as empty and parses unreadable", async () => {
    stores["tenant-a"][KEY] = "";
    const raw = (await controller.getSettings()).listKitRollout;
    expect(raw).toBe("");
    expect(listKitEntryFor(parseListKitRollout(raw), "invoices")).toBe("unreadable");
  });

  it("tenant B's stored map never reaches tenant A", async () => {
    stores["tenant-b"][KEY] = '{"invoices":"on","customers":"on"}';
    expect((await controller.getSettings()).listKitRollout).toBeNull();
    stores["tenant-a"][KEY] = '{"customers":"off"}';
    expect((await controller.getSettings()).listKitRollout).toBe('{"customers":"off"}');
    currentTenant = "tenant-b";
    expect((await controller.getSettings()).listKitRollout).toBe(
      '{"invoices":"on","customers":"on"}',
    );
  });

  it.each([
    { listKitRollout: '{"invoices":"on"}' },
    { "settings.listKitRollout": '{"invoices":"on"}' },
  ])("has no writer: PATCH /settings with %p writes nothing to the key", async (body) => {
    await controller.updateSettings(body as never);
    for (const [k] of svc.set.mock.calls) expect(k).not.toBe(KEY);
    expect(stores["tenant-a"][KEY]).toBeUndefined();
  });
});
