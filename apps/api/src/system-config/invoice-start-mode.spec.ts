import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import {
  INVOICE_START_MODE_CONFIG_KEY as SHARED_KEY,
  INVOICE_START_MODES as SHARED_MODES,
} from "@routeflow/types";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";
import { INVOICE_START_MODE_CONFIG_KEY, INVOICE_START_MODES } from "./invoice-start-mode";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";

/**
 * IF-1b (decision 2026-12-01 invoice-first, PR 8): how web /invoices/new starts for a business. GET/PATCH /settings
 * `invoiceStartMode`, stored in SystemConfig `invoices.startMode`: `chooser` (the default, what every business has
 * today), `sale` (open straight on the sale form) or `invoices_only` (that, with orders off the screen). Only a tenant admin sets it; checked before any write.
 */
describe("SettingsController: invoiceStartMode (IF-1b)", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };
  let prisma: ReturnType<typeof createMockPrisma>;
  let stored: Record<string, string>;
  const admin = { sub: "u-admin", role: UserRole.TENANT_ADMIN } as any;
  const operator = { sub: "u-op", role: UserRole.OPERATOR } as any;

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

  it("the api's key and modes are the shared ones", () => {
    expect(INVOICE_START_MODE_CONFIG_KEY).toBe(SHARED_KEY);
    expect(INVOICE_START_MODE_CONFIG_KEY).toBe("invoices.startMode");
    expect([...INVOICE_START_MODES]).toEqual([...SHARED_MODES]);
  });

  it("accepts chooser or sale, default chooser: a business with no saved key reads chooser", async () => {
    expect((await controller.getSettings()).invoiceStartMode).toBe("chooser");
  });

  it("a stored value off the list reads chooser", async () => {
    stored["invoices.startMode"] = "counter";
    expect((await controller.getSettings()).invoiceStartMode).toBe("chooser");
  });

  it.each(["sale", "chooser", "invoices_only"])(
    "an admin's PATCH %s stores it under invoices.startMode",
    async (mode) => {
      const res = await controller.updateSettings({ invoiceStartMode: mode }, admin);
      expect(svc.set).toHaveBeenCalledWith("invoices.startMode", mode, "customer");
      expect(res.invoiceStartMode).toBe(mode);
    },
  );

  it.each(["Sale", "counter", "invoices-only", "", null, 1, true])(
    "PATCH %p is a 400 and writes nothing, not even the other fields",
    async (bad) => {
      await expect(
        controller.updateSettings({ invoiceStartMode: bad, taxRate: 5 }, admin),
      ).rejects.toEqual(
        new BadRequestException("invoiceStartMode must be chooser, sale or invoices_only"),
      );
      expect(svc.set).not.toHaveBeenCalled();
    },
  );

  it("anyone but a tenant admin is a 403 and nothing is written", async () => {
    await expect(
      controller.updateSettings({ invoiceStartMode: "sale", taxRate: 5 }, operator),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.updateSettings({ invoiceStartMode: "sale" }, undefined),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(svc.set).not.toHaveBeenCalled();
  });

  it("with no business selected it is a 403 and nothing is written", async () => {
    prisma.getTenantId.mockReturnValue(null);
    await expect(
      controller.updateSettings({ invoiceStartMode: "sale" }, admin),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(svc.set).not.toHaveBeenCalled();
  });
});
