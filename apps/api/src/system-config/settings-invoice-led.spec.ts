import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { UserRole } from "@prisma/client";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";

/** W-2557: GET /settings carries `invoiceLed`, a read-only copy of the tenant switch, for the web's display key. */
describe("SettingsController: invoiceLed (W-2584)", () => {
  const admin = { sub: "u-admin", role: UserRole.TENANT_ADMIN } as any;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };
  let getEffectiveMode: jest.Mock;

  const build = async (withFeatureConfig = true) => {
    svc = {
      get: jest.fn(async () => null),
      set: jest.fn(),
      getAll: jest.fn(async () => ({})),
    };
    const mod = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: createMockPrisma() },
        { provide: EmailService, useValue: { send: jest.fn() } },
        quickKeysSettingsStubProvider,
        ...(withFeatureConfig
          ? [{ provide: FeatureConfigService, useValue: { getEffectiveMode } }]
          : []),
      ],
    }).compile();
    return mod.get(SettingsController);
  };

  beforeEach(() => {
    getEffectiveMode = jest.fn(async () => "on");
  });

  it("is true when the switch mode is on", async () => {
    const controller = await build();
    expect((await controller.getSettings()).invoiceLed).toBe(true);
    expect(getEffectiveMode).toHaveBeenCalledWith(expect.any(String), "invoice_edit_moves_stock");
  });

  it("is false when the switch is off", async () => {
    getEffectiveMode = jest.fn(async () => "off");
    expect((await (await build()).getSettings()).invoiceLed).toBe(false);
  });

  it("is false on a read error", async () => {
    getEffectiveMode = jest.fn(async () => {
      throw new Error("boom");
    });
    expect((await (await build()).getSettings()).invoiceLed).toBe(false);
  });

  it("is false with no feature config service", async () => {
    expect((await (await build(false)).getSettings()).invoiceLed).toBe(false);
  });

  it("PATCH never stores it: the other field is saved, the switch is not touched", async () => {
    getEffectiveMode = jest.fn(async () => "off");
    const controller = await build();
    await controller.updateSettings({ invoiceLed: true, taxRate: 5 }, admin);
    expect(svc.set.mock.calls.map(([key]) => key)).toEqual(["settings.taxRate"]);
    expect((await controller.getSettings()).invoiceLed).toBe(false);
  });
});
