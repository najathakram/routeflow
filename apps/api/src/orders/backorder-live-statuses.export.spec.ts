import { LIVE_BACKORDER_ORDER_STATUSES as UI_SET } from "../../../../packages/types/order-line-backorder";
import { LIVE_BACKORDER_ORDER_STATUSES as API_SET } from "./backorder-marker";

/**
 * W-2476: the Backorder report lists the same "live" orders the order-page tag does. The types package is the one source
 * (exported for the web); the API reads its pinned copy in backorder-marker.ts (it cannot import the UI package at
 * runtime), and the report reuses that one. This pins the exported set to it.
 */
describe("the live backorder order statuses", () => {
  it("are exported from packages/types and equal the API's pinned copy", () => {
    expect([...UI_SET].sort()).toEqual([...API_SET].sort());
    expect([...UI_SET].sort()).toEqual([
      "CONFIRMED",
      "OUT_FOR_DELIVERY",
      "PARTIALLY_DELIVERED",
      "PENDING",
    ]);
  });
});
