import { BadRequestException } from "@nestjs/common";
import { parseInventoryExpectations } from "./inventory-import";

/** B1562 PR-1: the commit's `expect` form field (the preview's rows, carried back for the drift rule). */
describe("parseInventoryExpectations", () => {
  const row = { row: 2, productId: "p-1", kind: "STANDARD", factor: 1, fromPieces: 50 };

  it("absent or blank: no expectations (a plain commit)", () => {
    expect(parseInventoryExpectations(undefined)).toBeUndefined();
    expect(parseInventoryExpectations("  ")).toBeUndefined();
  });

  it("a JSON list of preview rows: read field by field, extra keys dropped", () => {
    expect(parseInventoryExpectations(JSON.stringify([{ ...row, status: "set" }]))).toEqual([row]);
  });

  it("malformed JSON or a malformed row: a 400, never a silent plain commit", () => {
    expect(() => parseInventoryExpectations("[{")).toThrow(BadRequestException);
    expect(() => parseInventoryExpectations(JSON.stringify({ ...row }))).toThrow(
      BadRequestException,
    );
    expect(() => parseInventoryExpectations(JSON.stringify([{ ...row, factor: 1.5 }]))).toThrow(
      BadRequestException,
    );
    expect(() =>
      parseInventoryExpectations(JSON.stringify([{ ...row, productId: undefined }])),
    ).toThrow(BadRequestException);
  });
});
