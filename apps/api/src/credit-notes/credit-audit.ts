import { roundMoney } from "@routeflow/pricing";
import type { AuditRef } from "@routeflow/types";
import { writeAuditEvent } from "../audit/audit-event";
import { auditActorOf, requestAuditActor, type AuditActor } from "../audit/request-actor";
import { currentRequestUserId } from "../tenant/impersonation-context";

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
  | "credit-note.capped"
  | "credit-note.reissued"
  | "credit-note.superseded";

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
    /** A writer handed its actor's id passes noteActor(id); otherwise the request's actor. */
    actor?: AuditActor;
  },
): Promise<void> {
  const now = await readNote(tx, ev.noteId);
  if (!now) throw new Error(`audit: credit note ${ev.noteId} is gone`);
  await writeAuditEvent(tx, {
    tenantId: now.tenantId,
    action: ev.action,
    entity: { type: "CreditNote", id: ev.noteId },
    actor: ev.actor ?? requestAuditActor(),
    before: ev.before,
    after: figures(now),
    refs: ev.refs,
    ...(ev.reason ? { reason: ev.reason } : {}),
    ...(ev.extra ? { extra: ev.extra } : {}),
  });
}

/** SA-535a(2): SUPERSEDED on the old note, REISSUED on the new one, each ref'ing the other (W-1504 PR-3c). */
export async function writeReplacedNoteEventsInTx(
  tx: any,
  old: { id: string; creditNoteNumber: string },
  fresh: { id: string; creditNoteNumber: string },
  extra: Record<string, unknown> = {},
  actor?: AuditActor,
): Promise<void> {
  await writeCreditNoteEventInTx(tx, {
    action: "credit-note.superseded",
    noteId: old.id,
    before: await snapshotCreditNoteInTx(tx, old.id),
    refs: [{ type: "CreditNote", id: fresh.id }],
    extra: { replacedById: fresh.id, replacedByNumber: fresh.creditNoteNumber },
    actor,
  });
  await writeCreditNoteEventInTx(tx, {
    action: "credit-note.reissued",
    noteId: fresh.id,
    before: null, // the new note did not exist before this write (R-1850 nit)
    refs: [{ type: "CreditNote", id: old.id }],
    extra: { replaces: old.id, replacesNumber: old.creditNoteNumber, ...extra },
    actor,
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
  | { cause: "unapply" | "order-settle" | "order-pull-back" | "invoice-void" | "order-release" }
  | { cause: "invoice-edit" };

/**
 * W-1504 PR-3c: the actor of a row whose writer is handed the acting user's id (void with reversal, edit, reissue). The
 * request's own user keeps its role (a platform admin reads as support, R-597); any other id is named as given; none is
 * SYSTEM, as the SA-442 rows stored it.
 */
export function noteActor(actorId: string | null | undefined): AuditActor {
  if (actorId && actorId === currentRequestUserId()) return requestAuditActor();
  return auditActorOf(actorId ? { sub: actorId } : null);
}

/**
 * W-1504 PR-3c: the edit's row (stored EDITED). Before and after are exactly the descriptive fields that changed
 * (reason, expiresAt), as the SA-535a row kept them: the edit never touches a money figure, so it reads none.
 */
export async function writeCreditNoteEditInTx(
  tx: any,
  ev: {
    noteId: string;
    before: Record<string, unknown>;
    after: Record<string, unknown>;
    actor: AuditActor;
  },
): Promise<void> {
  const now = await readNote(tx, ev.noteId);
  if (!now) throw new Error(`audit: credit note ${ev.noteId} is gone`);
  await writeAuditEvent(tx, {
    tenantId: now.tenantId,
    action: "credit-note.edited",
    entity: { type: "CreditNote", id: ev.noteId },
    actor: ev.actor,
    before: ev.before,
    after: ev.after,
    refs: [],
  });
}
