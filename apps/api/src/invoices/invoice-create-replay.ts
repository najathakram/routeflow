import { ConflictException, GoneException } from "@nestjs/common";
import { createHash } from "crypto";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { IdempotencyService } from "../common/idempotency.service";
import { sendAfterCommit } from "./send-after-commit";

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
 *  - R-635 M1 / R-633: a key whose invoice has since been deleted or voided is 410 INVOICE_REPLAY_TARGET_REMOVED.
 *    `before()` finds it, so it writes nothing and reserves no number (a client retries with a new key).
 *  - W-3296: the key has no age limit in `before()` for an unchanged body whose invoice is still live. Any other key
 *    older than 24 h creates, with no 409 and no 410.
 *  - R-635 M2 (`deliver`): a create-and-send replay found by `before()` sends the invoice when it is still DRAFT (the
 *    first request's send failed after its commit, row 466); `markSent` re-checks the status under its lock. A twin
 *    found in `run()` is never sent here: its own request, still running, sends it.
 *  - No key (or no IdempotencyService): exactly today's create.
 */
const SCOPE = "invoiceCreate";

interface Stored {
  fingerprint: string;
  invoiceId: string;
  /** The draft's last change when its create finished; absent on keys saved before W-3296. */
  updatedAt?: string;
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

type Saved = { id: string; status?: string; updatedAt?: Date };
type Send<R> = (id: string, seen?: { expectedUpdatedAt?: string }) => Promise<R>;

/** Row 466 and R-635 M2: the send step and the answer of every create that makes an invoice (W-3715: one rule). */
export function deliverInvoice<T extends Saved, R>(
  repeat: {
    replayed: boolean;
    /** Found before this request wrote; a twin still running sends its own. */
    committedReplay: boolean;
    /** The draft's last change when its create finished. */
    madeAt?: string;
    live: (id: string) => Promise<any>;
  },
  invoice: T,
  send: boolean | undefined,
  sendInvoice: Send<R>,
): Promise<R> | T {
  const { replayed, committedReplay, madeAt, live } = repeat;
  const unsent = committedReplay && invoice.status === "DRAFT";
  const moved = !!madeAt && +new Date(madeAt) !== +invoice.updatedAt!;
  const go = send && (!replayed || (unsent && !moved));
  const seen = { expectedUpdatedAt: madeAt };
  // W-3358: the first press, still running, sent it meanwhile: answer as for an invoice already sent.
  const won = async (e: any): Promise<R> => {
    const now = e.response?.code === API_ERROR_CODES.INVOICE_STALE && (await live(invoice.id));
    if (now && now.status !== "DRAFT") return now as R;
    throw e;
  };
  const out = go
    ? sendAfterCommit({ invoiceId: invoice.id }, () => sendInvoice(invoice.id, seen).catch(won))
    : invoice;
  // W-2754: the client says "already saved" instead of claiming a new invoice.
  if (!replayed) return out;
  // W-3358: saved again since its create, so the page opens it instead of saving its older form over it.
  const changedSince = moved && (!send || unsent); // a sent one was moved by its own send
  return Promise.resolve(out as R).then((answer) => ({
    ...answer,
    replayed: true,
    ...(changedSince && { changedSince }),
  }));
}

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
        savedInvoiceId: hit.invoiceId, // never `invoiceId`: the clients read that as "this request was saved"
        message: "That Idempotency-Key was already used for a different invoice.",
      });
    }
    madeAt = hit.updatedAt;
    return hit.invoiceId;
  };
  const live = async (id: string) => {
    const inv = await prisma
      .forTenant()
      .invoice.findUnique({ where: { id }, include: CREATED_INCLUDE });
    return inv && inv.status !== "VOID" ? inv : null;
  };
  /** A key older than a day: a draft someone changed since is theirs, and a sent invoice only answers Save and send. */
  const untouched = async (hit: Stored) => {
    const inv = await live(hit.invoiceId);
    if (inv?.status !== "DRAFT") return (body as { send?: boolean }).send ? inv : null;
    return inv.updatedAt.toISOString() === hit.updatedAt ? inv : null;
  };
  const load = async (id: string) => {
    const inv = await live(id);
    if (inv) return inv;
    throw new GoneException({
      code: API_ERROR_CODES.INVOICE_REPLAY_TARGET_REMOVED,
      message:
        "The invoice this Idempotency-Key created has been deleted or voided. Retry with a new key.",
    });
  };

  let replayed = false;
  let committedReplay = false;
  let madeAt: string | undefined;
  return {
    /** The stored invoice for a committed replay, else null. Runs before any number is reserved. */
    async before() {
      if (!idem || !key) return null;
      const { old, recent } = await prisma.tenantTransaction(async (tx) => {
        const old = await idem.check<Stored>(key, tenantId, SCOPE, tx, new Date(0));
        return { old, recent: old && (await idem.check<Stored>(key, tenantId, SCOPE, tx)) };
      });
      if (!old) return null;
      const inv = recent
        ? await load(storedId(recent) as string)
        : old.fingerprint === fingerprint
          ? await untouched(old)
          : null;
      if (!inv) return null;
      replayed = committedReplay = true;
      return inv;
    },

    /** The send step of create-and-send, after the commit. Returns what POST /invoices answers. */
    deliver<T extends Saved, R>(invoice: T, send: boolean | undefined, sendInvoice: Send<R>) {
      const repeat = { replayed, committedReplay, madeAt, live };
      return deliverInvoice(repeat, invoice, send, sendInvoice);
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
          const row = await tx.invoice.findUnique({ where: { id: created.id } }); // after every write above
          const hit = { fingerprint, invoiceId: created.id, updatedAt: row?.updatedAt };
          await idem.save(key, tenantId, SCOPE, hit, tx);
        }
        return { created };
      });
      if (out.created) return out.created;
      replayed = true;
      return load(out.twin as string);
    },
  };
}
