import { Test, TestingModule } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { readStockPositions } from "./stock-position";

jest.mock("./stock-position", () => ({
  readStockPositions: jest.fn(async () => ({ items: [], reservedComplete: true })),
}));

/** W-1479: the service asks maySeeCost (the one cost rule) and hands the read only the yes or no. */
describe("InventoryService.getStockPositions cost viewer (W-1479)", () => {
  let service: InventoryService;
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

  const call = (role: UserRole) =>
    service.getStockPositions(["p1"], { excludePoId: "po-9" }, { id: "u1", role } as any);

  it("a tenant admin may see cost", async () => {
    await call(UserRole.TENANT_ADMIN);
    expect(readStockPositions).toHaveBeenCalledWith(
      scoped,
      "t-acme",
      ["p1"],
      { excludePoId: "po-9" },
      true,
    );
  });

  it("a driver may not", async () => {
    await call(UserRole.DRIVER);
    expect(readStockPositions).toHaveBeenCalledWith(
      scoped,
      "t-acme",
      ["p1"],
      { excludePoId: "po-9" },
      false,
    );
  });
});
