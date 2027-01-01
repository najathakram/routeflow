import { API_ERROR_CODES } from "../common/api-error-codes";
import { keyedCreate } from "../common/keyed-create";
import type { PrismaService } from "../prisma/prisma.service";
import { deliverInvoice } from "./invoice-create-replay";

/** What a create of an invoice answers with, so a repeat gives the same. */
export const SAVED_INVOICE = {
  customer: { select: { id: true, businessName: true, email: true, phone: true, mobile: true } },
  items: true,
  payments: true,
} as const;

/** W-3715: `keyedCreate` for the doors that make an invoice: split, duplicate and an estimate's convert. */
export function keyedInvoice({
  send,
  prisma,
  ...o
}: Pick<Parameters<typeof keyedCreate>[0], "idempotency" | "key" | "scope" | "body" | "make"> & {
  prisma: PrismaService;
  /** Only for a create that also sends: a first try that stopped after its save is sent now. */
  send?: (id: string, seen?: { expectedUpdatedAt?: string }) => Promise<any>;
}) {
  let madeAt: string | undefined;
  const live = (id: string) =>
    prisma.forTenant().invoice.findFirst({
      where: { id, status: { not: "VOID" } },
      include: SAVED_INVOICE,
    });
  return keyedCreate({
    ...o,
    prisma,
    what: "invoice",
    idField: "savedInvoiceId",
    codes: {
      conflict: API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT,
      gone: API_ERROR_CODES.INVOICE_REPLAY_TARGET_REMOVED,
    },
    keep: async ({ id, taxBasis }, tx) => {
      const row = await tx.invoice.findUnique({ where: { id } }); // after every write of the create
      return { taxBasis, updatedAt: row?.updatedAt };
    },
    load: async (id, more) => {
      const kept = more as { taxBasis?: object; updatedAt?: string };
      madeAt = kept.updatedAt;
      const saved = await live(id);
      return saved && { ...saved, ...(kept.taxBasis && { taxBasis: kept.taxBasis }) };
    },
    finish: async (saved) => {
      const repeat = { replayed: true, committedReplay: true, madeAt, live };
      return deliverInvoice(repeat, saved, !!send, send!);
    },
  });
}
