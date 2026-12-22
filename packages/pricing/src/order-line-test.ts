/**
 * B1659 (decision F1): THE one test for "this invoice line bills an order line". The needs-review flag
 * (invoicesNeedReview), the order-invoice reach rule, the relink, Update from order and the detector all use
 * it, and scripts run as plain node can import it from here (the isNsfLine / roundMoney precedent).
 *
 * True for a product line, or a product-less line whose description is a live custom (unlisted) order
 * line's name (`lineNameKey`: capitals and outer spaces do not count). An NSF line and a hand-added fee /
 * surcharge line are never order lines. `lines` are the order's live (non-CANCELLED) lines.
 *
 * KNOWN GAPS (B1090 follow-up): an unlisted (productId null) invoice line is recognised only by its
 * description matching a live custom line's name, so the test is bypassed when (1) the custom line is
 * RENAMED in the same replace-all edit, or (2) staff edited that draft line's description before the
 * replace-all. Both leave the remainder to bill unguarded; pinned as-is in the API's
 * invoice-partition-known-gaps.spec.ts so a later fix flips them deliberately.
 */

import { isNsfLine, type NsfLineFactsInput } from "./nsf-line";
import { unitNameKey } from "./unit-levels";

/** W-2743: THE comparison of a loose invoice row's description with a custom order line's name. */
export const lineNameKey = (s: string | null | undefined): string => unitNameKey(s ?? "");

/** What the test reads from an invoice line. */
export interface OrderLineCandidate extends NsfLineFactsInput {
  productId?: string | null;
}

export function orderLineTest(
  lines: ReadonlyArray<{ name?: string | null }>,
): (line: OrderLineCandidate) => boolean {
  const customNames = new Set(lines.map((li) => lineNameKey(li.name)).filter(Boolean));
  return (line) =>
    !isNsfLine(line) && (!!line.productId || customNames.has(lineNameKey(line.description)));
}
