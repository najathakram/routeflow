import { API_ERROR_CODES } from "../common/api-error-codes";
import { keyedCreate } from "../common/keyed-create";
import type { PrismaService } from "../prisma/prisma.service";
import { sendAfterCommit } from "./send-after-commit";

/** W-3715: `keyedCreate` for the doors that make an invoice: split, duplicate and an estimate's convert. */
export function keyedInvoice({
  send,
  prisma,
  ...o
}: Pick<Parameters<typeof keyedCreate>[0], "idempotency" | "key" | "scope" | "body" | "make"> & {
  prisma: PrismaService;
  /** Only for a create that also sends: a first try that stopped after its save is sent now. */
  send?: (id: string) => Promise<any>;
}) {
  return keyedCreate({
    ...o,
    prisma,
    what: "invoice",
    idField: "savedInvoiceId",
    codes: {
      conflict: API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT,
      gone: API_ERROR_CODES.INVOICE_REPLAY_TARGET_REMOVED,
    },
    keep: (created) => created.taxBasis,
    load: async (id, taxBasis) => {
      const saved = await prisma.forTenant().invoice.findFirst({
        where: { id, status: { not: "VOID" } },
        include: {
          customer: {
            select: { id: true, businessName: true, email: true, phone: true, mobile: true },
          },
          items: true,
          payments: true,
        },
      });
      return saved && { ...saved, ...(taxBasis ? { taxBasis } : {}) };
    },
    finish: async (saved) =>
      send && saved.status === "DRAFT"
        ? sendAfterCommit({ invoiceId: saved.id }, () => send(saved.id))
        : saved,
  });
}
