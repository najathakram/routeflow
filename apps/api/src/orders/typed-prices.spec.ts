/** W-3965: `priceTyped` says somebody typed this price. No save ever sees it; the amounts are in `old-box-price-doors.db.spec.ts`. */
import { BuyerController } from "../buyer/buyer.controller";
import { GLOBAL_VALIDATION_PIPE_OPTIONS } from "../common/global-validation-pipe";
import { UpdateInvoiceDto } from "../invoices/dto/update-invoice.dto";
import { InvoicesController } from "../invoices/invoices.controller";
import { ValidationPipe } from "@nestjs/common";
import { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { notesOnly } from "./note-alone";
import { stampTypedPrices, takeOrderTypedPrices } from "./typed-prices";

const ID = "3f0e5b1c-6a53-4a3c-9a1e-0a8f6d2f4b11";
const pipe = new ValidationPipe(GLOBAL_VALIDATION_PIPE_OPTIONS);
const through = (metatype: any, body: object) => pipe.transform(body, { type: "body", metatype });
const flagged = () => ({ items: [{ id: ID, action: "UPDATE", priceTyped: true }] }) as any;

describe("priceTyped", () => {
  it.each([
    ["an order", UpdateOrderItemsDto, { id: ID, action: "UPDATE" }],
    ["an invoice", UpdateInvoiceDto, { id: ID, description: "Acme Soda", qty: 1, unitPrice: 6 }],
  ])("%s's line takes it, and only as true or false", async (_, dto, line) => {
    const at = (priceTyped?: unknown) => through(dto, { items: [{ ...line, priceTyped }] });
    expect((await at(true)).items[0].priceTyped).toBe(true);
    await expect(at("perhaps")).rejects.toThrow();
  });

  it("leaves an order's line that says something else, and takes out one that doesn't", () => {
    const note = { id: "b", action: "UPDATE", notes: "Back door", priceTyped: true };
    const plain = { id: "c", action: "UPDATE" };
    const dto: any = { items: [...flagged().items, note, plain] };
    const admin: any = { role: "TENANT_ADMIN" };
    expect(takeOrderTypedPrices(dto, admin)).toEqual({ ids: [ID, "b"], alone: false });
    expect(dto.items).toEqual([{ id: "b", action: "UPDATE", notes: "Back door" }, plain]);
  });

  it("W-3627: an order discount beside a typed price or a note is never dropped", () => {
    const admin: any = { role: "TENANT_ADMIN" };
    expect(takeOrderTypedPrices({ ...flagged(), discountAmount: 0 }, admin).alone).toBe(false);
    expect(notesOnly({ items: [], orderNotes: "Back door", discountAmount: 0 })).toBeNull();
  });

  it.each(["CUSTOMER", "DRIVER"])("a %s's save goes the whole way, without it", (role) => {
    const dto = flagged();
    expect(takeOrderTypedPrices(dto, { role } as any)).toEqual({ ids: [ID], alone: false });
    expect(dto.items).toEqual([{ id: ID, action: "UPDATE" }]);
  });

  it.each(["CUSTOMER", "DRIVER"])("a %s's word is not written down", async (role) => {
    const forTenant = jest.fn();
    await stampTypedPrices({ forTenant } as any, { role } as any, { orderId: ID });
    expect(forTenant).not.toHaveBeenCalled();
  });

  it("a time that can't be written never fails the save", async () => {
    const forTenant = () => {
      throw new Error("down");
    };
    const admin: any = { role: "TENANT_ADMIN" };
    await expect(stampTypedPrices({ forTenant } as any, admin, {})).resolves.toBeUndefined();
  });

  it.each(["updateOrderItems", "updateOrderItemsTotal"] as const)(
    "the customer's own route drops it: %s",
    async (route) => {
      const seen: unknown[] = [];
      const stop = new Error("seen");
      const buyer: any = Object.assign(Object.create(BuyerController.prototype), {
        prisma: { forTenant: () => ({ orderItem: { findMany: async () => [] } }) },
        ordersService: {
          updateOrderItems: async (_id: string, dto: any) => {
            seen.push(...dto.items.map(Object.keys));
            throw stop;
          },
        },
      });
      const dto = { namesLines: true, items: [{ orderItemId: ID, priceTyped: true }] };
      await expect(buyer[route](ID, dto, { tenantId: "t", customerId: "c" })).rejects.toBe(stop);
      expect(seen).toEqual([["orderItemId"]]);
    },
  );

  it("the invoice page's preview drops it", () => {
    const previewEdit = jest.fn();
    const door: any = Object.create(InvoicesController.prototype);
    door.invoicesService = { previewEdit };
    door.editPreview(ID, flagged(), {});
    expect(previewEdit.mock.calls[0][1]).toEqual({ items: [{ id: ID, action: "UPDATE" }] });
  });
});
