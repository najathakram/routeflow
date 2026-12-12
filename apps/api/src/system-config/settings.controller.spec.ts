import { Test, TestingModule } from "@nestjs/testing";
import { validate, validateSync } from "class-validator";
import { plainToInstance } from "class-transformer";
import { UpdateInvoiceSettingsDto } from "./dto/update-invoice-settings.dto";
import { ConfigService } from "@nestjs/config";
import { BadRequestException } from "@nestjs/common";
import { SettingsController } from "./settings.controller";
import { SystemConfigService } from "./system-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { quickKeysSettingsStubProvider } from "../testing/quick-keys-settings-stub";
import { createMockPrisma } from "../testing/prisma-mock";

// WP2: settings.taxRate is stored as a PERCENT (0-100, string) — see
// apps/api/src/common/tax-rate.ts. A direct PATCH call can otherwise store an
// out-of-range value (bypassing the web form's min(0).max(100)) that later
// gets divided by 100 into a fraction by every reader.
describe("SettingsController — PATCH /settings taxRate validation", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();

    controller = module.get<SettingsController>(SettingsController);
  });

  it("accepts a taxRate within 0-100 and stores it under settings.taxRate", async () => {
    await controller.updateSettings({ taxRate: "10" });
    expect(svc.set).toHaveBeenCalledWith("settings.taxRate", "10", "customer");
  });

  it("rejects a taxRate above 100 with a 400 and does not write it", async () => {
    await expect(controller.updateSettings({ taxRate: "150" })).rejects.toThrow(
      BadRequestException,
    );
    await expect(controller.updateSettings({ taxRate: "150" })).rejects.toThrow(
      "Tax rate must be between 0 and 100 (percent)",
    );
    expect(svc.set).not.toHaveBeenCalled();
  });

  it("rejects a negative taxRate with a 400 and does not write it", async () => {
    await expect(controller.updateSettings({ taxRate: "-1" })).rejects.toThrow(BadRequestException);
    expect(svc.set).not.toHaveBeenCalled();
  });

  it("rejects a non-numeric taxRate with a 400 and does not write it", async () => {
    await expect(controller.updateSettings({ taxRate: "abc" })).rejects.toThrow(
      BadRequestException,
    );
    expect(svc.set).not.toHaveBeenCalled();
  });

  // R5-1 (SA-814 §3): a percent has at most 4 decimals (6-dp fraction on the line column), 400 beyond that.
  it.each(["8.875", 8.875, "7.0625", "8.8750", "0.0001"])(
    "accepts a taxRate with at most 4 decimals of percent (%p)",
    async (v) => {
      await controller.updateSettings({ taxRate: v });
      expect(svc.set).toHaveBeenCalledWith("settings.taxRate", String(v), "customer");
    },
  );

  it.each(["8.87501", 8.12345, "0.00001"])(
    "rejects a taxRate with more than 4 decimals of percent (%p) with a 400 and does not write it",
    async (v) => {
      await expect(controller.updateSettings({ taxRate: v })).rejects.toThrow(BadRequestException);
      expect(svc.set).not.toHaveBeenCalled();
    },
  );

  // Review Q5 (lead ruling): an unchanged rate is never held to the cap, so an old 5-decimal rate does not block a save.
  it("accepts a taxRate equal to the stored one whatever its decimals (200, written as it was)", async () => {
    svc.get.mockResolvedValue("8.87501");
    await controller.updateSettings({ taxRate: 8.87501 });
    expect(svc.set).toHaveBeenCalledWith("settings.taxRate", "8.87501", "customer");
  });

  it("still rejects a CHANGED rate beyond 4 decimals when another is stored", async () => {
    svc.get.mockResolvedValue("8.87501");
    await expect(controller.updateSettings({ taxRate: "8.87502" })).rejects.toThrow(
      BadRequestException,
    );
    expect(svc.set).not.toHaveBeenCalled();
  });

  it("leaves a non-taxRate key (logoUrl) writing unchanged", async () => {
    await controller.updateSettings({ logoUrl: "https://example.com/logo.png" });
    expect(svc.set).toHaveBeenCalledWith(
      "settings.logoUrl",
      "https://example.com/logo.png",
      "customer",
    );
  });
});

// WP4: hideOriginalPrice is stored in SystemConfig (KV, no schema change) as
// the string "true"/"false" like every other boolean setting in this file
// (e.g. email.smtpSecure) — read back via a strict "true" string comparison.
describe("SettingsController — GET/PATCH /settings/invoice hideOriginalPrice", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();

    controller = module.get<SettingsController>(SettingsController);
  });

  it("GET returns hideOriginalPrice: false when unset", async () => {
    const result = await controller.getInvoiceSettings();
    expect(result.hideOriginalPrice).toBe(false);
  });

  it('GET returns hideOriginalPrice: true when stored "true"', async () => {
    svc.getAll.mockResolvedValue({ "invoice.hideOriginalPrice": "true" });
    const result = await controller.getInvoiceSettings();
    expect(result.hideOriginalPrice).toBe(true);
  });

  it("PATCH {hideOriginalPrice:true} calls svc.set(invoice.hideOriginalPrice, true)", async () => {
    await controller.updateInvoiceSettings({ hideOriginalPrice: true });
    expect(svc.set).toHaveBeenCalledWith("invoice.hideOriginalPrice", "true", "customer");
  });

  it("PATCH without hideOriginalPrice does not touch that key", async () => {
    await controller.updateInvoiceSettings({ defaultTerms: "Net 15" });
    expect(svc.set).toHaveBeenCalledWith("invoice.defaultTerms", "Net 15", "customer");
    expect(svc.set).not.toHaveBeenCalledWith("invoice.hideOriginalPrice", expect.anything());
  });
});

// SA-1031: invoice.hideBarcodes, the sibling of hideOriginalPrice (SystemConfig KV, no schema change; absent = shown).
describe("SettingsController — GET/PATCH /settings/invoice hideBarcodes (SA-1031)", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };

  beforeEach(async () => {
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: createMockPrisma() },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    controller = module.get<SettingsController>(SettingsController);
  });

  it("GET returns hideBarcodes: false when the key was never written (every tenant stays on at deploy)", async () => {
    expect((await controller.getInvoiceSettings()).hideBarcodes).toBe(false);
  });

  it.each([
    ["true", true],
    ["false", false],
    ["yes", false],
  ])("GET reads %p as hideBarcodes %p (only the string 'true' hides)", async (stored, expected) => {
    svc.getAll.mockResolvedValue({ "invoice.hideBarcodes": stored });
    expect((await controller.getInvoiceSettings()).hideBarcodes).toBe(expected);
  });

  it("PATCH {hideBarcodes:true} writes invoice.hideBarcodes 'true'; false writes 'false'", async () => {
    await controller.updateInvoiceSettings({ hideBarcodes: true });
    expect(svc.set).toHaveBeenCalledWith("invoice.hideBarcodes", "true", "customer");
    await controller.updateInvoiceSettings({ hideBarcodes: false });
    expect(svc.set).toHaveBeenCalledWith("invoice.hideBarcodes", "false", "customer");
  });

  it("PATCH without hideBarcodes does not touch that key", async () => {
    await controller.updateInvoiceSettings({ defaultTerms: "Net 15" });
    expect(svc.set).not.toHaveBeenCalledWith("invoice.hideBarcodes", expect.anything());
  });

  it("the DTO takes a boolean and refuses 'yes' (400 through the ValidationPipe)", async () => {
    expect(
      await validate(plainToInstance(UpdateInvoiceSettingsDto, { hideBarcodes: true })),
    ).toEqual([]);
    const bad = await validate(plainToInstance(UpdateInvoiceSettingsDto, { hideBarcodes: "yes" }));
    expect(bad.map((e) => e.property)).toEqual(["hideBarcodes"]);
  });
});

// WP-D1: tenant deposit policy — depositDefaultPercent (number, absent/0 = no tenant
// default) and depositCollectAtOrder (boolean), both stored in SystemConfig like every
// other invoice setting in this file.
describe("SettingsController — GET/PATCH /settings/invoice deposit policy", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();

    controller = module.get<SettingsController>(SettingsController);
  });

  it("GET returns depositDefaultPercent: null and depositCollectAtOrder: false when unset", async () => {
    const result = await controller.getInvoiceSettings();
    expect(result.depositDefaultPercent).toBeNull();
    expect(result.depositCollectAtOrder).toBe(false);
  });

  it("GET returns the stored depositDefaultPercent as a number and depositCollectAtOrder true", async () => {
    svc.get.mockImplementation((key: string) => {
      if (key === "invoice.depositDefaultPercent") return Promise.resolve("30");
      if (key === "invoice.depositCollectAtOrder") return Promise.resolve("true");
      return Promise.resolve(null);
    });
    const result = await controller.getInvoiceSettings();
    expect(result.depositDefaultPercent).toBe(30);
    expect(result.depositCollectAtOrder).toBe(true);
  });

  it("GET distinguishes an explicit stored 0 from absent (never collapses 0 to null)", async () => {
    svc.get.mockImplementation((key: string) =>
      key === "invoice.depositDefaultPercent" ? Promise.resolve("0") : Promise.resolve(null),
    );
    const result = await controller.getInvoiceSettings();
    expect(result.depositDefaultPercent).toBe(0);
  });

  it('PATCH {depositDefaultPercent:30} calls svc.set(invoice.depositDefaultPercent, "30")', async () => {
    await controller.updateInvoiceSettings({ depositDefaultPercent: 30 });
    expect(svc.set).toHaveBeenCalledWith("invoice.depositDefaultPercent", "30", "customer");
  });

  it('PATCH {depositDefaultPercent:0} stores "0" (the clear; Row 652), and GET then returns 0', async () => {
    await controller.updateInvoiceSettings({ depositDefaultPercent: 0 });
    expect(svc.set).toHaveBeenCalledWith("invoice.depositDefaultPercent", "0", "customer");

    svc.get.mockImplementation((key: string) =>
      key === "invoice.depositDefaultPercent" ? Promise.resolve("0") : Promise.resolve(null),
    );
    expect((await controller.getInvoiceSettings()).depositDefaultPercent).toBe(0);
  });

  it("a row cleared before Row 652 (stored empty string) still reads as null", async () => {
    svc.get.mockImplementation((key: string) =>
      key === "invoice.depositDefaultPercent" ? Promise.resolve("") : Promise.resolve(null),
    );
    expect((await controller.getInvoiceSettings()).depositDefaultPercent).toBeNull();
  });

  it("Row 652: the DTO refuses depositDefaultPercent: null (omit or send 0) and still takes 0 and 30", () => {
    const bad = (plain: object) =>
      validateSync(plainToInstance(UpdateInvoiceSettingsDto, plain)).map((e) => e.property);
    expect(bad({ depositDefaultPercent: null })).toEqual(["depositDefaultPercent"]);
    expect(bad({ depositDefaultPercent: 0 })).toEqual([]);
    expect(bad({ depositDefaultPercent: 30 })).toEqual([]);
    expect(bad({})).toEqual([]);
  });

  it('PATCH {depositCollectAtOrder:true} calls svc.set(invoice.depositCollectAtOrder, "true")', async () => {
    await controller.updateInvoiceSettings({ depositCollectAtOrder: true });
    expect(svc.set).toHaveBeenCalledWith("invoice.depositCollectAtOrder", "true", "customer");
  });

  it("PATCH without either deposit key does not touch them", async () => {
    await controller.updateInvoiceSettings({ defaultTerms: "Net 15" });
    expect(svc.set).not.toHaveBeenCalledWith("invoice.depositDefaultPercent", expect.anything());
    expect(svc.set).not.toHaveBeenCalledWith("invoice.depositCollectAtOrder", expect.anything());
  });
  // SA-436 (#2401): the send-time credit sweep switch lives on TenantConfig, OFF by default.
  it("GET reports creditAutoApplyOnSend false when the tenant has no config row", async () => {
    prisma.tenantConfig.findUnique.mockResolvedValue(null);
    const result = await controller.getInvoiceSettings();
    expect(result.creditAutoApplyOnSend).toBe(false);
  });

  it("PATCH {creditAutoApplyOnSend:true} upserts TenantConfig and GET reads it back", async () => {
    prisma.tenantConfig.findUnique.mockResolvedValue({ creditAutoApplyOnSend: true } as any);
    const result = await controller.updateInvoiceSettings({ creditAutoApplyOnSend: true });
    expect(prisma.tenantConfig.upsert).toHaveBeenCalledWith({
      where: { tenantId: "test-tenant" },
      create: { tenantId: "test-tenant", timezone: "UTC", creditAutoApplyOnSend: true }, // SA-1067 Z2: the zone is named, never the column default
      update: { creditAutoApplyOnSend: true },
    });
    expect(result.creditAutoApplyOnSend).toBe(true);
  });

  // B1660 PR-3d T9 (R-1617): "existing businesses stay OFF". A tenant with no config row yet gets one through an
  // upsert's create branch; that branch never names the setting, so it keeps the column default (false).
  it("T9: a first save for a tenant with no TenantConfig row never turns Automatically apply credits on", async () => {
    await controller.updateSettings({ invoiceNotes: "n" });
    const call = prisma.tenantConfig.upsert.mock.calls[0][0];
    expect(call.create).not.toHaveProperty("creditAutoApplyOnSend");
  });

  it("PATCH without creditAutoApplyOnSend never writes TenantConfig", async () => {
    await controller.updateInvoiceSettings({ defaultTerms: "Net 15" });
    expect(prisma.tenantConfig.upsert).not.toHaveBeenCalled();
  });
});

// B1188: the Settings "Save Numbering" button used to PATCH invoicePrefix / paymentDueDays here,
// where neither is stored — accepted (200) and silently dropped. They now 400 with a pointer to
// the real stores (PUT /import/numbering/INVOICE and PATCH /settings/invoice defaultTerms), and
// NOTHING in the same body is written (no half-applied save).
describe("SettingsController — PATCH /settings refuses invoicePrefix / paymentDueDays (B1188)", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    prisma.tenantConfig.upsert = jest.fn().mockResolvedValue({});
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    controller = module.get<SettingsController>(SettingsController);
  });

  it.each([
    ["invoicePrefix", "INV-", /import\/numbering|Invoice Numbering/i],
    ["paymentDueDays", "30", /settings\/invoice|payment terms/i],
  ])("400s %s with a message naming the real store", async (key, value, message) => {
    await expect(controller.updateSettings({ [key]: value })).rejects.toThrow(message);
    await expect(controller.updateSettings({ [key]: value })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("writes nothing from the same body when one of the refused keys is present", async () => {
    await expect(
      controller.updateSettings({ taxRate: 8, invoiceNotes: "hi", invoicePrefix: "X-" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(svc.set).not.toHaveBeenCalled();
    expect(prisma.tenantConfig.upsert).not.toHaveBeenCalled();
  });

  it("still accepts invoiceNotes / invoiceTerms (control)", async () => {
    await controller.updateSettings({ invoiceNotes: "n", invoiceTerms: "t" });
    expect(prisma.tenantConfig.upsert).toHaveBeenCalled();
  });
});

// B1231: the Business Profile form used to PATCH businessName / email here, where neither is stored —
// "Profile saved" with nothing changed. They now 400 with a pointer to the real store
// (PUT /tenants/me/config/branding for the name) and NOTHING in the same body is written.
describe("SettingsController — PATCH /settings refuses businessName / email (B1231)", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    prisma.tenantConfig.upsert = jest.fn().mockResolvedValue({});
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: prisma },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    controller = module.get<SettingsController>(SettingsController);
  });

  it.each([
    ["businessName", "Acme Wholesale", /branding/i],
    ["email", "ops@acme.test", /account email|not editable|sign-in/i],
  ])("400s %s with a message naming where it lives", async (key, value, message) => {
    await expect(controller.updateSettings({ [key]: value })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(controller.updateSettings({ [key]: value })).rejects.toThrow(message);
  });

  it("writes nothing from the same body when a refused key is present", async () => {
    await expect(
      controller.updateSettings({ taxRate: 8, invoiceNotes: "hi", businessName: "Acme Wholesale" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(svc.set).not.toHaveBeenCalled();
    expect(prisma.tenantConfig.upsert).not.toHaveBeenCalled();
  });
});

// Owner ruling 2026-11-04: invoice.hidePerPiece, the sibling of hideBarcodes (SystemConfig KV, no schema change; absent = the
// Per piece column shows, so every tenant's invoices look as they do today until an admin turns it off).
describe("SettingsController — GET/PATCH /settings/invoice hidePerPiece", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };

  beforeEach(async () => {
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: createMockPrisma() },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    controller = module.get<SettingsController>(SettingsController);
  });

  it("GET returns hidePerPiece: false when the key was never written (the column stays on at deploy)", async () => {
    expect((await controller.getInvoiceSettings()).hidePerPiece).toBe(false);
  });

  it.each([
    ["true", true],
    ["false", false],
    ["yes", false],
  ])("GET reads %p as hidePerPiece %p (only the string 'true' hides)", async (stored, expected) => {
    svc.getAll.mockResolvedValue({ "invoice.hidePerPiece": stored });
    expect((await controller.getInvoiceSettings()).hidePerPiece).toBe(expected);
  });

  it("PATCH {hidePerPiece:true} writes invoice.hidePerPiece 'true'; false writes 'false'", async () => {
    await controller.updateInvoiceSettings({ hidePerPiece: true });
    expect(svc.set).toHaveBeenCalledWith("invoice.hidePerPiece", "true", "customer");
    await controller.updateInvoiceSettings({ hidePerPiece: false });
    expect(svc.set).toHaveBeenCalledWith("invoice.hidePerPiece", "false", "customer");
  });

  it("PATCH without hidePerPiece does not touch that key", async () => {
    await controller.updateInvoiceSettings({ defaultTerms: "Net 15" });
    expect(svc.set).not.toHaveBeenCalledWith("invoice.hidePerPiece", expect.anything());
  });

  it("the DTO takes a boolean and refuses 'yes'", async () => {
    expect(
      await validate(plainToInstance(UpdateInvoiceSettingsDto, { hidePerPiece: true })),
    ).toEqual([]);
    const bad = await validate(plainToInstance(UpdateInvoiceSettingsDto, { hidePerPiece: "yes" }));
    expect(bad.map((e) => e.property)).toEqual(["hidePerPiece"]);
  });
});

// R6a (T10a): invoice.hideAmountPaid / invoice.hideBalanceDue, read through readInvoiceLayout (absent = shown).
// SA-1197 (Q9, T12): invoice.showAccountBalance rides the same parse; IF-4a: it is the one show key that defaults ON.
describe.each(["hideAmountPaid", "hideBalanceDue", "showAccountBalance"] as const)(
  "SettingsController — GET/PATCH /settings/invoice %s",
  (field) => {
    const key = `invoice.${field}`;
    let controller: SettingsController;
    let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };

    beforeEach(async () => {
      svc = {
        get: jest.fn().mockResolvedValue(null),
        set: jest.fn().mockResolvedValue(undefined),
        getAll: jest.fn().mockResolvedValue({}),
      };
      const module: TestingModule = await Test.createTestingModule({
        controllers: [SettingsController],
        providers: [
          { provide: SystemConfigService, useValue: svc },
          { provide: ConfigService, useValue: { get: jest.fn() } },
          { provide: PrismaService, useValue: createMockPrisma() },
          { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
          quickKeysSettingsStubProvider,
        ],
      }).compile();
      controller = module.get<SettingsController>(SettingsController);
    });

    // IF-4a: the account block prints by default; only a stored "false" turns it off.
    const defaultOn = field === "showAccountBalance";

    it("GET returns the default when the key was never written", async () => {
      expect((await controller.getInvoiceSettings())[field]).toBe(defaultOn);
    });

    it.each([
      ["true", true],
      ["false", false],
      ["yes", defaultOn],
    ])("GET reads %p as %p", async (stored, expected) => {
      svc.getAll.mockResolvedValue({ [key]: stored });
      expect((await controller.getInvoiceSettings())[field]).toBe(expected);
    });

    it("PATCH writes the reader's key: true -> 'true', false -> 'false'", async () => {
      await controller.updateInvoiceSettings({ [field]: true });
      expect(svc.set).toHaveBeenCalledWith(key, "true", "customer");
      await controller.updateInvoiceSettings({ [field]: false });
      expect(svc.set).toHaveBeenCalledWith(key, "false", "customer");
    });

    it("PATCH without it does not touch the key", async () => {
      await controller.updateInvoiceSettings({ defaultTerms: "Net 15" });
      expect(svc.set).not.toHaveBeenCalledWith(key, expect.anything());
    });

    it("the DTO takes a boolean and refuses 'yes'", async () => {
      expect(await validate(plainToInstance(UpdateInvoiceSettingsDto, { [field]: true }))).toEqual(
        [],
      );
      const bad = await validate(plainToInstance(UpdateInvoiceSettingsDto, { [field]: "yes" }));
      expect(bad.map((e) => e.property)).toEqual([field]);
    });
  },
);

// IF-4a: the settings round trip with a stateful store (the real SystemConfig is an upsert KV).
describe("SettingsController — showAccountBalance round trip (IF-4a)", () => {
  let controller: SettingsController;
  let store: Record<string, string>;

  beforeEach(async () => {
    store = {};
    const svc = {
      get: jest.fn(async (k: string) => store[k] ?? null),
      set: jest.fn(async (k: string, v: string) => {
        store[k] = v;
      }),
      getAll: jest.fn(async () => ({ ...store })),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: createMockPrisma() },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    controller = module.get<SettingsController>(SettingsController);
  });

  it("a fresh store reads true; PATCH false then GET reads false; PATCH true reads true", async () => {
    expect((await controller.getInvoiceSettings()).showAccountBalance).toBe(true);
    await controller.updateInvoiceSettings({ showAccountBalance: false });
    expect(store["invoice.showAccountBalance"]).toBe("false");
    expect((await controller.getInvoiceSettings()).showAccountBalance).toBe(false);
    await controller.updateInvoiceSettings({ showAccountBalance: true });
    expect((await controller.getInvoiceSettings()).showAccountBalance).toBe(true);
  });
});

// W-1485 PR2c: invoice.hideSectionSubtotals, the same SystemConfig KV pattern as hideBarcodes (absent = subtotals shown).
describe("SettingsController — GET/PATCH /settings/invoice hideSectionSubtotals (W-1485)", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };

  beforeEach(async () => {
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: createMockPrisma() },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    controller = module.get<SettingsController>(SettingsController);
  });

  it("GET is false when never written, true only for the string 'true'", async () => {
    expect((await controller.getInvoiceSettings()).hideSectionSubtotals).toBe(false);
    svc.getAll.mockResolvedValue({ "invoice.hideSectionSubtotals": "false" });
    expect((await controller.getInvoiceSettings()).hideSectionSubtotals).toBe(false);
    svc.getAll.mockResolvedValue({ "invoice.hideSectionSubtotals": "true" });
    expect((await controller.getInvoiceSettings()).hideSectionSubtotals).toBe(true);
  });

  it("PATCH writes invoice.hideSectionSubtotals 'true' / 'false', and an absent field touches nothing", async () => {
    await controller.updateInvoiceSettings({ hideSectionSubtotals: true });
    expect(svc.set).toHaveBeenCalledWith("invoice.hideSectionSubtotals", "true", "customer");
    await controller.updateInvoiceSettings({ hideSectionSubtotals: false });
    expect(svc.set).toHaveBeenCalledWith("invoice.hideSectionSubtotals", "false", "customer");
    svc.set.mockClear();
    await controller.updateInvoiceSettings({ hideBarcodes: true });
    expect(svc.set).not.toHaveBeenCalledWith("invoice.hideSectionSubtotals", expect.anything());
  });

  it("the DTO accepts a boolean and rejects a string", async () => {
    expect(
      await validate(plainToInstance(UpdateInvoiceSettingsDto, { hideSectionSubtotals: true })),
    ).toEqual([]);
    const bad = await validate(
      plainToInstance(UpdateInvoiceSettingsDto, { hideSectionSubtotals: "yes" }),
    );
    expect(bad.map((e) => e.property)).toEqual(["hideSectionSubtotals"]);
  });
});

// W-1485 PR-4: invoice.showCategorySections, the seed switch (frozen on each NEW invoice), not a layout switch.
describe("SettingsController — GET/PATCH /settings/invoice showCategorySections (W-1485 PR-4)", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };

  beforeEach(async () => {
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: createMockPrisma() },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    controller = module.get<SettingsController>(SettingsController);
  });

  it.each([
    [null, false],
    ["false", false],
    ["TRUE", false],
    ["1", false],
    ["", false],
    ["true", true],
  ])("GET reads the stored %p as %p (only the exact string true is on)", async (stored, shown) => {
    svc.get.mockImplementation(async (k: string) =>
      k === "invoice.showCategorySections" ? stored : null,
    );
    expect((await controller.getInvoiceSettings()).showCategorySections).toBe(shown);
  });

  it("PATCH writes 'true' / 'false' under the one key, and an absent field touches nothing", async () => {
    await controller.updateInvoiceSettings({ showCategorySections: true });
    expect(svc.set).toHaveBeenCalledWith("invoice.showCategorySections", "true", "customer");
    await controller.updateInvoiceSettings({ showCategorySections: false });
    expect(svc.set).toHaveBeenCalledWith("invoice.showCategorySections", "false", "customer");
    svc.set.mockClear();
    await controller.updateInvoiceSettings({ hideBarcodes: true });
    expect(svc.set).not.toHaveBeenCalledWith(
      "invoice.showCategorySections",
      expect.anything(),
      expect.anything(),
    );
  });

  it("the DTO accepts a boolean and rejects a string", async () => {
    expect(
      await validate(plainToInstance(UpdateInvoiceSettingsDto, { showCategorySections: true })),
    ).toEqual([]);
    const bad = await validate(
      plainToInstance(UpdateInvoiceSettingsDto, { showCategorySections: "yes" }),
    );
    expect(bad.map((e) => e.property)).toEqual(["showCategorySections"]);
  });

  it("a failed read of the setting fails the GET (no guessed value)", async () => {
    svc.get.mockRejectedValue(new Error("db down"));
    await expect(controller.getInvoiceSettings()).rejects.toThrow("db down");
  });
});

// W-1367 PR-3: invoice.showCategorySummary, a SHOW key (absent = off: no document changes until a tenant turns it on).
describe("SettingsController — GET/PATCH /settings/invoice showCategorySummary (W-1367)", () => {
  let controller: SettingsController;
  let svc: { get: jest.Mock; set: jest.Mock; getAll: jest.Mock };

  beforeEach(async () => {
    svc = {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
      getAll: jest.fn().mockResolvedValue({}),
    };
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SettingsController],
      providers: [
        { provide: SystemConfigService, useValue: svc },
        { provide: ConfigService, useValue: { get: jest.fn() } },
        { provide: PrismaService, useValue: createMockPrisma() },
        { provide: EmailService, useValue: { send: jest.fn().mockResolvedValue(undefined) } },
        quickKeysSettingsStubProvider,
      ],
    }).compile();
    controller = module.get<SettingsController>(SettingsController);
  });

  it("GET is false when never written, true only for the string 'true'", async () => {
    expect((await controller.getInvoiceSettings()).showCategorySummary).toBe(false);
    svc.getAll.mockResolvedValue({ "invoice.showCategorySummary": "false" });
    expect((await controller.getInvoiceSettings()).showCategorySummary).toBe(false);
    svc.getAll.mockResolvedValue({ "invoice.showCategorySummary": "true" });
    expect((await controller.getInvoiceSettings()).showCategorySummary).toBe(true);
  });

  it("PATCH writes invoice.showCategorySummary 'true' / 'false', and an absent field touches nothing", async () => {
    await controller.updateInvoiceSettings({ showCategorySummary: true });
    expect(svc.set).toHaveBeenCalledWith("invoice.showCategorySummary", "true", "customer");
    await controller.updateInvoiceSettings({ showCategorySummary: false });
    expect(svc.set).toHaveBeenCalledWith("invoice.showCategorySummary", "false", "customer");
    svc.set.mockClear();
    await controller.updateInvoiceSettings({ hideBarcodes: true });
    expect(svc.set).not.toHaveBeenCalledWith("invoice.showCategorySummary", expect.anything());
  });

  it("the DTO accepts a boolean and rejects a string", async () => {
    expect(
      await validate(plainToInstance(UpdateInvoiceSettingsDto, { showCategorySummary: true })),
    ).toEqual([]);
    const bad = await validate(
      plainToInstance(UpdateInvoiceSettingsDto, { showCategorySummary: "yes" }),
    );
    expect(bad.map((e) => e.property)).toEqual(["showCategorySummary"]);
  });
});
