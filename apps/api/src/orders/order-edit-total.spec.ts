import { Controller, INestApplication, Patch, Post } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { Throttle, ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import type { ConfigService } from "@nestjs/config";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const request = require("supertest");
import { BuyerController } from "../buyer/buyer.controller";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { buildThrottlers } from "../common/throttlers";
import { EditDryRun } from "./edit-dry-run";
import { ASK_THROTTLE, askEditTotal, totalOf } from "./order-edit-total";
import { OrdersController } from "./orders.controller";

const line = (over: object = {}) => ({
  id: "l1",
  productId: "p1",
  status: "PENDING",
  qty: "3",
  promoFreeUnits: 1,
  subtotal: "20.00",
  categoryTaxAmount: "0.15",
  position: 0,
  unitPrice: "10.00",
  costPrice: "4.00",
  priceType: "PROMO",
  overrideReason: "agreed",
  name: "Acme cola",
  ...over,
});
const order = {
  id: "o1",
  subtotal: "20.00",
  tax: "1.65",
  shippingFee: "5.00",
  discountAmount: "2.00",
  total: "24.80",
  notes: "x",
  lineItems: [line({ id: "l2", position: 1 }), line(), line({ id: "l3", status: "CANCELLED" })],
};
const LINE = { productId: "p1", qty: 3, freeUnits: 1, unitPrice: 10, subtotal: 20 };
const ANSWER = {
  subtotal: 20,
  tax: 1.65,
  categoryTax: 0.3,
  shippingFee: 5,
  discount: 2,
  total: 24.8,
  lines: [
    { id: "l1", ...LINE },
    { id: "l2", ...LINE },
  ],
};

describe("W-3683: the total of an order edit", () => {
  it("the answer has exactly the listed fields", () => {
    expect(totalOf(order)).toStrictEqual(ANSWER);
  });

  it("the routes ask with askOnly, take no return and no other dry run", async () => {
    const orders = {
      updateOrderItems: jest.fn().mockRejectedValue(new EditDryRun(ANSWER)),
      saveNotesAlone: jest.fn(),
    };
    const body: any = {
      items: [{ id: "l1", notes: "x" }],
      inlineReturn: {},
      previewReturn: true,
      invoiceUpdate: { dryRun: true },
    };
    const user: any = { role: "OPERATOR", sub: "u" };
    expect(await askEditTotal(orders as any, "o1", body, user)).toBe(ANSWER);
    expect(orders.updateOrderItems).toHaveBeenCalledWith(
      "o1",
      { items: body.items, ackSentRevert: true },
      user,
      {
        buyerLineIds: false,
        askOnly: { timeout: 5_000, stop: expect.any(Function) },
      },
    );
    const refusal = new Error("INVOICE_HAS_PAYMENTS");
    orders.updateOrderItems.mockRejectedValue(refusal);
    await expect(askEditTotal(orders as any, "o1", body, user)).rejects.toBe(refusal);
    expect(orders.saveNotesAlone).not.toHaveBeenCalled();
    // the office route names a notes-only edit: the save's own fallback answers, never without the stop
    orders.saveNotesAlone.mockRejectedValue(new EditDryRun(ANSWER));
    const sent: any = { items: body.items };
    expect(await askEditTotal(orders as any, "o1", body, user, sent)).toBe(ANSWER);
    expect(orders.saveNotesAlone).toHaveBeenCalledWith({
      orderId: "o1",
      sent,
      user,
      refusal,
      stop: expect.any(Function),
    });
  });

  it("both routes carry the asks' own limit", () => {
    for (const c of [OrdersController, BuyerController])
      expect(Reflect.getMetadata("THROTTLER:LIMITdefault", c.prototype.updateOrderItemsTotal)).toBe(
        ASK_THROTTLE.default.limit,
      );
  });

  describe("over HTTP", () => {
    @Controller("orders")
    class Stand {
      @Post(":id/items/total") @Throttle(ASK_THROTTLE) ask() {}
      @Patch(":id/items") save() {}
    }
    let app: INestApplication;
    beforeAll(async () => {
      const throttlers = buildThrottlers({ get: () => undefined } as unknown as ConfigService);
      const mod = await Test.createTestingModule({
        imports: [ThrottlerModule.forRoot(throttlers)],
        controllers: [Stand],
        providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
      }).compile();
      app = mod.createNestApplication({ logger: false });
      await listenOnLoopback(app);
    });
    afterAll(() => app.close());

    it("101 asks in a minute do not refuse a Save, nor the 101st ask", async () => {
      const http = request(app.getHttpServer());
      for (let i = 0; i < 101; i++) await http.post("/orders/o1/items/total").expect(201);
      await http.patch("/orders/o1/items").expect(200);
    });
  });
});
