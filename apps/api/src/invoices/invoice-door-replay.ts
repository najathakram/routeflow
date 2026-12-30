import { API_ERROR_CODES } from "../common/api-error-codes";
import { createReplay } from "../common/create-replay";
import type { IdempotencyService } from "../common/idempotency.service";
import type { PrismaService } from "../prisma/prisma.service";
import { sendAfterCommit } from "./send-after-commit";

/** Puts a write of the create's own transaction under the request's key; `unkeyed` is today's plain write. */
export type Keyed = (write: (tx: any) => Promise<any>) => (tx: any) => Promise<any>;
export const unkeyed: Keyed = (write) => write;

/**
 * W-3715: the optional Idempotency-Key of "Split into invoice" and "Duplicate". The look comes before the maker runs,
 * because the first try's own invoice would fail its checks ("asks more than is left").
 */
export async function keyedInvoice(o: {
  prisma: PrismaService;
  idempotency?: IdempotencyService;
  key?: string;
  scope: string;
  body: object;
  make: (keyed: Keyed) => Promise<any>;
  /** Only for a create that also sends: a first try that stopped after its save is sent now. */
  send?: (id: string) => Promise<any>;
}) {
  if (!o.key) return o.make(unkeyed);
  const replay = createReplay<any>({
    ...o,
    conflict: {
      code: API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT,
      idField: "savedInvoiceId",
      message: "That Idempotency-Key was already used for a different invoice.",
    },
    gone: {
      code: API_ERROR_CODES.INVOICE_REPLAY_TARGET_REMOVED,
      message:
        "The invoice this Idempotency-Key created has been deleted or voided. Retry with a new key.",
    },
    // `more`: the tax note of an estimate's convert, which is on no row.
    load: async (id, more) => {
      const saved = await o.prisma.forTenant().invoice.findFirst({
        where: { id, status: { not: "VOID" } },
        include: {
          customer: {
            select: { id: true, businessName: true, email: true, phone: true, mobile: true },
          },
          items: true,
          payments: true,
        },
      });
      return saved && { ...saved, ...(more ? { taxBasis: more } : {}) };
    },
  });
  const saved = await replay.before();
  if (saved) {
    if (!o.send || saved.status !== "DRAFT") return saved;
    const sent = await sendAfterCommit({ invoiceId: saved.id }, () => o.send!(saved.id));
    return { ...sent, replayed: true };
  }
  const made = await o.make(
    (write) => (tx) =>
      replay.inTx(tx, async () => {
        const created = await write(tx);
        return created.taxBasis ? { ...created, more: created.taxBasis } : created;
      }),
  );
  // A twin is sent by its own request, which is still running.
  if (made.twin) return replay.replay(made.twin);
  const { more: _more, ...created } = made;
  return created;
}
