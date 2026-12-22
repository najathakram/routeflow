import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { VoidSaleDto } from "./void-sale.dto";

// W-2588: the page's token is optional for a plain void sale and REQUIRED with the take-back.
describe("VoidSaleDto (W-2588 takeBack)", () => {
  const errors = (body: Record<string, unknown>) =>
    validateSync(plainToInstance(VoidSaleDto, body)).map((e) => e.property);
  const TOKEN = "2026-12-22T10:00:00.000Z";

  it("without takeBack the token stays optional (today's body is valid)", () => {
    expect(errors({})).toEqual([]);
  });

  it("with takeBack a missing or malformed token is refused", () => {
    expect(errors({ takeBack: true })).toEqual(["expectedUpdatedAt"]);
    expect(errors({ takeBack: true, expectedUpdatedAt: "yesterday" })).toEqual([
      "expectedUpdatedAt",
    ]);
    expect(errors({ takeBack: true, expectedUpdatedAt: TOKEN })).toEqual([]);
  });

  it("takeBack must be a boolean", () => {
    expect(errors({ takeBack: "yes", expectedUpdatedAt: TOKEN })).toEqual(["takeBack"]);
  });
});
