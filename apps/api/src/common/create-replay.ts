import { ConflictException, GoneException } from "@nestjs/common";
import { invoiceCreateFingerprint } from "../invoices/invoice-create-replay";
import type { ApiErrorCode } from "@routeflow/types";
import type { IdempotencyService } from "./idempotency.service";

/**
 * W-3004: the optional Idempotency-Key of a create, with POST /invoices' answers: the same key and body returns the
 * saved row with `replayed`, another body is 409 naming it, a removed row is 410. No key: `inTx` just writes.
 */
export function createReplay<T extends object>(o: {
  prisma: {
    tenantTransaction: (fn: (tx: any) => Promise<any>) => Promise<any>;
    getTenantId: () => string | null | undefined;
  };
  idempotency?: IdempotencyService;
  key?: string;
  scope: string;
  body: object;
  /** `idField` is how the 409 body names the saved row. */
  conflict: { code: ApiErrorCode; idField: string; message: string };
  gone: { code: ApiErrorCode; message: string };
  /** The saved row in the create's response shape, or null when it has since been removed. */
  load: (id: string) => Promise<T | null>;
}) {
  const { idempotency, scope } = o;
  const key = idempotency ? o.key : undefined;
  const tenantId = o.prisma.getTenantId() ?? null;
  const fingerprint = key ? invoiceCreateFingerprint(o.body) : "";

  const find = async (tx: any): Promise<string | null> => {
    const hit = await idempotency!.check<{ fingerprint: string; id: string }>(
      key!,
      tenantId,
      scope,
      tx,
    );
    if (!hit) return null;
    if (hit.fingerprint !== fingerprint) {
      const { code, idField, message } = o.conflict;
      throw new ConflictException({ code, [idField]: hit.id, message });
    }
    return hit.id;
  };
  const replay = async (id: string): Promise<T & { replayed: true }> => {
    const saved = await o.load(id);
    if (!saved) throw new GoneException(o.gone);
    return { ...saved, replayed: true };
  };

  return {
    replay,
    /** A committed replay, else null. Runs before any check the first try's own row would trip. */
    async before() {
      if (!key) return null;
      const id: string | null = await o.prisma.tenantTransaction(find);
      return id ? replay(id) : null;
    },
    /** Inside the create's transaction: lock, re-check, `write`, save. `twinId` = a twin got there first. */
    async inTx<W extends { id: string }>(
      tx: any,
      write: () => Promise<W>,
    ): Promise<W | { twinId: string }> {
      if (!key) return write();
      await idempotency!.acquireLock(idempotency!.hashFor(key, tenantId, scope), tx);
      const twinId = await find(tx);
      if (twinId) return { twinId };
      const created = await write();
      await idempotency!.save(key, tenantId, scope, { fingerprint, id: created.id }, tx);
      return created;
    },
  };
}
