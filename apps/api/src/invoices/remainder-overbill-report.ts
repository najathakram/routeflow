import { billableDeliveredQty, roundMoney } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import type { TxOrClient } from "../prisma/prisma.service";
import { basisFromRows, evidenceOrigin } from "./delivered-basis-by-line";

/**
 * W-2168 (panel 2026-12-15-w2168-w2158, PR A3), DRY RUN, reads only: a DELIVERED order's route-origin line (a stop or driver
 * wrote its delivery evidence) that live (non-VOID) invoice lines bill above min(qty, its route delivery rows). One row per
 * invoice carrying the extra, newest first, priced by that line's stored subtotal (never qty x price), before tax. A CANCELLED
 * line (qty 0) a live invoice still bills is over-billed by definition, so it is listed (`lineStatus`). `pickupHandOver`: the
 * order also went through the pickup hand-over (its PICKUP path, or Complete at counter took it off the run): those
 * units left at the counter, so it is not a repair.
 */
const q3 = (n: number) => Math.round(n * 1000) / 1000;
const ON_ROUTE = { OR: [{ routeRunStopId: { not: null } }, { driverId: { not: null } }] };

/** Pure: the quantity billed above `entitled` falls on the newest lines first (`lines` oldest first); a line of qty <= 0 bills nothing. */
export function allocateExtra<T extends { qty: number; subtotal: number }>(
  all: T[],
  entitled: number,
) {
  const lines = all.filter((l) => l.qty > 0);
  let left = q3(lines.reduce((s, l) => s + l.qty, 0) - entitled);
  const out: Array<T & { extraQty: number; extraAmount: number }> = [];
  for (const l of [...lines].reverse()) {
    if (left <= 0.0005) break;
    const take = Math.min(left, l.qty);
    out.push({ ...l, extraQty: q3(take), extraAmount: roundMoney((l.subtotal * take) / l.qty) });
    left = q3(left - take);
  }
  return out;
}

export interface RemainderRow {
  orderId: string;
  orderNumber: string | null;
  orderItemId: string;
  invoiceNumber: string;
  invoiceStatus: string;
  lineStatus: string;
  extraQty: number;
  extraAmountBeforeTax: number;
  pickupHandOver: boolean;
}

/** The owner's totals: the extra (before tax) split by the pickup flag, and what the flag means. */
export function summarizeRemainders(rows: RemainderRow[]): string[] {
  const part = (flag: boolean) => {
    const mine = rows.filter((r) => r.pickupHandOver === flag);
    const sum = roundMoney(mine.reduce((s, r) => s + r.extraAmountBeforeTax, 0));
    return `total extra (before tax) pickupHandOver=${flag}: ${sum.toFixed(2)} in ${mine.length} row(s)`;
  };
  return [
    part(false),
    part(true),
    "pickupHandOver=true means the order was handed over at the counter (PICKUP path, or taken off the run): those units left, so it is not a repair.",
  ];
}

export async function findRemainderOverbills(db: TxOrClient) {
  const orders = await db.order.findMany({
    where: { status: "DELIVERED", deliveryMutations: { some: ON_ROUTE } },
    select: {
      id: true,
      orderNumber: true,
      fulfillPath: true,
      deliveryMutations: {
        select: {
          orderItemId: true,
          type: true,
          quantityDelivered: true,
          routeRunStopId: true,
          driverId: true,
        },
      },
      lineItems: {
        select: {
          id: true,
          status: true,
          qty: true,
          invoiceItems: {
            where: { invoice: { status: { not: "VOID" } } },
            orderBy: { invoice: { createdAt: "asc" } },
            select: {
              qty: true,
              subtotal: true,
              invoice: { select: { invoiceNumber: true, status: true } },
            },
          },
        },
      },
    },
  });
  const handOvers = await db.auditLog.findMany({
    where: {
      entityType: "Order",
      action: AUDIT_ACTIONS.COUNTER_COMPLETE_TAKEN_OFF_RUN,
    },
    select: { entityId: true },
  });
  const handed = new Set(handOvers.map((h) => h.entityId));
  const rows: RemainderRow[] = [];
  for (const o of orders) {
    const route = basisFromRows(
      o.deliveryMutations.filter((m) => evidenceOrigin(m) === "route"),
    ).byLineId;
    for (const l of o.lineItems.filter((x) => route.has(x.id))) {
      const billed = l.invoiceItems.map((i) => ({
        ...i.invoice,
        qty: Number(i.qty),
        subtotal: Number(i.subtotal),
      }));
      const entitled = billableDeliveredQty(Number(l.qty), route.get(l.id));
      for (const e of allocateExtra(billed, entitled)) {
        const pickupHandOver = o.fulfillPath === "PICKUP" || handed.has(o.id);
        const { invoiceNumber, status: invoiceStatus, extraQty, extraAmount } = e;
        rows.push({
          orderId: o.id,
          orderNumber: o.orderNumber,
          orderItemId: l.id,
          invoiceNumber,
          invoiceStatus,
          lineStatus: l.status,
          extraQty,
          extraAmountBeforeTax: extraAmount,
          pickupHandOver,
        });
      }
    }
  }
  return rows;
}
