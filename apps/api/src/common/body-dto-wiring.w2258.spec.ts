import "reflect-metadata";
import { BadRequestException } from "@nestjs/common";
import { buildGlobalValidationPipe } from "./global-validation-pipe";
import { CustomersController } from "../customers/customers.controller";
import { InventoryController } from "../inventory/inventory.controller";
import { ReturnsController } from "../returns/returns.controller";

/**
 * W-2258 (#1637 / B360): the four routes that bound `@Body() dto: any` bypassed the global pipe (no metatype, so no
 * whitelist). This reads the metatype Nest would hand the pipe for each route's body and runs the real pipe on it.
 */
const bodyType = (cls: { prototype: object }, method: string, index: number): unknown =>
  (Reflect.getMetadata("design:paramtypes", cls.prototype, method) as unknown[])[index];

const run = (cls: { prototype: object }, method: string, index: number, body: unknown) =>
  buildGlobalValidationPipe().transform(body, {
    type: "body",
    metatype: bodyType(cls, method, index) as new () => unknown,
  });

describe("former `@Body() dto: any` routes", () => {
  it("POST customers/:id/contacts refuses an unknown property and keeps a good body", async () => {
    await expect(
      run(CustomersController, "addContact", 1, { firstName: "Ann", role: "TENANT_ADMIN" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      run(CustomersController, "addContact", 1, { firstName: "Ann", isPrimary: true }),
    ).resolves.toMatchObject({ firstName: "Ann", isPrimary: true });
    await expect(run(CustomersController, "addContact", 1, {})).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it("PATCH customers/:id/contacts/:cid refuses an unknown property", async () => {
    await expect(
      run(CustomersController, "updateContact", 2, { tenantId: "x" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      run(CustomersController, "updateContact", 2, { lastName: "Lee" }),
    ).resolves.toMatchObject({ lastName: "Lee" });
    // a long value an import stored is re-sent by the web edit: it must not 400
    const longStored = "5".repeat(200);
    await expect(
      run(CustomersController, "updateContact", 2, { phone: longStored, salutation: longStored }),
    ).resolves.toMatchObject({ phone: longStored });
  });

  it("PATCH inventory reorder-settings takes whole non-negative counts only", async () => {
    await expect(
      run(InventoryController, "setReorderPoint", 1, { reorderPoint: 5, reorderQty: 20, x: 1 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      run(InventoryController, "setReorderPoint", 1, { reorderPoint: "5", reorderQty: 20 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      run(InventoryController, "setReorderPoint", 1, { reorderPoint: -1, reorderQty: 20 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      run(InventoryController, "setReorderPoint", 1, { reorderPoint: 5, reorderQty: 20 }),
    ).resolves.toMatchObject({ reorderPoint: 5, reorderQty: 20 });
  });

  it("POST returns refuses unknown properties and oversized lists, and accepts every shape the clients send", async () => {
    const line = { productId: "p1", orderItemId: "oi1", boxes: 1, pieces: 2 };
    await expect(
      run(ReturnsController, "create", 0, {
        orderId: "o1",
        reason: "DAMAGED",
        items: [{ productId: "p1", qty: 1, capturedRole: "ADMIN" }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      run(ReturnsController, "create", 0, { orderId: "o1", reason: "DAMAGED", status: "RECEIVED" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      run(ReturnsController, "create", 0, {
        orderId: "o1",
        reason: "DAMAGED",
        items: [{ productId: "p1", qty: 1 }],
        photoUrls: Array.from({ length: 51 }, () => "https://x/y.jpg"),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      run(ReturnsController, "create", 0, {
        customerId: "c1",
        orderId: "o1",
        reason: "DAMAGED",
        notes: "n",
        photoUrls: ["https://x/y.jpg"],
        items: [
          line,
          { productId: "p2", qty: 3, unit: "PIECES", reason: "WRONG_ITEM", restock: false },
          { productId: "p3", qty: 1, notes: "n", condition: "DAMAGED_BOX" },
        ],
      }),
    ).resolves.toMatchObject({ orderId: "o1" });
  });
});
