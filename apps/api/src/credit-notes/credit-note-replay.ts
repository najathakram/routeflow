import { ConflictException } from "@nestjs/common";
import type { IdempotencyService } from "../common/idempotency.service";
import { invoiceCreateFingerprint as bodyFingerprint } from "../invoices/invoice-create-replay";
import { IDEMPOTENCY_KEY_CONFLICT } from "../common/api-error-codes";

/**
 * IF-2c0 (invoice-first decision 2026-12-01, PR 14): the optional Idempotency-Key of credit-note create and apply.
 *
 *  - `before()` (create only): the key lock and check in their own short READ COMMITTED transaction, before the
 *    credit-note number is reserved, so a committed replay burns no number and writes nothing.
 *  - `inTx()`: inside the writer's SERIALIZABLE transaction, AFTER its own row locks: the key lock, then the check. A
 *    twin found here is the answer; nothing is written.
 *  - `save()`: the key row on the same transaction as the write (they commit or roll back together), through
 *    `saveOrThrow`: a twin that committed while this transaction waited raises 40001, and the writer's own retry
 *    re-runs with a fresh snapshot that finds it (see IdempotencyService.saveOrThrow).
 *  - The same key with a different body is 409 IDEMPOTENCY_KEY_CONFLICT, before anything is written.
 *  - No key (or no IdempotencyService): every step is a no-op, exactly today's writer.
 *
 * Apply is keyed per credit note (`creditNoteApply:<id>`), so one key on two notes is two applies.
 */
export const CREDIT_NOTE_CREATE_SCOPE = "creditNoteCreate";
export const creditNoteApplyScope = (creditNoteId: string) => `creditNoteApply:${creditNoteId}`;

type Stored<T> = T & { fingerprint: string };

export function creditNoteReplay<T extends object>(
  idempotency: IdempotencyService | undefined,
  tenantId: string | null,
  rawKey: string | undefined,
  scope: string,
  body: object,
  conflictMessage: string,
) {
  const key = rawKey?.trim();
  const idem = key ? idempotency : undefined;
  const fingerprint = idem ? bodyFingerprint(body) : "";
  const match = (hit: Stored<T> | null): T | null => {
    if (!hit) return null;
    if (hit.fingerprint !== fingerprint) {
      const { creditNoteId, invoiceId } = hit as { creditNoteId?: string; invoiceId?: string };
      throw new ConflictException({
        code: IDEMPOTENCY_KEY_CONFLICT,
        ...(creditNoteId && { savedCreditNoteId: creditNoteId }),
        ...(invoiceId && { savedInvoiceId: invoiceId }), // of an apply
        message: conflictMessage,
      });
    }
    return hit;
  };
  const lockAndCheck = async (tx: any) => {
    if (!idem || !key) return null;
    await idem.acquireLock(idem.hashFor(key, tenantId, scope), tx);
    return match(await idem.check<Stored<T>>(key, tenantId, scope, tx));
  };

  return {
    /** A committed replay's stored value, else null. Its own short transaction. */
    before(db: { tenantTransaction: (fn: (tx: any) => Promise<any>) => Promise<any> }) {
      return idem
        ? (db.tenantTransaction(lockAndCheck) as Promise<T | null>)
        : Promise.resolve(null);
    },
    /** Inside the writer's transaction, after its own locks: a twin's stored value, else null. */
    inTx: lockAndCheck,
    /** Records `value` under the key on the writer's transaction. Fails closed. */
    async save(tx: any, value: T) {
      if (!idem || !key) return;
      await idem.saveOrThrow(key, tenantId, scope, { ...value, fingerprint }, tx);
    },
  };
}
