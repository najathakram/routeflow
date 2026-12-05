"use client";

import * as React from "react";
import { Button, Modal } from "@routeflow/ui/web";
import { fmt } from "@/lib/formatting";

/**
 * W-1503 H-3w: the staff confirm for voiding a payment. The api's payment DELETE voids (H-3): the row stays on the invoice,
 * struck through, and the balance is recomputed. No reason is asked.
 */
export function VoidPaymentModal({
  isOpen,
  onClose,
  onConfirm,
  amount,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  amount: number;
  isPending: boolean;
}) {
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Void payment?"
      description={`Void the payment of ${fmt(amount)} on this invoice?`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm} loading={isPending}>
            Void payment
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">
        The payment stays on the invoice, struck through, and the balance due goes back up. To take
        the money again, use Record again on the voided row.
      </p>
    </Modal>
  );
}
