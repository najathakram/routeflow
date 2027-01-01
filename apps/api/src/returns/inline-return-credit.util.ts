/**
 * Returns Inside Order Creation — PR-1c: the driver-cap cumulative sum (§4 N-5) and the
 * "carrying order is met" predicate (§6.3) both need the SAME figure — the credit already
 * committed against an order's inline returns — so it lives here once rather than being
 * re-derived at each call site (orders.service.ts's DRIVER edit-down guard,
 * InlineReturnsService.capture()'s cap check, and credit-notes.service.ts's sweep
 * exclusion all import this file).
 */
import { ConflictException } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { numberYear } from "../common/number-year";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { NumberingService } from "../import/numbering.service";

/** Minimal shape `sumInlineReturnCredit` needs from a transaction/prisma client. */
export interface InlineReturnCreditTx {
  return: {
    findMany: (args: any) => Promise<any[]>;
  };
}

/**
 * §4 N-5: Σ = committed credit of every RECEIVED/REFUNDED INLINE return on `orderId`.
 *
 * Opus review (PR-1c BLOCK, HIGH-1): summing `refundAmount ?? heldAmount` left a captured
 * row INVISIBLE to this sum for the entire gap between the capture transaction's commit and
 * `issueCredit`'s own commit — `refundAmount` isn't set until the credit note is linked,
 * and (pre-fix) `heldAmount` was only set for an OVER-cap hold. Two parallel DRIVER captures
 * could both read Σ during that gap, both pass the cap check, and together exceed it; the
 * same blind spot made `orders.service.ts`'s `ORDER_BELOW_RETURN_CREDIT` guard read a stale
 * (too-low) Σ too.
 *
 * Fixed by summing `creditSubtotal + creditTax + creditCategoryTax` instead — capture()
 * writes all three on the SAME row create as the priced figures, before either
 * `refundAmount` or `heldAmount` exists, so they are visible to a concurrent reader the
 * instant the capture transaction commits, for every RECEIVED (held or not) and REFUNDED
 * row alike. `status: {in: ["RECEIVED", "REFUNDED"]}` excludes PENDING (1d's not-yet-
 * captured order-hook rows — nothing committed yet), REJECTED (credit was declined, never
 * committed) and CANCELLED (m-5 — reversed) by construction. Read under the CALLER's own
 * carrying-order lock (this never locks anything itself).
 */
export async function sumInlineReturnCredit(
  tx: InlineReturnCreditTx,
  orderId: string,
): Promise<number> {
  const rows = await tx.return.findMany({
    where: { orderId, kind: "INLINE", status: { in: ["RECEIVED", "REFUNDED"] } },
    select: { creditSubtotal: true, creditTax: true, creditCategoryTax: true },
  });
  return roundMoney(
    rows.reduce(
      (sum: number, r: any) =>
        sum +
        Number(r.creditSubtotal ?? 0) +
        Number(r.creditTax ?? 0) +
        Number(r.creditCategoryTax ?? 0),
      0,
    ),
  );
}

/** The return's own credit memo and its guarded link, for the issue and (W-3907) the replacement after a price change. */
export async function mintReturnCreditInTx(
  tx: any,
  deps: unknown,
  ret: { id: string; customerId: string; returnNumber: string | null },
  amount: number,
  tenantId: string | null,
  opts: {
    creditNoteNumber?: string;
    /** More of the Return's own columns, in the same guarded write. */
    link?: Record<string, unknown>;
    /** W-3907: what the new memo takes over from the last one, and that one's number if it replaces it. */
    old?: { creditNoteNumber?: string; createdAt: Date } & Record<string, any>;
  } = {},
): Promise<any> {
  const { numbering, creditNotes } = deps as {
    numbering: NumberingService;
    creditNotes: CreditNotesService;
  };
  const { old } = opts;
  const creditNoteNumber =
    opts.creditNoteNumber ??
    (await numbering.reserveNext("CREDIT_NOTE", {
      year: await numberYear(tx, tenantId),
      tenantId: tenantId ?? undefined,
      tx,
    }));
  const reason = `Inline return ${ret.returnNumber ?? ret.id.slice(0, 8)}`;
  const minted = await creditNotes.mintStandaloneInTx(
    tx,
    {
      customerId: ret.customerId,
      amount,
      reason: old?.creditNoteNumber ? `Replaces ${old.creditNoteNumber} — ${reason}` : reason,
      ...(old && {
        createdAt: old.createdAt,
        expiresAt: old.expiresAt,
        autoApplyExcluded: old.autoApplyExcluded,
      }),
    },
    creditNoteNumber,
    tenantId,
    [{ type: "Return", id: ret.id }], // W-1504 PR-3b
  );

  // N-1 guarded link: under the row lock the caller already holds this can only ever match
  // 0 rows if `ret` was stale — a miss throws and rolls the mint back too, rather than
  // ever leaving an orphaned CN with no return pointing at it.
  const linked = await tx.return.updateMany({
    where: {
      id: ret.id,
      kind: "INLINE",
      status: "RECEIVED",
      creditNoteId: null,
      refundMethod: null, // SA-727a: a return captured for a refund is never turned into store credit
    },
    data: {
      creditNoteId: minted.id,
      status: "REFUNDED",
      refundMethod: "CREDIT_NOTE",
      refundAmount: amount,
      refundedAt: new Date(),
      holdReason: null,
      heldAmount: null,
      ...opts.link,
    },
  });
  if (linked.count === 0) {
    // B765: the message stays byte for byte (the mobile queue still matches its suffix); the code is the new machine key.
    throw new ConflictException({
      code: API_ERROR_CODES.INLINE_RETURN_STATE_RACE_RETRY,
      message: "Return changed state during credit issue — retry",
    });
  }
  return minted;
}
