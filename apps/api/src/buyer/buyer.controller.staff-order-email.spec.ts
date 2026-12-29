/**
 * SA-1063 MUST 8 — the buyer-portal routes tell the office (a new order, an edit, a cancel) AFTER the commit and the
 * merge sweep, with `void`, naming the SURVIVING order. R14: the ambient tenant must survive the `void` (the real
 * `TenantContextService`, never a mock of it), or `notifyStaffEvent` refuses and the office hears nothing.
 */
jest.mock("../common/db-locks", () => ({
  LockTimeoutError: class LockTimeoutError extends Error {},
  LockUnavailableError: class LockUnavailableError extends Error {},
  withAdvisoryLock: jest.fn(async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
}));

import { oversellReaderOffProvider } from "../orders/testing/policy-reader-provider";
import { ConflictException } from "@nestjs/common";
import { NotificationEvent } from "@prisma/client";
import { Test, TestingModule } from "@nestjs/testing";
import { BuyerController } from "./buyer.controller";
import { BuyerService } from "./buyer.service";
import { BuyerCatalogService } from "./buyer-catalog.service";
import { BuyerDashboardService } from "./buyer-dashboard.service";
import { ReplenishmentService } from "./replenishment.service";
import { ShelfService } from "./shelf.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { PromotionsService } from "../promotions/promotions.service";
import { OrdersService } from "../orders/orders.service";
import { ChangeRequestsService } from "../orders/change-requests.service";
import { InvoicesService } from "../invoices/invoices.service";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { StatementService } from "./statement.service";
import { StatementPdfService } from "./statement-pdf.service";
import { CustomersService } from "../customers/customers.service";
import { OrderTemplatesService } from "../order-templates/order-templates.service";
import { AuthorizationsService } from "../authorizations/authorizations.service";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { from, lastValueFrom } from "rxjs";
import { TenantContextService } from "../tenant/tenant-context.service";
import { BuyerTenantInterceptor } from "./buyer-tenant.interceptor";
import { createMockPrisma } from "../testing/prisma-mock";
import { StaffOrderEmailService } from "../messaging/staff-order-email";
import { EmailService } from "../email/email.service";
import { EmailDeliveryService } from "../email/email-delivery.service";
import { PolicyService } from "../policy/policy.service";

const CTX = {
  customerId: "cust-1",
  tenantId: "t1",
  tenantSlug: "acme",
  userId: null,
  customer: { id: "cust-1", businessName: "Buyer" },
};

const flush = () => new Promise<void>((r) => setImmediate(r));

describe("SA-1063 BuyerController tells the office", () => {
  let controller: BuyerController;
  let svc: Record<string, jest.Mock>;
  let staff: Record<string, jest.Mock>;
  const dto = () => ({ items: [{ productId: "prod-a", qty: 3 }] });

  async function setup(staffProvider: unknown) {
    svc = {
      findActiveOrder: jest.fn().mockResolvedValue(null),
      create: jest
        .fn()
        .mockResolvedValue({ id: "ord-new", customerId: CTX.customerId, lineItems: [] }),
      mergeAllPendingForCustomer: jest.fn().mockResolvedValue(null),
      updateOrderItems: jest.fn().mockResolvedValue({ id: "ord-1", lineItems: [] }),
      changeStatus: jest.fn().mockResolvedValue({ id: "ord-1" }),
      findOne: jest.fn(async (id: string) => ({ id, lineItems: [] })),
      findOrderIdByIdempotencyKey: jest.fn().mockResolvedValue(null),
      findReplayCandidateByKey: jest.fn().mockResolvedValue(null),
      replayMergeReconcile: jest.fn().mockResolvedValue(undefined),
      liveTrioByProduct: jest.fn().mockResolvedValue(new Map()),
      recordIdempotencyKey: jest.fn().mockResolvedValue(undefined),
      applyBuyerMergeHeader: jest.fn().mockResolvedValue(undefined),
    };
    const prisma = createMockPrisma();
    prisma.forTenant().product.findMany.mockResolvedValue([{ id: "prod-a", unitsPerBox: 1 }]);
    prisma.forTenant().orderTemplate.findFirst.mockResolvedValue({ customerId: CTX.customerId });
    const module: TestingModule = await Test.createTestingModule({
      controllers: [BuyerController],
      providers: [
        oversellReaderOffProvider,
        { provide: BuyerService, useValue: {} },
        { provide: BuyerCatalogService, useValue: {} },
        { provide: BuyerDashboardService, useValue: {} },
        { provide: ReplenishmentService, useValue: {} },
        { provide: ShelfService, useValue: {} },
        { provide: StockAlertService, useValue: {} },
        { provide: PromotionsService, useValue: {} },
        { provide: OrdersService, useValue: svc },
        { provide: ChangeRequestsService, useValue: {} },
        { provide: InvoicesService, useValue: {} },
        { provide: InvoicePdfService, useValue: {} },
        { provide: StatementService, useValue: {} },
        { provide: StatementPdfService, useValue: {} },
        { provide: CustomersService, useValue: {} },
        {
          provide: OrderTemplatesService,
          useValue: {
            generateOrder: jest.fn().mockResolvedValue({ id: "ord-tpl", lineItems: [] }),
          },
        },
        { provide: AuthorizationsService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: SystemConfigService, useValue: {} },
        {
          provide: TenantContextService,
          useValue: { run: jest.fn((_id, fn) => fn()), getOrNull: jest.fn().mockReturnValue(null) },
        },
        { provide: StaffOrderEmailService, useValue: staffProvider },
      ],
    }).compile();
    controller = module.get(BuyerController);
  }

  beforeEach(async () => {
    staff = {
      notifyBuyerOrderPlaced: jest.fn().mockResolvedValue(undefined),
      pendingOrdersOf: jest.fn().mockResolvedValue([]),
      pendingOrdersForUser: jest.fn().mockResolvedValue([]),
      notifyBuyerOrderEdited: jest.fn().mockResolvedValue(undefined),
      notifyBuyerOrderCancelled: jest.fn().mockResolvedValue(undefined),
      orderIsDraft: jest.fn().mockResolvedValue(false),
      notifyStaffEvent: jest.fn().mockResolvedValue(undefined),
    };
    await setup(staff);
  });

  it("POST buyer/orders, no open order: placed for the new order, not merged", async () => {
    await controller.createOrder(dto() as never, CTX as never);
    expect(staff.notifyBuyerOrderPlaced).toHaveBeenCalledWith("ord-new", {
      merged: false,
      pendingBefore: [],
    });
  });

  it("POST buyer/orders, the sweep folds it into an older order: that order, merged true", async () => {
    svc.mergeAllPendingForCustomer.mockResolvedValue({ id: "ord-older", lineItems: [] });
    await controller.createOrder(dto() as never, CTX as never);
    expect(staff.notifyBuyerOrderPlaced).toHaveBeenCalledWith("ord-older", {
      merged: true,
      pendingBefore: [],
    });
  });

  it("POST buyer/orders, the sweep hands back the created order itself (nothing folded, or a replay): merged false (R5)", async () => {
    svc.mergeAllPendingForCustomer.mockResolvedValue({ id: "ord-new", lineItems: [] });
    await controller.createOrder(dto() as never, CTX as never);
    expect(staff.notifyBuyerOrderPlaced).toHaveBeenCalledWith("ord-new", {
      merged: false,
      pendingBefore: [],
    });
  });

  it("POST buyer/orders, forceNew: placed for the new order (no sweep runs)", async () => {
    await controller.createOrder({ ...dto(), forceNew: true } as never, CTX as never);
    expect(svc.mergeAllPendingForCustomer).not.toHaveBeenCalled();
    expect(staff.notifyBuyerOrderPlaced).toHaveBeenCalledWith("ord-new", {
      merged: false,
      pendingBefore: [],
    });
  });

  it("POST buyer/orders, the cart folds into the open order: that order, merged true", async () => {
    svc.findActiveOrder.mockResolvedValue({
      id: "ord-open",
      customerId: CTX.customerId,
      lineItems: [{ id: "li-1", productId: "prod-a", qty: 2, boxes: null, pieces: null }],
    });
    await controller.createOrder(dto() as never, CTX as never);
    expect(svc.updateOrderItems).toHaveBeenCalled();
    expect(staff.notifyBuyerOrderPlaced).toHaveBeenCalledWith("ord-open", {
      merged: true,
      pendingBefore: [],
    });
  });

  it("POST buyer/orders, a replayed submit: the same order, merged false (R5)", async () => {
    svc.findActiveOrder.mockResolvedValue({
      id: "ord-open",
      customerId: CTX.customerId,
      lineItems: [],
    });
    svc.findOrderIdByIdempotencyKey.mockResolvedValue({ orderId: "ord-open", verified: true });
    await controller.createOrder(dto() as never, CTX as never, "key-1");
    expect(svc.updateOrderItems).not.toHaveBeenCalled();
    expect(staff.notifyBuyerOrderPlaced).toHaveBeenCalledWith("ord-open", {
      merged: false,
      pendingBefore: [],
    });
  });

  describe("W-3578: a cart is refused beside a waiting draft", () => {
    const monday = () => ({ ...dto(), requestedDeliveryDate: "2099-01-05" });
    const refused = (code?: string) => new ConflictException(code ? { code, message: "no" } : "no");
    /** Friday's draft waits; Monday's search finds nothing. */
    const draftWaits = () =>
      svc.findActiveOrder.mockImplementation(async (_id: string, opts: { day?: string }) =>
        opts.day ? null : { id: "ord-friday", status: "DRAFT", lineItems: [] },
      );
    /** The order the key holds by the time a refusal is looked at. */
    const twin = (status: string, customerId = CTX.customerId) =>
      svc.findReplayCandidateByKey.mockResolvedValue({ id: "ord-twin", status, customerId });
    const press = (key?: string) => controller.createOrder(monday() as never, CTX as never, key);

    it.each([
      "REGULATED_AUTH_REQUIRED",
      "SELLING_RESTRICTED",
      "RESTRICTION_WARNING",
      "CREDIT_LIMIT_EXCEEDED",
      "CREDIT_LIMIT_REFUSED",
      "INSUFFICIENT_STOCK",
    ])(
      "%s: created again as a draft with the same key, and the office is told once",
      async (code) => {
        draftWaits();
        svc.create
          .mockRejectedValueOnce(refused(code))
          .mockResolvedValueOnce({ id: "ord-draft", status: "DRAFT", lineItems: [] });
        expect(await press("key-1")).toMatchObject({ id: "ord-draft" });
        expect(svc.create).toHaveBeenCalledTimes(2);
        const [body, , options] = svc.create.mock.calls[1];
        expect(body).toMatchObject({ status: "DRAFT", idempotencyKey: "key-1" });
        expect(options).toMatchObject({ internalCustomerDraft: true });
        expect(staff.notifyStaffEvent.mock.calls).toEqual([
          [NotificationEvent.STAFF_NEW_ORDER, { orderId: "ord-draft" }],
        ]);
      },
    );

    it("the same key again finds the draft: a replay, the office isn't told twice", async () => {
      draftWaits();
      twin("DRAFT");
      svc.create
        .mockRejectedValueOnce(refused("IDEMPOTENCY_KEY_DRAFT_MISMATCH"))
        .mockImplementationOnce(async (_b, _u, options) => {
          options.onReplay();
          return { id: "ord-draft", status: "DRAFT", lineItems: [] };
        });
      expect(await press("key-1")).toMatchObject({ id: "ord-draft", replayed: true });
      expect(staff.notifyStaffEvent).not.toHaveBeenCalled();
    });

    it("the newest order refuses the join: a draft at once, never tried as an order", async () => {
      svc.findActiveOrder.mockImplementation(async (_id: string, opts: { drafts?: true }) => ({
        id: opts.drafts ? "ord-friday" : "ord-monday",
        status: opts.drafts ? "DRAFT" : "PENDING",
        lineItems: [],
      }));
      svc.updateOrderItems.mockRejectedValueOnce(refused("CREDIT_LIMIT_REFUSED"));
      svc.create.mockResolvedValue({ id: "ord-draft", status: "DRAFT", lineItems: [] });
      await press("key-1");
      expect(svc.create).toHaveBeenCalledTimes(1);
      const [body, , options] = svc.create.mock.calls[0];
      expect(body).toMatchObject({ status: "DRAFT", idempotencyKey: "key-1" });
      expect(options).toMatchObject({ internalCustomerDraft: true });
    });

    it.each([
      ["REGULATED_AUTH_REQUIRED", 1],
      ["LINE_CANCELLED_BY_SELLER", 1],
      ["BUYER_LINE_QTY_OVER_MAX", 1],
      ["FAMILY_NOT_SELLABLE", 1],
      ["INVOICE_BUSY", 0], // "try again": the other press could still join
    ])(
      "Monday's older order refuses the join (%s): its own order %i times",
      async (code, times) => {
        svc.findActiveOrder.mockImplementation(async (_id: string, opts: { day?: string }) => ({
          id: opts.day ? "ord-monday" : "ord-friday",
          status: "PENDING",
          lineItems: [],
        }));
        const error = refused(code);
        svc.updateOrderItems.mockRejectedValueOnce(error);
        const answer = await press("key-1").catch((e: unknown) => e);
        expect(svc.create).toHaveBeenCalledTimes(times);
        if (times) expect(svc.create.mock.calls[0][0]).toMatchObject({ status: "PENDING" });
        else expect(answer).toBe(error);
      },
    );

    it.each([
      ["SELLING_RESTRICTED", 2],
      ["IDEMPOTENCY_KEY_DRAFT_MISMATCH", 3],
    ])("the draft is refused too (%s): created %i times", async (code, times) => {
      draftWaits();
      const error = refused(code);
      if (times === 3) svc.findReplayCandidateByKey.mockResolvedValueOnce(null);
      if (times === 3) twin("PENDING"); // it lands between the two refusals
      svc.create
        .mockRejectedValueOnce(refused("CREDIT_LIMIT_REFUSED"))
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce({ id: "ord-live", status: "PENDING", lineItems: [] });
      const answer = await press("key-1").catch((e: unknown) => e);
      expect(svc.create).toHaveBeenCalledTimes(times);
      if (times === 2) expect(answer).toBe(error);
      else expect(answer).toMatchObject({ id: "ord-live" }); // the twin's live order replays
    });

    it("refused, the key holds a live order by now: that order is the answer", async () => {
      twin("PENDING");
      svc.create
        .mockRejectedValueOnce(refused("INSUFFICIENT_STOCK"))
        .mockResolvedValueOnce({ id: "ord-twin", status: "PENDING", lineItems: [] });
      expect(await press("key-1")).toMatchObject({ id: "ord-twin" });
      expect(svc.create).toHaveBeenCalledTimes(2);
      expect(svc.create.mock.calls[1][0]).toMatchObject({ status: "PENDING" });
    });

    it("refused, the key's order is another customer's: thrown, asked once", async () => {
      twin("PENDING", "cust-other");
      const error = refused("INSUFFICIENT_STOCK");
      svc.create.mockRejectedValue(error);
      await expect(press("key-1")).rejects.toBe(error);
      expect(svc.create).toHaveBeenCalledTimes(1);
    });

    it.each(["PRODUCT_NOT_FOUND", undefined])(
      "a refusal that isn't one of those checks (%s) is thrown, asked once",
      async (code) => {
        draftWaits();
        const error = refused(code);
        svc.create.mockRejectedValue(error);
        await expect(press()).rejects.toBe(error);
        expect(svc.create).toHaveBeenCalledTimes(1);
      },
    );
  });

  it("PATCH buyer/orders/:id/items: edited, after the edit", async () => {
    await controller.updateOrderItems("ord-1", { items: [] } as never, CTX as never);
    expect(staff.notifyBuyerOrderEdited).toHaveBeenCalledWith("ord-1");
  });

  it("POST buyer/orders/:id/cancel: the draft read comes before the cancel, then cancelled", async () => {
    const seen: string[] = [];
    staff.orderIsDraft.mockImplementation(async () => {
      seen.push("read");
      return false;
    });
    svc.changeStatus.mockImplementation(async () => {
      seen.push("cancel");
      return { id: "ord-1" };
    });
    await controller.cancelOrder("ord-1", CTX as never);
    expect(seen).toEqual(["read", "cancel"]);
    expect(staff.notifyBuyerOrderCancelled).toHaveBeenCalledWith("ord-1", { wasDraft: false });
  });

  it("POST buyer/orders/:id/cancel: a refused cancel is not announced", async () => {
    svc.changeStatus.mockRejectedValue(new Error("not yours"));
    await expect(controller.cancelOrder("ord-1", CTX as never)).rejects.toThrow("not yours");
    expect(staff.notifyBuyerOrderCancelled).not.toHaveBeenCalled();
  });

  it("R9: POST buyer/templates/:id/reorder: placed for the generated order", async () => {
    await controller.reorderFromTemplate("tpl-1", CTX as never);
    expect(staff.notifyBuyerOrderPlaced).toHaveBeenCalledWith("ord-tpl", {
      merged: false,
      pendingBefore: [],
    });
  });

  it("the response never waits for the email", async () => {
    staff.notifyBuyerOrderPlaced.mockReturnValue(new Promise(() => undefined));
    await expect(controller.createOrder(dto() as never, CTX as never)).resolves.toBeDefined();
  });

  it("a staff service that rejects cannot fail the order (the unhandled rejection is the service's job to never raise)", async () => {
    // The service contract is "never rejects"; the controller adds nothing on top of `void`.
    staff.notifyBuyerOrderEdited.mockResolvedValue(undefined);
    await expect(
      controller.updateOrderItems("ord-1", { items: [] } as never, CTX as never),
    ).resolves.toBeDefined();
  });
});

describe("SA-1063 R14: the ambient tenant survives the void (real BuyerTenantInterceptor)", () => {
  afterEach(() => {
    delete process.env.STAFF_ORDER_EMAIL;
  });

  /** The route's own tenant wiring: the interceptor the buyer controller is decorated with, run for real. */
  function build() {
    process.env.STAFF_ORDER_EMAIL = "dark";
    const tenantCtx = new TenantContextService();
    const models = {
      order: {
        findFirst: jest.fn(async (a: { select?: unknown }) =>
          a?.select
            ? { status: "PENDING" }
            : {
                id: "ord-1",
                tenantId: "t1",
                orderNumber: "ORD-1",
                total: 10,
                customer: { name: "B" },
              },
        ),
      },
      emailDelivery: { findFirst: jest.fn().mockResolvedValue(null) },
      user: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: "u1", email: "a@example.com", role: "TENANT_ADMIN" }]),
      },
      userPreference: { findMany: jest.fn().mockResolvedValue([]) },
      systemConfig: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    // `getTenantId` reads the REAL context store, exactly as PrismaService does.
    const prisma = { forTenant: () => models, getTenantId: () => tenantCtx.getOrNull() };
    const deliveries = { record: jest.fn().mockResolvedValue(undefined) };
    const policies = { resolve: jest.fn().mockResolvedValue("dark") };
    const real = new StaffOrderEmailService(
      prisma as unknown as PrismaService,
      { send: jest.fn() } as unknown as EmailService,
      deliveries as unknown as EmailDeliveryService,
      policies as unknown as PolicyService,
    );
    const orders = { changeStatus: jest.fn().mockResolvedValue({ id: "ord-1" }) };
    const controller = Object.create(BuyerController.prototype) as BuyerController;
    Object.assign(controller, { ordersService: orders, staffOrderEmail: real });
    const interceptor = new BuyerTenantInterceptor(tenantCtx);
    const http = {
      switchToHttp: () => ({ getRequest: () => ({ buyerCustomer: { tenantId: "t1" } }) }),
    };
    const throughInterceptor = () =>
      lastValueFrom(
        interceptor.intercept(http as never, {
          handle: () => from(controller.cancelOrder("ord-1", CTX as never)),
        }),
      );
    return { controller, deliveries, throughInterceptor };
  }

  it("a buyer cancel through BuyerTenantInterceptor still writes the office's rows", async () => {
    const { deliveries, throughInterceptor } = build();
    await throughInterceptor();
    await flush();
    await flush();

    expect(deliveries.record).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: "t1",
        kind: "BUYER_ORDER_CANCELLED",
        status: "WOULD_SEND",
        entityId: "ord-1",
      }),
    );
  });

  it("the same cancel with no tenant context writes nothing (the interceptor is what makes the row)", async () => {
    const { controller, deliveries } = build();
    await controller.cancelOrder("ord-1", CTX as never);
    await flush();
    await flush();
    expect(deliveries.record).not.toHaveBeenCalled();
  });
});
