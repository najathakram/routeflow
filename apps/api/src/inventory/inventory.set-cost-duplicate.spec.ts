import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";

/**
 * W-1504 R-660: the service guard, without the DTO or the global pipe. A caller that reaches
 * `bulkSetCostBasis` directly (a script, a job, another service) with one product twice gets the coded 400
 * SET_COST_DUPLICATE_PRODUCT before any read or write: every database and stock-alert access throws here.
 */
const touched: string[] = [];
const noAccess = (name: string) =>
  new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === "then") return undefined; // not a thenable, so Nest can resolve the provider
        touched.push(`${name}.${String(prop)}`);
        throw new Error(`no ${name} access may run (touched ${String(prop)})`);
      },
    },
  );

describe("InventoryService.bulkSetCostBasis refuses one product twice before any read (R-660)", () => {
  let service: InventoryService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: noAccess("prisma") },
        { provide: StockAlertService, useValue: noAccess("stockAlerts") },
      ],
    }).compile();
    service = module.get(InventoryService);
    touched.length = 0;
  });

  it.each([
    ["[p 5, p 7]", 5, 7],
    ["[p 5, p 3]", 5, 3],
    ["[p 5, q 4, p 5] (same cost twice)", 5, 5],
  ])("%s is the coded 400 with no read or write", async (_n, a, b) => {
    const items = [
      { productId: "p", unitCost: a },
      ...(_n.includes("q") ? [{ productId: "q", unitCost: 4 }] : []),
      { productId: "p", unitCost: b },
    ];
    const err = await service
      .bulkSetCostBasis({ items } as never, "user-1", null)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getResponse()).toMatchObject({
      code: "SET_COST_DUPLICATE_PRODUCT",
    });
    expect(touched).toEqual([]);
  });

  it("control: distinct products pass the guard and reach the database (so the cases above are not vacuous)", async () => {
    const err = await service
      .bulkSetCostBasis(
        {
          items: [
            { productId: "p", unitCost: 5 },
            { productId: "q", unitCost: 3 },
          ],
        } as never,
        "user-1",
        null,
      )
      .catch((e: unknown) => e);

    expect(err).not.toBeInstanceOf(BadRequestException);
    expect(touched[0]).toMatch(/^prisma./);
  });
});
