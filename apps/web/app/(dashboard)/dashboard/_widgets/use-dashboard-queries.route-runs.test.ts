import { ROUTE_RUNS_PARAMS } from "./use-dashboard-queries";

describe("W-2086: the dashboard route-runs read", () => {
  it("asks for active runs (scheduled and in progress), as the dispatch board does", () => {
    expect(ROUTE_RUNS_PARAMS).toEqual({ activeOnly: true });
  });
});
