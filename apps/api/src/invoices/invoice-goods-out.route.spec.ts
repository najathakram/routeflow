import "reflect-metadata";
import { ForbiddenException, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { OrdersController } from "../orders/orders.controller";
import { InvoicesController } from "./invoices.controller";

/** W-3158: the counts behind the goods-already-out note, for whoever may edit the sale, never a stock figure. */
const contextFor = (controller: any, handler: any, role: UserRole) =>
  ({
    getHandler: () => handler,
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => ({ user: { sub: "u1", role, tenantId: "t1" } }) }),
  }) as unknown as ExecutionContext;

describe.each([
  [
    "GET /invoices/:id/goods-out",
    InvoicesController,
    InvoicesController.prototype.goodsOut,
    "FINANCE",
  ],
  ["GET /orders/:id/goods-out", OrdersController, OrdersController.prototype.getGoodsOut, "ORDERS"],
] as const)("%s", (_name, controller, handler, group) => {
  it(`is a GET an operator with ${group} alone passes, and no customer or driver`, async () => {
    expect(Reflect.getMetadata("path", handler)).toBe(":id/goods-out");
    expect(Reflect.getMetadata("method", handler)).toBe(0); // RequestMethod.GET
    expect(Reflect.getMetadata(PERMISSION_KEY, handler)).toBeUndefined(); // the class's own right, as its save
    const hasAny = jest.fn(async (_user: unknown, groups: string[]) => groups.includes(group));
    const guard = new RolesGuard(new Reflector(), { mode: () => "live", hasAny } as never);
    const may = async (role: UserRole) => guard.canActivate(contextFor(controller, handler, role));
    await expect(may(UserRole.OPERATOR)).resolves.toBe(true);
    await expect(may(UserRole.CUSTOMER)).resolves.toBe(false);
    await expect(may(UserRole.DRIVER)).resolves.toBe(false);
    hasAny.mockResolvedValue(false);
    await expect(may(UserRole.OPERATOR)).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe("what a Finance user gets", () => {
  const line = (over: object) => ({
    ...{ id: "l1", productId: "p1", status: "DELIVERED", qty: 144, deliveredQty: 144 },
    product: { unitsPerBox: 12, currentStock: 856 },
    ...{ boxes: 0, pieces: 144 },
    ...over,
  });
  const client = (invoice: object | null, lineItems: object[] = []) => ({
    invoice: { findFirst: jest.fn().mockResolvedValue(invoice) },
    order: { findFirst: jest.fn().mockResolvedValue({ lineItems }) },
    stockMovement: { findMany: jest.fn().mockResolvedValue([{ productId: "p1", quantity: -144 }]) },
    return: { findMany: jest.fn().mockResolvedValue([]) },
    returnItem: { findMany: jest.fn().mockResolvedValue([{ productId: "p1", qty: 44 }]) },
    deliveryMutation: { findMany: jest.fn().mockResolvedValue([]) },
  });
  const read = (db: object) => {
    const controller = Object.create(InvoicesController.prototype);
    controller.prisma = { forTenant: () => db };
    return controller.goodsOut("i1");
  };

  it("only the order's own counts: no stock figure, and none is read", async () => {
    const db = client({ orderId: "o1", status: "DRAFT" }, [
      line({ qty: 0, status: "CANCELLED" }),
      line({ id: "l2", qty: 48, pieces: 48, deliveredQty: 0 }),
    ]);
    await expect(read(db)).resolves.toEqual([
      {
        ...{ productId: "p1", asked: 48, booked: 144, out: 100 },
        ...{ kept: 192, back: 0, packed: true },
      },
    ]);
    expect(JSON.stringify(db.order.findFirst.mock.calls)).not.toMatch(/currentStock/);
  });

  it("an invoice with no order, or none of this business: nothing", async () => {
    await expect(read(client({ orderId: null, status: "DRAFT" }))).resolves.toEqual([]);
    const none = client(null);
    await expect(read(none)).resolves.toEqual([]);
    expect(none.order.findFirst).not.toHaveBeenCalled();
  });
});
