import { HttpException } from "@nestjs/common";
import { creditByLineOf } from "../invoices/invoice-edit-policy";
import type { DeliveredModeInput } from "./delivered-line-facts";
import { entryChangesQuantity, type DeliveredLockEntry } from "./delivered-line-lock";
import { resolveEditedLineQty } from "./edited-line-qty";
import { QTY_EPSILON, shouldSkipInPlaceResync } from "./merge-idempotency";

/**
 * W-1726: the order's held lines as a decrease-only cut would LEAVE them, so the decider's one fact (`partlyInvoiced`) is
 * read on what the edit writes, not on what it replaces. A line cut down to what an invoice already bills reads "fully
 * invoiced" after the cut. Null = judge on the pre-edit lines (today's rule, SPLIT_BILL).
 *
 * The one projection `assertPre` and `assertLocked` (delivered-line-correction.ts) and the runner's gate all read, so the
 * advisory and the authoritative answers cannot differ (L-301). Quantities come only from `resolveEditedLineQty`, the
 * write's own resolver: a box/piece entry that sends no `qty` is read the way the writer reads it, never as `qty ?? 0`.
 */
export async function projectedHeldForCut(
  db: any, // the tenant client (assertPre), the edit transaction under the Order lock (assertLocked), or the runner gate's tx
  orderId: string,
  held: DeliveredModeInput["held"],
  dto: { items?: ReadonlyArray<DeliveredLockEntry>; replaceAll?: boolean },
  isDiffPayload: boolean,
): Promise<DeliveredModeInput["held"] | null> {
  // Pure checks first: an ordinary edit pays no read.
  if (!isDiffPayload || dto.replaceAll === true || !dto.items?.length) return null;
  if (!shouldSkipInPlaceResync(held)) return null;
  const byId = new Map(held.map((l) => [l.id, l]));
  const entries: Array<{ entry: DeliveredLockEntry; line: (typeof held)[number] }> = [];
  for (const entry of dto.items) {
    const line = byId.get(entry.id ?? entry.orderItemId ?? "");
    if (!line) return null; // an added line, or one the order does not hold
    if (entry.action === "CANCEL" || entry.action === "DELETE") return null;
    if (entry.substituteProductId != null) return null;
    if (entry.productId != null && entry.productId !== (line.productId ?? null)) return null;
    if (entry.billOnly != null || entry.deliveredTo != null) return null;
    if (entry.unitPrice != null && Number(entry.unitPrice) > Number(line.unitPrice ?? 0))
      return null;
    if (entryChangesQuantity(entry, line) && line.unitLabel) return null; // unit lines keep pre-edit judging
    entries.push({ entry, line });
  }
  const resolved = new Map<string, number>();
  let lowers = false;
  for (const { entry, line } of entries) {
    if (!entryChangesQuantity(entry, line)) continue;
    let next: number;
    try {
      next = (await resolveEditedLineQty(db, line as any, entry, () => undefined)).qty;
    } catch (e) {
      if (e instanceof HttpException) return null; // the writer refuses this entry itself: today's judging stands
      throw e;
    }
    const was = Number(line.qty ?? 0);
    if (!(next > QTY_EPSILON)) return null;
    if (next > was + QTY_EPSILON) return null; // a raise is never a cut
    if (next < was - QTY_EPSILON) lowers = true;
    resolved.set(line.id, next);
  }
  if (!lowers) return null;
  if (await creditStands(db, orderId)) return null;
  return held.map((l) => (resolved.has(l.id) ? { ...l, qty: resolved.get(l.id) } : l));
}

/**
 * True while any credit stands on the order's lines: a live note, a return item citing an invoice line, or an uncited note
 * (the one reader, `creditByLineOf`, L-368). A cut under credit is B1626's and keeps today's refusal (owner box 4). Credit
 * APPLIED to an invoice as payment does not count (W-2591): the cut gives it back (`invoices/restated-money.ts`).
 */
export async function creditStands(db: any, orderId: string): Promise<boolean> {
  const invoices: Array<{ id: string; items: Array<{ id: string }> }> = await db.invoice.findMany({
    where: { orderId, status: { not: "VOID" } },
    select: { id: true, items: { select: { id: true } } },
    orderBy: { id: "asc" },
  });
  for (const inv of invoices) {
    const c = await creditByLineOf(
      db,
      inv.id,
      inv.items.map((l) => l.id),
    );
    if (c.uncitedCredit || Object.keys(c.creditByLine ?? {}).length > 0) return true;
  }
  return false;
}

/** W-3803: the order lines (by id, or by product on an old row) whose invoice a credit memo or return holds: none may go down. */
export async function linesUnderCredit(db: any, orderId: string): Promise<Set<string | null>> {
  const invoices = await db.invoice.findMany({
    where: { orderId, status: { not: "VOID" } },
    select: { id: true, items: { select: { id: true, orderItemId: true, productId: true } } },
  });
  const under = new Set<string | null>();
  for (const { id, items } of invoices) {
    const ids = items.map((l: { id: string }) => l.id);
    const c = await creditByLineOf(db, id, ids);
    for (const l of items)
      if (c.uncitedCredit || c.creditByLine?.[l.id]) under.add(l.orderItemId ?? l.productId);
  }
  return under;
}

/** The a2 re-check: do the WRITTEN rows still satisfy the pass the decider gave? */
export const projectedPassHolds = (
  written: ReadonlyArray<{ qty?: unknown; invoicedQty?: unknown }>,
): boolean => !shouldSkipInPlaceResync(written);
