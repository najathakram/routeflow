/**
 * Drives every customer SettingsController writer against a recording SystemConfig store and returns the
 * keys written (shared by the settings registry spec and the editableBy pin spec).
 */
import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { SettingsController } from "../system-config/settings.controller";
import { SystemConfigService } from "../system-config/system-config.service";
import { QuickKeysSettingsService } from "../system-config/quick-keys-settings.service";
import { QuickKeysRankCache } from "../system-config/quick-keys-rank.cache";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { EncryptionService } from "../common/encryption.service";
import { createMockPrisma } from "./prisma-mock";

export async function driveSettingsWriters(): Promise<Set<string>> {
  const written = new Set<string>();
  const prisma = createMockPrisma();
  const sc = prisma.forTenant().systemConfig as any;
  sc.findFirst.mockResolvedValue(null);
  sc.findMany.mockResolvedValue([]);
  sc.create.mockImplementation(async ({ data }: any) => {
    written.add(data.key);
  });
  const mod = await Test.createTestingModule({
    controllers: [SettingsController],
    providers: [
      SystemConfigService,
      {
        provide: EncryptionService,
        useValue: { encrypt: (v: string) => v, decrypt: (v: string) => v },
      },
      { provide: ConfigService, useValue: { get: jest.fn() } },
      { provide: PrismaService, useValue: prisma },
      { provide: EmailService, useValue: { isEmailConfigured: jest.fn(async () => true) } },
      QuickKeysSettingsService,
      QuickKeysRankCache,
    ],
  }).compile();
  const controller = mod.get(SettingsController);

  await controller.updateSettings({
    taxRate: 5,
    logoUrl: "u",
    receiptFooter: "Thank you",
    listDefaultPageSize: 100, // IF-9b
    // Every other field the handler accepts is NOT tenant-editable: none may reach SystemConfig.
    // businessName and email are refused outright since B1231 (settings.controller.spec pins that).
    ownerName: "o",
    street: "s",
    city: "c",
    state: "st",
    zip: "z",
    phone: "p",
  });
  await controller.updateEmailSettings({
    fromName: "a",
    fromEmail: "a@example.com",
    smtpHost: "h",
    smtpPort: 587,
    smtpUser: "u",
    smtpPassword: "p",
    smtpSecure: true,
  });
  await controller.updateAnthropicSettings({ apiKey: "k" });
  await controller.updateRouteSettings({
    serviceTimeMinutes: 10,
    defaultStartTime: "08:00",
    averageSpeedKmh: 40,
    depotLat: 1,
    depotLng: 2,
  });
  await controller.updateInvoiceSettings({
    defaultTerms: "Net 30",
    hideOriginalPrice: true,
    hideBarcodes: true,
    hidePerPiece: true,
    hideAmountPaid: true,
    hideBalanceDue: true,
    showAccountBalance: true,
    hideSectionSubtotals: true,
    showCategorySummary: true,
    showCategorySections: true,
    hideDueTerms: true,
    showPaymentInstructions: true,
    footerText: "Thank you",
    productTotalsPlaces: ["counter"],
    productLinesOn: [{ name: "Acme Kit 30K", products: ["Acme Kit 30K Mint"] }],
    depositDefaultPercent: 10,
    depositCollectAtOrder: true,
  } as any);
  await controller.updateMarginConfig({
    costingMethod: "LAST_COST",
    defaultMarginFloor: 10,
    categoryFloors: { SNACKS: 20 },
  });
  await controller.updateListColumns({ list: "vendorBills", hidden: ["paid"] });
  await controller.updateRemittanceConfig({ payToName: "x" } as any);
  await controller.updatePricingTierLabels({ tier1: "Retail" } as any);
  return written;
}
