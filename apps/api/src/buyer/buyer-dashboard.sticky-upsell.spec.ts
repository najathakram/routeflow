import { noRestrictionsProvider } from "../selling-restrictions/testing/no-restrictions-provider";
import { Test } from "@nestjs/testing";
import { BuyerDashboardService } from "./buyer-dashboard.service";
import { RegulatedVisibilityService } from "./regulated-visibility.service";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { createMockPrisma } from "../testing/prisma-mock";

/**
 * B1246 (SA-813 Q2): a dashboard tile shows the price checkout charges. Checkout (resolveBuyerLinePrice) and the catalog
 * (effectiveBuyerPrice) price a remembered ABOVE-LIST staff price (the sticky upsell) over the tier; the tiles used the
 * tier alone. The customer is on tier 3 ($39), list is $42; a remembered MANUAL $45 must show $45 on every tile group.
 */
const V2 = "flag.units_prices_v2";
const PRODUCT = {
  id: "p1",
  name: "Cola",
  sku: "S1",
  unit: "Box",
  category: "Soda",
  imageKeys: [],
  unitsPerBox: 24,
  pricePerUnit: 42,
  priceTier2: 40,
  priceTier3: 39,
  priceTier4: 0,
  priceTier5: 0,
  orderUnitRef: "pack",
  packAuto: 0,
};

describe("BuyerDashboardService tiles: the remembered above-list price (B1246)", () => {
  let service: BuyerDashboardService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let v2On = false;
  const hasFlag = jest.fn(async (_t: string, k: string) => k === V2 && v2On);

  /** The price-history read (loadCustomerPriceHistory) answers with one remembered line for p1; other reads get []. */
  const remember = (unitPrice: number, priceType: "MANUAL" | "SPECIAL" | "STANDARD") => {
    prisma.orderItem.findMany.mockImplementation(async (args: any) =>
      args?.where?.originalPrice
        ? [{ productId: "p1", unitPrice: String(unitPrice), originalPrice: "42", priceType }]
        : [],
    );
  };

  beforeEach(async () => {
    v2On = false;
    prisma = createMockPrisma();
    const mod = await Test.createTestingModule({
      providers: [
        BuyerDashboardService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: { presignedUrl: jest.fn() } },
        {
          provide: RegulatedVisibilityService,
          useValue: {
            computeGate: jest.fn().mockResolvedValue({ hiddenIds: new Set(), locked: [] }),
          },
        },
        { provide: EntitlementsService, useValue: { hasFlag, hasFlagStrict: hasFlag } },
        noRestrictionsProvider,
      ],
    }).compile();
    service = mod.get(BuyerDashboardService);
    prisma.customer.findFirst.mockResolvedValue({ pricingTier: 3 });
    prisma.product.findMany.mockResolvedValue([PRODUCT]);
    prisma.customerPrice.findMany.mockResolvedValue([]);
    prisma.orderItem.findMany.mockResolvedValue([]);
    (prisma.orderItem as any).groupBy = jest
      .fn()
      .mockResolvedValue([{ productId: "p1", _count: { productId: 2 }, _sum: { qty: 4 } }]);
  });

  /** All four tile groups: frequently ordered, new, featured, suggested. */
  const groups = async (): Promise<number[][]> => {
    const res: any = await service.getDashboard("c1");
    return [res.frequentlyOrdered, res.newFromSeller, res.featuredItems, res.suggestedItems].map(
      (g: any[]) => g.map((t) => t.buyerPrice),
    );
  };

  it("a remembered staff price above list ($45 > $42) shows $45 on every tile group, as checkout charges", async () => {
    remember(45, "MANUAL");
    const g = await groups();
    for (const prices of g) expect(prices.length).toBeGreaterThan(0);
    expect(g).toEqual([[45], [45], [45], [45]]);
  });

  it("a remembered staff price at or below list never sticks: the tier-3 $39 stays", async () => {
    remember(41, "MANUAL");
    expect(await groups()).toEqual([[39], [39], [39], [39]]);
    remember(42, "MANUAL");
    expect(await groups()).toEqual([[39], [39], [39], [39]]);
  });

  it("a remembered non-staff price above list (SPECIAL) is not an upsell: $39 stays", async () => {
    remember(45, "SPECIAL");
    expect(await groups()).toEqual([[39], [39], [39], [39]]);
  });

  it("no remembered line: master's tier-3 $39", async () => {
    expect(await groups()).toEqual([[39], [39], [39], [39]]);
  });

  it("flag on with a typed layer row: the layer ($33) beats the sticky price, as at checkout", async () => {
    v2On = true;
    remember(45, "MANUAL");
    (prisma.forTenant() as any).customerUnitPrice = {
      findMany: jest.fn().mockResolvedValue([{ productId: "p1", unitRef: "pack", price: "33" }]),
    };
    expect(await groups()).toEqual([[33], [33], [33], [33]]);
  });
});
