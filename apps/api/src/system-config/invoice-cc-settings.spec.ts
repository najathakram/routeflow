import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import {
  INVOICE_CC_AUTOMATIC_CONFIG_KEY as SHARED_AUTO_KEY,
  INVOICE_CC_MAX as SHARED_MAX,
  INVOICE_CC_RECIPIENTS_CONFIG_KEY as SHARED_LIST_KEY,
} from "@routeflow/types";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";
import {
  INVOICE_CC_AUTOMATIC_CONFIG_KEY,
  INVOICE_CC_MAX,
  INVOICE_CC_RECIPIENTS_CONFIG_KEY,
} from "./invoice-cc";
import { SETTINGS_AUDIT_VALUE_KEYS } from "./settings-audit";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";

/**
 * IF-8b (decision 2026-12-01 invoice-first, section 11.4, PR 27): the business's CC list for invoice emails. GET/PATCH
 * /settings `invoiceCcRecipients` (0-3 addresses) and `invoiceCcAutomaticSends` (default off), stored in SystemConfig
 * `invoice.ccRecipients` (a JSON array) and `invoice.ccAutomaticSends`. Only a tenant admin sets either; everything is
 * checked before any write. Each SystemConfig write is audited with its before and after by SystemConfigService.set
 * (`settings.changed`); the audit-key pin below is what makes that row carry the values.
 */
describe("SettingsController: invoice CC list (IF-8b)", () => {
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

  it("the api's keys and cap are the shared ones", () => {
    expect(INVOICE_CC_RECIPIENTS_CONFIG_KEY).toBe(SHARED_LIST_KEY);
    expect(INVOICE_CC_RECIPIENTS_CONFIG_KEY).toBe("invoice.ccRecipients");
    expect(INVOICE_CC_AUTOMATIC_CONFIG_KEY).toBe(SHARED_AUTO_KEY);
    expect(INVOICE_CC_AUTOMATIC_CONFIG_KEY).toBe("invoice.ccAutomaticSends");
    expect(INVOICE_CC_MAX).toBe(SHARED_MAX);
    expect(INVOICE_CC_MAX).toBe(3);
  });

  it("a business with nothing saved reads an empty list and automatic sends off", async () => {
    const s = await controller.getSettings();
    expect(s.invoiceCcRecipients).toEqual([]);
    expect(s.invoiceCcAutomaticSends).toBe(false);
  });

  it("an admin saves two addresses: stored as JSON, read back in order", async () => {
    const res = await controller.updateSettings(
      { invoiceCcRecipients: ["Owner@Shop.com", "books@shop.com"] },
      admin,
    );
    expect(svc.set).toHaveBeenCalledWith(
      "invoice.ccRecipients",
      JSON.stringify(["Owner@Shop.com", "books@shop.com"]),
      "customer",
    );
    expect(res.invoiceCcRecipients).toEqual(["Owner@Shop.com", "books@shop.com"]);
  });

  it("four addresses is a 400 and writes nothing, not even the other fields", async () => {
    await expect(
      controller.updateSettings(
        { invoiceCcRecipients: ["a@x.com", "b@x.com", "c@x.com", "d@x.com"], taxRate: 5 },
        admin,
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(svc.set).not.toHaveBeenCalled();
  });

  it.each([["not-an-address"], ["a@x.com, b@x.com"], ["a b@x.com"], ["x@y"], [""], [42], [null]])(
    "a malformed address %p is a 400 and writes nothing",
    async (bad) => {
      await expect(
        controller.updateSettings({ invoiceCcRecipients: [bad] }, admin),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(svc.set).not.toHaveBeenCalled();
    },
  );

  it("a placeholder import address is a 400 (it can never be delivered)", async () => {
    await expect(
      controller.updateSettings({ invoiceCcRecipients: ["x@imported.local"] }, admin),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("not a list is a 400", async () => {
    await expect(
      controller.updateSettings({ invoiceCcRecipients: "a@x.com" }, admin),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("duplicates collapse to one (case does not matter), the first spelling kept", async () => {
    const res = await controller.updateSettings(
      { invoiceCcRecipients: ["A@x.com", "a@X.com", " a@x.com "] },
      admin,
    );
    expect(res.invoiceCcRecipients).toEqual(["A@x.com"]);
  });

  it("four copies of one address is not four addresses: it saves as one", async () => {
    const res = await controller.updateSettings(
      { invoiceCcRecipients: ["a@x.com", "a@x.com", "a@x.com", "a@x.com"] },
      admin,
    );
    expect(res.invoiceCcRecipients).toEqual(["a@x.com"]);
  });

  it("an empty list clears it", async () => {
    stored["invoice.ccRecipients"] = JSON.stringify(["a@x.com"]);
    const res = await controller.updateSettings({ invoiceCcRecipients: [] }, admin);
    expect(svc.set).toHaveBeenCalledWith("invoice.ccRecipients", "[]", "customer");
    expect(res.invoiceCcRecipients).toEqual([]);
  });

  it("an operator changing the list is a 403 and writes nothing", async () => {
    await expect(
      controller.updateSettings({ invoiceCcRecipients: ["a@x.com"] }, operator),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(svc.set).not.toHaveBeenCalled();
  });

  it("an operator changing automatic sends is a 403 too", async () => {
    await expect(
      controller.updateSettings({ invoiceCcAutomaticSends: true }, operator),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(svc.set).not.toHaveBeenCalled();
  });

  it("no business selected is a 403 and writes nothing", async () => {
    prisma.getTenantId.mockReturnValue(null);
    await expect(
      controller.updateSettings({ invoiceCcRecipients: ["a@x.com"] }, admin),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(svc.set).not.toHaveBeenCalled();
  });

  it("automatic sends: true and false store as text, anything else is a 400", async () => {
    let res = await controller.updateSettings({ invoiceCcAutomaticSends: true }, admin);
    expect(svc.set).toHaveBeenCalledWith("invoice.ccAutomaticSends", "true", "customer");
    expect(res.invoiceCcAutomaticSends).toBe(true);
    res = await controller.updateSettings({ invoiceCcAutomaticSends: false }, admin);
    expect(svc.set).toHaveBeenCalledWith("invoice.ccAutomaticSends", "false", "customer");
    expect(res.invoiceCcAutomaticSends).toBe(false);
    await expect(
      controller.updateSettings({ invoiceCcAutomaticSends: "yes" }, admin),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("a stored list that is not valid JSON, or holds a bad entry, reads as the good entries only", async () => {
    stored["invoice.ccRecipients"] = "{oops";
    expect((await controller.getSettings()).invoiceCcRecipients).toEqual([]);
    stored["invoice.ccRecipients"] = JSON.stringify(["ok@x.com", "bad", 5, "ok@x.com"]);
    expect((await controller.getSettings()).invoiceCcRecipients).toEqual(["ok@x.com"]);
  });

  it("an admin's change is audited with before and after: both keys are in the audit's value list", () => {
    // SystemConfigService.set writes the `settings.changed` row in the same transaction and copies the values only for a
    // key this list names (settings-audit.ts); without it the row would name the key and no values.
    expect(SETTINGS_AUDIT_VALUE_KEYS).toContain("invoice.ccRecipients");
    expect(SETTINGS_AUDIT_VALUE_KEYS).toContain("invoice.ccAutomaticSends");
  });
});
