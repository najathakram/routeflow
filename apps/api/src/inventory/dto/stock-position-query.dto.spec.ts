import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { StockPositionQueryDto } from "./stock-position-query.dto";

const A = "d0a2e7a4-0000-4000-8000-000000000001";
const B = "d0a2e7a4-0000-4000-8000-000000000002";
const toDto = (q: Record<string, unknown>) => plainToInstance(StockPositionQueryDto, q);

describe("StockPositionQueryDto (W-1478 T6)", () => {
  it("turns a comma string into an array", () => {
    const dto = toDto({ productIds: `${A},${B}` });
    expect(dto.productIds).toEqual([A, B]);
    expect(validateSync(dto)).toEqual([]);
  });

  it("accepts repeated params", () => {
    const dto = toDto({ productIds: [A, B], excludePoId: A });
    expect(dto.productIds).toEqual([A, B]);
    expect(validateSync(dto)).toEqual([]);
  });

  it("rejects a non-UUID id", () => {
    const errs = validateSync(toDto({ productIds: `${A},not-a-uuid` }));
    expect(errs.map((e) => e.property)).toEqual(["productIds"]);
  });

  it("rejects a non-UUID excludePoId", () => {
    expect(validateSync(toDto({ productIds: A, excludePoId: "x" })).map((e) => e.property)).toEqual(
      ["excludePoId"],
    );
  });

  it("an empty or missing list is valid", () => {
    expect(toDto({}).productIds).toEqual([]);
    expect(validateSync(toDto({ productIds: "" }))).toEqual([]);
  });
});
