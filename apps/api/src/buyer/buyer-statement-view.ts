import type { BuyerCreditItem } from "@routeflow/types";

/**
 * SA-1214 (D7'): the buyer's view of the operator statement. The portal tile reads `availableCredit`, so on the
 * buyer route it is the TOTAL (notes + advances); `advanceBalance` stays the advance PART of that total and no buyer
 * screen reads it. The staff route keeps `availableCredit` = notes and `advanceBalance` = advances untouched.
 * The credit list comes from the same read as the total, so its rows always sum to the tile (until truncated).
 */
export function toBuyerStatement<
  T extends {
    availableCredit: number;
    creditTotal: number;
    creditItems: BuyerCreditItem[];
    creditItemsTruncated: boolean;
  },
>(op: T) {
  // W-1473 C5: the advance origin split and the frozen figure are staff-only; the buyer shape never grows.
  const {
    creditTotal,
    creditItems,
    creditItemsTruncated,
    advancesFromOverpayment: _fromOverpayment,
    advancesPrepaid: _prepaid,
    frozenByBouncedCheck: _frozen,
    noteReturnCredit: _noteReturn,
    noteOtherAdjustments: _noteOther,
    ...rest
  } = op as T & {
    advancesFromOverpayment?: number;
    advancesPrepaid?: number;
    frozenByBouncedCheck?: number;
    noteReturnCredit?: number;
    noteOtherAdjustments?: number;
  };
  return { ...rest, availableCredit: creditTotal, creditItems, creditItemsTruncated };
}
