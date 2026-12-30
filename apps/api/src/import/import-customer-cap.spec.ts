/**
 * The CUSTOMERS soft cap has to cover the bulk import path, not just
 * CustomersService.create() — importing a CSV would otherwise be a free bypass:
 * every row created, no grace window ever opened, and so the single-create gate
 * permanently disarmed (it only ever fires on an aged, already-open window).
 */
import { Test } from "@nestjs/testing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { ForbiddenException } from "@nestjs/common";
import { ImportService } from "./import.service";
import { PrismaService } from "../prisma/prisma.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CustomersService } from "../customers/customers.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { ProductsService } from "../products/products.service";
import { AuditService } from "../audit/audit.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";

describe("ImportService — CUSTOMERS soft cap", () => {
  let service: ImportService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let customers: {
    assertCustomerCapNotExceeded: jest.Mock;
    maybeStartCustomerGrace: jest.Mock;
    update: jest.Mock;
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    customers = {
      assertCustomerCapNotExceeded: jest.fn().mockResolvedValue(undefined),
      maybeStartCustomerGrace: jest.fn().mockResolvedValue(undefined),
      // B858/B859 harness note: not yet called by ImportService (RC1) — added so this mock is
      // ready for FIX2's commercial-column update path.
      update: jest.fn().mockResolvedValue({ id: "cust-1" }),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ImportService,
        { provide: PrismaService, useValue: prisma },
        { provide: VendorBillsService, useValue: { create: jest.fn(), receive: jest.fn() } },
        { provide: CustomersService, useValue: customers },
        // Harness: ImportService injects NumberingService (B267/B269);
        // these suites never exercise a mint, so the mock only satisfies DI.
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn().mockResolvedValue("INV-2026-0001") },
        },
        // Harness: ImportService injects ExternalRefService (B268/D4 re-import
        // idempotency for source-numberless rows). Mocked at the module boundary;
        // `findLocalId` → null means "never imported before", the state every
        // suite here assumes.
        {
          provide: ExternalRefService,
          useValue: {
            findLocalId: jest.fn().mockResolvedValue(null),
            record: jest.fn().mockResolvedValue(undefined),
          },
        },
        // B858/B859 harness note: not yet consumed by ImportService's constructor (RC1) — added
        // here so this module keeps compiling once FIX2 wires them in.
        {
          provide: ProductsService,
          useValue: {
            create: jest.fn().mockResolvedValue({ id: "prod-1" }),
            update: jest.fn().mockResolvedValue({ id: "prod-1" }),
            emitCatalogBulkChanged: jest.fn(),
            assertCanFlagTobacco: jest.fn().mockResolvedValue(undefined),
            assertMsrpAllowed: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: AuditService, useValue: { log: jest.fn().mockResolvedValue(undefined) } },
        {
          provide: SellingRestrictionsService,
          useValue: {
            judgeStaffWrite: jest.fn().mockResolvedValue({
              outcome: "ALLOW",
              reasons: [],
              breaches: [],
              basis: "CUSTOMER",
            }),
          },
        },
      ],
    }).compile();
    service = mod.get(ImportService);
  });

  // W-1085: over the limit only a NEW customer is refused; a row for a stored one still updates it.
  it.each([true, false])(
    "importContacts over the limit asks once, updates the stored customer and skips the new ones (preview: %s)",
    async (dryRun) => {
      customers.assertCustomerCapNotExceeded.mockRejectedValue(new ForbiddenException("gated"));
      const stored = { id: "c1", businessName: "Acme Deli", addresses: [], contactPersons: [] };
      prisma.customer.findMany.mockImplementation(async ({ where }: any) =>
        where.businessName.equals === "Acme Deli" ? [stored] : [],
      );

      const res = await service.importContacts(
        Buffer.from("Customer Name,Notes\nBirch Cafe,\nAcme Deli,call first\nCedar Bar,\n"),
        "user-1",
        { dryRun },
      );

      expect(res).toMatchObject({ created: 0, updated: 1, skipped: 2 });
      expect(res.skippedRows).toEqual([
        { row: 1, label: "Birch Cafe", reason: "gated" },
        { row: 3, label: "Cedar Bar", reason: "gated" },
      ]);
      expect(customers.assertCustomerCapNotExceeded).toHaveBeenCalledTimes(1);
      expect(prisma.customer.update).toHaveBeenCalledTimes(dryRun ? 0 : 1);
      expect(prisma.tenantTransaction).not.toHaveBeenCalled();
      expect(customers.maybeStartCustomerGrace).not.toHaveBeenCalled();
    },
  );

  it("importContacts still stops when the limit itself can't be read", async () => {
    customers.assertCustomerCapNotExceeded.mockRejectedValue(new Error("db down"));
    await expect(
      service.importContacts(Buffer.from("Customer Name\nAcme Supply\n"), "user-1"),
    ).rejects.toThrow("db down");
  });

  it("importContacts opens the grace window after creating rows", async () => {
    const res = await service.importContacts(Buffer.from("Customer Name\nAcme Supply\n"), "user-1");

    expect(res.created).toBe(1);
    expect(customers.maybeStartCustomerGrace).toHaveBeenCalledTimes(1);
  });

  it("importContacts skips the grace hook when nothing was created", async () => {
    const res = await service.importContacts(
      Buffer.from("Customer Name,Contact Type\nAcme Supply,vendor\n"),
      "user-1",
    );

    expect(res.created).toBe(0);
    expect(customers.maybeStartCustomerGrace).not.toHaveBeenCalled();
  });

  it("importInvoices opens the grace window for auto-created customers but never pre-gates", async () => {
    await service.importInvoices(
      Buffer.from(
        "Invoice Number,Customer Name,Invoice Date,Invoice Status,Total\nINV-1,Acme Supply,2026-09-15,Open,10\n",
      ),
      "user-1",
      TEST_RECORDER,
    );

    // A finance import is never blocked by the customer cap...
    expect(customers.assertCustomerCapNotExceeded).not.toHaveBeenCalled();
    // ...but the customer it conjured still has to be reported against the cap.
    expect(customers.maybeStartCustomerGrace).toHaveBeenCalledTimes(1);
  });
});
