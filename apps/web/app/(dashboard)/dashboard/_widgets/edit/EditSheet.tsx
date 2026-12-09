"use client";

import * as React from "react";
import { Modal } from "@routeflow/ui/web";

/**
 * The editor's sheet: from the right on wide screens, from the bottom on a phone. It is the house Modal in its sheet
 * placement, so the read-only notice slot, Escape, the focus trap and the header X are the same as every other window.
 * Reduced motion: Modal turns its slide off.
 */
export function EditSheet({
  open,
  onClose,
  title,
  side,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  side: "right" | "bottom";
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <Modal open={open} onClose={onClose} title={title} placement={side} footer={footer}>
      {children}
    </Modal>
  );
}
