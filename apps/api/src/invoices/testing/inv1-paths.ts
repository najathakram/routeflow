/**
 * B1659 R-1649 P3 (panel decision 2026-12-04, G-a + G-b): the ONE list of INV-1 rows, in a plain module so both lanes
 * read it. The DB lane (`order-invoice-invariant.db.spec.ts`) drives or proves every row; the non-DB lane
 * (`orders/unit-line-writers.ast.spec.ts`) requires every writer of `OrderItem.invoicedQty` / `InvoiceItem.orderItemId`
 * (and every order-line or invoice-line delete) to name one of these rows. A row added here without a driver, or a
 * writer without a row, fails a build.
 */

/** Every write path that touches an order's lines (decision A-19). A new path is added here or the specs fail. */
export const PATHS = [
  "staff edit",
  "driver edit",
  "buyer edit",
  "buyer merge",
  "staff create-merge",
  "replay",
  "door request",
  "pickup-complete",
  "counter completion",
  // G-b (R-1649 P3): the writer rows of the link-guard map (pack-writers.md W-ids).
  "W8 sole draft replace-all",
  "W9 regulated sibling drafts",
  "W10 resync after edit",
  "W11 update from order",
  "W13 hand-added product line",
  "W14 void",
  "W15 delete",
  "W17 unvoid",
  "W22 strike-off",
  "W25 merge leaves a draft partial",
  // W-2667: a staff edit of a credited sale with the invoice-first switch on
  "switch-on credited edit",
] as const;

export type Path = (typeof PATHS)[number];
