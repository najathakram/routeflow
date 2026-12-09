"use client";

import * as React from "react";
import { usePathname } from "next/navigation";
import { useGuardedRouter } from "@/lib/use-guarded-router";
import { createPortal } from "react-dom";
import { X, Layers, ChevronUp } from "lucide-react";
import { Button, Modal, cn, useToast } from "@routeflow/ui/web";
import { useAuth } from "@/lib/auth-context";
import { useDrafts, useDeleteDraft, type SaleDraft } from "@/lib/api/drafts";
import { draftSummary, parkedAgo } from "@/lib/drafts";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { AnchoredPopover } from "@/components/AnchoredPopover";
import { useDraftDockSlot } from "@/lib/draft-dock-slot";
import { isRegisterPath } from "@/lib/register-mode";

/**
 * Minimize & resume drafts (pos-cost-roles-spec §2). A persistent bottom-left
 * dock, visible on every operator screen, listing parked builder drafts. Resume
 * navigates back into the builder hydrated from the draft's payload; delete asks
 * to confirm. While any draft is parked, scanning a barcode anywhere prompts
 * "Add to draft — {customer}?" (one tap) vs starting a new order.
 *
 * On the till (SA-1066 A-3) nothing of it floats: a float over the checkout column can only clear Complete by luck of the
 * window. There it is a "Drafts (n)" button portaled into the till header's slot (lib/draft-dock-slot.ts), and the same
 * Resume / Discard chips open in an AnchoredPopover under that button.
 *
 * Only mounts its data hooks for roles that can build orders (operator / driver /
 * tenant-admin); customers never see the dock and never hit the operator-only
 * `/drafts` endpoint.
 */
export function DraftDock() {
  const { user } = useAuth();
  const role = user?.role;
  if (!role || role === "CUSTOMER") return null;
  return <DraftDockInner />;
}

// The `kind` a resumed draft routes to: invoices to the invoice builder, a PURCHASE_ORDER draft (SA-1222) to the
// Create PO surface (the Purchase orders page), everything else to the order builder.
function resumeHref(draft: SaleDraft, scanCode?: string): string {
  const base =
    draft.kind === "INVOICE"
      ? "/invoices/new"
      : draft.kind === "PURCHASE_ORDER"
        ? "/purchase-orders"
        : "/orders";
  // Merge the intent onto the CURRENT query when resuming from the same route
  // the dock is floating over. Building it from scratch dropped the operator's
  // list state — `?page=` and `?search=` — because the target page's deep-link
  // effect strips only the intent params and replaces with whatever is left.
  const params =
    typeof window !== "undefined" && window.location.pathname === base
      ? new URLSearchParams(window.location.search)
      : new URLSearchParams();
  params.set("resumeDraft", draft.id);
  if (scanCode) params.set("scan", scanCode);
  return `${base}?${params.toString()}`;
}

/** `?action=new` on /orders, keeping the list's own query state (see resumeHref). */
function newOrderHref(scanCode: string): string {
  const params =
    typeof window !== "undefined" && window.location.pathname === "/orders"
      ? new URLSearchParams(window.location.search)
      : new URLSearchParams();
  params.set("action", "new");
  params.set("scan", scanCode);
  return `/orders?${params.toString()}`;
}

function DraftDockInner() {
  const pathname = usePathname();
  const till = isRegisterPath(pathname);
  const slot = useDraftDockSlot();
  // On the till, or on any page that mounts a slot (the invoice edit Save bar), the button sits in the slot and nothing floats.
  const docked = till || !!slot;
  const router = useGuardedRouter(); // POS-7: Resume / Start new cannot leave the counter mid-sale
  const { toast } = useToast();
  const { data: drafts } = useDrafts();
  const deleteDraft = useDeleteDraft();

  const [collapsed, setCollapsed] = React.useState(true);
  const pillRef = React.useRef<HTMLButtonElement>(null);
  // The till's Drafts button, as state: AnchoredPopover needs the element at render, and it exists only once portaled.
  const [draftsBtn, setDraftsBtn] = React.useState<HTMLButtonElement | null>(null);
  const chipsId = React.useId();
  const [deleteTarget, setDeleteTarget] = React.useState<SaleDraft | null>(null);
  // A pending scan awaiting the operator's "add to which draft?" choice.
  const [scanPrompt, setScanPrompt] = React.useState<string | null>(null);
  const promptListRef = React.useRef<HTMLUListElement>(null);

  const list = drafts ?? [];
  const hasDrafts = list.length > 0;

  const resume = React.useCallback(
    (draft: SaleDraft, scanCode?: string) => {
      setScanPrompt(null);
      setCollapsed(true); // the tray folds back to the pill once an action is taken
      router.push(resumeHref(draft, scanCode));
    },
    [router],
  );

  // A route change folds an expanded tray back to the pill.
  React.useEffect(() => {
    setCollapsed(true);
  }, [pathname]);

  // Escape folds the expanded tray and hands focus back to the pill. On the till the popover owns Escape (it stops it
  // in the capture phase and folds through onClose below), so this listener is the floating dock's only.
  React.useEffect(() => {
    if (collapsed || docked) return;
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][data-state="open"]')) return;
      setCollapsed(true);
      pillRef.current?.focus();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [collapsed, docked]);

  // ── Scan-to-draft: a global wedge-scanner listener, active only while at least
  // one draft is parked. A fast keystroke burst ending in Enter (and not typed
  // into a field or while a dialog is open) is treated as a barcode; we then ask
  // which draft to add it to. Mirrors the POS scanner heuristic used elsewhere.
  React.useEffect(() => {
    if (!hasDrafts) return;
    let sequence = "";
    let lastKeyTime = 0;

    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const tag = el?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        el?.isContentEditable ||
        // Never hijack a scan while a modal/builder is open — it handles its own.
        document.querySelector('[role="dialog"][data-state="open"]')
      ) {
        return;
      }
      const now = Date.now();
      if (e.key === "Enter") {
        if (sequence.length >= 6 && now - lastKeyTime < 200) {
          e.preventDefault();
          setScanPrompt(sequence);
        }
        sequence = "";
        return;
      }
      if (e.key.length === 1) {
        sequence = now - lastKeyTime > 200 ? e.key : sequence + e.key;
        lastKeyTime = now;
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hasDrafts]);

  // While the prompt is open its first choice holds focus, and a wedge scanner ends every code with Enter: a burst's Enter
  // would press that choice. Capture phase, before the button's own activation; a person's Enter (no burst) is untouched.
  React.useEffect(() => {
    if (scanPrompt === null) return;
    let run = 0;
    let lastKeyTime = 0;
    const onKeyDown = (e: KeyboardEvent) => {
      const now = Date.now();
      if (e.key === "Enter") {
        if (run >= 6 && now - lastKeyTime < 200) e.preventDefault();
        run = 0;
        return;
      }
      if (e.key.length === 1) {
        run = now - lastKeyTime > 200 ? 1 : run + 1;
        lastKeyTime = now;
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [scanPrompt]);

  if (!hasDrafts) return null;

  // Collapsed = the pill alone on every width (B668 on phones, UX guide improvement 2 on desktop, where two
  // cards used to float over sticky Save bars); the chips (Resume / Discard) open with one click.
  const visible = collapsed ? [] : list;

  // One chip per draft, shared by the floating dock and the till's popover.
  const chipRows = (rows: SaleDraft[]) =>
    rows.map((draft, i) => {
      const { title, itemCount, total, hasTotal } = draftSummary(draft);
      return (
        <div
          key={draft.id}
          className={cn(
            "pointer-events-auto flex items-center gap-3 rounded-xl bg-navy px-3.5 py-2.5 text-white shadow-modal",
            i > 0 && "opacity-90",
          )}
        >
          <span className="shrink-0 rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-brand-300">
            Draft
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[13px] font-semibold">{title}</p>
            <p className="truncate text-[11.5px] text-white/55">
              {!hasTotal ? (
                <>paused {parkedAgo(draft.updatedAt)}</>
              ) : (
                <>
                  {itemCount} item{itemCount === 1 ? "" : "s"} ·{" "}
                  <span className="font-mono">${total.toFixed(2)}</span> · paused{" "}
                  {parkedAgo(draft.updatedAt)}
                </>
              )}
            </p>
          </div>
          <Button size="sm" onClick={() => resume(draft)}>
            Resume
          </Button>
          <button
            type="button"
            onClick={() => {
              // The confirm is a modal over the page: fold the popover first so its Escape never competes with the dialog's.
              if (docked) setCollapsed(true);
              setDeleteTarget(draft);
            }}
            className="shrink-0 rounded p-1 text-white/55 transition-colors hover:bg-white/10 hover:text-white"
            aria-label="Discard draft"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      );
    });

  return (
    <>
      {docked ? (
        // No floating wrapper at all on the till, not even before the header's slot registers, so nothing flashes in
        // and then moves. The button lives in the header row's flow, where no control can be covered.
        slot &&
        createPortal(
          <Button
            ref={setDraftsBtn}
            className="min-h-[44px]"
            variant="secondary"
            aria-expanded={!collapsed}
            aria-haspopup="dialog"
            onClick={() => setCollapsed((c) => !c)}
          >
            <Layers className="dd-icon hidden h-4 w-4" aria-hidden />
            <span className="dd-word">Drafts </span>({list.length})
          </Button>,
          slot,
        )
      ) : (
        /* pointer-events-none on the wrapper so its transparent gaps never block
          clicks to page content underneath; each interactive chip re-enables them.
          md+ keeps bottom-24, clear of the bottom-center PWA install prompt. The dock renders
          outside <main>, so main's padding does nothing for it. Below md it sits 1rem above
          whatever fixed bottom bar is mounted: each bar publishes its height as
          --rf-bottom-bar-h (useBottomBarInset), 0 when there is none (W-1861). */
        <div className="pointer-events-none absolute left-4 z-40 flex max-h-[70vh] max-md:bottom-[calc(var(--rf-bottom-bar-h,0px)+1rem)] md:bottom-24 w-[min(92vw,420px)] flex-col gap-2 overflow-y-auto">
          {/* Collapse control — the pill with the parked count. */}
          {list.length > 0 && (
            <button
              ref={pillRef}
              type="button"
              aria-expanded={!collapsed}
              aria-controls={chipsId}
              onClick={() => setCollapsed((c) => !c)}
              className="pointer-events-auto flex items-center gap-2 self-start rounded-full bg-navy px-3 py-1.5 max-lg:min-h-11 text-[11.5px] font-semibold text-white shadow-modal transition-colors hover:bg-navy/90"
            >
              <Layers className="h-3.5 w-3.5 text-brand-300" />
              {list.length} parked draft{list.length === 1 ? "" : "s"}
              <ChevronUp
                className={cn("h-3.5 w-3.5 transition-transform", collapsed && "rotate-180")}
              />
            </button>
          )}

          <div id={chipsId} className="flex flex-col gap-2">
            {chipRows(visible)}
          </div>
        </div>
      )}

      {/* The till's chips: the same Resume / Discard rows, a transient panel under the button. Outside pointerdown and
          Escape fold it (Escape also hands focus back to the button); it flips and clamps on screen by itself. */}
      {docked && slot && draftsBtn && !collapsed && (
        <AnchoredPopover
          anchor={draftsBtn}
          label="Parked drafts"
          onClose={(reason) => {
            setCollapsed(true);
            if (reason === "escape") draftsBtn.focus();
          }}
        >
          <div className="flex flex-col gap-2">{chipRows(list)}</div>
        </AnchoredPopover>
      )}

      {/* Delete confirm — parked drafts never expire, so removal is explicit. */}
      <ConfirmDialog
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (!deleteTarget) return;
          const id = deleteTarget.id;
          deleteDraft.mutate(id, {
            onSuccess: () => toast({ title: "Draft discarded", variant: "success" }),
          });
          setDeleteTarget(null);
        }}
        title="Discard this draft?"
        description="The parked order and everything in it will be removed. This cannot be undone."
        confirmLabel="Discard"
        loading={deleteDraft.isPending}
      />

      {/* Scan-to-draft prompt — pick which parked draft the scan joins. A Modal (Radix): it names itself, traps Tab, closes on
          Escape or the backdrop, and its role="dialog" data-state="open" also keeps the scan listener above from firing again. */}
      {scanPrompt && (
        <Modal
          open
          onClose={() => setScanPrompt(null)}
          title="Add scanned item to a draft?"
          className="max-w-sm !p-0"
          onOpenAutoFocus={(e) => {
            // First focus on the first choice, not the close X.
            e.preventDefault();
            promptListRef.current?.querySelector("button")?.focus();
          }}
        >
          <p className="-mt-3 mb-3 px-5 font-mono text-xs text-navy/60">{scanPrompt}</p>
          <ul
            ref={promptListRef}
            className="max-h-[50vh] divide-y divide-surface-border overflow-y-auto border-t border-surface-border"
          >
            {list.map((draft) => {
              const { title, itemCount } = draftSummary(draft);
              return (
                <li key={draft.id}>
                  <button
                    type="button"
                    onClick={() => resume(draft, scanPrompt)}
                    className="flex w-full items-center justify-between gap-3 px-5 py-3 text-left transition-colors hover:bg-surface-raised"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-navy">{title}</span>
                      <span className="block text-xs text-navy/60">
                        {itemCount} item{itemCount === 1 ? "" : "s"}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs font-semibold text-brand-600">Add</span>
                  </button>
                </li>
              );
            })}
          </ul>
          <div className="border-t border-surface-border px-5 py-3">
            <button
              type="button"
              onClick={() => {
                setScanPrompt(null);
                router.push(newOrderHref(scanPrompt));
              }}
              className="text-sm font-medium text-navy/70 hover:text-navy"
            >
              Start a new order instead
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
