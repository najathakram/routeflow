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
import { PERMISSION_MAP } from "../auth/permissions/permission-map.pinned";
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
 * door. A billing (FINANCE-only) operator reaches the draft only while invoice-first is on, and the finalize also for a
 * draft they saved (W-1805); a draft moves
 * no stock (the controller never promotes or delivers: only the finalize does).
 */
const billing = { sub: "u-bill", role: "OPERATOR", tenantId: "t1" } as JwtPayload;
const dto = (extra = {}) =>
  ({ customerId: "c1", items: [{ productId: "p1", qty: 1 }], ...extra }) as never;

describe("OrdersController: the invoice-first door (7b)", () => {
  let controller: OrdersController;
  let held: string[];
  let led: boolean;
  let ownDraft: boolean;
  const createSale = jest.fn(async () => ({ id: "inv-plain" }));
  const changeStatus = jest.fn();

  beforeEach(async () => {
    held = ["FINANCE"];
    led = true;
    ownDraft = false;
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
            prisma: {
              forTenant: () => ({
                order: { findFirst: async () => ({ id: "o1" }) },
                product: { count: async () => 0 }, // W-2627: asDraft asks for tracked products
                auditLog: { count: async () => (ownDraft ? 1 : 0) },
              }),
            },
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
            effective: async () => ({ groups: held, version: 1 }),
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

  // R-2409 B1, lead ruling: INTENDED (owner 12-01: billing may create stock-moving sale invoices when invoice-first is on;
  // 7c's "Create invoice" is this non-draft path). The stock move is createSale's own (orders.create-sale-counter.spec.ts:
  // create()'s decrement is the only one), so the pin is that the door hands billing's plain sale to it unchanged.
  it("(a) a billing operator, invoice-first ON: a plain sale delivered now, backdated, rings through createSale (stock moves)", async () => {
    const sale = dto({ deliveredNow: true, orderDate: "2026-11-20" });
    const res = await controller.sell(sale, billing, "k1");
    expect(res).toMatchObject({ id: "inv-plain" });
    expect(createSale).toHaveBeenCalledTimes(1);
    const passed = (createSale.mock.calls[0] as unknown[])[0];
    expect(passed).toMatchObject({ deliveredNow: true, orderDate: "2026-11-20" });
    expect(passed).not.toHaveProperty("asDraft");
    expect(draftInvoiceFirstSale).not.toHaveBeenCalled();
    // 201: no @HttpCode override on the route (Nest's POST default)
    expect(Reflect.getMetadata("__httpCode__", OrdersController.prototype.sell)).toBeUndefined();
  });

  it("W-2627: a plain sale carries the typed customer note to its invoice only while invoice-first is on", async () => {
    held = ["ORDERS"];
    await controller.sell(dto({ notes: "Leave at the back door" }), billing, "k1");
    expect((createSale.mock.calls[0] as unknown[])[2]).toEqual({
      invoiceNotes: "Leave at the back door",
    });
    led = false;
    await controller.sell(dto({ notes: "Leave at the back door" }), billing, "k1");
    expect((createSale.mock.calls[1] as unknown[])[2]).toBeUndefined();
  });

  it("(b) the same billing operator, invoice-first OFF: that plain sale delivered now is refused 403, naming both doors", async () => {
    led = false;
    await expect(
      controller.sell(dto({ deliveredNow: true, orderDate: "2026-11-20" }), billing, "k1"),
    ).rejects.toMatchObject({
      status: 403,
      response: {
        code: "PERMISSION_DENIED",
        groups: ["ORDERS"],
        message: expect.stringMatching(/Orders access, or Billing access/),
      },
    });
    expect(createSale).not.toHaveBeenCalled();
  });

  it("(c) billing (FINANCE alone) reaches exactly these orders routes; every other orders route refuses it", () => {
    // The pinned map is the guard's truth (permission-coverage.spec.ts pins it to the decorators, both directions).
    const opensToFinanceAlone = (v: string) =>
      v.includes("&") ? v === "FINANCE" : v.split("|").includes("FINANCE");
    const reachable = Object.entries(PERMISSION_MAP)
      .filter(
        ([route, groups]) => route.startsWith("OrdersController.") && opensToFinanceAlone(groups),
      )
      .map(([route]) => route)
      .sort();
    // packingSlips: an invoice's slip only (an order's keeps ORDERS|DISPATCH, checked per document); setCommissionRate
    // predates 7b. sell / finalizeSell: the invoice-first door above.
    expect(reachable).toEqual([
      "OrdersController.finalizeSell",
      "OrdersController.packingSlips",
      "OrdersController.sell",
      "OrdersController.setCommissionRate",
    ]);
  });

  it("an ORDERS operator is unchanged with invoice-first off: a plain sale rings,", async () => {
    held = ["ORDERS"];
    led = false;
    await controller.sell(dto(), billing, "k1");
    expect(createSale).toHaveBeenCalledTimes(1);
  });

  it("finalizeSell: needs the Idempotency-Key, then finalizes under it with the ack from the body", async () => {
    await expect(controller.finalizeSell(undefined, billing, {})).rejects.toMatchObject({
      status: 400,
    });
    const ack = {
      warningHash: "h",
      restrictionOverrides: [{ lineKey: "l:1", reason: "Licensed buyer" }],
    };
    const res = await controller.finalizeSell(" k1 ", billing, ack);
    expect(res).toMatchObject({ id: "inv-1" });
    expect(finalizeInvoiceFirstSale).toHaveBeenCalledWith(expect.anything(), billing, "k1", ack);
  });

  it("finalizeSell: a billing operator finishes their own saved draft while invoice-first is off", async () => {
    led = false;
    ownDraft = true;
    await expect(controller.finalizeSell("k1", billing, {})).resolves.toMatchObject({
      id: "inv-1",
    });
  });

  it("finalizeSell: a billing operator is refused 403 while invoice-first is off", async () => {
    led = false;
    await expect(controller.finalizeSell("k1", billing, {})).rejects.toMatchObject({ status: 403 });
    expect(finalizeInvoiceFirstSale).not.toHaveBeenCalled();
  });
});
