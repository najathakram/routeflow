"use client";

import { useRouter } from "next/navigation";
import { useToast } from "@routeflow/ui/web";
import { useDuplicateInvoice } from "@/lib/api/invoices";
import { pressAgainCopy } from "@/lib/create-key";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";

/**
 * The invoice page's "Duplicate" action (B644). It asks the SERVER to duplicate — the web never rebuilds
 * a line — then opens the new DRAFT.
 *
 * No error handler here on purpose (but for a lost answer, W-3715): the server refuses an order-linked invoice (400) and a unit line
 * (409 UNIT_AWARE_LINE), and the global MutationCache handler (app/providers.tsx) already shows the
 * server's own message once for any code it does not handle. A toast here would show it twice (B594).
 * A second click while one duplicate is in flight is ignored, so a double-click cannot make two copies.
 */
export function useDuplicateInvoiceAction() {
  const router = useRouter();
  const { toast } = useToast();
  const duplicate = useDuplicateInvoice();
  const rw = useRestrictionWarningRetry(); // row 510: the copy is a new sale, re-judged

  const run = (invoiceId: string) => {
    if (duplicate.isPending) return;
    duplicate.mutate(rw.attach(invoiceId), {
      onSuccess: (copy) => {
        toast({
          title: "Invoice duplicated",
          description: copy.replayed
            ? `Your first try was saved as invoice ${copy.invoiceNumber}.`
            : `New invoice ${copy.invoiceNumber} created as a draft.`,
          variant: "success",
        });
        router.push(`/invoices/${copy.id}`);
      },
      // Row 510: a restricted product on the copy opens the warning dialog; anything else keeps the global toast.
      onError: (err) => {
        if (rw.handle(err, () => run(invoiceId)) || !outcomeUnknown(err)) return;
        const description = pressAgainCopy("Duplicate");
        ownedErrorToast(toast, err, () => ({
          title: "Copy not confirmed",
          description,
          variant: "error",
        }));
      },
    });
  };

  return { duplicate: run, isPending: duplicate.isPending, dialog: rw.dialog };
}
