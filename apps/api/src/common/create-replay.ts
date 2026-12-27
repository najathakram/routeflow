import { ConflictException, GoneException } from "@nestjs/common";
import { invoiceCreateFingerprint } from "../invoices/invoice-create-replay";
import type { ApiErrorCode } from "@routeflow/types";
import type { IdempotencyService } from "./idempotency.service";

/**
 * W-3004: the optional Idempotency-Key of a create, with POST /invoices' answers: the same key and body returns the
 * saved row with `replayed`, another body is 409 naming it, a removed row is 410 whatever the body (else the open
 * form could never save). No key: `inTx` just writes.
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
  /** The saved row in the create's response shape, or null when it has since been removed. `more`: what the write kept. */
  load: (id: string, more?: unknown) => Promise<T | null>;
  /** Only when given: a key whose row is gone counts as free (W-3087). Without it, 410 as before. */
  stillThere?: (tx: any, id: string) => Promise<number>;
}) {
  const { idempotency, scope } = o;
  const key = idempotency ? o.key : undefined;
  const tenantId = o.prisma.getTenantId() ?? null;
  const fingerprint = key ? invoiceCreateFingerprint(o.body) : "";

  type Hit = { id: string; changed: boolean; more?: unknown };
  const find = async (tx: any): Promise<Hit | null> => {
    const hit = await idempotency!.check<{ fingerprint: string; id: string; more?: unknown }>(
      key!,
      tenantId,
      scope,
      tx,
    );
    if (!hit || (o.stillThere && !(await o.stillThere(tx, hit.id)))) return null;
    return { id: hit.id, more: hit.more, changed: hit.fingerprint !== fingerprint };
  };
  // Never called inside the create's transaction: `load` reads on its own connection.
  const replay = async ({ id, changed, more }: Hit): Promise<T & { replayed: true }> => {
    const saved = await o.load(id, more);
    if (!saved) throw new GoneException(o.gone);
    if (changed) {
      const { code, idField, message } = o.conflict;
      throw new ConflictException({ code, [idField]: id, message });
    }
    return { ...saved, replayed: true };
  };

  return {
    replay,
    /** A committed replay, else null. Runs before any check the first try's own row would trip. */
    async before() {
      if (!key) return null;
      const hit: Hit | null = await o.prisma.tenantTransaction(find);
      return hit ? replay(hit) : null;
    },
    /** Inside the create's transaction: lock, re-check, `write`, save. `twin` = one got there first. */
    async inTx<W extends { id: string; more?: unknown }>(
      tx: any,
      write: () => Promise<W>,
    ): Promise<W | { twin: Hit }> {
      if (!key) return write();
      await idempotency!.acquireLock(idempotency!.hashFor(key, tenantId, scope), tx);
      const twin = await find(tx);
      if (twin) return { twin };
      const created = await write();
      const { id, more } = created;
      await idempotency!.save(key, tenantId, scope, { fingerprint, id, more }, tx);
      return created;
    },
  };
}
