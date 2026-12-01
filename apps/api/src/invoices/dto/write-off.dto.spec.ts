import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { WriteOffDto } from "./create-invoice.dto";

/** W-1504 PR-1: the write-off reason is stored in the audit row, so it has the same 500-character cap as the others. */
describe("WriteOffDto.reason", () => {
  const errors = (reason: string) => validate(plainToInstance(WriteOffDto, { reason }));

  it("accepts a reason of 500 characters", async () => {
    expect(await errors("x".repeat(500))).toHaveLength(0);
  });

  it("refuses a reason longer than 500 characters", async () => {
    const out = await errors("x".repeat(501));
    expect(out.map((e) => Object.keys(e.constraints ?? {})).flat()).toContain("maxLength");
  });
});
