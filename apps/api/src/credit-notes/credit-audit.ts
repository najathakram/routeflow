import { roundMoney } from "@routeflow/pricing";
import type { AuditRef } from "@routeflow/types";
import { writeAuditEvent } from "../audit/audit-event";
import { requestAuditActor } from "../audit/request-actor";

/**
 * W-1504 PR-3b (R6): one `credit-note.*` row on the note itself, in the caller's transaction (a failed insert rolls the
 * write back, L-202). Before and after are the note's figures `{status, amount, amountUsed, remaining}`; `remaining` is
 * `amount - amountUsed`, rounded, the same headroom applyCreditInTx spends.
 *
 * The note is read in raw SQL: a read of its own, outside the `creditNote` delegate the B1052 race specs pause on.
 */

export type CreditNoteFigures = {
  status: string;
  amount: number;
  amountUsed: number;
  remaining: number;
};

export type CreditNoteAction =
  | "credit-note.created"
  | "credit-note.applied"
  | "credit-note.unapplied"
  | "credit-note.cancelled"
  | "credit-note.voided"
  | "credit-note.capped";

type NoteRow = { tenantId: string; status: string; amount: unknown; amountUsed: unknown };

async function readNote(tx: any, id: string): Promise<NoteRow | null> {
  const rows: NoteRow[] =
    await tx.$queryRaw`SELECT "tenantId", status::text AS status, amount, "amountUsed" FROM "CreditNote" WHERE id = ${id}`;
  return rows[0] ?? null;
}

const figures = (n: NoteRow): CreditNoteFigures => {
  const amount = roundMoney(Number(n.amount));
  const amountUsed = roundMoney(Number(n.amountUsed));
  return { status: n.status, amount, amountUsed, remaining: roundMoney(amount - amountUsed) };
};

/** The note's figures now, in this transaction (null: no such note). Take it before the write it describes. */
export async function snapshotCreditNoteInTx(
  tx: any,
  id: string,
): Promise<CreditNoteFigures | null> {
  const n = await readNote(tx, id);
  return n ? figures(n) : null;
}

/** The note's row: after is read here, once the write is done. */
export async function writeCreditNoteEventInTx(
  tx: any,
  ev: {
    action: CreditNoteAction;
    noteId: string;
    before: CreditNoteFigures | null;
    refs: AuditRef[];
    reason?: string | null;
    extra?: Record<string, unknown>;
  },
): Promise<void> {
  const now = await readNote(tx, ev.noteId);
  if (!now) throw new Error(`audit: credit note ${ev.noteId} is gone`);
  await writeAuditEvent(tx, {
    tenantId: now.tenantId,
    action: ev.action,
    entity: { type: "CreditNote", id: ev.noteId },
    actor: requestAuditActor(),
    before: ev.before,
    after: figures(now),
    refs: ev.refs,
    ...(ev.reason ? { reason: ev.reason } : {}),
    ...(ev.extra ? { extra: ev.extra } : {}),
  });
}

/** A new note's refs: the invoice it credits, the return it refunds, the note it replaces (each when there is one). */
export const sourceRefs = (s: {
  invoiceId?: string | null;
  returnId?: string | null;
  replaces?: string | null;
}): AuditRef[] => [
  ...(s.invoiceId ? [{ type: "Invoice", id: s.invoiceId }] : []),
  ...(s.returnId ? [{ type: "Return", id: s.returnId }] : []),
  ...(s.replaces ? [{ type: "CreditNote", id: s.replaces }] : []),
];

/** What a restore of an applied note writes: its own `unapplied` row (with why), or none when the enclosing event's row covers it. */
export type RestoreRow =
  | "enclosing"
  | { cause: "unapply" | "order-settle" | "order-pull-back" | "invoice-void" | "order-release" };
