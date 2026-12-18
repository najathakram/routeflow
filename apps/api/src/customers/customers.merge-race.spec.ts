import { Test } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CustomersService } from "./customers.service";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { MeterService } from "../billing/meter.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { EmailService } from "../email/email.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { createMockPrisma } from "../testing/prisma-mock";

/**
 * W-2376 (F2 of W-2358): the merge moves the collections rows, so a foreign key error naming one of those tables can
 * only come from a contact logged on the secondary mid-merge. It is a coded 409 with a plain retry sentence and no
 * table name; any other relation keeps the uncoded 409 it has always had.
 */
const PRIMARY_ID = "cust-primary-w2376";
const SECONDARY_ID = "cust-secondary-w2376";
const PRIMARY = { id: PRIMARY_ID, userId: "user-p", tenantId: "test-tenant" };
const SECONDARY = { id: SECONDARY_ID, userId: "user-s", tenantId: "test-tenant" };

class FakeForeignKeyError extends Error {
  code = "P2003";
  meta: { field_name: string };
  constructor(fieldName: string) {
    super(`Foreign key constraint failed on the field: ${fieldName}`);
    this.meta = { field_name: fieldName };
  }
}

describe("CustomersService.mergeCustomers: contact race (W-2376)", () => {
  let service: CustomersService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    prisma.customer.findUnique.mockImplementation(async ({ where }: any) =>
      where.id === PRIMARY_ID ? PRIMARY : where.id === SECONDARY_ID ? SECONDARY : null,
    );
    prisma.customerAuthorization.findMany.mockResolvedValue([]);
    prisma.tenantTransaction.mockImplementation((fn: any) =>
      fn({
        ...(prisma as any),
        $executeRaw: jest.fn().mockResolvedValue(0),
        $queryRaw: jest.fn().mockResolvedValue([]),
      }),
    );
    const moduleRef = await Test.createTestingModule({
      providers: [
        CustomersService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue(null) } },
        { provide: StorageService, useValue: {} },
        { provide: MeterService, useValue: { read: jest.fn() } },
        { provide: PlanCatalogService, useValue: {} },
        { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(false) } },
        { provide: RegulatedLedgerService, useValue: {} },
        { provide: EmailService, useValue: {} },
        { provide: CommissionEngineService, useValue: {} },
      ],
    }).compile();
    service = moduleRef.get(CustomersService);
  });

  async function mergeFailure(): Promise<ConflictException> {
    try {
      await service.mergeCustomers(PRIMARY_ID, SECONDARY_ID);
    } catch (e) {
      return e as ConflictException;
    }
    throw new Error("the merge was expected to fail");
  }

  it.each(["CollectionEntry", "CustomerCollectionState", "InvoiceFollowUpState"])(
    "a %s foreign key race is a coded 409 with plain copy and no table name",
    async (table) => {
      prisma.customer.delete.mockRejectedValue(
        new FakeForeignKeyError(`${table}_customerId_fkey (index)`),
      );

      const caught = await mergeFailure();

      expect(caught).toBeInstanceOf(ConflictException);
      expect(caught.getResponse()).toEqual({
        code: "CUSTOMER_MERGE_CONTACT_RACE",
        message: "A contact was just logged for this customer. Merge again.",
      });
      expect(JSON.stringify(caught.getResponse())).not.toContain(table);
    },
  );

  it("any other relation keeps today's uncoded 409 sentence", async () => {
    prisma.customer.delete.mockRejectedValue(
      new FakeForeignKeyError("LoyaltyPointsLedger_customerId_fkey (index)"),
    );

    const caught = await mergeFailure();

    expect(caught).toBeInstanceOf(ConflictException);
    expect(caught.getResponse()).toEqual(
      expect.objectContaining({
        message:
          "Cannot merge customers: LoyaltyPointsLedger_customerId_fkey (index) still references the customer being merged away.",
      }),
    );
    expect((caught.getResponse() as { code?: string }).code).toBeUndefined();
  });
});
