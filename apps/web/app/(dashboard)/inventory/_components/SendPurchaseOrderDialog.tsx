"use client";

import * as React from "react";
import { Send } from "lucide-react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { PO_SEND_WORDS, poSendFailure, poSendTo } from "@routeflow/types";
import { useSendPurchaseOrder } from "@/lib/api/inventory";

/** What the send needs to know about a purchase order (the list row and the detail both have it). */
export interface SendablePurchaseOrder {
  id: string;
  poNumber: string;
  notes?: string | null;
  supplier?: { email?: string | null } | null;
}

/**
 * W-1477 S3b: Send to supplier. The address starts as the supplier's email and may be changed for this one send; the
 * PO is emailed with its PDF attached and marked sent only when the email is delivered (S3a). The toasts are SA-C's
 * words, shared with mobile (`PO_SEND_WORDS`).
 */
export function SendPurchaseOrderDialog({
  po,
  open,
  onClose,
}: {
  po: SendablePurchaseOrder;
  open: boolean;
  onClose: () => void;
}) {
  const sendPO = useSendPurchaseOrder();
  const { toast } = useToast();
  const [to, setTo] = React.useState(() => poSendTo(po) ?? "");
  React.useEffect(() => {
    if (open) setTo(poSendTo(po) ?? "");
    // Reset only when the dialog opens, not while the address is being edited.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const address = to.trim();
  const inputId = `po-send-to-${po.id}`;

  const send = () => {
    if (!address || sendPO.isPending) return;
    sendPO.mutate(
      { id: po.id, email: true, to: address },
      {
        onSuccess: (res) => {
          toast({
            title: PO_SEND_WORDS.sent(po.poNumber, res?.sentTo ?? address),
            variant: "success",
          });
          onClose();
        },
        // R-610: one failure rule with mobile (poSendFailure). An email that went out but whose status did not move
        // says so and closes, since a retry would only flip it.
        onError: (e) => {
          const f = poSendFailure(po.poNumber, e);
          if (f.sent) {
            toast({ title: f.title, variant: "warning" });
            onClose();
            return;
          }
          toast({ title: f.title, description: f.reason, variant: "error" });
        },
      },
    );
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={PO_SEND_WORDS.confirmTitle}
      className="max-w-md"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={sendPO.isPending}>
            Cancel
          </Button>
          <Button
            leftIcon={<Send className="h-4 w-4" />}
            loading={sendPO.isPending}
            disabled={!address}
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
            {PO_SEND_WORDS.emailTo}
          </label>
          <input
            id={inputId}
            type="email"
            autoComplete="email"
            value={to}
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
        {po.notes?.trim() ? (
          <p className="text-sm text-navy/70">{PO_SEND_WORDS.notesOnPdf}</p>
        ) : null}
      </div>
    </Modal>
  );
}
