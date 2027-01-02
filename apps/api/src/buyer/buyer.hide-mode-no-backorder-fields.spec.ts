/**
 * Inventory W0 / B4 - hide mode leaks nothing (order side).
 *
 * The seller chose `orders.buyerBackorderVisibility = "hide"` (the controller's default view): the
 * buyer's order list, active order, order detail, create, edit-items and standing-order Reorder
 * responses must carry NO backorder field or tag at any depth, even when the staff row they are
 * projected from carries the persisted marker (`backorderedPieces`) and a derived flag. A sweep over
 * every key of the response, so a column added later cannot leak either. The catalog / cart half is
 * in buyer-catalog.hide-mode-no-backorder-fields.spec.ts. Staff responses never go through here.
 * Pin on master: GREEN (the allowlist already drops the marker; `backordered` is derived only under
 * "show").
 */
import { oversellReaderOffProvider } from "../orders/testing/policy-reader-provider";
import { InjectionToken } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { BuyerController } from "./buyer.controller";
import { BuyerService } from "./buyer.service";
import { BuyerCatalogService } from "./buyer-catalog.service";
import { BuyerDashboardService } from "./buyer-dashboard.service";
import { ReplenishmentService } from "./replenishment.service";
import { ShelfService } from "./shelf.service";
import { StatementService } from "./statement.service";
import { StatementPdfService } from "./statement-pdf.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { PromotionsService } from "../promotions/promotions.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { OrdersService } from "../orders/orders.service";
import { ChangeRequestsService } from "../orders/change-requests.service";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { CustomersService } from "../customers/customers.service";
import { OrderTemplatesService } from "../order-templates/order-templates.service";
import { AuthorizationsService } from "../authorizations/authorizations.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { leakyInvoice, leakyOrder } from "../common/testing/customer-leak-fixtures";

const CTX = {
  customerId: "c-mine",
  tenantId: "t-1",
  tenantSlug: "acme",
  userId: null,
  customer: { id: "c-mine", businessName: "Sample Buyer Co" },
};

const orderRow = leakyOrder;
const invoiceRow = () => ({
  ...leakyInvoice(),
  customerId: "c-mine",
  viewedAt: new Date(),
  pdfUrl: null,
});

async function boot() {
  const ordersService = {
    findAll: jest.fn().mockResolvedValue({ data: [orderRow()], meta: { total: 1 } }),
    findOne: jest.fn().mockResolvedValue(orderRow()),
    findActiveOrder: jest.fn().mockResolvedValue(orderRow()),
    create: jest.fn().mockResolvedValue(orderRow()),
    mergeAllPendingForCustomer: jest.fn().mockResolvedValue(null),
    liveTrioByProduct: jest.fn().mockResolvedValue(new Map()),
    updateOrderItems: jest.fn().mockResolvedValue(orderRow()),
  };
  const templatesService = { generateOrder: jest.fn().mockResolvedValue(orderRow()) };
  const invoicesService = {
    findAll: jest.fn().mockResolvedValue({ data: [invoiceRow()], meta: { total: 1 } }),
    findOne: jest.fn().mockResolvedValue(invoiceRow()),
  };
  const stub = (token: InjectionToken) => ({ provide: token, useValue: {} });
  const moduleRef = await Test.createTestingModule({
    controllers: [BuyerController],
    providers: [
      oversellReaderOffProvider,
      { provide: OrdersService, useValue: ordersService },
      { provide: InvoicesService, useValue: invoicesService },
      { provide: OrderTemplatesService, useValue: templatesService },
      { provide: ShelfService, useValue: { lowItems: jest.fn().mockResolvedValue([]) } },
      { provide: InvoicePdfService, useValue: { getOrGenerate: jest.fn() } },
      {
        provide: PrismaService,
        useValue: {
          forTenant: () => ({
            invoice: { update: jest.fn() },
            auditLog: { findMany: jest.fn().mockResolvedValue([]) }, // W-3910: never moved
            product: { findMany: jest.fn().mockResolvedValue([]) }, // B1386: the create cap reads each pack
            orderTemplate: { findFirst: jest.fn().mockResolvedValue({ customerId: "c-mine" }) },
          }),
        },
      },
      { provide: FeatureConfigService, useValue: { getEffectiveMode: async () => "on" } },
      ...[
        BuyerService,
        BuyerCatalogService,
        BuyerDashboardService,
        ReplenishmentService,
        StockAlertService,
        PromotionsService,
        ChangeRequestsService,
        StatementService,
        StatementPdfService,
        CustomersService,
        AuthorizationsService,
        SystemConfigService,
        TenantContextService,
      ].map(stub),
    ],
  }).compile();
  return {
    controller: moduleRef.get(BuyerController),
    ordersService,
    invoicesService,
    templatesService,
  };
}

/** Every path (dotted) of a key whose name mentions "backorder", at any depth. */
function backorderKeys(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => backorderKeys(v, `${path}[${i}]`));
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => [
      ...(/backorder/i.test(k) ? [`${path}.${k}`] : []),
      ...backorderKeys(v, `${path}.${k}`),
    ]);
  }
  return [];
}

/** The staff row, with the backorder marker on its line and a derived flag a careless merge could add. */
const markedOrderRow = () => {
  const row = leakyOrder();
  return {
    ...row,
    lineItems: row.lineItems.map((li: Record<string, unknown>) => ({
      ...li,
      backorderedPieces: 3,
      backorderPieces: 3,
      backordered: true,
    })),
  };
};

describe("B4: hide mode - buyer order responses carry no backorder field", () => {
  it("the fixture really carries the marker (the sweep is not vacuous)", () => {
    expect(backorderKeys(markedOrderRow()).length).toBeGreaterThan(0);
  });

  it("GET /buyer/orders", async () => {
    const { controller, ordersService } = await boot();
    ordersService.findAll.mockResolvedValue({ data: [markedOrderRow()], meta: { total: 1 } });
    const out = await controller.getOrders(CTX, {} as never);
    expect(backorderKeys(out)).toEqual([]);
  });

  it("GET /buyer/orders/active", async () => {
    const { controller, ordersService } = await boot();
    ordersService.findActiveOrder.mockResolvedValue(markedOrderRow());
    expect(backorderKeys(await controller.getActiveOrder(CTX))).toEqual([]);
  });

  it("GET /buyer/orders/:id", async () => {
    const { controller, ordersService } = await boot();
    ordersService.findOne.mockResolvedValue(markedOrderRow());
    expect(backorderKeys(await controller.getOrder("ord-1", CTX))).toEqual([]);
  });

  it("POST /buyer/orders (new order) and PATCH /buyer/orders/:id/items", async () => {
    const { controller, ordersService } = await boot();
    ordersService.create.mockResolvedValue(markedOrderRow());
    ordersService.updateOrderItems.mockResolvedValue(markedOrderRow());
    const created = await controller.createOrder(
      { items: [{ productId: "p-1", qty: 1 }], forceNew: true } as never,
      CTX,
    );
    const edited = await controller.updateOrderItems("ord-1", { items: [] } as never, CTX);
    expect(backorderKeys(created)).toEqual([]);
    expect(backorderKeys(edited)).toEqual([]);
  });

  it("POST /buyer/templates/:id/reorder (the order the template generated, plus `skipped`)", async () => {
    const { controller, templatesService } = await boot();
    templatesService.generateOrder.mockResolvedValue(markedOrderRow());
    expect(backorderKeys(await controller.reorderFromTemplate("tpl-1", CTX))).toEqual([]);
  });
});
