jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { ConflictException, INestApplication, Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { OrdersController } from "./orders.controller";
import { OrdersService } from "./orders.service";
import { ChangeRequestsService } from "./change-requests.service";
import { OrderBatchShipService } from "./order-batch-ship";
import { PackingSlipService } from "./packing-slip.service";
import { StockAvailabilityService } from "./stock-availability.service";
import { EditDryRun } from "./edit-overpay-judge";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../auth/guards/roles.guard";
import { registerGlobalExceptionFilters } from "../common/global-exception-filters";
import { buildGlobalValidationPipe } from "../common/global-validation-pipe";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * B1659 C1b (amendments 3 and 4, OP-14 wire test): `PATCH /orders/:id/items` over real HTTP through the real
 * global filters and validation pipe. A requested dry run is a 200 with the preview (the service's `EditDryRun` is an
 * answer, not an error); a refusal or a stale confirm keeps its `invoicePreview` on the wire; the nested
 * `invoiceUpdate` block survives the whitelisting pipe and a malformed one is a 400.
 */
const preview = { invoiceId: "inv-1", newInvoiceTotal: 150, orderTotalAfter: 150, rows: [] };
const staff = { sub: "u1", username: "u", role: "OPERATOR", status: "ACTIVE", tenantId: "t1" };

describe("PATCH /orders/:id/items with invoiceUpdate (B1659 C1b, OP-14 wire)", () => {
  let app: INestApplication;
  let updateOrderItems: jest.Mock;

  beforeAll(async () => {
    updateOrderItems = jest.fn();
    const mod = await Test.createTestingModule({
      controllers: [OrdersController],
      providers: [
        { provide: OrdersService, useValue: { updateOrderItems } },
        { provide: ChangeRequestsService, useValue: {} },
        { provide: OrderBatchShipService, useValue: {} },
        { provide: PackingSlipService, useValue: {} },
        { provide: StockAvailabilityService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: any) => {
          ctx.switchToHttp().getRequest().user = staff;
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(buildGlobalValidationPipe());
    registerGlobalExceptionFilters(app);
    await app.listen(0, "127.0.0.1");
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    updateOrderItems.mockReset();
    jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const items = [{ productId: "p1", qty: 5 }];
  const patch = (body: object) =>
    request(app.getHttpServer()).patch("/orders/ord-1/items").send(body);

  it("a dry run is a 200 with { dryRun, invoicePreview, wouldRefuse }", async () => {
    const result = { dryRun: true, invoicePreview: preview, wouldRefuse: null };
    updateOrderItems.mockRejectedValue(new EditDryRun(result as never));
    const res = await patch({
      items,
      invoiceUpdate: { invoiceId: "inv-1", choices: {}, dryRun: true },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(result);
  });

  it("a refused staff edit keeps its invoicePreview on the 409", async () => {
    updateOrderItems.mockRejectedValue(
      new ConflictException({
        code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
        message: "Open the invoice.",
        invoicePreview: preview,
      }),
    );
    const res = await patch({ items });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "ORDER_INVOICES_NEED_REVIEW",
      invoicePreview: { invoiceId: "inv-1", newInvoiceTotal: 150, orderTotalAfter: 150 },
    });
  });

  it("a stale confirm is a 409 UPDATE_FROM_ORDER_STALE with the fresh invoicePreview", async () => {
    updateOrderItems.mockRejectedValue(
      new ConflictException({
        code: API_ERROR_CODES.UPDATE_FROM_ORDER_STALE,
        message: "Changed since you looked.",
        invoicePreview: { ...preview, newInvoiceTotal: 160 },
      }),
    );
    const res = await patch({
      items,
      invoiceUpdate: {
        invoiceId: "inv-1",
        choices: {},
        expectedUpdatedAt: "2026-12-04T05:00:00.000Z",
        expectedNewTotal: 150,
        expectedOrderTotal: 150,
      },
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      code: "UPDATE_FROM_ORDER_STALE",
      invoicePreview: { newInvoiceTotal: 160 },
    });
  });

  it("the invoiceUpdate block reaches the service intact; a malformed one is a 400", async () => {
    updateOrderItems.mockResolvedValue({ id: "ord-1", lineItems: [] });
    const block = {
      invoiceId: "inv-1",
      choices: { "order:l1": "USE_ORDER" },
      expectedUpdatedAt: "2026-12-04T05:00:00.000Z",
      expectedNewTotal: 150,
      expectedOrderTotal: 150,
      expectedOtherInvoices: [
        { invoiceId: "inv-2", invoiceNumber: "INV-2", totalNow: 100, newTotal: 30 },
      ],
    };
    expect((await patch({ items, invoiceUpdate: block })).status).toBe(200);
    expect(updateOrderItems.mock.calls[0][1].invoiceUpdate).toMatchObject(block);
    updateOrderItems.mockClear();
    // a confirm without its expected values is a 400 before any write (a dry run needs none)
    const bad = await patch({ items, invoiceUpdate: { invoiceId: "inv-1", choices: {} } });
    expect(bad.status).toBe(400);
    expect(updateOrderItems).not.toHaveBeenCalled();
    const ok = await patch({
      items,
      invoiceUpdate: { invoiceId: "inv-1", choices: {}, dryRun: true },
    });
    expect(ok.status).toBe(200);
  });
});
