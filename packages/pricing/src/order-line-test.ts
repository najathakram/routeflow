/**
 * B1659 (decision F1): THE one test for "this invoice line bills an order line". The needs-review flag
 * (invoicesNeedReview), the order-invoice reach rule, the relink, Update from order and the detector all use
 * it, and scripts run as plain node can import it from here (the isNsfLine / roundMoney precedent).
 *
 * True for a product line, or a product-less line whose description equals a live custom (unlisted) order
 * line's name. An NSF line and a hand-added fee / surcharge line are never order lines. `lines` are the
 * order's live (non-CANCELLED) lines.
 *
 * KNOWN GAPS (B1090 follow-up): an unlisted (productId null) invoice line is recognised only by its
 * description matching a live custom line's name, so the test is bypassed when (1) the custom line is
 * RENAMED in the same replace-all edit, or (2) staff edited that draft line's description before the
 * replace-all. Both leave the remainder to bill unguarded; pinned as-is in the API's
 * invoice-partition-known-gaps.spec.ts so a later fix flips them deliberately.
 */

import { isNsfLine, type NsfLineFactsInput } from "./nsf-line";

/** What the test reads from an invoice line. */
export interface OrderLineCandidate extends NsfLineFactsInput {
  productId?: string | null;
}

export function orderLineTest(
  lines: ReadonlyArray<{ name?: string | null }>,
): (line: OrderLineCandidate) => boolean {
  const customNames = new Set(lines.filter((li) => li.name).map((li) => li.name));
  return (line) =>
    !isNsfLine(line) && (!!line.productId || customNames.has(line.description ?? undefined));
}
