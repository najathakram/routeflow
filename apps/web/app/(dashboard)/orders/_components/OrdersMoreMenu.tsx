"use client";

import * as React from "react";
import Link from "next/link";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { MoreHorizontal } from "lucide-react";
import { cn } from "@routeflow/ui/web";

export interface OrdersMoreMenuItem {
  label: string;
  onSelect: () => void;
  disabled?: boolean;
  /** A destructive entry (Cancel, Delete): red text, still behind its own confirm. */
  danger?: boolean;
  /** A second line under the label (why an item is off). */
  hint?: string;
}

/** An entry that goes to a page: a real link, so it can open in a new tab. */
export interface OrdersMoreMenuLink {
  label: string;
  href: string;
  danger?: never;
}

const ITEM =
  "flex min-h-11 cursor-pointer items-center rounded-md px-3 text-sm text-navy outline-none data-[disabled]:pointer-events-none data-[highlighted]:bg-surface-raised";

/**
 * The "⋯ More" menu of the Orders header below `sm` (UX G7, store-only tenants): Export and Select step out of the
 * header row so Counter sale and Invoice a customer share one line. Every target is 44 px tall. The order
 * detail's phone action bar (apple-ux r4 Q19) reuses it for Record return, Cancel and Delete.
 */
export function OrdersMoreMenu({
  items,
  className,
  trigger,
  onCloseAutoFocus,
  contentRef,
}: {
  items: (OrdersMoreMenuItem | OrdersMoreMenuLink)[];
  className?: string;
  /** W-1870 V10: a menu with its own trigger button (the invoice page's Record payment) shares the same Radix menu. */
  trigger?: React.ReactNode;
  /** Radix's focus-return hook: `preventDefault()` keeps focus where a chosen entry just put it (W-1870 PR-8). */
  onCloseAutoFocus?: (event: Event) => void;
  /** The open menu's element, null once it is closed. */
  contentRef?: (el: HTMLElement | null) => void;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        {trigger ?? (
          <button
            type="button"
            aria-label="More actions"
            className={cn(
              "inline-flex h-11 w-11 items-center justify-center rounded-ctl border border-line-strong bg-paper text-navy shadow-card transition-colors hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2",
              className,
            )}
          >
            <MoreHorizontal className="h-4 w-4" aria-hidden />
          </button>
        )}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          ref={contentRef}
          align="end"
          sideOffset={6}
          onCloseAutoFocus={onCloseAutoFocus}
          className={cn(
            "z-50 max-h-[var(--radix-dropdown-menu-content-available-height)] min-w-[10rem] max-w-[calc(100vw-2rem)] overflow-y-auto rounded-lg border border-surface-border bg-white p-1 shadow-dropdown",
            // W-1870 feel: the house enter/exit (as Modal: ease out in 200 ms, ease in out 150 ms), none under reduced motion.
            "data-[state=open]:animate-in data-[state=closed]:animate-out",
            "data-[state=open]:fade-in-0 data-[state=closed]:fade-out-0",
            "data-[state=open]:zoom-in-95 data-[state=closed]:zoom-out-95",
            "data-[state=open]:duration-200 data-[state=open]:ease-out",
            "data-[state=closed]:duration-150 data-[state=closed]:ease-in",
            "motion-reduce:!animate-none",
          )}
        >
          {items.map((item) =>
            "href" in item ? (
              <DropdownMenu.Item key={item.label} asChild>
                <Link href={item.href} className={ITEM}>
                  {item.label}
                </Link>
              </DropdownMenu.Item>
            ) : (
              <DropdownMenu.Item
                key={item.label}
                disabled={item.disabled}
                onSelect={item.onSelect}
                className={cn(
                  ITEM,
                  // A disabled item with a reason dims only its label: the reason stays readable (D3).
                  item.disabled && !item.hint && "opacity-50",
                  item.danger && "text-danger",
                )}
              >
                {item.hint ? (
                  <span className="flex flex-col gap-0.5 py-2">
                    <span className={cn(item.disabled && "opacity-50")}>{item.label}</span>
                    <span className="whitespace-normal text-xs text-navy/70">{item.hint}</span>
                  </span>
                ) : (
                  item.label
                )}
              </DropdownMenu.Item>
            ),
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
