import { ConflictException } from "@nestjs/common";
import { CreditNoteStatus, InvoiceStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import { creditNoteRemaining } from "../customers/available-credit";
import { creditAdvanceBalanceInTx } from "../customers/advance-balance-write";
import { snapshotCreditNoteInTx, writeCreditNoteEventInTx } from "../credit-notes/credit-audit";
import { lockCreditNotes, lockSourcedCreditNotes } from "../credit-notes/credit-note-locks";
import type { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { writeAuditEvent } from "../audit/audit-event";
import { requestAuditActor, type AuditActor } from "../audit/request-actor";
import { releasePaymentRowInTx } from "./payment-row-writer";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { returnBackingNotesWhere } from "../credit-notes/return-backed-note";
import { billedByLine, invoiceAuditSnapshot, lineKey } from "./invoice-audit";
import { CONFIRMED_PAYMENT } from "./payment-predicates";
import { assertNotWrittenOff, writtenOffLocked, type WrittenOffDoor } from "./written-off-rule";
import { linesNow, noteVoided } from "../orders/invoice-owed";
import { voidedMoneyOf } from "./unvoided-money";

// W-2620: the operator's plain void asks this on its locked row; the order cancel's void never does.
export { lockedVoidRefusal } from "./invoice-sale-void-guard";

/**
 * W-1504 PR-2: the invoice void core, moved out of InvoicesService (F-18 size ratchet). The collaborators arrive as a
 * deps object the service binds with closures, so a spy on the service still lands (the `draftReturnDeps()` pattern).
 * Every function here runs on its caller's transaction; the caller holds the locks and asserts the guards first.
 */
export interface InvoiceVoidDeps {
  creditNotes: Pick<CreditNotesService, "releaseInvoiceCreditsInTx">;
  commissionEngine: Pick<CommissionEngineService, "syncInvoiceCommissionSafe">;
  ledger: Pick<RegulatedLedgerService, "settleRegulatedLedger">;
  /** F2 (F-4): re-derives the order's invoicedQty from the invoices that are left (invoiced-qty-derive.ts), bound by the service. */
  rederiveInvoicedQty: (tx: any, orderId: string | null, leaving: string) => Promise<void>;
}

/**
 * Hand an invoice's wallet-funded payments back to the balances they came from:
 * credit notes via the credit-note restore primitive, advances by re-crediting
 * `AdvancePayment.balance` (mirroring voidPayment's inverse). Returns what moved
 * so the caller can report it.
 */
export async function releaseWalletApplicationsInTx(
  deps: Pick<InvoiceVoidDeps, "creditNotes">,
  tx: any,
  invoiceId: string,
) {
  const credits = await deps.creditNotes.releaseInvoiceCreditsInTx(tx, invoiceId);

  // F03/R1: CONFIRMED (PAID) rows only. Advances have no meaningful DRAFT phase
  // (they're an internal wallet debit applied at record time, never a pending
  // bank entry), so this is a no-op for the common case and simply keeps this
  // site on the same predicate as every other money-summing read in this file.
  const advancePays = await tx.invoicePayment.findMany({
    where: {
      invoiceId,
      method: "ADVANCE" as any,
      ...CONFIRMED_PAYMENT,
      advancePaymentId: { not: null },
    },
  });
  let advances = 0;
  for (const p of advancePays) {
    // W-1556: the one conditional write; a reversed advance takes nothing back (coded 409, tx rolls back).
    const amt = await creditAdvanceBalanceInTx(
      tx,
      p.advancePaymentId,
      Number(p.amount),
      {},
      {
        action: "customer-credit.released",
        refs: [
          { type: "Invoice", id: invoiceId },
          { type: "InvoicePayment", id: p.id },
        ],
      },
    );
    await releasePaymentRowInTx(tx, p.tenantId ?? null, requestAuditActor(), p); // W-1503 K3
    advances = roundMoney(advances + amt);
  }
  return { credits, advances };
}

/** W-1504 PR-2 (R4): who voids, and why. REQUIRED on every void (no default), so the compiler finds every caller. */
export type InvoiceVoidWhy = {
  actor: AuditActor;
  reason?: string | null;
  /** W-1797: REQUIRED. The door a refusal on a WRITTEN_OFF invoice names ("invoice-void" or "order-cancel"). */
  door: WrittenOffDoor;
};

/**
 * W-1504 PR-2 (R4; plan-w1504 ruling, option B): the ONE invoice void. Every void, the order cancel's included, runs
 * here, on its caller's transaction, after the caller's locks and its assertNoCashRefundOn* guard (the cash guard is
 * never repeated here; the live-return credit guard below is the one refusal this function owns):
 *   1. the before snapshot, read BEFORE the release so the money it hands back is still counted (T7: confirmedPaid 65);
 *   2. the wallet release (credit notes and advances go back to their balances);
 *   3. B1664: refuse when the core would cut the credit memo of a live return (assertNoLiveReturnCreditCut). It runs
 *      AFTER the release, because a memo spent on this same invoice is handed back by it and only then reads unused,
 *      and BEFORE the core, so a refusal comes ahead of the core's first write (and the tx rolls back the release);
 *   4. the atomic claim and the core (F03/R6/T-B84; SA-839 F2);
 *   5. one `invoice.voided` row, in the same transaction: it commits or rolls back with the void (L-202).
 * The refs name the order, each released application and each sourced note with what the void did to it.
 */
export async function voidInvoiceAndAuditInTx(
  deps: InvoiceVoidDeps,
  tx: any,
  id: string,
  orderId: string | null,
  why: InvoiceVoidWhy,
) {
  // W-1797 P-a: an unlocked early read (no FOR UPDATE here: wallet rows lock first, Invoice last) so a written-off
  // invoice is refused BEFORE the wallet release writes; the claim below settles a write-off that lands after it.
  const early = await tx.invoice.findUnique({
    where: { id },
    select: { status: true, invoiceNumber: true },
  });
  assertNotWrittenOff(early?.status, why.door, early?.invoiceNumber);
  const before = await invoiceAuditSnapshot(tx, id);
  const include = { order: { select: { orderCreditNotes: true } } };
  const others: any[] = orderId ? await tx.invoice.findMany({ where: { orderId }, include }) : [];
  const chosen: any[] = others[0]?.order?.orderCreditNotes ?? [];
  await releaseWalletApplicationsInTx(deps, tx, id);
  const sourcedNotes = await assertNoLiveReturnCreditCut(tx, id);
  const lines = orderId && why.door !== "order-cancel" ? await linesNow(tx, orderId) : [];
  const { invoice, sourced } = await voidInvoiceCoreInTx(
    deps,
    tx,
    id,
    orderId,
    sourcedNotes,
    why.door,
  );
  if (orderId && lines.length > 0)
    await noteVoided(
      tx,
      { orderId, tenantId: before?.tenantId ?? null, userId: why.actor.userId },
      lines,
      id,
    ); // W-2846
  if (before)
    await writeAuditEvent(tx, {
      tenantId: before.tenantId,
      action: "invoice.voided",
      entity: { type: "invoice", id },
      actor: why.actor,
      before: before.figures,
      after: { status: InvoiceStatus.VOID },
      reason: why.reason ?? null,
      refs: [
        ...(orderId ? [{ type: "Order", id: orderId }] : []),
        ...before.advanceIds.map((a) => ({ type: "AdvancePayment", id: a })),
        ...before.creditNoteIds.map((c) => ({ type: "CreditNote", id: c })),
        ...sourced.map((n) => ({ type: "CreditNote", id: n.id, label: n.outcome })),
      ],
      // W-3086: what each of the order's invoices has of its discount now, for an un-void; W-3998: and the memos chosen
      extra: {
        discounts: Object.fromEntries(others.map((i) => [i.id, Number(i.discount)])),
        choices: Object.fromEntries(chosen.map((c) => [c.creditNoteId, c.amount && +c.amount])),
      },
    });
  return invoice;
}

/**
 * W-3626: the core's memo loop undone, once the sale is on the regulated ledger again: each memo of the invoice that a void
 * voided or capped is open again at the amount that void's row holds. `open`: now (the whole sale comes back, or W-3998 the
 * Send); else the Send will. Never one changed by hand since, another customer's, with no row, or for goods the draft no
 * longer bills in full: they would come off twice. In free credit: `back` now, `atSend` then, `notBack` neither.
 */
export async function reopenSourcedNotesInTx(
  tx: any,
  ledger: Pick<RegulatedLedgerService, "reverseCreditNoteEntries">,
  inv: { id: string; customerId: string; tenantId: string | null },
  open: boolean,
) {
  const lastVoid = await tx.auditLog.findFirst({
    where: { entityType: "invoice", entityId: inv.id, action: "invoice.voided" },
    orderBy: { createdAt: "desc" },
  });
  const where = { invoiceId: inv.id };
  const ids: any[] = await tx.creditNote.findMany({ where, select: { id: true } });
  await lockCreditNotes(
    tx,
    inv.tenantId,
    ids.map((n) => n.id),
  );
  const notes: any[] = await tx.creditNote.findMany({ where, include: { items: true } });
  const entityId = { in: notes.map((cn) => cn.id) };
  const endings = { in: ["VOIDED", "credit-note.capped", "credit-note.cancelled"] };
  const ended: any[] = await tx.auditLog.findMany({
    where: { entityType: "CreditNote", entityId, action: endings },
    orderBy: { createdAt: "desc" },
  });
  const now = await tx.invoice.findUnique({ where: { id: inv.id }, include: { items: true } });
  const unvoids: any[] = await tx.auditLog.findMany({
    where: { entityType: "invoice", entityId: inv.id, action: "invoice.unvoided" },
    orderBy: { createdAt: "asc" },
  });
  /** The total and the lines the memo names are at least what the first Unvoid after the memo's end brought back. */
  const notLowered = (cn: any, endedAt: Date) => {
    const then = (unvoids.find((u) => u.createdAt > endedAt) ?? unvoids.at(-1))?.meta;
    const lines: Record<string, [number, number]> = JSON.parse(then?.extra?.lines ?? "null");
    if (!lines || Number(now.total) < then.after.total) return false;
    const billed = billedByLine(now.items);
    return cn.items.every(({ invoiceItemId }: any) => {
      if (!invoiceItemId) return true; // names no line
      const line = now.items.find((i: any) => i.id === invoiceItemId);
      const was = line && lines[lineKey(line)];
      const is = line && billed[lineKey(line)];
      return !!was && is[0] >= was[0] && is[1] >= was[1]; // gone counts as lowered
    });
  };
  const credit = { back: 0, notBack: 0, atSend: 0 };
  const opened = new Map<string, number>();
  for (const cn of notes) {
    const rows = ended.filter((r) => r.entityId === cn.id);
    const last = rows[0];
    const was = rows.find((r) => r.meta?.extra?.cause === "invoice-void")?.meta; // the last void's
    const isVoid = cn.status === CreditNoteStatus.VOID;
    const asLeft =
      last?.meta === was &&
      cn.customerId === inv.customerId &&
      isVoid === (was?.after.status === CreditNoteStatus.VOID) &&
      Number(cn.amount) === was?.after.amount;
    // no row of this void's: named, unless a row says a person voided it before the invoice
    const byVoid = last?.meta === was || lastVoid?.meta?.refs?.some((r: any) => r.id === cn.id);
    const taken = was
      ? byVoid && was.before.remaining
      : isVoid && !rows.length && !lastVoid?.meta?.refs
        ? Number(cn.amount)
        : 0;
    const comes = asLeft && notLowered(cn, last.createdAt);
    const data = { status: CreditNoteStatus.ISSUED, amount: was?.before.amount };
    const free = (n: any) => creditNoteRemaining(n, new Date());
    const gives = asLeft ? free({ ...cn, ...data }) - free(cn) : taken;
    credit[!comes ? "notBack" : open ? "back" : "atSend"] += gives;
    if (!open || !comes || !(taken > 0)) continue;
    opened.set(cn.id, gives);
    const before = await snapshotCreditNoteInTx(tx, cn.id);
    await tx.creditNote.update({ where: { id: cn.id }, data });
    if (isVoid) await ledger.reverseCreditNoteEntries({ creditNoteId: cn.id, db: tx });
    const refs = [{ type: "Invoice", id: inv.id }];
    const action = "credit-note.reopened" as const;
    await writeCreditNoteEventInTx(tx, { action, noteId: cn.id, before, refs });
  }
  const { money, memos } = await voidedMoneyOf(tx, inv.id);
  // `goesBack` names it: one figure, once
  for (const m of memos) credit.back -= Math.min(m.balance, opened.get(m.id) ?? 0);
  return {
    back: roundMoney(credit.back),
    notBack: roundMoney(credit.notBack),
    atSend: roundMoney(credit.atSend),
    ...money,
  };
}

/** F09/B66: the credit notes SOURCED from this invoice that are still live. The guard and the core read the same set. */
export function sourcedLiveNotesWhere(invoiceId: string) {
  return { invoiceId, status: { not: CreditNoteStatus.VOID } };
}

/**
 * F09/B66/R6: what the void does to one sourced note. Only the UNUSED portion goes: an unused note is voided, a part-used
 * one is capped to what it has already paid (zero headroom, so it reads APPLIED). `cut` is the credit that stops existing.
 * The core writes from this and the B1664 guard reads `cut` from it, so the two can never disagree.
 */
export function noteVoidOutcome(cn: { amount: unknown; amountUsed: unknown }) {
  const used = Number(cn.amountUsed ?? 0);
  const amount = Number(cn.amount ?? 0);
  if (used <= 0.001) return { outcome: "voided" as const, cut: roundMoney(amount) };
  return {
    outcome: "capped" as const,
    newAmount: roundMoney(used),
    cut: roundMoney(amount - roundMoney(used)),
  };
}

/** A credit note the void reads: the guard reads these rows once and hands the same rows to the core. */
export type SourcedNote = {
  id: string;
  amount: unknown;
  amountUsed: unknown;
  invoiceId: string | null;
};

/** B1664: the message of the 409 (web shows its own copy by code). */
export const INVOICE_HAS_LIVE_RETURN_CREDIT_MESSAGE =
  "A return on this invoice was refunded as credit. Undo the return first, then void the invoice.";

/**
 * B1664 (owner 2026-12-04, "Refuse the void"): the void must not cut the credit memo a live return was refunded into.
 * A STANDARD return refunded to store credit has its memo sourced from the invoice (`creditNote.invoiceId`), and the
 * core above voids or caps every sourced note, so a void used to take that credit back while the return stayed
 * REFUNDED. Reads only, on the caller's tx, after the wallet release: it asks the core's own helpers which notes the void
 * would cut (cut > 0), then whether a live return (not REJECTED / CANCELLED) is linked to one of them. A memo spent in
 * full elsewhere has cut 0 and never blocks. The owner's way out is the return undo, which voids the memo; the void then
 * succeeds. 409 INVOICE_HAS_LIVE_RETURN_CREDIT, with the `returnId` so the screen can link to the return.
 * Returns the live sourced notes it read: the core cuts exactly those rows (one read, so the guard and the core can never
 * see different sets; nothing between the two writes a credit note).
 */
export async function assertNoLiveReturnCreditCut(
  tx: any,
  invoiceId: string,
): Promise<SourcedNote[]> {
  // W-1504 PR-3c (R-1475 LOW-1): the sourced notes are locked after the invoice (Invoice -> CreditNote, B1052) and read
  // under that lock, so a concurrent apply can't leave the guard or the core's flip deciding from a stale amountUsed.
  await lockSourcedCreditNotes(tx, invoiceId);
  const notes: SourcedNote[] = await tx.creditNote.findMany({
    where: sourcedLiveNotesWhere(invoiceId),
    select: { id: true, amount: true, amountUsed: true, invoiceId: true },
  });
  const cutIds = notes.filter((cn) => noteVoidOutcome(cn).cut > 0.001).map((cn) => cn.id);
  if (cutIds.length === 0) return notes;
  const live = await tx.return.findFirst({
    where: returnBackingNotesWhere(cutIds),
    select: { id: true },
    orderBy: { id: "asc" },
  });
  if (!live) return notes;
  throw new ConflictException({
    code: API_ERROR_CODES.INVOICE_HAS_LIVE_RETURN_CREDIT,
    message: INVOICE_HAS_LIVE_RETURN_CREDIT_MESSAGE,
    returnId: live.id,
  });
}

/** The void itself, inside a caller's tx: flip to VOID, release the billed qty back to the order,
 *  and reverse the regulated ledger rows. No guard and no credit handling here: the caller asserts
 *  assertNoCashRefundOn* first, then releaseWalletPaymentsInTx for the money (see voidInvoice).
 *
 * F03/R6/T-B84: the flip is an ATOMIC CLAIM — `updateMany` on a status guard,
 * abort on count===0 — mirroring returns.service's receive() claim shape
 * (:244-250). A plain `update()` has no way to express "someone else already
 * voided this row", so a double-click or a retried request let two concurrent
 * voids both "succeed" and both release invoicedQty.
 */
async function voidInvoiceCoreInTx(
  deps: InvoiceVoidDeps,
  tx: any,
  id: string,
  orderId: string | null,
  sourcedNotes: SourcedNote[],
  door: WrittenOffDoor,
) {
  const claimed = await tx.invoice.updateMany({
    where: { id, status: { notIn: [InvoiceStatus.VOID, InvoiceStatus.WRITTEN_OFF] } }, // W-1797: never claims a write-off
    data: { status: InvoiceStatus.VOID },
  });
  if (claimed.count === 0) {
    const now = await tx.invoice.findUnique({
      where: { id },
      select: { status: true, invoiceNumber: true },
    });
    if (now?.status === InvoiceStatus.WRITTEN_OFF) throw writtenOffLocked(door, now.invoiceNumber);
    throw new ConflictException("Invoice was already voided.");
  }
  await deps.rederiveInvoicedQty(tx, orderId, id); // after the VOID claim above: the derivation leaves this invoice out
  // Sales agents & commissions: a voided invoice targets zero — this
  // emits the compensating CLAWBACK adjustment when commission was claimed.
  await deps.commissionEngine.syncInvoiceCommissionSafe(id, tx);
  // F09/B66: a credit note's headroom dies with the invoice that justified it. Only the
  // UNUSED portion goes — spent credit paid real invoices and clawing it back would
  // corrupt them (R6). CreditNoteStatus enum, never the string literal, so the sibling
  // sweep's single-status `status: { not: "VOID" }` pattern doesn't match this fix.
  const outcomes: Array<{ id: string; outcome: "voided" | "capped" }> = [];
  for (const cn of sourcedNotes) {
    // Defense-in-depth scoping: the query above already restricts to this invoice,
    // but the service itself — not only the query — must not touch a note it did
    // not source (T11).
    if (cn.invoiceId !== id) continue;
    const decided = noteVoidOutcome(cn);
    const before = await snapshotCreditNoteInTx(tx, cn.id); // W-1504 PR-3b
    await tx.creditNote.update({
      where: { id: cn.id },
      data:
        decided.outcome === "voided"
          ? { status: CreditNoteStatus.VOID }
          : // Capping amount to the used portion leaves zero headroom (amount - amountUsed
            // === 0) — the same "fully consumed" condition applyCreditInTx (:450-461) flips
            // to APPLIED, so a capped note must read APPLIED too, never a stale ISSUED.
            { amount: decided.newAmount, status: CreditNoteStatus.APPLIED },
    });
    // W-1504 PR-3b: an unused note is voided; a used one is capped to what it paid, never labelled "voided".
    // The outcome is noteVoidOutcome's (B1664): the one rule the guard and the core share.
    await writeCreditNoteEventInTx(tx, {
      action: decided.outcome === "voided" ? "credit-note.voided" : "credit-note.capped",
      noteId: cn.id,
      before,
      refs: [{ type: "Invoice", id }],
      extra: { cause: "invoice-void" },
    });
    outcomes.push({ id: cn.id, outcome: decided.outcome });
  }
  // SA-839 F2 (MUST): the regulated ledger settles AFTER every document flip above. An unused
  // note is VOID by now, so the settle's sweep counters its reversal before the line is netted to
  // 0 (settling first left its -2 standing on the VOID invoice, and an unvoid then booked 3 of 5).
  await deps.ledger.settleRegulatedLedger(tx, { kind: "INVOICE_ZEROED", invoiceId: id });
  // Status already flipped to VOID by the claim above; return the fresh record.
  const invoice = await tx.invoice.findUnique({ where: { id } });
  return { invoice, sourced: outcomes };
}
