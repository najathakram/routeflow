"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Download, Printer, Send } from "lucide-react";
import { Button, useToast } from "@routeflow/ui/web";
import { API_ERROR_CODES } from "@routeflow/types";
import { useCreditMemoPdf, useEmailCreditMemo, type CreditNote } from "@/lib/api/credit-notes";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { isAccountAdmin } from "@/lib/auth";
import { useAuth } from "@/lib/auth-context";
import { noResponse } from "@/lib/credit-note-error-copy";
import { downloadCsvBlob } from "@/lib/export";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { printPdfBlob } from "@/lib/print-pdf-blob";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { offerOpenPdf } from "@/lib/use-print-invoice";

/**
 * W-3658: a credit memo's Email, Print and PDF, in the invoice page's order. Only a press sends, "emailed" is said only
 * for the server's success, and every error line is ours (the server's text is never read). A void memo is not emailed.
 */
export function CreditMemoPaperActions({
  memo,
}: {
  memo: Pick<CreditNote, "id" | "creditNoteNumber" | "status">;
}) {
  const router = useRouter();
  const { toast } = useToast();
  const { user } = useAuth();
  const denied = useDeniedGroups(); // the send door is FINANCE-gated; print and PDF are open to order staff
  const email = useEmailCreditMemo();
  const print = useCreditMemoPdf();
  const download = useCreditMemoPdf();

  const emailFailed = (err: unknown) => {
    const code = (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code;
    const noSetup = code === API_ERROR_CODES.EMAIL_NOT_CONFIGURED;
    const admin = isAccountAdmin(user);
    ownedErrorToast(toast, err, () => {
      if (noSetup) {
        return {
          title: "Email isn't set up yet",
          description: admin
            ? "Opening Email settings so you can configure it…"
            : "Ask an account admin to set up email.",
          variant: "error",
        };
      }
      if (code === API_ERROR_CODES.INVOICE_RECIPIENT_MISSING) {
        return {
          title: "No email on file",
          description: "Add an email address to this customer first.",
          variant: "error",
        };
      }
      return {
        title: noResponse(err) ? "Email not confirmed" : "Credit memo not emailed",
        description:
          code === API_ERROR_CODES.CREDIT_NOTE_VOID_NOT_EDITABLE
            ? "This credit memo is void, so it wasn't emailed."
            : genericToastCopy(err),
        variant: "error",
      };
    });
    if (noSetup && admin) router.push("/settings?tab=email");
  };

  const handleEmail = () =>
    email.mutate(memo.id, {
      onSuccess: (res) =>
        toast({
          title: "Credit memo emailed",
          description: res.warning
            ? `Sent to ${res.sentTo} through RouteFlow's mail service, because your own email couldn't send. Check Settings → Email.`
            : `Sent to ${res.sentTo}.`,
          variant: res.warning ? "warning" : "success",
        }),
      onError: emailFailed,
    });

  const handlePrint = () =>
    print.mutate(memo.id, {
      onSuccess: (blob) => {
        printPdfBlob(blob);
        offerOpenPdf(toast, blob, 0, 1);
      },
      onError: (err) =>
        ownedErrorToast(toast, err, () => ({
          title: "Could not print the credit memo",
          description: "Try again.",
          variant: "error",
        })),
    });

  const handleDownload = () =>
    download.mutate(memo.id, {
      onSuccess: (blob) => downloadCsvBlob(`${memo.creditNoteNumber}.pdf`, blob),
      onError: (err) =>
        ownedErrorToast(toast, err, () => ({
          title: "Failed to generate PDF",
          description: "Please try again.",
          variant: "error",
        })),
    });

  return (
    <>
      {memo.status !== "VOID" && !denied.includes("FINANCE") && (
        <Button
          size="sm"
          variant="secondary"
          leftIcon={<Send className="h-3.5 w-3.5" />}
          onClick={handleEmail}
          loading={email.isPending}
        >
          Email credit memo
        </Button>
      )}
      <Button
        size="sm"
        variant="secondary"
        leftIcon={<Printer className="h-3.5 w-3.5" />}
        onClick={handlePrint}
        loading={print.isPending}
      >
        Print
      </Button>
      <Button
        size="sm"
        variant="secondary"
        leftIcon={<Download className="h-3.5 w-3.5" />}
        onClick={handleDownload}
        loading={download.isPending}
      >
        PDF
      </Button>
    </>
  );
}
