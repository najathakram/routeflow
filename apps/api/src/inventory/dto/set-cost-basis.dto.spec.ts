import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { SetCostBasisDto } from "./set-cost-basis.dto";

/** W-3902: Put back names a history line and no figure; every other Set cost still needs a figure. */
it.each([
  [{ putBackOf: "line-1" }, []],
  [{ unitCost: 2 }, []],
  [{}, ["unitCost"]],
  [{ putBackOf: "" }, ["unitCost"]],
  [{ putBackOf: null }, ["unitCost"]],
  [{ unitCost: -1 }, ["unitCost"]],
  [{ unitCost: 1_000_000 }, ["unitCost"]],
  [{ putBackOf: { not: "" } }, ["putBackOf"]],
  [{ putBackOf: "line-1", shownCost: 20 }, []],
  [{ putBackOf: "line-1", shownCost: "x" }, ["shownCost"]],
  [{ putBackOf: "line-1", shownCost: null }, ["shownCost"]],
])("%j: refused for %j", async (body, fields) => {
  const errors = await validate(plainToInstance(SetCostBasisDto, body));
  expect(errors.map((e) => e.property)).toEqual(fields);
});
