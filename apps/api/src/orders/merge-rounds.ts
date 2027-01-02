import { API_ERROR_CODES } from "../common/api-error-codes";
import { refusalCode } from "./merge-candidates";

const PRICES = ["typed", "stay", "asBefore"] as const;
/** How staff's Merge (and the shop cart, W-4052) prices the open lines this round, and whether its save checks the order is still as it was read. */
export type MergeRound = { prices: (typeof PRICES)[number]; check: boolean };

/**
 * W-3487: staff's Merge, each round built whole from its own read. A change saved meanwhile starts a fresh round (after
 * three, one unchecked, as before). Credit given on the invoice refuses a lower price: then the open order's prices stay,
 * then the order is priced as before. Not for `by: "unit"`: that one can come after the save, and a round would add twice.
 */
export const mergeRounds =
  <T>(round: (r: MergeRound) => Promise<T>) =>
  async (): Promise<T> => {
    for (let step = 0, stale = 0; ;) {
      try {
        return await round({ prices: PRICES[step], check: stale < 3 });
      } catch (e) {
        const code = refusalCode(e);
        const byUnit = (e as { response?: { by?: string } }).response?.by === "unit";
        if (code === API_ERROR_CODES.ORDER_REVISION_STALE && stale < 3) stale++;
        else if (code === API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT && step < 2 && !byUnit) step++;
        else throw e;
      }
    }
  };
