import { SHIPPED_LINE_ANSWER_VALUES } from "@routeflow/types";
import { SHIPPED_LINE_ANSWERS } from "./update-invoice.dto";

describe("shipped line answers: API literal equals the shared enum", () => {
  it("has the same values in the same order", () => {
    expect([...SHIPPED_LINE_ANSWERS]).toEqual([...SHIPPED_LINE_ANSWER_VALUES]);
  });
});
