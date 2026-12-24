"use client";

import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";

/**
 * A window opened from inside a `Modal` (W-3002). Rendered beside it, a `fixed` window inherits the Modal's
 * `pointer-events: none` and `aria-hidden`; rendered inside it, `fixed` is placed against the Modal's transformed box.
 * This is a second Radix layer with no box of its own, so the child keeps the whole screen, the taps and the focus.
 * The child owns its backdrop, its close buttons and Escape.
 */
export function InnerWindow({
  open,
  label,
  onClosed,
  children,
}: {
  open: boolean;
  /** The name a screen reader hears. */
  label: string;
  /** Put focus back: nothing here is a Radix trigger. */
  onClosed: () => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog.Root open={open}>
      <Dialog.Portal>
        {/* The Overlay around the Content is what lets a tall child scroll under the Modal's scroll lock. */}
        <Dialog.Overlay>
          <Dialog.Content
            aria-describedby={undefined}
            onInteractOutside={(e) => e.preventDefault()}
            // The Modal's focus trap takes React's `autoFocus` back before this layer is up.
            onOpenAutoFocus={(e) => {
              const first = (e.currentTarget as HTMLElement).querySelector<HTMLElement>(
                "[data-autofocus]",
              );
              if (!first) return;
              e.preventDefault();
              first.focus();
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              onClosed();
            }}
          >
            <Dialog.Title className="sr-only">{label}</Dialog.Title>
            {children}
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
