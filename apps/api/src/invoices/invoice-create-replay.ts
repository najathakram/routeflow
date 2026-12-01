import { ConflictException } from "@nestjs/common";
import { createHash } from "crypto";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { IdempotencyService } from "../common/idempotency.service";

/**
 * IF-1a: the optional Idempotency-Key of POST /invoices (the shape of inventory/po-create-guard.ts).
 *
 *  - BEFORE the number: `before()` checks the key in its own short transaction. A committed replay of the same body
 *    returns the stored invoice, re-read; no number is reserved, nothing is written, nothing is sent.
 *  - IN the create transaction: `run()` takes the key lock, checks again (a concurrent twin may have committed while
 *    this request waited), writes, then saves `{ fingerprint, invoiceId }` on the same transaction, so the invoice and
 *    its key commit or roll back together. A twin found here returns the twin's invoice; its own number, reserved
 *    before the transaction (B100), is the gap that trade already accepts.
 *  - The same key with a different body is 409 INVOICE_CREATE_KEY_CONFLICT, before anything is written.
 *  - No key (or no IdempotencyService): exactly today's create.
 */
const SCOPE = "invoiceCreate";

interface Stored {
  fingerprint: string;
  invoiceId: string;
}

/** The response shape of POST /invoices (create()'s include), read again for a replay. */
const CREATED_INCLUDE = {
  customer: { select: { id: true, businessName: true } },
  items: true,
  payments: true,
} as const;

const stable = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v ?? null);
};

/** sha256 of the request body, key order and undefined fields ignored. */
export function invoiceCreateFingerprint(body: object): string {
  return createHash("sha256").update(stable(body)).digest("hex");
}

type Db = {
  tenantTransaction: (fn: (tx: any) => Promise<any>) => Promise<any>;
  forTenant: () => any;
  getTenantId: () => string | null | undefined;
};

export function invoiceCreateReplay(
  idempotency: IdempotencyService | undefined,
  prisma: Db,
  rawKey: string | undefined,
  body: object,
) {
  const key = rawKey?.trim();
  const idem = key ? idempotency : undefined;
  const tenantId = prisma.getTenantId() ?? null;
  const fingerprint = idem ? invoiceCreateFingerprint(body) : "";
  const storedId = (hit: Stored | null): string | null => {
    if (!hit) return null;
    if (hit.fingerprint !== fingerprint) {
      throw new ConflictException({
        code: API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT,
        message: "That Idempotency-Key was already used for a different invoice.",
      });
    }
    return hit.invoiceId;
  };
  const load = (id: string) =>
    prisma.forTenant().invoice.findUnique({ where: { id }, include: CREATED_INCLUDE });

  let replayed = false;
  return {
    /** True once a replay was returned (before or in the transaction): the caller must not send it again. */
    get replayed(): boolean {
      return replayed;
    },

    /** The stored invoice for a committed replay, else null. Runs before any number is reserved. */
    async before(): Promise<unknown> {
      if (!idem || !key) return null;
      const id = storedId(
        await prisma.tenantTransaction((tx) => idem.check<Stored>(key, tenantId, SCOPE, tx)),
      );
      if (id) replayed = true;
      return id ? load(id) : null;
    },

    /** The create transaction: lock, re-check, `write`, save. Returns the new invoice or the twin's. */
    async run<T extends { id: string }>(write: (tx: any) => Promise<T>): Promise<T> {
      const out: { twin?: string; created?: T } = await prisma.tenantTransaction(async (tx) => {
        if (idem && key) {
          await idem.acquireLock(idem.hashFor(key, tenantId, SCOPE), tx);
          const twin = storedId(await idem.check<Stored>(key, tenantId, SCOPE, tx));
          if (twin) return { twin };
        }
        const created = await write(tx);
        if (idem && key) {
          await idem.save(key, tenantId, SCOPE, { fingerprint, invoiceId: created.id }, tx);
        }
        return { created };
      });
      if (out.created) return out.created;
      replayed = true;
      return load(out.twin as string);
    },
  };
}
