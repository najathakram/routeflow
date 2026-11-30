import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { readStockPositions } from "./stock-position";

jest.mock("./stock-position", () => ({
  readStockPositions: jest.fn(async () => ({ items: [], reservedComplete: true })),
}));

/** W-1478: the service hands the TENANT-SCOPED client and the caller's tenant to the one read. */
describe("InventoryService.getStockPositions", () => {
  let service: InventoryService;
  // Loosely typed on purpose: the test swaps getTenantId / forTenant for plain stubs.
  let prisma: any;
  const scoped = { scoped: true };

  beforeEach(async () => {
    (readStockPositions as jest.Mock).mockClear();
    prisma = createMockPrisma();
    prisma.getTenantId = jest.fn(() => "t-acme");
    prisma.forTenant = jest.fn(() => scoped);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        { provide: StockAlertService, useValue: { fireForProducts: jest.fn() } },
      ],
    }).compile();
    service = module.get(InventoryService);
  });

  it("reads through prisma.forTenant() with the context tenant and passes excludePoId", async () => {
    await service.getStockPositions(["p1", "p2"], { excludePoId: "po-9" });
    expect(prisma.forTenant).toHaveBeenCalledTimes(1);
    expect(readStockPositions).toHaveBeenCalledWith(scoped, "t-acme", ["p1", "p2"], {
      excludePoId: "po-9",
    });
  });

  it("refuses without a tenant context and never reads", () => {
    prisma.getTenantId = jest.fn(() => undefined);
    expect(() => service.getStockPositions(["p1"], {})).toThrow(BadRequestException);
    expect(readStockPositions).not.toHaveBeenCalled();
  });
});
