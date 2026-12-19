import { Test } from "@nestjs/testing";
import { ConfigService } from "@nestjs/config";
import { RoutesService } from "./routes.service";
import { RoutesController } from "./routes.controller";
import { PrismaService } from "../prisma/prisma.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { NotificationsService } from "../notifications/notifications.service";
import { MessagingService } from "../messaging/messaging.service";
import { InvoicesService } from "../invoices/invoices.service";
import { StorageService } from "../storage/storage.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { createMockPrisma } from "../testing/prisma-mock";

jest.mock("../common/geocode.util", () => ({ geocodeAddress: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressImage: jest.fn() }));

/** W-2424: a route's load list names a variant line "<Family> - <Variant>" and a plain product by its own name. */
describe("RoutesService.getPackingList — family names on lines", () => {
  let service: RoutesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const mod = await Test.createTestingModule({
      providers: [
        RoutesService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: {} },
        { provide: NotificationsService, useValue: {} },
        { provide: MessagingService, useValue: {} },
        { provide: InvoicesService, useValue: {} },
        { provide: ConfigService, useValue: { get: jest.fn().mockReturnValue("k") } },
        { provide: StorageService, useValue: {} },
        { provide: FeatureConfigService, useValue: { getEffectiveMode: jest.fn() } },
      ],
    }).compile();
    service = mod.get(RoutesService);
  });

  it("composes the family name on a variant line and leaves a plain product alone", async () => {
    prisma.route.findUnique.mockResolvedValue({
      id: "route-1",
      name: "R",
      stops: [{ id: "s1", customerId: "c1", customer: { id: "c1", businessName: "Acme Co" } }],
    });
    prisma.order.findMany.mockResolvedValue([
      {
        id: "o1",
        customer: { id: "c1", businessName: "Acme Co" },
        lineItems: [
          {
            id: "l1",
            productId: "p1",
            qty: 2,
            name: null,
            product: {
              id: "p1",
              name: "Mango",
              variantName: "Mango",
              parentProductId: "fam1",
              parent: { name: "Acme Pods" },
              sku: "AP-M",
            },
          },
          {
            id: "l2",
            productId: "p2",
            qty: 1,
            name: null,
            product: { id: "p2", name: "Widget", sku: "W" },
          },
        ],
      },
    ]);
    const { packingList } = await service.getPackingList("route-1");
    expect(packingList.map((p) => p.productName)).toEqual(["Acme Pods - Mango", "Widget"]);
    // the read selects the family (one parent join, the name only), never a per-row lookup
    const product = prisma.order.findMany.mock.calls[0][0].include.lineItems.include.product;
    expect(product.select.parent).toEqual({ select: { name: true, tenantId: true } });
  });

  it("B1211: a cross-tenant parent's name never reaches the load list or the orders it returns", async () => {
    prisma.route.findUnique.mockResolvedValue({
      id: "route-1",
      name: "R",
      stops: [{ id: "s1", customerId: "c1", customer: { id: "c1", businessName: "Acme Co" } }],
    });
    prisma.order.findMany.mockResolvedValue([
      {
        id: "o1",
        customer: { id: "c1", businessName: "Acme Co" },
        lineItems: [
          {
            id: "l1",
            productId: "p1",
            qty: 2,
            name: null,
            product: {
              id: "p1",
              name: "Mango",
              variantName: "Mango",
              parentProductId: "fam1",
              tenantId: "t1",
              parent: { name: "Foreign Fam", tenantId: "t2" },
            },
          },
        ],
      },
    ]);
    const res = await new RoutesController(service).getPackingList("route-1");
    expect(res.packingList.map((p) => p.productName)).toEqual(["Mango"]);
    expect(JSON.stringify(res)).not.toContain("Foreign Fam");
  });
});
