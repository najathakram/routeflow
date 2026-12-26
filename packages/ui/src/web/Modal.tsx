"use client";

import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { cn } from "./utils";

/**
 * A notice every open Modal renders at the top of its body (F3/F4): the web app's read-only gate provides the shared
 * read-only line after a 403 READ_ONLY, so ANY dialog tells the user why the write was refused INLINE, instead of
 * staying open with only a toast behind its overlay. `null` (the default) renders nothing.
 */
export const ModalNoticeContext = React.createContext<React.ReactNode>(null);

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: string;
  /** Opt-in: a decorative icon to the left of the title and description. */
  titleIcon?: React.ReactNode;
  description?: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
  /**
   * Radix's Escape interception point. Its Escape listener is a document-level,
   * capture-phase native listener that runs BEFORE any React handler, so
   * `stopPropagation` on a descendant can't cancel it — this prop is the only place
   * a consumer can `event.preventDefault()` to keep the dialog open (e.g. to scope
   * Escape to an inner sub-flow). Optional/opt-in — omit for the default dismiss.
   */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  /**
   * Radix pointer/focus-outside interception, opt-in: `event.preventDefault()` keeps the dialog
   * open on an outside click (e.g. a long form that must not be discarded by a stray click).
   */
  onInteractOutside?: (event: Event) => void;
  /**
   * Radix focus hooks, opt-in. A modal opened with no Radix trigger (e.g. by an error handler)
   * has nothing to return focus to on close, so focus falls to <body>; a consumer captures the
   * previously focused element in `onOpenAutoFocus` and restores it (after `preventDefault()`)
   * in `onCloseAutoFocus`.
   */
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
  /**
   * Opt-in: a key pressed anywhere inside the dialog (the header X included), seen in the capture phase before the
   * focused control's own handler. The counter's date picker uses it to hand a scanner's first key to the till.
   */
  onKeyDownCapture?: React.KeyboardEventHandler<HTMLDivElement>;
  /**
   * On by default (B1444, SA-1414): the dialog is capped at 92vh, the header (with its X) and the
   * footer are pinned, and only the body scrolls. Without the cap the dialog is centred with
   * `-translate-y-1/2` and no max height, so one taller than the viewport spills off BOTH edges and
   * its X and footer buttons become unreachable (body scroll is locked).
   *
   * Pass `scroll={false}` only for a body with an inline absolutely-positioned list (`absolute ...
   * top-full`, which a scroll body CLIPS), its own height cap (two scroll boxes would nest), or a
   * full-height layout, and give the reason on the same line (`// B1444: CLIP | OWN-SCROLL |
   * LAYOUT`). Every opt-out is pinned in apps/web/lib/modal-scroll-optout.census.test.ts; prefer
   * moving the list to a portalled AnchoredList over adding one.
   */
  scroll?: boolean;
  /** Extra classes for the header X (e.g. a 44 px tap target on a touch screen). */
  closeClassName?: string;
  /** Extra controls rendered in the header just before the X (e.g. a Minimize icon). Omit for the plain X. */
  headerActions?: React.ReactNode;
  /**
   * Where the dialog rests. "center" (default) centres it vertically and enters with a zoom + slide.
   * "top" pins its top edge 4vh from the viewport top and enters with a fade only: a long form whose
   * rows change height as data loads would otherwise recentre (every row that mounts moves every
   * field by half its height) and its fields would travel during the zoom, so a field measured right
   * after the dialog opens would not be where it settles.
   */
  anchor?: "center" | "top";
  /**
   * Where the window sits: "center" (default), or a sheet from the "right" edge or the "bottom" edge (a side editor, a phone
   * sheet). A sheet is still this Modal: the read-only notice slot, Escape, focus trap and the header X all come with it.
   */
  placement?: "center" | "right" | "bottom";
}

export const Modal = ({
  open,
  onClose,
  title,
  titleIcon,
  description,
  children,
  footer,
  className,
  onEscapeKeyDown,
  onInteractOutside,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onKeyDownCapture,
  scroll = true,
  closeClassName,
  headerActions,
  anchor = "center",
  placement = "center",
}: ModalProps) => {
  const contentRef = React.useRef<HTMLDivElement>(null);
  const notice = React.useContext(ModalNoticeContext);
  // No onClick: Dialog.Close triggers onOpenChange which calls onClose via Root.
  const closeButton = (
    <Dialog.Close
      className={cn(
        "ml-auto flex-shrink-0 rounded p-1 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors focus:outline-none focus:ring-2 focus:ring-brand-500",
        // a sheet is opened with a finger: its X is a 44 px target
        placement !== "center" && "flex h-11 w-11 items-center justify-center",
        closeClassName,
      )}
      aria-label="Close"
    >
      <X className="h-4 w-4" />
    </Dialog.Close>
  );
  return (
    <Dialog.Root open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <Dialog.Portal>
        {/* print:hidden: a printed page never carries the dimmed, blurred backdrop (CQ-21) */}
        <Dialog.Overlay
          data-modal-overlay
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm print:hidden data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=open]:duration-200 data-[state=open]:ease-out data-[state=closed]:duration-150 data-[state=closed]:ease-in motion-reduce:!animate-none"
        />
        <Dialog.Content
          ref={contentRef}
          onEscapeKeyDown={onEscapeKeyDown}
          onInteractOutside={(event) => {
            // A dropdown list portalled to <body> (data-anchored-list) is part of THIS dialog only
            // when its anchor lives here: the list is stamped with the owning dialog's id.
            const list =
              event.target instanceof Element ? event.target.closest("[data-anchored-list]") : null;
            const id = contentRef.current?.id;
            if (list && id && list.getAttribute("data-anchored-owner") === id) {
              event.preventDefault();
              return;
            }
            onInteractOutside?.(event);
          }}
          onOpenAutoFocus={onOpenAutoFocus}
          onCloseAutoFocus={onCloseAutoFocus}
          onKeyDownCapture={onKeyDownCapture}
          className={cn(
            placement === "center"
              ? "fixed left-1/2 z-50 w-full max-w-lg -translate-x-1/2 rounded-xl bg-white p-6 shadow-modal"
              : "fixed z-50 bg-white p-6 shadow-modal",
            placement === "right" && "inset-y-0 right-0 w-full max-w-sm",
            placement === "bottom" &&
              "inset-x-0 bottom-0 h-[92vh] rounded-t-2xl pb-[max(1.5rem,env(safe-area-inset-bottom))]",
            placement === "center" &&
              (anchor === "top" ? "top-[4vh] translate-y-0" : "top-1/2 -translate-y-1/2"),
            scroll && "flex flex-col",
            scroll && placement === "center" && "max-h-[92vh]",
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
            // Ease out on the way in (200 ms), ease in on the way out (150 ms); never linear (W-710).
            "data-[state=open]:duration-200 data-[state=open]:ease-out",
            "data-[state=closed]:duration-150 data-[state=closed]:ease-in",
            // prefers-reduced-motion: the fade / slide / zoom entry and exit do not run (important: the
            // data-[state] variants above out-rank a plain motion-reduce utility).
            "motion-reduce:!animate-none",
            // The enter keyframe starts from translate(var(--tw-enter-translate-x), ...): x stays pinned at
            // the -50% the dialog rests at in both anchors, or it would slide in from the left edge.
            placement === "center" &&
              "data-[state=closed]:slide-out-to-left-1/2 data-[state=open]:slide-in-from-left-1/2",
            placement === "right" &&
              "data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right",
            placement === "bottom" &&
              "data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
            placement === "center" &&
              anchor === "center" && [
                "data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95",
                "data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-top-[48%]",
              ],
            className,
          )}
        >
          {/* Header */}
          <div className={cn("mb-4 flex items-start justify-between gap-4", scroll && "shrink-0")}>
            <div className={cn("min-w-0", titleIcon && "flex items-center gap-2")}>
              {titleIcon}
              <div className="min-w-0">
                {title ? (
                  <Dialog.Title
                    tabIndex={-1}
                    className="text-lg font-semibold text-navy outline-none"
                  >
                    {title}
                  </Dialog.Title>
                ) : (
                  <Dialog.Title className="sr-only">Dialog</Dialog.Title>
                )}
                {description ? (
                  <Dialog.Description className="mt-1 text-sm text-navy/70">
                    {description}
                  </Dialog.Description>
                ) : (
                  <Dialog.Description className="sr-only">Modal dialog</Dialog.Description>
                )}
              </div>
            </div>
            {headerActions ? (
              <div className="ml-auto flex flex-shrink-0 items-center gap-1">
                {headerActions}
                {closeButton}
              </div>
            ) : (
              closeButton
            )}
          </div>

          {notice ? <div className={cn("mb-3", scroll && "shrink-0")}>{notice}</div> : null}

          {/* Body */}
          <div
            className={cn(
              "text-sm text-navy/80",
              // -mx-1/px-1: a focus ring at the edge is not clipped by the scroll box
              scroll && "-mx-1 min-h-0 flex-1 overflow-y-auto px-1",
            )}
          >
            {children}
          </div>

          {/* Footer */}
          {footer && (
            <div
              className={cn(
                "mt-6 flex items-center justify-end gap-3 border-t border-surface-border pt-4",
                scroll && "shrink-0",
              )}
            >
              {footer}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
