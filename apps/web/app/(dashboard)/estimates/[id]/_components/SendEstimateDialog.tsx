"use client";

import * as React from "react";
import Link from "next/link";
import { Send } from "lucide-react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { API_ERROR_CODES } from "@routeflow/types";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";
import { useEmailEstimate, type Estimate } from "@/lib/api/estimates";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { displayEmail, fmtDate } from "@/lib/formatting";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";
import { ownedErrorToast } from "@/lib/read-only-refusal";

type EmailableEstimate = Pick<Estimate, "id" | "estimateNumber" | "updatedAt" | "customer">;

/**
 * W-2474: Email estimate. To starts as the address on file and may be changed for this one send only by a viewer who
 * holds FINANCE (the server refuses anyone else). The estimate is emailed as a PDF and marked sent only when the email
 * is delivered; the request carries the `updatedAt` this page read, so a stale page can never email a changed estimate.
 */
export function SendEstimateDialog({
  estimate,
  open,
  onClose,
}: {
  estimate: EmailableEstimate;
  open: boolean;
  onClose: () => void;
}) {
  const emailEstimate = useEmailEstimate();
  const { toast } = useToast();
  const focus = useFocusReturn(undefined, { focusFirst: true });
  const canType = !useDeniedGroups().includes("FINANCE");
  const onFile = displayEmail(estimate.customer?.email) ?? "";
  const [to, setTo] = React.useState(onFile);
  React.useEffect(() => {
    if (open) setTo(onFile);
    // Reset only when the dialog opens, not while the address is being edited.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const address = to.trim();
  const noAddress = !onFile && !canType;
  const inputId = `estimate-send-to-${estimate.id}`;

  const send = () => {
    if (!address || noAddress || emailEstimate.isPending) return;
    emailEstimate.mutate(
      { id: estimate.id, to: address, expectedUpdatedAt: estimate.updatedAt },
      {
        onSuccess: (res) => {
          toast({
            title: "Estimate emailed",
            description: `Sent to ${res?.sentTo ?? address}.`,
            variant: "success",
          });
          onClose();
        },
        onError: (e) => {
          const data = (
            e as {
              response?: {
                data?: { code?: string; message?: string; sentTo?: string; sentAt?: string };
              };
            }
          ).response?.data;
          if (data?.code === API_ERROR_CODES.ESTIMATE_ALREADY_SENT) {
            toast({
              title: data.sentTo ? "Already emailed" : "Already marked as sent",
              description: data.sentTo
                ? `Sent to ${data.sentTo} on ${fmtDate(data.sentAt ?? "")}. Nothing new was sent.`
                : "Nothing new was sent.",
              variant: "warning",
            });
            onClose();
            return;
          }
          ownedErrorToast(toast, e, () => ({
            title: "Couldn't email the estimate",
            description: genericToastCopy(e),
            variant: "error",
          }));
        },
      },
    );
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Email estimate"
      className={DIALOG_FIT}
      {...focus}
      footer={
        <>
          <Button
            variant="secondary"
            className={DIALOG_FOOTER_BUTTON}
            onClick={onClose}
            disabled={emailEstimate.isPending}
          >
            Cancel
          </Button>
          <Button
            className={DIALOG_FOOTER_BUTTON}
            leftIcon={<Send className="h-4 w-4" />}
            loading={emailEstimate.isPending}
            disabled={!address || noAddress || emailEstimate.isPending}
            onClick={send}
          >
            Send
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div>
          <label htmlFor={inputId} className="mb-1 block text-xs font-medium text-navy">
            To
          </label>
          <input
            id={inputId}
            type="email"
            autoComplete="email"
            value={to}
            readOnly={!canType}
            onChange={(e) => setTo(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                send();
              }
            }}
            className="w-full rounded-lg border border-surface-border px-3 py-2 text-sm text-navy"
          />
        </div>
        {noAddress ? (
          <p className="text-sm text-navy/70">
            No email on file for this customer. Add one on the{" "}
            <Link href={`/customers/${estimate.customer?.id ?? ""}`} className="underline">
              customer&apos;s page
            </Link>
            .
          </p>
        ) : null}
        <p className="text-sm text-navy/70">
          {estimate.estimateNumber} is emailed as a PDF and marked as sent once it is delivered.
        </p>
      </div>
    </Modal>
  );
}
