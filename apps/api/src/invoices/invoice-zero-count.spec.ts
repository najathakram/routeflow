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

  it("past the sale edit, a named unit's 0 is refused even on a draft with no order", () => {
    const draft = { status: "DRAFT", orderId: null };
    expect(() => assertNoUnitLineOnIssuedEdit([{ unitLabel: "Case", qty: 0 }], draft)).toThrow(
      "qty must not be less than 0.001",
    );
    let refusal: unknown;
    try {
      assertNoUnitLineOnIssuedEdit([{ unitLabel: "Case", qty: 0 }], draft);
    } catch (e) {
      refusal = (e as BadRequestException).getResponse();
    }
    expect(refusal).toEqual({
      code: API_ERROR_CODES.INVOICE_SALE_LINE_REFUSED,
      message: "qty must not be less than 0.001",
    });
    expect(() => assertNoUnitLineOnIssuedEdit([{ qty: 1 }], draft)).not.toThrow();
    // the body check refuses a request's plain 0; a save made inside the server takes one, as before
    expect(() => assertNoUnitLineOnIssuedEdit([{ qty: 0 }], draft)).not.toThrow();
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
