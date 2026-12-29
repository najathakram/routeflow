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
      set: jest.fn(
        async (k: string, v: string | ((before: string | null) => string)) =>
          void (stored[k] = typeof v === "string" ? v : v(stored[k] ?? null)),
      ),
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

  // W-2799: a tick sends its own place; the server changes the list as it stands at the write.
  it("one place on or off keeps the rest of the stored list, a paper place included", async () => {
    const { controller } = await build({ [KEY]: '["orders","receipt"]' });
    const on = await controller.updateInvoiceSettings({ productTotalsOn: "counter" });
    expect(on.productTotalsPlaces).toEqual(["orders", "counter", "receipt"]);
    const off = await controller.updateInvoiceSettings({ productTotalsOff: "orders" });
    expect(off.productTotalsPlaces).toEqual(["counter", "receipt"]);
    await controller.updateInvoiceSettings({ productTotalsOn: "counter" });
    expect((await controller.getSettings()).productTotalsPlaces).toEqual(["counter", "receipt"]);
  });

  it("a place that is already on stores the same text again, so no change is logged", async () => {
    const { controller, svc } = await build({ [KEY]: '["orders","counter"]' });
    await controller.updateInvoiceSettings({ productTotalsOn: "orders" });
    const change = svc.set.mock.lastCall![1] as unknown as (before: string) => string;
    expect(change('["orders","counter"]')).toBe('["orders","counter"]');
  });

  it("one place off, never saved before, starts from the three screens", async () => {
    const { controller } = await build({});
    const saved = await controller.updateInvoiceSettings({ productTotalsOff: "orders" });
    expect(saved.productTotalsPlaces).toEqual(["invoices", "counter"]);
  });

  it("drops an unknown place already stored", async () => {
    const { controller } = await build({ [KEY]: '["orders","estimates"]' });
    expect((await controller.getSettings()).productTotalsPlaces).toEqual(["orders"]);
  });

  it("refuses an unknown place, a non-list and null", async () => {
    await expect(validate({ productTotalsPlaces: ["counter", "estimates"] })).rejects.toThrow();
    await expect(validate({ productTotalsPlaces: "counter" })).rejects.toThrow();
    await expect(validate({ productTotalsPlaces: null })).rejects.toThrow();
    await expect(validate({ productTotalsOn: "estimates" })).rejects.toThrow();
    await expect(validate({ productTotalsOff: null })).rejects.toThrow();
    await expect(validate({ productTotalsOff: "receipt" })).resolves.toBeTruthy();
    await expect(validate({ productTotalsPlaces: ["receipt"] })).resolves.toBeTruthy();
  });

  // The product lines a person confirmed: a name, and the whole names of the products in it.
  const LINES = "invoice.productLines";
  const kit = (...flavors: string[]) => ({
    name: "Acme Kit 30K",
    products: flavors.map((f) => `Acme Kit 30K ${f}`),
  });

  it("no line confirmed, or an unreadable list, is none; GET /settings never carries the list", async () => {
    for (const stored of [{}, { [LINES]: "{" }, { [LINES]: JSON.stringify([kit("Mint")]) }]) {
      const { controller } = await build(stored as Record<string, string>);
      expect(JSON.stringify(await controller.getSettings())).not.toContain("productLines");
      const { productLines } = await controller.getInvoiceSettings();
      expect(productLines).toEqual((stored as any)[LINES]?.length > 1 ? [kit("Mint")] : []);
    }
  });

  it("two saves keep each other's products; one moves only when the save takes it off its line", async () => {
    const { controller, svc } = await build({});
    await controller.updateInvoiceSettings({ productLinesOn: [kit("Mint", "Lime")] });
    expect(svc.set).toHaveBeenCalledWith(LINES, expect.any(Function), "customer");
    const both = await controller.updateInvoiceSettings({ productLinesOn: [kit("Kiwi")] });
    expect(both.productLines).toEqual([kit("Mint", "Lime", "Kiwi")]);
    const other = { name: "Acme Fresh", products: ["Acme Kit 30K Mint"] };
    const offered = await controller.updateInvoiceSettings({ productLinesOn: [other] });
    expect(offered.productLines).toEqual([kit("Mint", "Lime", "Kiwi")]);
    const moved = await controller.updateInvoiceSettings({
      productLinesOn: [other],
      productLinesOff: other.products,
    });
    expect(moved.productLines).toEqual([kit("Lime", "Kiwi"), other]);
    const off = await controller.updateInvoiceSettings({
      productLinesOff: ["Acme Kit 30K Mint", "Acme Kit 30K Kiwi", "Acme Tray"],
    });
    expect(off.productLines).toEqual([kit("Lime")]);
    expect((await controller.getSettings()).productTotalsPlaces).toEqual(SCREENS);
  });

  it("empty lists write nothing", async () => {
    const { controller, svc } = await build({});
    await controller.updateInvoiceSettings({ productLinesOn: [], productLinesOff: [] });
    expect(svc.set).not.toHaveBeenCalled();
  });

  it("refuses a wrong shape, and takes any product name as it is", async () => {
    const bad = [null, "Acme", [3], ["Acme"], [null], [{}], [[]], [{ name: "Acme" }]];
    const lines = [
      { name: "", products: ["a"] },
      { name: "A", products: [3] },
    ].map((l) => [l]);
    for (const productLinesOn of [...bad, ...lines])
      await expect(validate({ productLinesOn })).rejects.toThrow();
    for (const productLinesOff of [null, "Acme", [3], [null], [{}]])
      await expect(validate({ productLinesOff })).rejects.toThrow();
    const live = new ValidationPipe({ whitelist: true, transform: true });
    const body = {
      productLinesOn: [{ name: "Acme", products: [` Acme  ${"x".repeat(900)} `] }],
      productLinesOff: [" Acme "],
    };
    await expect(
      live.transform(body, { type: "body", metatype: UpdateInvoiceSettingsDto }),
    ).resolves.toEqual(body);
  });

  it("is changed by the people who change the invoice settings (FINANCE)", () => {
    expect(
      Reflect.getMetadata(PERMISSION_KEY, SettingsController.prototype.updateInvoiceSettings),
    ).toEqual(["FINANCE"]);
  });
});
