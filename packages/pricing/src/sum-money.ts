import { fromCents, toCents } from "./cents";
import { roundMoney } from "./pricing";

/**
 * Signed sibling of receivables' sumMoney: unlike it, this accepts negative (credit) amounts and
 * null/string inputs. Sums dollar amounts in whole cents and returns a rounded dollar
 * figure. `toCents` refuses negatives, so each amount is converted by sign x toCents(|v|) and the sum is signed (a credit amount subtracts). A null, undefined or non-finite
 * amount counts as 0. Callers never add money with a bare `reduce` + `+`.
 */
export function sumSignedMoney(values: readonly (number | string | null | undefined)[]): number {
  let cents = 0;
  for (const raw of values) {
    const n = Number(raw ?? 0);
    if (!Number.isFinite(n)) continue;
    cents += n < 0 ? -toCents(-n) : toCents(n);
  }
  return fromCents(cents);
}

/**
 * What the bills of a whole order charge in tax beyond the order's own, when rounding explains it, else 0: half a cent a
 * figure, more where the order's rate was read back from the tax on a smaller `prev`, and the rate's six decimals.
 */
export function billedTaxRounding(tax: number, bills: number[], base: number, prev = base): number {
  const diff = roundMoney(sumSignedMoney(bills) - tax);
  const most = 0.005 * bills.length * (1 + base / (prev || base)) + 0.005 + 0.0000005 * base;
  return bills.length > 0 && Math.abs(diff) <= most ? diff : 0;
}
