// W-2207 PR 4: a cost write names its unit (`per`), and the server reads the figure at the pack as it stands under
// the write's lock. Same mock harness as inventory.service.spec.ts (the real applyStockMovements over a mock Prisma).
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

import * as fs from "fs";
import * as path from "path";
import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { AuditService } from "../audit/audit.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { wireStockHelper, type StockHelperMock } from "./testing/stock-helper-mock";
import { SetCostBasisDto } from "./dto/set-cost-basis.dto";

const D = (n: number | string) => new Prisma.Decimal(n);
const boxed = (o: Record<string, unknown> = {}) => ({
  id: "prod-1",
  name: "Flour",
  currentStock: D(10),
  averageCost: D(2),
  standardCost: null,
  costingMethod: "AVCO",
  unit: "Box",
  unitsPerBox: 5,
  pricePerUnit: D(15),
  ...o,
});

describe("setCostBasis names its unit (W-2207)", () => {
  let service: InventoryService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let stockHelper: StockHelperMock;

  beforeEach(async () => {
    prisma = createMockPrisma();
    stockHelper = wireStockHelper(prisma);
    prisma.productUnit.findMany.mockResolvedValue([]);
    prisma.stockMovement.findFirst.mockResolvedValue(null);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
        { provide: AuditService, useValue: { log: jest.fn() } },
      ],
    }).compile();
    service = module.get(InventoryService);
  });

  const set = (p: Record<string, unknown>, dto: Record<string, unknown>) => {
    prisma.product.findUnique.mockResolvedValue(boxed(p));
    prisma.product.findMany.mockResolvedValue([boxed(p)]);
    return service.setCostBasis("prod-1", dto as never, "user-1");
  };
  const stored = () => stockHelper.written()[0]?.avgCostAfter?.toString();
  const lastBill = (cost: number) =>
    prisma.stockMovement.findFirst.mockResolvedValue({ unitCost: D(cost) } as never);
  const refusal = async (p: Promise<unknown>) => {
    const e = await p.catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConflictException);
    return (e as ConflictException).getResponse() as Record<string, unknown>;
  };

  it("per pack converts the typed box cost once", async () => {
    await set({}, { unitCost: 12, per: "pack", expectedFactor: 5 });
    expect(stored()).toBe("2.4");
  });

  it("absent per keeps the per-piece contract and reads no unit", async () => {
    await set({}, { unitCost: 12 });
    expect(stored()).toBe("12");
    expect(prisma.productUnit.findMany).not.toHaveBeenCalled();
  });

  it("a box figure typed per piece is asked", async () => {
    const body = await refusal(set({}, { unitCost: 12, per: "base" }));
    expect(body).toMatchObject({ code: "COST_UNIT_CHECK", asTyped: 60, alt: 12, factor: 5 });
    expect(stockHelper.written()).toHaveLength(0);
    await set({}, { unitCost: 12, per: "base", unitConfirmed: true });
    expect(stored()).toBe("12");
  });

  it("a piece figure typed per pack is asked, anchored on the last bill", async () => {
    lastBill(3);
    const body = await refusal(
      set({ unitsPerBox: 2, pricePerUnit: D(10) }, { unitCost: 3, per: "pack", expectedFactor: 2 }),
    );
    expect(body).toMatchObject({ code: "COST_UNIT_CHECK", asTyped: 3, alt: 6, factor: 2 });
    expect(stockHelper.written()).toHaveLength(0);
    await set(
      { unitsPerBox: 2, pricePerUnit: D(10) },
      { unitCost: 3, per: "pack", expectedFactor: 2, unitConfirmed: true },
    );
    expect(stored()).toBe("1.5");
  });

  it("a per-pack figure is never asked on the box-above-twice-the-price branch", async () => {
    // 40 a box against a price of 15 is a real (bad) cost, not a unit slip: no last bill, so no ask.
    await set({}, { unitCost: 40, per: "pack", expectedFactor: 5 });
    expect(stored()).toBe("8");
  });

  it("the customer's repair is not refused", async () => {
    // a box-priced bill booked per piece: the anchor (12 x 5 = 60) is above 2 x 15, so it is ignored
    lastBill(12);
    await set({ averageCost: D(12) }, { unitCost: 12, per: "pack", expectedFactor: 5 });
    expect(stored()).toBe("2.4");
  });

  it("a size that moved since the form loaded is a 409 COST_UNIT_STALE, nothing written", async () => {
    const body = await refusal(
      set({ unitsPerBox: 10 }, { unitCost: 12, per: "pack", expectedFactor: 5 }),
    );
    expect(body.code).toBe("COST_UNIT_STALE");
    expect(stockHelper.written()).toHaveLength(0);
  });

  it("a ladder unit is read by its id and priced at its own factor", async () => {
    prisma.productUnit.findMany.mockResolvedValue([
      { id: "u-inner", productId: "prod-1", label: "Inner", factorToBase: 6, price: D(18) },
    ] as never);
    // a pack of 12 with an inner of 6: $6.00 an inner is $1.00 a piece; the ask covers pack and piece only
    await set(
      { unitsPerBox: 12, pricePerUnit: D(36) },
      { unitCost: 6, per: "u-inner", expectedFactor: 6 },
    );
    expect(stored()).toBe("1");
  });

  it("an unknown size is a 400", async () => {
    await expect(set({}, { unitCost: 12, per: "u-nope" })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it.each([[-1], [Number.NaN], [Number.POSITIVE_INFINITY], ["abc"], [null], [{}]])(
    "refuses %p with a 400 before any conversion",
    async (bad) => {
      await expect(set({}, { unitCost: bad, per: "pack" })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(stockHelper.written()).toHaveLength(0);
    },
  );

  it("a jobber (one piece in the pack) never asks on unit", async () => {
    await set({ unitsPerBox: 1 }, { unitCost: 99, per: "pack", expectedFactor: 1 });
    expect(stored()).toBe("99");
  });

  it("recordPurchase reads a per-pack bill cost at the locked pack, and asks like Set cost", async () => {
    prisma.product.findUnique.mockResolvedValue(boxed());
    prisma.product.findMany.mockResolvedValue([boxed()]);
    prisma.stockMovement.count.mockResolvedValue(0);
    const buy = (dto: Record<string, unknown>) =>
      service.recordPurchase({ productId: "prod-1", quantity: 5, ...dto } as never, "user-1");
    await buy({ unitCost: 12, per: "pack", expectedFactor: 5 });
    expect(stockHelper.written()[0].unitCost.toString()).toBe("2.4");
    const e = await buy({ unitCost: 12, per: "base" }).catch((x: unknown) => x);
    expect((e as ConflictException).getResponse()).toMatchObject({ code: "COST_UNIT_CHECK" });
  });

  it("the DTO carries per, expectedFactor and unitConfirmed", async () => {
    const ok = plainToInstance(SetCostBasisDto, {
      unitCost: 12,
      per: "pack",
      expectedFactor: 5,
      unitConfirmed: true,
    });
    expect(await validate(ok)).toHaveLength(0);
    const bad = plainToInstance(SetCostBasisDto, { unitCost: 12, per: "pack", expectedFactor: 0 });
    expect(await validate(bad)).not.toHaveLength(0);
  });

  it("cost entry ignores the cost display setting: no write path reads pricing.costDisplay", () => {
    for (const rel of [
      "inventory/cost-unit.ts",
      "inventory/inventory.service.ts",
      "products/products.service.ts",
    ]) {
      expect(fs.readFileSync(path.join(__dirname, "..", rel), "utf8")).not.toMatch(/costDisplay/);
    }
  });
});
