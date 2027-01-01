"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import { SavedTryNotice } from "@/components/SavedTryNotice";
import {
  changedTry,
  FIRST_TRY_SAVED,
  isSpentKey,
  type SavedTry,
  useNoticeWait,
} from "@/lib/create-key";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { useCreateRecurringInvoice } from "@/lib/api/invoices";
import { RecurringInvoiceForm } from "../_components/RecurringInvoiceForm";

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function NewRecurringInvoicePage() {
  const router = useRouter();
  const { setTitle } = usePageTitle();
  const { toast } = useToast();
  const createRecurring = useCreateRecurringInvoice();
  const [firstTry, setFirstTry] = React.useState<SavedTry | null>(null);
  const { waiting, waitFor, pressed } = useNoticeWait(true);

  React.useEffect(() => {
    setTitle("New recurring template");
  }, [setTitle]);

  return (
    <div className="space-y-5 p-6">
      <h2 className="text-2xl font-bold text-navy">New recurring template</h2>

      <RecurringInvoiceForm
        mode="create"
        isPending={createRecurring.isPending || waiting}
        submitLabel="Create template"
        onSubmit={(dto) => {
          setFirstTry(null);
          pressed.current = document.activeElement as HTMLElement;
          createRecurring.mutate(dto, {
            onSuccess: (made) => {
              toast({
                title: made.replayed
                  ? "Recurring template was already saved"
                  : "Recurring template created",
                description: made.replayed ? FIRST_TRY_SAVED : undefined,
                variant: "success",
              });
              router.push("/invoices/recurring");
            },
            onError: (err: any) => {
              if (outcomeUnknown(err)) return; // the hook says it, also when this page is left
              if (isSpentKey(err)) {
                // no amount: a template has no total of its own
                void waitFor(
                  changedTry(err, 0, (id) => ({
                    href: `/invoices/recurring/${id}/edit`,
                    text: "Open the saved template",
                  })),
                ).then(setFirstTry);
                return;
              }
              toast({
                title: "Failed to create template",
                description: err?.response?.data?.message ?? "Please try again.",
                variant: "error",
              });
            },
          });
        }}
      />
      {firstTry && <SavedTryNotice saved={firstTry} />}
    </div>
  );
}
