import { Test } from "@nestjs/testing";
import { ValidationPipe } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";
import { UpdateInvoiceSettingsDto } from "./dto/update-invoice-settings.dto";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { createMockPrisma } from "../testing/prisma-mock";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";

const KEY = "invoice.productTotalsPlaces";
const SCREENS = ["invoices", "orders", "counter"];

/** W-2719: where "Total by product" shows. One JSON list, read by every screen and written by FINANCE. */
describe("SettingsController: productTotalsPlaces", () => {
  const build = async (stored: Record<string, string>) => {
    const svc = {
      get: jest.fn(async (k: string) => stored[k] ?? null),
      set: jest.fn(async (k: string, v: string) => void (stored[k] = v)),
      getAll: jest.fn(async (prefix: string) =>
        Object.fromEntries(Object.entries(stored).filter(([k]) => k.startsWith(prefix))),
      ),
    };
    const mod = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: createMockPrisma() },
        { provide: EmailService, useValue: { send: jest.fn() } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    return { controller: mod.get(SettingsController), svc };
  };
  const pipe = new ValidationPipe({ whitelist: true });
  const validate = (body: unknown) =>
    pipe.transform(body, { type: "body", metatype: UpdateInvoiceSettingsDto });

  it("a business that never saved it gets the three screens, on both reads", async () => {
    const { controller } = await build({});
    expect((await controller.getSettings()).productTotalsPlaces).toEqual(SCREENS);
    expect((await controller.getInvoiceSettings()).productTotalsPlaces).toEqual(SCREENS);
  });

  it("saves the list once, and a saved empty list stays none", async () => {
    const { controller, svc } = await build({});
    const saved = await controller.updateInvoiceSettings({
      productTotalsPlaces: ["counter", "counter"],
    });
    expect(svc.set).toHaveBeenCalledWith(KEY, '["counter"]', "customer");
    expect(saved.productTotalsPlaces).toEqual(["counter"]);
    await controller.updateInvoiceSettings({ productTotalsPlaces: [] });
    expect((await controller.getSettings()).productTotalsPlaces).toEqual([]);
  });

  it("drops an unknown place already stored", async () => {
    const { controller } = await build({ [KEY]: '["orders","estimates"]' });
    expect((await controller.getSettings()).productTotalsPlaces).toEqual(["orders"]);
  });

  it("refuses an unknown place, a non-list and null", async () => {
    await expect(validate({ productTotalsPlaces: ["counter", "estimates"] })).rejects.toThrow();
    await expect(validate({ productTotalsPlaces: "counter" })).rejects.toThrow();
    await expect(validate({ productTotalsPlaces: null })).rejects.toThrow();
    await expect(validate({ productTotalsPlaces: ["receipt"] })).resolves.toBeTruthy();
  });

  it("is changed by the people who change the invoice settings (FINANCE)", () => {
    expect(
      Reflect.getMetadata(PERMISSION_KEY, SettingsController.prototype.updateInvoiceSettings),
    ).toEqual(["FINANCE"]);
  });
});
