import type { AuditCustomerMove } from "@routeflow/types";

/**
 * W-1949: the words for a moved invoice, in one place. The list label ("Moved from {A name}") is the GO'd copy; the
 * History line is a proposal. Names come from the server; a name it could not read says "another customer".
 */
export const INVOICE_MOVE_UNKNOWN_CUSTOMER = "another customer";

export const invoiceMovedFromLabel = (name: string): string => `Moved from ${name}`;

/** "Moved from {A} to {B} by {user}. Paid by {payer}. Reason: {reason}." Parts the data does not hold are left out. */
export function invoiceMoveHistoryLine(a: {
  move: AuditCustomerMove;
  actorName: string | null;
  reason: string | null;
}): string {
  const from = a.move.fromName ?? INVOICE_MOVE_UNKNOWN_CUSTOMER;
  const to = a.move.toName ?? INVOICE_MOVE_UNKNOWN_CUSTOMER;
  // An Undo of a paid move is stored with the automatic reason "Moved back to {A}"; the line already says it.
  // Only that exact sentence is skipped: a typed reason that merely starts the same way is kept.
  const autoReason = a.move.undo && a.reason === `Moved back to ${to}`;
  const parts = [
    `${a.move.undo ? "Moved back from" : "Moved from"} ${from} to ${to}${a.actorName ? ` by ${a.actorName}` : ""}.`,
    a.move.paidByName ? `Paid by ${a.move.paidByName}.` : null,
    a.reason && !autoReason ? `Reason: ${a.reason}${/[.!?]$/.test(a.reason) ? "" : "."}` : null,
  ];
  return parts.filter(Boolean).join(" ");
}
