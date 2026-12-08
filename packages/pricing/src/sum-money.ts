import { fromCents, toCents } from "./cents";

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
