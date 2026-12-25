"use client";

import * as React from "react";
import Link from "next/link";
import type { SellLevel } from "@routeflow/pricing";
import { Button } from "@routeflow/ui/web";
import { useToast } from "@routeflow/ui/web";
import { InlineCreateProductModal, type FormDraft } from "@/components/InlineCreateProductModal";
import { useTrackedCategories } from "@/lib/api/tracked-categories";
import { newProductPrefill, type PrefillDoor } from "@/lib/product-prefill";
import { scanLevelForHit } from "./scan/useScanCodeHandler";

/**
 * W-1042 (SA-1062): a new item at the counter. W-1186: an unknown scan opens it by itself (the screen calls `open` on a miss,
 * as the regular order does); the live list's Create "<typed>" and the miss line's Create item call it too. A business with tracked categories is asked one required question first, and Yes
 * stops (a licensed or regulated item is added from Products, so its category and tax are set). Save adds ONE line of 1
 * through the counter's own add path, the same one a scan takes, then hands the cursor back to the scan box.
 */
interface Options {
  /** EDIT_LINE_PRICE and an unlocked sale. False = no door exists. */
  allowed: boolean;
  /** The caller's ONE add path (the counter's, or a purchase order's `(product, level)` adder: it ignores `n`). */
  add: (product: any, level: SellLevel, n: number) => void;
  refocus: () => void;
  /** The item is on the cart: the screen clears the scan box and the miss line. */
  onAdded: () => void;
  /** The counter sells, so a price is required (default). A purchase order passes false: it buys. */
  requirePrice?: boolean;
}

/** "wait": the tracked-categories read has not answered yet; whether to ask is decided when it does. */
type Step = "wait" | "ask" | "stopped" | "form";

/** SA-1071 I1: why the question is asked. */
export const REGULATED_WHY_COPY = "Regulated items need their category and tax set in Products.";

/** SA-1071 I1: the business's own tracked categories, up to three and "and N more"; null until the read has answered. */
export function trackedCategoriesLine(
  rows: ReadonlyArray<{ name: string; active?: boolean }> | undefined,
  answered: boolean,
): string | null {
  if (!answered || !Array.isArray(rows)) return null;
  const names = rows.filter((c) => c.active !== false && c.name.trim()).map((c) => c.name.trim());
  if (names.length === 0) return null;
  const shown = names.slice(0, 3).join(", ");
  return `Tracked categories: ${shown}${names.length > 3 ? ` and ${names.length - 3} more` : ""}.`;
}

export function useCounterNewItem({
  allowed,
  add,
  refocus,
  onAdded,
  requirePrice = true,
}: Options) {
  const { data: categoryRows, isSuccess, isError } = useTrackedCategories();
  // A failed read asks (regulated goods must not slip through); a read still loading waits (step "wait").
  const asks =
    !isSuccess || (Array.isArray(categoryRows) && categoryRows.some((c) => c.active !== false));
  const settled = isSuccess || isError;
  const { toast } = useToast();
  const [restore, setRestore] = React.useState<FormDraft | undefined>(undefined);
  const [request, setRequest] = React.useState<{
    text: string;
    from: PrefillDoor;
    step: Step;
  } | null>(null);
  const allowedRef = React.useRef(allowed);
  allowedRef.current = allowed;

  const open = (text: string, from: PrefillDoor = "typed") =>
    setRequest({ text, from, step: settled ? (asks ? "ask" : "form") : "wait" });
  const close = () => {
    setRequest(null); // Esc = Skip: the miss line and its Create item stay
    setRestore(undefined);
  };
  // Cancel after typing keeps what was typed: a toast offers it back (one tap), so a slip never costs the form.
  const keepTyped = (typed: FormDraft) => {
    const from = request?.from ?? "typed";
    const text = request?.text ?? "";
    toast({
      title: "Item not created",
      description: "What you typed is kept for a moment.",
      duration: 8000,
      action: {
        label: "Restore",
        onClick: () => {
          setRestore(typed);
          setRequest({ text, from, step: "form" });
        },
      },
    });
  };
  // The cursor goes back once the window is really gone: `refocus` waits while a scan pause is held.
  const wasOpenRef = React.useRef(false);
  React.useEffect(() => {
    if (request) wasOpenRef.current = true;
    else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      refocus();
    }
  }, [request, refocus]);
  const created = (product: any) => {
    if (!allowedRef.current) return; // the sale locked meanwhile: the item exists, the search finds it
    add(product, scanLevelForHit(product.sku ?? "", product), 1);
    onAdded();
  };

  const prefill = request ? newProductPrefill(request.text, request.from) : null;
  const step = request?.step === "wait" && settled ? (asks ? "ask" : "form") : request?.step;
  const modal =
    request && step === "wait" ? (
      <p
        role="status"
        className="fixed bottom-4 left-1/2 z-[200] -translate-x-1/2 rounded bg-navy px-3 py-2 text-xs text-white"
      >
        Checking categories…
      </p>
    ) : request ? (
      step === "form" ? (
        <InlineCreateProductModal
          isOpen
          requirePrice={requirePrice}
          initialName={prefill?.name}
          initialSku={prefill?.sku}
          initialForm={restore}
          onCancelWithInput={keepTyped}
          onClose={close}
          onCreated={created}
        />
      ) : (
        <RegulatedQuestion
          stopped={step === "stopped"}
          tracked={trackedCategoriesLine(categoryRows, isSuccess)}
          onNo={() => setRequest({ ...request, step: "form" })}
          onYes={() => setRequest({ ...request, step: "stopped" })}
          onClose={close}
        />
      )
    ) : null;
  return { open: allowed ? open : undefined, modal, waiting: !!request && step === "wait" };
}

function RegulatedQuestion({
  stopped,
  tracked,
  onNo,
  onYes,
  onClose,
}: {
  stopped: boolean;
  /** I1: the tracked-categories sentence, or null when the read has not answered */
  tracked: string | null;
  onNo: () => void;
  onYes: () => void;
  onClose: () => void;
}) {
  const titleId = React.useId();
  const whyId = React.useId();
  // Focus lands on the box itself on open and on the step change (never a button: a wedge's Enter would press it), so the
  // keys that follow cannot reach the field behind. Esc is read at the window so it works wherever focus sits.
  const boxRef = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    boxRef.current?.focus({ preventScroll: true });
  }, [stopped]);
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Capture phase + marked handled: a window around the till (Edit purchase order reads Escape at the document)
        // must not close with the question and lose its edits.
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
      if (e.key !== "Tab") return;
      // Tab stays inside the window (it is modal): cycle its own buttons, never the till behind it.
      const box = boxRef.current;
      if (!box) return;
      const items = Array.from(
        box.querySelectorAll<HTMLElement>("button:not([disabled]), a[href]"),
      );
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const at = document.activeElement;
      if (e.shiftKey && (at === first || at === box || !box.contains(at))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (at === last || !box.contains(at))) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={stopped ? undefined : whyId}
      data-state="open"
      data-scan-pause
      className="fixed inset-0 z-[200] !mt-0 flex items-center justify-center bg-black/50 p-4"
    >
      <div
        ref={boxRef}
        tabIndex={-1}
        data-autofocus
        className="w-full max-w-md space-y-4 rounded-xl bg-white p-6 shadow-xl outline-none focus-visible:ring-2 focus-visible:ring-brand-500"
      >
        {stopped ? (
          <>
            <h2 id={titleId} className="text-base font-semibold text-navy">
              Licensed or regulated item
            </h2>
            <p className="text-sm text-navy">
              Add it from Products, so its category and tax are set.
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" className="min-h-[44px]" onClick={onClose}>
                Close
              </Button>
              <Link
                href="/products"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-[44px] items-center rounded-lg bg-brand-600 px-4 text-sm font-medium text-white"
              >
                Open Products
              </Link>
            </div>
          </>
        ) : (
          <>
            <h2 id={titleId} className="text-base font-semibold text-navy">
              Is this a licensed or regulated item?
            </h2>
            <p id={whyId} className="text-sm text-navy/70">
              {REGULATED_WHY_COPY}
              {tracked ? ` ${tracked}` : ""}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" className="min-h-[44px]" onClick={onClose}>
                Cancel
              </Button>
              <Button variant="secondary" className="min-h-[44px]" onClick={onNo}>
                No
              </Button>
              <Button variant="secondary" className="min-h-[44px]" onClick={onYes}>
                Yes
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
