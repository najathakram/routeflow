"use client";

import * as React from "react";
import { createPortal } from "react-dom";
import { InnerWindow } from "@/components/InnerWindow";
import { useToast } from "@routeflow/ui/web";
import type { SellLevel } from "@routeflow/pricing";
import {
  CounterLiveMatches,
  useCounterLiveMatches,
} from "../../orders/_components/CounterLiveMatches";
import { useScanCodeHandler } from "../../orders/_components/scan/useScanCodeHandler";
import { playScanCue, unlockScanCue } from "@/lib/scan-cue";
import { poScanCue } from "./po-scan-lines";
import { useCounterNewItem } from "../../orders/_components/CounterNewItem";

/**
 * "Scan or type to add items" for Create purchase order: the till's live match list and the shared scan
 * resolver. Enter with text is a scan (adds one entry unit); Enter on an arrowed row adds that row; Enter
 * never submits the order. The caller owns the lines (`onAdd`).
 */
export function PurchaseOrderScanBar({
  onAdd,
  hasLine,
  addedIds,
  disabled = false,
  hint,
  onRetry,
  canCreateProduct = false,
  inWindow = false,
}: {
  /** `level` is what the scanned code carries (absent for a name pick). */
  onAdd: (
    product: any,
    level?: SellLevel,
  ) => { created: boolean; refused?: boolean; missed?: boolean };
  disabled?: boolean;
  hint?: string;
  /** Shown beside the hint as "Try again" (a failed catalog read). */
  onRetry?: () => void;
  /** Create and Edit offer "Create product" on an unknown code; Receive refuses off-order products, so it stays off. */
  canCreateProduct?: boolean;
  /** The bar sits in a shared `Modal`, so New product opens as a layer above it (W-3013). */
  inWindow?: boolean;
  hasLine: (productId: string) => boolean;
  addedIds: ReadonlySet<string>;
}) {
  const { toast } = useToast();
  const [text, setText] = React.useState("");
  const inputRef = React.useRef<HTMLInputElement>(null);
  const lastCode = React.useRef("");
  const scanning = React.useRef("");
  const [note, setNote] = React.useState("");
  // An unknown scanned code: shown as a panel (it replaces the status line) until the next scan or a choice.
  // Scans run one at a time, in the order entered: a slow lookup never lets a later code overtake it.
  const queueRef = React.useRef<Promise<void>>(Promise.resolve());
  const pendingRef = React.useRef(0);
  const [pending, setPending] = React.useState(0);
  const [unknown, setUnknown] = React.useState<string | null>(null);
  // W-1481: "Create product" mounts the new-product flow (it reads tracked categories, so it is mounted only on demand).
  const [creating, setCreating] = React.useState<{ code: string; n: number } | null>(null);
  // `fromScan`: the bar was already cleared on Enter, and a queued lookup can land while the NEXT code is
  // being typed, so a scan result never touches the text; only a live-list pick clears or restores it.
  const add = (product: any, level?: SellLevel, fromScan = false) => {
    const r = onAdd(product, level);
    if (r.missed) {
      // Not taken by the caller (it shows its own hint): clear the bar so the next scan lands on its own.
      if (!fromScan) setText("");
      setNote("");
      inputRef.current?.focus();
      return r;
    }
    if (r.refused) {
      // A family is a container: keep what was typed and say what to do.
      // A scan puts its own code back only into an empty bar (scans are serial, so `scanning` is this one).
      if (fromScan) setText((t) => (t === "" ? scanning.current : t));
      else setText(lastCode.current);
      setNote(`Pick a flavour: ${product.name} has variants`);
    } else {
      if (!fromScan) setText("");
      setNote(r.created ? `Added ${product.name}` : `One more ${product.name}`);
    }
    inputRef.current?.focus();
    return r;
  };
  const live = useCounterLiveMatches({ text, enabled: true, onPick: (p) => add(p), addedIds });
  const scanRef = useScanCodeHandler({
    addLineItem: (product, level) => add(product, level, true),
    onUnknownCode: (code) => setUnknown(code),
    hasLine,
    toast,
  });
  // The panel takes a list of actions, so another door (W-1480) adds one entry.
  const unknownActions: { label: string; run: () => void }[] = [
    {
      label: "Search by name",
      run: () => {
        setUnknown(null);
        setNote("Type the product name");
        inputRef.current?.focus();
      },
    },
    ...(canCreateProduct
      ? [
          {
            label: "Create product",
            run: () => setCreating((c) => ({ code: unknown ?? "", n: (c?.n ?? 0) + 1 })),
          },
        ]
      : []),
    {
      label: "Skip",
      run: () => {
        setUnknown(null);
        inputRef.current?.focus();
      },
    },
  ];
  return (
    <div className="mb-3">
      <input
        ref={inputRef}
        name="po-scan"
        aria-label="Scan or type to add items"
        placeholder="Scan or type to add items"
        autoComplete="off"
        className="min-h-[44px] w-full rounded border border-surface-border px-3 py-2 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500"
        {...live.nav.inputProps}
        value={text}
        disabled={disabled}
        onFocus={unlockScanCue}
        onChange={(e) => {
          setNote("");
          setText(e.target.value);
        }}
        onKeyDown={(e) => {
          unlockScanCue();
          if (live.nav.onKeyDown(e)) return;
          if (e.key !== "Enter") return;
          e.preventDefault(); // never submits the order
          const code = text.trim();
          if (!code) return;
          lastCode.current = code;
          setText("");
          // A scan entered after the queue drained closes the panel; one entered mid-queue leaves it for the
          // earlier scan's panel to show.
          if (pendingRef.current === 0) setUnknown(null);
          pendingRef.current += 1;
          setPending(pendingRef.current);
          queueRef.current = queueRef.current
            .then(async () => {
              scanning.current = code;
              const r = await scanRef.current(code);
              playScanCue(poScanCue(r));
              // Every outcome ends with the bar ready for the next scan.
              inputRef.current?.focus();
            })
            .catch(() => {})
            .then(() => {
              pendingRef.current -= 1;
              setPending(pendingRef.current);
            });
        }}
      />
      {unknown !== null ? (
        <div
          role="alert"
          className="mt-1 rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-navy"
        >
          No product has the code {unknown}.{" "}
          {unknownActions.map((a) => (
            <React.Fragment key={a.label}>
              <button
                type="button"
                onClick={a.run}
                className="font-medium text-brand-600 underline"
              >
                {a.label}
              </button>{" "}
            </React.Fragment>
          ))}
        </div>
      ) : (
        (hint || note || pending > 0) && (
          <p role="status" className="mt-1 text-xs text-navy/70">
            {hint ??
              (pending > 0 ? `Looking up ${pending} ${pending === 1 ? "code" : "codes"}…` : note)}
            {hint && onRetry && (
              <>
                {" "}
                <button
                  type="button"
                  onClick={onRetry}
                  className="font-medium text-brand-600 underline"
                >
                  Try again
                </button>
              </>
            )}
          </p>
        )
      )}
      <CounterLiveMatches live={live} onPick={(p) => add(p)} />
      {creating && (
        <PoCreateProduct
          key="po-create"
          inWindow={inWindow}
          request={creating}
          add={(p, level) => add(p, level, true)}
          refocus={() => inputRef.current?.focus()}
          onAdded={() => {
            setCreating(null);
            setUnknown(null);
          }}
        />
      )}
    </div>
  );
}

/** The counter's new-product flow (tracked-category question, then the window) for a purchase order's scan box. */
function PoCreateProduct({
  request,
  add,
  refocus,
  onAdded,
  inWindow,
}: {
  inWindow: boolean;
  request: { code: string; n: number };
  add: (product: any, level: SellLevel) => void;
  refocus: () => void;
  onAdded: () => void;
}) {
  const refocusRef = React.useRef(refocus);
  refocusRef.current = refocus;
  const stableRefocus = React.useCallback(() => refocusRef.current(), []);
  const item = useCounterNewItem({
    allowed: true,
    add,
    refocus: stableRefocus,
    onAdded,
    requirePrice: false,
  });
  const open = item.open;
  React.useEffect(() => {
    open?.(request.code, "scanBox");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.n]);
  // Outside the order's form element in the DOM, and its submit stops here: React bubbles a portal's events to the
  // React parent, so the window's Save would otherwise reach the order form's onSubmit (creating or saving the PO); keydown
  // stops too, or the order form's Enter guard would block Enter in the window's fields. Tab goes through, so focus wraps.
  const win = item.modal && (
    <div
      onSubmit={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key !== "Tab" && e.stopPropagation()}
    >
      {item.modal}
    </div>
  );
  // "Checking categories…" is a status, not a window: a layer around it would hold the person with nothing to close.
  if (inWindow && !item.waiting)
    return (
      <InnerWindow open={!!win} label="New product" onClosed={stableRefocus}>
        {win}
      </InnerWindow>
    );
  if (typeof document === "undefined" || !win) return null;
  return createPortal(win, document.body);
}
