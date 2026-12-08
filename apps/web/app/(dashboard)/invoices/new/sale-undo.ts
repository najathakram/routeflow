import type { ToastData } from "@routeflow/ui/web";

type Toast = (t: Omit<ToastData, "id">) => unknown;

/** What the sale's reply says about money: an applied credit or a paid amount means the sale cannot go back to a draft. */
function recordedPayment(inv: object, body: { appliedCreditNotes?: unknown[] }): boolean {
  const paid = Number((inv as { amountPaid?: unknown }).amountPaid ?? 0);
  return paid > 0 || (body.appliedCreditNotes?.length ?? 0) > 0;
}

/**
 * W-1870 F13: the success toast's Undo, which reverts the new invoice to a draft. Offered only when the sale
 * recorded no payment (the server refuses a revert once one exists). The page unmounts after `router.push`, so the
 * result is toasted from the promise, never from a per-call callback.
 */
export function saleUndoAction(
  inv: { id: string },
  body: { appliedCreditNotes?: unknown[] },
  revert: (id: string) => Promise<unknown>,
  toast: Toast,
): { action?: { label: string; onClick: () => void } } {
  if (recordedPayment(inv, body)) return {};
  return {
    action: {
      label: "Undo",
      onClick: () => {
        void revert(inv.id).then(
          () => toast({ title: "Sale undone: the invoice is a draft again", variant: "success" }),
          (e: unknown) =>
            toast({
              title: "Could not undo the sale",
              description: e instanceof Error ? e.message : undefined,
              variant: "error",
            }),
        );
      },
    },
  };
}
