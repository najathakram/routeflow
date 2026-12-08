/**
 * W-1483 P4a-2 (SA-1208 D2): a bill with live ACTUAL charges cannot be voided, deleted or edited below its charges until
 * the charges are voided. A 409 under the bill row lock, before any write. Mock-Prisma spec; Postgres is the db spec.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { VendorBillsService } from "./vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { ProductAliasService } from "../import/product-alias.service";
import { StorageService } from "../storage/storage.service";
import { InventoryService } from "../inventory/inventory.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn(() => ({})) }));
jest.mock("sharp", () => ({ __esModule: true, default: jest.fn(() => ({})) }));

const D = (n: number | string) => new Prisma.Decimal(n);

const draftBill = (overrides: Record<string, unknown> = {}) => ({
  id: "bill-1",
  billNumber: "BILL-2026-0001",
  supplierId: "sup-1",
  status: "DRAFT",
  billDate: new Date("2026-05-01"),
  receivedDate: null,
  purchaseOrderId: null,
  totalOwed: D(500),
  totalPaid: D(0),
  taxAmount: D(0),
  items: [{ id: "item-1", productId: "prod-1", qty: D(5), unitCost: D(100), qtyReceived: D(0) }],
  payments: [],
  ...overrides,
});

describe("W-1483 P4a-2: the linked-bill guard", () => {
  let service: VendorBillsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  const liveCharges = (...amounts: number[]) =>
    prisma.purchaseOrderCharge.findMany.mockResolvedValue(
      amounts.map((a) => ({ amount: D(a), vendorBillId: "bill-1" })) as any,
    );
  const expectNothingWritten = () => {
    expect(prisma.vendorBill.update).not.toHaveBeenCalled();
    expect(prisma.vendorBill.delete).not.toHaveBeenCalled();
    expect(prisma.billPayment.deleteMany).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    wireStockHelper(prisma);
    // The bill read is repeated inside the tx (B285 row lock + state fingerprint).
    prisma.vendorBill.findUnique.mockImplementation(
      () =>
        prisma.vendorBill.findUnique.mock.results.filter((r) => r.type === "return").at(-1)?.value,
    );
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VendorBillsService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: PlatformConfigService,
          useValue: {
            prepareAiCall: jest.fn().mockResolvedValue({
              key: null,
              source: "routeflow",
              model: "",
              tenantId: "test-tenant",
            }),
            requireAiTenant: jest.fn(),
            recordAiUsage: jest.fn(),
          },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: DuplicateMatchService, useValue: {} },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        {
          provide: InventoryService,
          useValue: { recomputeProductInTx: jest.fn(), lockProducts: jest.fn() },
        },
        ProductAliasService,
      ],
    }).compile();
    service = module.get(VendorBillsService);
  });

  it("voidBill is 409 while a live ACTUAL charge hangs on the bill, and writes nothing (master voided it)", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue(draftBill() as any);
    liveCharges(200);
    await expect(service.voidBill("bill-1", "user-1")).rejects.toBeInstanceOf(ConflictException);
    expectNothingWritten();
  });

  it("voidBill still voids a bill with no live charge", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue(draftBill() as any);
    liveCharges();
    await service.voidBill("bill-1", "user-1");
    expect(prisma.vendorBill.update).toHaveBeenCalled();
  });

  it("delete is 409 while a live charge hangs on the bill", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue(draftBill() as any);
    liveCharges(1);
    await expect(service.delete("bill-1", "user-1")).rejects.toBeInstanceOf(ConflictException);
    expectNothingWritten();
  });

  it("an edit that takes the bill before tax below its live charges is 409 (500 -> 300 under 400)", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue(draftBill() as any);
    liveCharges(250, 150);
    await expect(
      service.update(
        "bill-1",
        { items: [{ productId: "prod-1", qty: 3, unitCost: 100 }] },
        "user-1",
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expectNothingWritten();
  });

  it("an edit to exactly the charges is allowed (400 before tax under 400 of charges)", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue(draftBill() as any);
    liveCharges(250, 150);
    await service.update(
      "bill-1",
      { items: [{ productId: "prod-1", qty: 4, unitCost: 100 }] },
      "user-1",
    );
    expect(prisma.vendorBill.update).toHaveBeenCalled();
  });

  it("the charge read is scoped to the bill, ACTUAL and live rows", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue(draftBill() as any);
    liveCharges();
    await service.voidBill("bill-1", "user-1");
    expect(prisma.purchaseOrderCharge.findMany.mock.calls[0][0].where).toMatchObject({
      vendorBillId: "bill-1",
      kind: "ACTUAL",
      voidedAt: null,
    });
  });
});
