"use client";

import * as React from "react";
import { Modal } from "@routeflow/ui/web";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";

/**
 * The editor's sheet: from the right on wide screens, from the bottom on a phone. It is the house Modal in its sheet
 * placement, so the read-only notice slot, Escape, the focus trap and the header X are the same as every other window.
 * Reduced motion: Modal turns its slide off. Focus goes back to the control that opened the sheet (`opener`, for a
 * sheet whose own opener is gone by the time it closes).
 */
export function EditSheet({
  open,
  onClose,
  title,
  side,
  children,
  footer,
  opener,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  side: "right" | "bottom";
  children: React.ReactNode;
  footer?: React.ReactNode;
  opener?: () => HTMLElement | null;
}) {
  const focus = useFocusReturn(opener);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      placement={side}
      footer={footer}
      onOpenAutoFocus={focus.onOpenAutoFocus}
      onCloseAutoFocus={focus.onCloseAutoFocus}
    >
      {children}
    </Modal>
  );
}
