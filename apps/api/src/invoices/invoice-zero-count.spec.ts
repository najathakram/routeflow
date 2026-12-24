import "reflect-metadata";
import type { BadRequestException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { UpdateOrderItemsDto } from "../orders/dto/update-order-items.dto";
import { toOrderEdit } from "./correction/invoice-line-to-order-edit";
import { UpdateInvoiceItemDto } from "./dto/update-invoice.dto";
import { assertNoUnitLineOnIssuedEdit } from "./invoice-edit-figures";

/** W-2871: a count of 0 is for a unit line of the sale edit only; every other save refuses it, as before. */
const qtyRefused = (line: object) =>
  validateSync(
    plainToInstance(UpdateInvoiceItemDto, { description: "Widget", unitPrice: 24, ...line }),
  ).some((e) => e.property === "qty");

describe("an invoice edit's count of 0 (W-2871)", () => {
  it("the body takes 0 on a unit line only", () => {
    expect(qtyRefused({ qty: 0, unitLabel: "Case" })).toBe(false);
    for (const qty of [0, -1, 0.0001, "1"]) expect(qtyRefused({ qty })).toBe(true);
    expect(qtyRefused({ qty: -1, unitLabel: "Case" })).toBe(true);
    // a blank unit is no unit (`requestsUnit` trims it): both bodies of R-4568
    expect(qtyRefused({ qty: 0, unitLabel: " " })).toBe(true);
    expect(qtyRefused({ id: "ii-1", qty: 0, unitLabel: " ", shippedAnswer: "KEPT" })).toBe(true);
    expect(qtyRefused({ qty: 0.001 })).toBe(false);
  });

  const refusalOf = (items: object[], inv: { status: string; orderId: string | null }) => {
    try {
      assertNoUnitLineOnIssuedEdit(items as never, inv);
    } catch (e) {
      return (e as BadRequestException).getResponse();
    }
    return null;
  };

  // W-2871: with no code the edit page reads the invoice again, so an order's invoice keeps that answer
  it.each([
    ["a delivered order's draft", { status: "DRAFT", orderId: "o1" }],
    ["a sent invoice", { status: "SENT", orderId: null }],
  ])("past the sale edit, a named unit's 0 on %s gets the uncoded unit refusal", (_what, inv) => {
    expect(refusalOf([{ unitLabel: "Case", qty: 0 }], inv)).toMatchObject({
      message: "Selling by a unit can't be set on an invoice edit yet.",
    });
    expect(refusalOf([{ unitLabel: "Case", qty: 0 }], inv)).not.toHaveProperty("code");
  });

  it("past the sale edit, a named unit's 0 on a draft with no order gets the coded refusal", () => {
    const draft = { status: "DRAFT", orderId: null };
    expect(refusalOf([{ unitLabel: "Case", qty: 0 }], draft)).toEqual({
      code: API_ERROR_CODES.INVOICE_SALE_LINE_REFUSED,
      message: "qty must not be less than 0.001",
    });
    expect(refusalOf([{ qty: 1 }], draft)).toBeNull();
    // the body check refuses a request's plain 0; a save made inside the server takes one, as before
    expect(refusalOf([{ qty: 0 }], draft)).toBeNull();
  });
});

describe("typing 0 to take a line off (W-2871)", () => {
  it("the order body refuses a count of 0, as before", () => {
    const body = plainToInstance(UpdateOrderItemsDto, { items: [{ id: "li-1", qty: 0 }] });
    expect(JSON.stringify(validateSync(body))).toContain("qty must not be less than 1");
  });

  it("the sale edit refuses a 0 on a unit line with no loose pieces", () => {
    const row = {
      id: "ii-1",
      orderItemId: "li-1",
      productId: "p-1",
      description: "Widget",
      unitLabel: "Case",
      unitsPerBox: 12,
      qty: 36,
      boxes: 3,
      pieces: 0,
      unitPrice: 24,
    };
    const sent = { id: "ii-1", description: "Widget", unitPrice: 24, unitLabel: "Case", qty: 0 };
    const line = { id: "li-1", qty: 36, deliveredQty: 0 };
    expect(() => toOrderEdit([row] as never, [line] as never, [sent] as never, new Map())).toThrow(
      "takes a whole number of Case units",
    );
  });
});
