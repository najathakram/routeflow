/**
 * W-1908: the customer list's `status` filter is what the web pickers that start a sale rely on. ACTIVE is an exact match on
 * the linked user's status, so INACTIVE and SUSPENDED customers cannot be returned; no status asked means no status filter.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CustomersService } from "./customers.service";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { MeterService } from "../billing/meter.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EmailService } from "../email/email.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";

describe("CustomersService list status filter (W-1908)", () => {
  let service: CustomersService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: CommissionEngineService,
          useValue: {
            syncInvoiceCommissionSafe: jest.fn(),
            syncOrderInvoices: jest.fn(),
            syncInvoiceCommission: jest.fn(),
          },
        },
        CustomersService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(null) } },
        {
          provide: StorageService,
          useValue: {
            upload: jest.fn(),
            delete: jest.fn(),
            presignedUrl: jest.fn(),
          },
        },
        { provide: MeterService, useValue: { read: jest.fn() } },
        { provide: PlanCatalogService, useValue: { getPublishedVersion: jest.fn() } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements, // #2241
        {
          provide: RegulatedLedgerService,
          useValue: {
            reverseInvoiceEntries: jest.fn(),
            settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
          },
        },
        { provide: EmailService, useValue: { send: jest.fn() } },
      ],
    }).compile();

    service = module.get(CustomersService);
  });

  it("status ACTIVE returns neither INACTIVE nor SUSPENDED customers", async () => {
    prisma.customer.findMany.mockResolvedValue([]);
    prisma.customer.count.mockResolvedValue(0);

    await service.findAll({ status: "ACTIVE", page: 1, limit: 20 } as any);
    await service.findAll({ page: 1, limit: 20 });

    const [filtered, unfiltered] = prisma.customer.findMany.mock.calls.map(
      (c: any[]) => c[0].where,
    );
    expect(filtered.user).toEqual({ status: "ACTIVE" });
    expect(unfiltered.user).toBeUndefined();
  });

  it("exactName filters on the whole business name, trimmed and case-folded, never a contains search (W-1934)", async () => {
    prisma.customer.findMany.mockResolvedValue([]);
    prisma.customer.count.mockResolvedValue(0);

    await service.findAll({ exactName: "  Acme Ltd ", page: 1, limit: 5 });

    const where = prisma.customer.findMany.mock.calls[0][0].where;
    expect(where.businessName).toEqual({ equals: "Acme Ltd", mode: "insensitive" });
    expect(where.OR).toBeUndefined();
  });

  it("exactName escapes _, % and backslash, so they are never wildcards (W-1934)", async () => {
    prisma.customer.findMany.mockResolvedValue([]);
    prisma.customer.count.mockResolvedValue(0);

    await service.findAll({ exactName: "Acme_50%\\", page: 1, limit: 5 });

    const where = prisma.customer.findMany.mock.calls[0][0].where;
    expect(where.businessName).toEqual({ equals: "Acme\\_50\\%\\\\", mode: "insensitive" });
  });
});
