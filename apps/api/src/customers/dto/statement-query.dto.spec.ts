import "reflect-metadata";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { StatementQueryDto } from "./statement-query.dto";

/**
 * W-1475 S0 (R1): the statement query's shape check. A malformed day or an unknown kind is a 400 from validation before
 * `resolveStatementWindow` runs; the cross-field rules (after today, inverted, too long, mismatch) are the window's.
 */
describe("StatementQueryDto", () => {
  const errorsOn = async (payload: Record<string, unknown>) =>
    (await validate(plainToInstance(StatementQueryDto, payload))).map((e) => e.property);

  it("no options, an as-of day, and a period are all valid shapes", async () => {
    expect(await errorsOn({})).toEqual([]);
    expect(await errorsOn({ kind: "OPEN", asOf: "2026-10-31" })).toEqual([]);
    expect(await errorsOn({ kind: "ACTIVITY", from: "2026-10-01", to: "2026-10-31" })).toEqual([]);
  });

  it("an unknown kind and a day that is not YYYY-MM-DD are refused field by field", async () => {
    expect(await errorsOn({ kind: "MONTH" })).toEqual(["kind"]);
    expect(await errorsOn({ asOf: "2026-2-3" })).toEqual(["asOf"]);
    expect(await errorsOn({ from: "Oct 1", to: "2026-10-31T00:00:00Z" })).toEqual(["from", "to"]);
  });
});
