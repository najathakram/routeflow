import type { ToastData } from "@routeflow/ui/web";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { isOpenInvoiceStatus } from "@/lib/open-invoice-status";

type Toast = (t: Omit<ToastData, "id">) => unknown;

/**
 * Whether the server would take this sale back to a draft. The saved invoice page's "Revert to draft" rule: an open
 * status (`isOpenInvoiceStatus`) that is not PARTIAL, with no payment or credit applied. A deliver-later sale or a
 * saved draft comes back as DRAFT, and a reply with no status is not offered, so Undo is never a button that 400s.
 */
function canRevert(
  inv: { status?: string; amountPaid?: unknown },
  body: { appliedCreditNotes?: unknown[]; inlineReturn?: unknown },
): boolean {
  const paid = Number(inv.amountPaid ?? 0);
  return (
    isOpenInvoiceStatus(inv.status) &&
    inv.status !== "PARTIAL" &&
    !(paid > 0) &&
    !body.inlineReturn && // W-3736: its credit pays this invoice
    (body.appliedCreditNotes?.length ?? 0) === 0
  );
}

/**
 * W-1870 F13: the success toast's Undo, which moves the new invoice back to a draft. The page unmounts after
 * `router.push`, so the result is toasted from the promise, never from a per-call callback.
 */
/** The HTTP status of a failed call, read without touching its message. */
const statusOf = (e: unknown): number | undefined =>
  (e as { response?: { status?: number } } | null)?.response?.status;

export function saleUndoAction(
  inv: { id: string; status?: string; amountPaid?: unknown },
  body: { appliedCreditNotes?: unknown[]; inlineReturn?: unknown },
  revert: (id: string) => Promise<unknown>,
  toast: Toast,
  open: (path: string) => void,
): { action?: { label: string; onClick: () => void } } {
  if (!canRevert(inv, body)) return {};
  return {
    action: {
      label: "Undo",
      onClick: () => {
        void revert(inv.id).then(
          () => toast({ title: "Invoice moved back to draft.", variant: "success" }),
          (e: unknown) =>
            toast({
              title: "Could not move the invoice back to draft",
              description: genericToastCopy(
                e,
                "It may have a payment, or it changed after you saved it. Check the invoice.",
              ),
              variant: "error",
              // A deleted invoice (404) has nothing to open.
              ...(statusOf(e) === 404
                ? {}
                : {
                    action: { label: "Open invoice", onClick: () => open(`/invoices/${inv.id}`) },
                  }),
            }),
        );
      },
    },
  };
}
