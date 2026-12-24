import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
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
    expect(qtyRefused({ qty: 0.001 })).toBe(false);
  });

  it("past the sale edit, a 0 is refused even on a draft with no order", () => {
    const draft = { status: "DRAFT", orderId: null };
    expect(() => assertNoUnitLineOnIssuedEdit([{ unitLabel: "Case", qty: 0 }], draft)).toThrow(
      "qty must not be less than 0.001",
    );
    expect(() => assertNoUnitLineOnIssuedEdit([{ qty: 1 }], draft)).not.toThrow();
  });
});
