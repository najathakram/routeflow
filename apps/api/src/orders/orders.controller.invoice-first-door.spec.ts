jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("./invoice-first-sale", () => ({
  draftInvoiceFirstSale: jest.fn(async () => ({ id: "inv-draft", status: "DRAFT" })),
  finalizeInvoiceFirstSale: jest.fn(async () => ({ id: "inv-1", status: "SENT" })),
}));

import { Test, TestingModule } from "@nestjs/testing";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { ChangeRequestsService } from "./change-requests.service";
import { OrderBatchShipService } from "./order-batch-ship";
import { OrdersController } from "./orders.controller";
import { OrdersService } from "./orders.service";
import { PackingSlipService } from "./packing-slip.service";
import { StockAvailabilityService } from "./stock-availability.service";
import { draftInvoiceFirstSale, finalizeInvoiceFirstSale } from "./invoice-first-sale";

/**
 * IF-1S.7 7b: POST /orders/sell and the new POST /orders/sell/finalize open to ORDERS or FINANCE, behind the invoice-first
 * door. A billing (FINANCE-only) operator reaches the draft and the finalize only while invoice-first is on; a draft moves
 * no stock (the controller never promotes or delivers: only the finalize does).
 */
const billing = { sub: "u-bill", role: "OPERATOR", tenantId: "t1" } as JwtPayload;
const dto = (extra = {}) =>
  ({ customerId: "c1", items: [{ productId: "p1", qty: 1 }], ...extra }) as never;

describe("OrdersController: the invoice-first door (7b)", () => {
  let controller: OrdersController;
  let held: string[];
  let led: boolean;
  const createSale = jest.fn(async () => ({ id: "inv-plain" }));
  const changeStatus = jest.fn();

  beforeEach(async () => {
    held = ["FINANCE"];
    led = true;
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrdersController],
      providers: [
        {
          provide: OrdersService,
          useValue: {
            createSale,
            changeStatus,
            featureConfig: { getEffectiveMode: async () => (led ? "on" : "off") },
          },
        },
        { provide: ChangeRequestsService, useValue: {} },
        { provide: OrderBatchShipService, useValue: {} },
        { provide: PackingSlipService, useValue: {} },
        { provide: StockAvailabilityService, useValue: {} },
        {
          provide: OperatorPermissionsService,
          useValue: {
            mode: () => "live",
            hasAny: async (_u: unknown, groups: string[]) => groups.some((g) => held.includes(g)),
          },
        },
      ],
    }).compile();
    controller = module.get(OrdersController);
  });

  const groupsOf = (name: "sell" | "finalizeSell") =>
    Reflect.getMetadata(PERMISSION_KEY, OrdersController.prototype[name]);

  it("sell and finalizeSell are open to ORDERS or FINANCE (any-of, method level)", () => {
    expect(groupsOf("sell")).toEqual(["ORDERS", "FINANCE"]);
    expect(groupsOf("finalizeSell")).toEqual(["ORDERS", "FINANCE"]);
  });

  it("a billing operator, invoice-first ON: asDraft saves a draft and nothing is promoted (no stock)", async () => {
    const res = await controller.sell(dto({ asDraft: true }), billing, "k1");
    expect(res).toMatchObject({ id: "inv-draft" });
    expect(draftInvoiceFirstSale).toHaveBeenCalledTimes(1);
    expect(changeStatus).not.toHaveBeenCalled();
    expect(createSale).not.toHaveBeenCalled();
  });

  it("a billing operator, invoice-first OFF: sell is refused 403 before anything is written", async () => {
    led = false;
    await expect(controller.sell(dto({ asDraft: true }), billing, "k1")).rejects.toMatchObject({
      status: 403,
    });
    await expect(controller.sell(dto(), billing, "k1")).rejects.toMatchObject({ status: 403 });
    expect(draftInvoiceFirstSale).not.toHaveBeenCalled();
    expect(createSale).not.toHaveBeenCalled();
  });

  it("an ORDERS operator is unchanged with invoice-first off: a plain sale rings,", async () => {
    held = ["ORDERS"];
    led = false;
    await controller.sell(dto(), billing, "k1");
    expect(createSale).toHaveBeenCalledTimes(1);
  });

  it("finalizeSell: needs the Idempotency-Key, then finalizes under it with the ack from the body", async () => {
    await expect(controller.finalizeSell({}, billing, undefined)).rejects.toMatchObject({
      status: 400,
    });
    const ack = {
      warningHash: "h",
      restrictionOverrides: [{ lineKey: "l:1", reason: "Licensed buyer" }],
    };
    const res = await controller.finalizeSell(ack, billing, " k1 ");
    expect(res).toMatchObject({ id: "inv-1" });
    expect(finalizeInvoiceFirstSale).toHaveBeenCalledWith(expect.anything(), billing, "k1", ack);
  });

  it("finalizeSell: a billing operator is refused 403 while invoice-first is off", async () => {
    led = false;
    await expect(controller.finalizeSell({}, billing, "k1")).rejects.toMatchObject({ status: 403 });
    expect(finalizeInvoiceFirstSale).not.toHaveBeenCalled();
  });
});
