import { ChangeRequestType, MutationType, UserRole } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { InvoicesService } from "../invoices/invoices.service";
import { assertNoCutBelowCredit } from "./edit-overpay-judge";

/**
 * W-2610: the at-stop approval meets the order door's credit floor (B1595 / W-2579), judged by the APPROVER's role. It
 * runs after the line writes, inside the approve transaction; `held` = the lines read under the lock before them, with
 * their money. The billing lock is already held (`assertDoorReachesInvoices`), and the sent invoice is a DRAFT again.
 * `plan` = the draft rebuild's totals, so a discounted sale can't end below what was already credited (W-2635).
 */
export function assertAtStopKeepsCredit(
  tx: any,
  tenantId: string | null,
  orderId: string,
  held: Parameters<typeof assertNoCutBelowCredit>[3]["held"],
  role: string | undefined,
  invoices?: Pick<InvoicesService, "projectEditedInvoiceTotals">, // absent only in a hand-built service
): Promise<void> {
  return assertNoCutBelowCredit(tx, tenantId, orderId, {
    projected: [],
    plan:
      invoices &&
      (() =>
        invoices.projectEditedInvoiceTotals(tx, orderId, {
          resync: false,
          partials: false,
          draft: true,
        })),
    // W-2667: drafts split by hand, planned as the rebuild after the save writes them
    parts:
      invoices &&
      (() => invoices.projectEditedInvoiceTotals(tx, orderId, { resync: true, partials: false })),
    held,
    postDelivery: false,
    locked: true,
    staffEdit: role !== UserRole.DRIVER && role !== UserRole.CUSTOMER,
  });
}

/** Provenance: the DeliveryMutation row recording the at-door merge (the P5-09 primitive; same table completeStop writes). */
export async function recordAtStopMutation(
  tx: any,
  {
    resolver,
    order,
    cr,
    mutationRow,
  }: {
    resolver: JwtPayload;
    order: { id: string; routeRunStopId: string | null };
    cr: { type: ChangeRequestType; routeRunStopId: string | null };
    mutationRow: {
      orderItemId: string | null;
      productId: string | null;
      qty: number;
      note: string;
    };
  },
): Promise<void> {
  const driverId =
    resolver.role === UserRole.DRIVER
      ? ((await tx.driver.findFirst({ where: { userId: resolver.sub } }))?.id ?? null)
      : null;
  await tx.deliveryMutation.create({
    data: {
      orderId: order.id,
      orderItemId: mutationRow.orderItemId,
      productId: mutationRow.productId,
      routeRunStopId: order.routeRunStopId ?? cr.routeRunStopId ?? null,
      type: cr.type === ChangeRequestType.REMOVE_ITEM ? MutationType.REFUSED : MutationType.ADD_ON,
      qty: mutationRow.qty,
      note: mutationRow.note,
      driverId,
    },
  });
}
