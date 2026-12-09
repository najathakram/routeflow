"use client";

import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { useReducedMotion } from "@/lib/use-reduced-motion";

/**
 * One sheet for the editor: from the right on wide screens, from the bottom on a phone. It is force-mounted and moves on
 * `data-sheet` transitions (transform only), never keyframes, so closing it while it opens retargets from where it is (A14).
 * Reduced motion: a 150 ms cross-fade, no travel.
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
  const reduced = useReducedMotion();
  const [mounted, setMounted] = React.useState(open);
  const [entered, setEntered] = React.useState(false);
  React.useEffect(() => {
    if (open) {
      setMounted(true);
      const f = requestAnimationFrame(() => setEntered(true));
      return () => cancelAnimationFrame(f);
    }
    setEntered(false);
    const t = setTimeout(() => setMounted(false), reduced ? 150 : 220);
    return () => clearTimeout(t);
  }, [open, reduced]);
  if (!mounted) return null;
  const travel = reduced
    ? "data-[sheet=out]:opacity-0"
    : side === "right"
      ? "data-[sheet=out]:translate-x-full"
      : "data-[sheet=out]:translate-y-full";
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal forceMount>
        <Dialog.Overlay
          forceMount
          data-sheet={entered ? "in" : "out"}
          className="fixed inset-0 z-[200] bg-black/30 transition-opacity duration-200 data-[sheet=out]:opacity-0"
        />
        <Dialog.Content
          forceMount
          data-sheet={entered ? "in" : "out"}
          aria-describedby={undefined}
          style={{ transitionTimingFunction: "var(--ease-settle, cubic-bezier(0.2,0,0,1))" }}
          className={cn(
            "fixed z-[201] flex flex-col bg-white shadow-xl transition-[transform,opacity] duration-300 data-[sheet=out]:duration-200",
            travel,
            side === "right"
              ? "inset-y-0 right-0 w-full max-w-sm"
              : "inset-x-0 bottom-0 h-[92vh] rounded-t-2xl pb-[env(safe-area-inset-bottom)]",
          )}
        >
          <div className="flex items-center justify-between border-b border-surface-border px-4 py-3">
            <Dialog.Title className="text-base font-semibold text-navy">{title}</Dialog.Title>
            <Dialog.Close
              aria-label="Close"
              className="flex h-11 w-11 items-center justify-center rounded-md text-navy/60 hover:text-navy"
            >
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          <div className="flex-1 overflow-y-auto p-4">{children}</div>
          {footer && <div className="flex gap-2 border-t border-surface-border p-4">{footer}</div>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
