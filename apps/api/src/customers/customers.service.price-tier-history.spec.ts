import * as fs from "node:fs";
import { NotFoundException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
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
import { AuditService } from "../audit/audit.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import {
  API_SRC_ROOT,
  codeOnly,
  collectSourceFiles,
  resolveLiteral,
  scanSource,
} from "../testing/source-scan";

// W-3827: the number itself is proved on a real database (customers/customer-number.db.spec.ts)
jest.mock("./customer-number", () => ({
  ...jest.requireActual("./customer-number"),
  nextCustomerNumber: async () => "1001",
}));

/** W-3030: a change of a customer's general price tier leaves one History line. */
describe("CustomersService.update: the price tier line (W-3030)", () => {
  let service: CustomersService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CustomersService,
        { provide: CommissionEngineService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(null) } },
        { provide: StorageService, useValue: {} },
        { provide: MeterService, useValue: { read: jest.fn() } },
        { provide: PlanCatalogService, useValue: { getPublishedVersion: jest.fn() } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements,
        { provide: RegulatedLedgerService, useValue: {} },
        { provide: EmailService, useValue: { send: jest.fn() } },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();
    service = module.get(CustomersService);
    const row = {
      id: "cust-1",
      deletedAt: null,
      businessName: "Acme",
      pricingTier: 1,
      tenantId: "tenant-1",
    };
    prisma.customer.findUnique.mockResolvedValue(row);
    prisma.customer.findFirst.mockResolvedValue(row);
    prisma.customer.update.mockResolvedValue({ ...row, pricingTier: 3 } as never);
    prisma.getTenantId.mockReturnValue("tenant-1");
  });

  const actor = { sub: "user-1", impersonatedBy: null };
  const save = (dto: object, who: object = actor) =>
    service.update("cust-1", dto as never, undefined, who);
  const lines = () => prisma.auditLog.createMany.mock.calls.flatMap((c: any) => c[0].data);

  it("1 → 3 writes one line: who, the customer, before and after", async () => {
    await save({ pricingTier: 3 });
    expect(lines()).toEqual([
      {
        tenantId: "tenant-1",
        userId: "user-1",
        impersonatedBy: null,
        action: "customer.price-tier-changed",
        entityType: "Customer",
        entityId: "cust-1",
        meta: {
          v: 1,
          via: "STAFF",
          before: { pricingTier: 1 },
          after: { pricingTier: 3 },
          reason: null,
          refs: [{ type: "Customer", id: "cust-1" }],
        },
      },
    ]);
  });

  it("a support person acting is stored as the one acting", async () => {
    await save({ pricingTier: 3 }, { sub: "user-1", impersonatedBy: "admin-9" });
    expect(lines()[0]).toMatchObject({ impersonatedBy: "admin-9" });
  });

  it.each([
    ["the same tier", { pricingTier: 1 }],
    ["no tier in the body", { phone: "555-0100" }],
  ])("%s writes no line", async (_n, dto) => {
    await save(dto);
    expect(lines()).toEqual([]);
  });

  it("an import setting a tier on the customer it just created writes no line", async () => {
    await service.update("cust-1", { pricingTier: 3 } as never, { justCreated: true } as never);
    expect(prisma.customer.update).toHaveBeenCalled();
    expect(lines()).toEqual([]);
  });

  it("a refused save leaves no line", async () => {
    prisma.customer.update.mockRejectedValue(new Error("refused"));
    await expect(save({ pricingTier: 3 })).rejects.toThrow("refused");
    expect(lines()).toEqual([]);
  });

  it("a platform admin with no business picked: the line goes to the customer's own business", async () => {
    prisma.getTenantId.mockReturnValue(null);
    await save({ pricingTier: 3 });
    expect(lines()).toMatchObject([{ tenantId: "tenant-1" }]);
  });

  it("a line that cannot be written leaves the save succeeding", async () => {
    prisma.auditLog.createMany.mockRejectedValue(new Error("down"));
    await expect(save({ pricingTier: 3 })).resolves.toMatchObject({ pricingTier: 3 });
    expect(prisma.auditLog.createMany).toHaveBeenCalled();
  });

  it("another tenant's customer: refused, nothing saved, no line", async () => {
    prisma.customer.findUnique.mockResolvedValue(null);
    prisma.customer.findFirst.mockResolvedValue(null);
    await expect(save({ pricingTier: 3 })).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.customer.update).not.toHaveBeenCalled();
    expect(lines()).toEqual([]);
  });
});

describe("an existing customer's tier has one door (pin)", () => {
  it("only CustomersService.update writes Customer.pricingTier; a new writer must write the line", () => {
    const sites = scanSource(/\bcustomer\s*\.\s*(update|updateMany|upsert)\s*\(/);
    expect(sites.length).toBeGreaterThan(5);
    const writers = sites
      .filter((s) => /pricingTier|customerUpdateData\(/.test(resolveLiteral(s)))
      .map((s) => `${s.file}#${s.fn}`);
    expect(writers).toEqual(["customers/customers.service.ts#update"]);
    const raw = collectSourceFiles(API_SRC_ROOT).filter((f) =>
      /UPDATE\s+"Customer"[^`]*"pricingTier"/.test(codeOnly(fs.readFileSync(f, "utf8"))),
    );
    expect(raw).toEqual([]);
  });
});
