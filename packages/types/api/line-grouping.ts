/**
 * W-1485 / SA-1308: how an invoice's lines are grouped when it is shown. `Invoice.lineGrouping` is FROZEN when the invoice is
 * created (null = none: the stored order, as today); the business switch is read once, at create, and never again. One more
 * mode is one more value here and one more branch in the grouper. The API keeps an equal copy
 * (`apps/api/src/invoices/invoice-line-grouping.ts`, which never value-imports this package at runtime), pinned by
 * `invoice-line-grouping.spec.ts`.
 */
export const LINE_GROUPING_VALUES = ["category"] as const;
export type LineGrouping = (typeof LINE_GROUPING_VALUES)[number];
