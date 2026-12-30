import { OrderStatus } from "@prisma/client";

/**
 * The lines RouteFlow writes into `Order.notes`: staff history, never shown to a customer
 * (W-3206, W-3737). Writers and reader live together so they cannot drift.
 */
const today = () => new Date().toLocaleDateString();

export const statusChangedLine = (status: OrderStatus, reason: string) =>
  // A "." after a "]" that ends a line of the reason: only the line's own "]" may end a line.
  `\n[${today()} – status changed to ${status}: ${reason.replace(/\](?=\r?\n)/g, "].")}]`;
export const revertedLine = () => `\n[${today()} – items edited, reverted to PENDING]`;
export const reopenedLine = () => `[Reopened ${today()}]`;
/** The first line of an order made by a standing order; `skipped` says which lines were left out. */
export const standingOrderLine = (template: string, skipped: string) =>
  `Auto-generated from standing order: ${template.replace(/\s+/g, " ")}${skipped}`;
export const changeRequestLine = (order: string) =>
  `From change request on order #${order} (not on truck)`;

/** A date in any locale: three groups of digits, at most three other characters around each. */
const SEP = String.raw`[^\[\]\n\p{Nd}]{0,3}`;
const DATE = String.raw`(?:${SEP}\p{Nd}{1,4}){3}${SEP}`;
const STATUS_LINE = new RegExp(
  String.raw`(?:\r?\n)?^(?:Auto-generated from standing order: .*|From change request on order #.* \(not on truck\)` +
    String.raw`|\[(?:Reopened ${DATE}\]|${DATE} – (?:items edited, reverted to PENDING\]` +
    // lazy: up to the FIRST "]" that ends a line, so a note typed below is never eaten
    String.raw`|status changed to (?:${Object.values(OrderStatus).join("|")}): [\s\S]*?\])))$`,
  "gmu",
);

/** `notes` as a customer reads them; null when nothing but RouteFlow's own lines was there. */
export function notesWithoutStatusLines(notes: unknown): unknown {
  if (typeof notes !== "string") return notes;
  const kept = notes.replace(STATUS_LINE, "");
  if (kept === notes) return notes;
  return kept.trim() ? kept.replace(/^\r?\n/, "") : null;
}
