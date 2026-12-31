import { Test, TestingModule } from "@nestjs/testing";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { VendorBillsService } from "./vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { ProductAliasService } from "../import/product-alias.service";
import { StorageService } from "../storage/storage.service";
import { InventoryService } from "../inventory/inventory.service";
import { createMockPrisma } from "../testing/prisma-mock";

/**
 * PR-D WP2: `findOne` widens ONLY its own `product` select with
 * `_count.variants` and `parentProductId`, so the bill detail page can show a
 * "Generic — split into variants?" affordance. Additive only — these pin the
 * shape of the request Prisma receives and the fields the response carries
 * through unchanged.
 */
describe("VendorBillsService.findOne — variant hint (PR-D WP2)", () => {
  let service: VendorBillsService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();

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
        { provide: DuplicateMatchService, useValue: { findVendorBillDuplicate: jest.fn() } },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        {
          provide: InventoryService,
          useValue: {
            recomputeProductInTx: jest.fn(),
            lockProducts: jest.fn(),
            fireStockAlerts: jest.fn(),
          },
        },
        ProductAliasService,
      ],
    }).compile();

    service = module.get<VendorBillsService>(VendorBillsService);
  });

  it("reads what a complete name needs, and never another business's family (W-3743)", async () => {
    const flavor = { id: "p1", name: "Mint", variantName: "Mint", nameIsWhole: false };
    const parent = { name: "Acme Bar", tenantId: "other" };
    prisma.vendorBill.findUnique.mockResolvedValue({
      id: "bill-1",
      items: [{ id: "i1", product: { ...flavor, parentProductId: "f", parent } }],
    });
    const bill = await service.findOne("bill-1");
    const read = prisma.vendorBill.findUnique.mock.calls[0][0].include.items.include.product.select;
    expect(read).toMatchObject({ variantName: true, nameIsWhole: true, parentProductId: true });
    expect(bill.items[0].product).toMatchObject({ ...flavor, parent: null });
  });

  it("requests an ACTIVE-only _count.variants and parentProductId on the line item's product select", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue({
      id: "bill-1",
      items: [
        {
          id: "item-1",
          productId: "prod-generic",
          product: {
            id: "prod-generic",
            name: "Cola 24pk",
            sku: null,
            unit: "case",
            parentProductId: null,
            _count: { variants: 3 },
          },
        },
      ],
    });

    await service.findOne("bill-1");

    const call = prisma.vendorBill.findUnique.mock.calls[0][0];
    const productSelect = call.include.items.include.product.select;
    expect(productSelect).toMatchObject({
      id: true,
      name: true,
      sku: true,
      unit: true,
      parentProductId: true,
      // Deactivated variants can't receive stock, so they must not raise the
      // "split into variants?" badge either.
      _count: { select: { variants: { where: { isActive: true } } } },
    });
  });

  it("returns the variant count on a line whose product has children", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue({
      id: "bill-1",
      items: [
        {
          id: "item-1",
          productId: "prod-generic",
          product: {
            id: "prod-generic",
            name: "Cola 24pk",
            sku: null,
            unit: "case",
            parentProductId: null,
            _count: { variants: 3 },
          },
        },
      ],
    });

    const result = await service.findOne("bill-1");

    expect(result.items[0].product._count.variants).toBe(3);
    expect(result.items[0].product.parentProductId).toBeNull();
  });

  it("returns 0 for a line whose product has no variants", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue({
      id: "bill-1",
      items: [
        {
          id: "item-1",
          productId: "prod-plain",
          product: {
            id: "prod-plain",
            name: "Flour 25lb",
            sku: null,
            unit: "each",
            parentProductId: null,
            _count: { variants: 0 },
          },
        },
      ],
    });

    const result = await service.findOne("bill-1");

    expect(result.items[0].product._count.variants).toBe(0);
  });

  it("throws NotFoundException when the bill does not exist (unchanged behaviour)", async () => {
    prisma.vendorBill.findUnique.mockResolvedValue(null);

    await expect(service.findOne("missing")).rejects.toThrow("Vendor bill not found");
  });
});
