import { ConflictException } from "@nestjs/common";
import { FulfillPath, OrderStatus, type Order } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { PrismaService } from "../prisma/prisma.service";
import { statusChangedLine } from "./order-status-lines";

/**
 * `OrdersService.changeStatus`'s status write, lifted out of the method (size-ratchet slice for B1095;
 * the data builder is verbatim). Pure: no DB, no `this`.
 */
export function buildStatusUpdateData(
  order: Pick<Order, "deliveredAt" | "orderDate" | "fulfillPath" | "shippedAt" | "notes">,
  status: OrderStatus,
  opts: { isDeliveredDemotion: boolean; reason?: string; deliveredAt?: Date },
) {
  return {
    status,
    // A backdated order was delivered on its business date, not on the day
    // staff got around to marking it.
    ...(status === OrderStatus.DELIVERED
      ? { deliveredAt: opts.deliveredAt ?? order.deliveredAt ?? order.orderDate ?? new Date() }
      : {}),
    // A reopened order is no longer delivered — a stale deliveredAt would
    // keep it in delivered-on-date reports and reconcile passes.
    ...(opts.isDeliveredDemotion ? { deliveredAt: null } : {}),
    // E-b: shippedAt is stamped ONLY by the ship transition (never by saving tracking) and survives an unmark.
    ...(status === OrderStatus.OUT_FOR_DELIVERY && order.fulfillPath === FulfillPath.SHIP
      ? { shippedAt: order.shippedAt ?? new Date() }
      : {}),
    // The reason joins the order's notes, its status history. B1624: only the LINE is built here; each writer
    // appends it to the notes it reads after its compare-and-set, in the same tx (`appendStatusNoteInTx`), so a
    // notes edit committed after the unlocked pre-read is kept. Never a Prisma field: writers strip it (`claimData`).
    ...(opts.reason ? { statusNote: statusChangedLine(status, opts.reason) } : {}),
  };
}

/** B1624: the claim's data without `statusNote` (the reason line), so Prisma never sees a field it has not got. */
export function claimData<T extends { statusNote?: string }>(data: T): Omit<T, "statusNote"> {
  const { statusNote: _line, ...rest } = data;
  return rest;
}

/**
 * B1624: appends a status reason line to the order's notes as they stand now. Call it in the SAME tx, right after
 * the status compare-and-set: that UPDATE holds the row lock, so the read below is the latest committed notes (a
 * concurrent notes edit either committed before it or waits for this tx) and nothing is overwritten. No line, no
 * write. Returns the updated row, or undefined when there was nothing to append.
 */
export async function appendStatusNoteInTx(
  tx: { order: { findUnique: (a: any) => Promise<any>; update: (a: any) => Promise<any> } },
  id: string,
  line: string | undefined,
) {
  if (!line) return undefined;
  const row = await tx.order.findUnique({ where: { id }, select: { notes: true } });
  return tx.order.update({ where: { id }, data: { notes: (row?.notes ?? "") + line } });
}

/**
 * B1095: the generic status write as a compare-and-set on `from`, the status the transition was
 * validated against. A cancel (or any other status change) that committed between the unlocked pre-read
 * and this write leaves no row matching, Prisma raises P2025, and it becomes the same 409 the cancel's
 * own claim answers with — never an overwrite of the newer status (a cancelled order resurrected with
 * its invoices voided and its stock already credited back). Any other error passes through untouched.
 */
export async function writeStatusIfUnchanged(
  db: ReturnType<PrismaService["forTenant"]>,
  id: string,
  from: OrderStatus,
  data: ReturnType<typeof buildStatusUpdateData>,
) {
  try {
    const row = await db.order.update({ where: { id, status: from }, data: claimData(data) });
    return (await appendStatusNoteInTx(db, id, data.statusNote)) ?? row;
  } catch (e) {
    if ((e as { code?: string } | null)?.code !== "P2025") throw e;
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message:
        "The order's status changed while this change was being made — review it and try again.",
    });
  }
}
