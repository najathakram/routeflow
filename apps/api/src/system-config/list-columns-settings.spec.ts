import { ForbiddenException, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import {
  BUSINESS_LIST_IDS,
  LIST_COLUMNS_MAX_HIDDEN,
  LIST_COLUMN_ID_MAX_LENGTH,
} from "../../../../packages/types/api/list-columns";
import {
  LIST_COLUMNS_LISTS,
  LIST_COLUMNS_MAX,
  LIST_COLUMN_ID,
  listColumnsKey,
  readListColumns,
  UpdateListColumnsDto,
} from "./list-columns-settings";
import { SettingsController } from "./settings.controller";

const errorsOf = async (body: unknown) =>
  validate(plainToInstance(UpdateListColumnsDto, body), { whitelist: true });

describe("list columns (W-2855)", () => {
  it("the API's copies equal the shared ids and caps", () => {
    expect([...LIST_COLUMNS_LISTS]).toEqual([...BUSINESS_LIST_IDS]);
    expect(LIST_COLUMNS_MAX).toBe(LIST_COLUMNS_MAX_HIDDEN);
    expect(LIST_COLUMN_ID.test("a".repeat(LIST_COLUMN_ID_MAX_LENGTH))).toBe(true);
    expect(LIST_COLUMN_ID.test("a".repeat(LIST_COLUMN_ID_MAX_LENGTH + 1))).toBe(false);
  });

  it.each([undefined, "", "nonsense", "{}", '"paid"', "null"])(
    "a stored value of %p reads as nothing hidden",
    (raw) => {
      const all = raw === undefined ? {} : { [listColumnsKey("vendorBills")]: raw };
      expect(readListColumns(all)).toEqual({
        vendorBills: [],
        orders: [],
        invoices: [],
        customers: [],
        products: [],
        suppliers: [],
        creditNotes: [],
        purchaseOrders: [],
        returns: [],
        payments: [],
      });
    },
  );

  it("keeps the good ids only, without repeats", () => {
    const raw = JSON.stringify(["paid", 3, "paid", "bad id", "status"]);
    expect(readListColumns({ [listColumnsKey("vendorBills")]: raw })).toEqual({
      vendorBills: ["paid", "status"],
      orders: [],
      invoices: [],
      customers: [],
      products: [],
      suppliers: [],
      creditNotes: [],
      purchaseOrders: [],
      returns: [],
      payments: [],
    });
  });

  it("accepts a known list with plain ids, or none", async () => {
    expect(await errorsOf({ list: "vendorBills", hidden: [] })).toEqual([]);
    expect(await errorsOf({ list: "vendorBills", hidden: ["paid", "dueDate"] })).toEqual([]);
  });

  it.each(["suppliers", "creditNotes", "purchaseOrders", "returns", "payments"])(
    "accepts and reads back %s",
    async (list) => {
      expect(await errorsOf({ list, hidden: ["status"] })).toEqual([]);
      const all = { [`settings.listColumns.${list}`]: '["status"]' };
      expect(readListColumns(all)).toMatchObject({ [list]: ["status"], vendorBills: [] });
    },
  );

  it.each([
    { list: "nope", hidden: [] },
    { list: "vendorBills" },
    { list: "vendorBills", hidden: "paid" },
    { list: "vendorBills", hidden: ["paid", "paid"] },
    { list: "vendorBills", hidden: ["a b"] },
    { list: "vendorBills", hidden: [1] },
    { list: "vendorBills", hidden: Array.from({ length: 41 }, (_, i) => `c${i}`) },
  ])("refuses %j", async (body) => {
    expect((await errorsOf(body)).length).toBeGreaterThan(0);
  });

  it.each([UserRole.OPERATOR, UserRole.DRIVER, UserRole.CUSTOMER])(
    "the save route refuses a %s (403, before the handler)",
    (role) => {
      const guard = new RolesGuard(new Reflector());
      const ctx = {
        getHandler: () => SettingsController.prototype.updateListColumns,
        getClass: () => SettingsController,
        switchToHttp: () => ({ getRequest: () => ({ user: { role } }) }),
      } as unknown as ExecutionContext;
      let allowed: boolean;
      try {
        allowed = guard.canActivate(ctx) as boolean;
      } catch (e) {
        expect(e).toBeInstanceOf(ForbiddenException);
        allowed = false;
      }
      expect(allowed).toBe(false);
    },
  );

  it("stores the whole set under the list's own key, as a customer write", async () => {
    const svc = { set: jest.fn() };
    const controller = new SettingsController(svc as any, {} as any, {} as any, {} as any);
    await expect(
      controller.updateListColumns({ list: "vendorBills", hidden: ["paid"] }),
    ).resolves.toEqual({ list: "vendorBills", hidden: ["paid"] });
    expect(svc.set).toHaveBeenCalledWith(listColumnsKey("vendorBills"), '["paid"]', "customer");
  });
});
