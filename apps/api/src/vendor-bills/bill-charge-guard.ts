import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { Prisma } from "@prisma/client";
import { toCents } from "@routeflow/pricing";

/**
 * W-1483 P4a-2 (SA-1208 D2): a vendor bill that backs live ACTUAL purchase-order charges. Both readers run UNDER the bill row
 * lock (`lockBillRows`), so a charge cannot be added between the read and the write that depends on it (L-301).
 * Live = not voided and not half of a reversal pair, the same rule `getPurchaseOrder` uses for its charges.
 */
type Tx = Pick<Prisma.TransactionClient, "purchaseOrderCharge">;

/** The sum of the bill's live ACTUAL charges (amount before tax), in whole cents. */
export async function liveChargeCents(tx: Tx, tenantId: string, billId: string): Promise<number> {
  const rows = await tx.purchaseOrderCharge.findMany({
    where: {
      tenantId,
      vendorBillId: billId,
      kind: "ACTUAL",
      voidedAt: null,
      reversedBy: null,
      reversesChargeId: null,
    },
    select: { amount: true },
  });
  return rows.reduce((sum, r) => sum + toCents(Number(r.amount)), 0);
}

/** A bill with live charges may not be voided or deleted until they are voided (409). */
export async function assertBillHasNoLiveCharges(
  tx: Tx,
  tenantId: string,
  billId: string,
): Promise<void> {
  if ((await liveChargeCents(tx, tenantId, billId)) > 0) {
    throw new ConflictException(
      "This bill backs freight or duty charges on a purchase order. Void those charges first.",
    );
  }
}

/** An edit may not take the bill's amount before tax below its live charges (409). Cents in, cents compared. */
export async function assertBillCoversCharges(
  tx: Tx,
  tenantId: string,
  billId: string,
  beforeTaxCents: number,
): Promise<void> {
  if ((await liveChargeCents(tx, tenantId, billId)) > beforeTaxCents) {
    throw new ConflictException(
      "This bill backs freight or duty charges on a purchase order that are more than the new amount. Void those charges first.",
    );
  }
}

/** Ids among `billIds` that ANY charge row references, live or voided (the FK is RESTRICT, so such a bill can never be deleted). */
export async function billsWithChargeRows(
  tx: Tx,
  tenantId: string,
  billIds: string[],
): Promise<Set<string>> {
  const rows = await tx.purchaseOrderCharge.findMany({
    where: { tenantId, vendorBillId: { in: billIds } },
    select: { vendorBillId: true },
  });
  return new Set(rows.flatMap((r) => (r.vendorBillId ? [r.vendorBillId] : [])));
}

export const BILL_HAS_PO_CHARGES_MESSAGE =
  "This bill backs purchase order charges and cannot be deleted. It can be voided once those charges are voided.";

/** A single delete is a coded 409 when any charge row references the bill. */
export async function assertBillHasNoChargeRows(
  tx: Tx,
  tenantId: string,
  billId: string,
): Promise<void> {
  if ((await billsWithChargeRows(tx, tenantId, [billId])).size > 0) {
    throw new ConflictException({
      code: API_ERROR_CODES.BILL_HAS_PO_CHARGES,
      message: BILL_HAS_PO_CHARGES_MESSAGE,
    });
  }
}
