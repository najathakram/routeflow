"use client";

import * as React from "react";
import { usePathname } from "next/navigation";
import { Eye, EyeOff } from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { COST_DISPLAY_POLICY_KEY } from "@/lib/api/cost-display-setting";
import { useDeniedGroupsState, usePermissionsReadFailed } from "@/lib/api/my-permissions";
import { useTenantFeatures } from "@/lib/tenant-features";
import { HiddenCost } from "@/components/HiddenCost";

/**
 * W-3689: cost, margin and profit behind ONE eye per page. `pricing.costDisplay` picks how a page starts: "hidden",
 * "shown", or "standard" (no choice made: see STANDARD_STARTS_HIDDEN). A press holds until the page
 * is left. This is privacy at the screen, never access control: the server decides who may see cost. A setting or a
 * right that is not read yet counts as hidden, so a figure never flashes in front of a customer; a word this page does
 * not know (an older API) counts as no choice.
 */
export interface CostDisplay {
  /** Draw the figures? When false they must not be in the page at all: not covered, not read out. */
  shown: boolean;
  /** May this person press the eye? False without the right to see cost. */
  canToggle: boolean;
  toggle: () => void;
}

/** The pages that opened hidden before a business could choose: New sale, invoice edit, the order pages. */
const STANDARD_STARTS_HIDDEN = /^\/(orders(\/|$)|invoices\/(new|[^/]+\/edit)\/?$)/;

/**
 * Supplier bills belong to "Invoices & payments": who holds that reads and types every amount on them, with or without
 * "Pricing, costs & margins". Every other page with a cost asks for Pricing.
 */
const BILL_PAGES = /^\/vendor-bills(\/|$)/;

/**
 * Purchase orders and batch import showed whoever opens them every cost the server sends or the person types, with no
 * eye at all. The eye covers those figures and takes none away: it is there for everyone, also when it is off elsewhere.
 */
const PURCHASE_PAGES = /^\/(purchase-orders|settings\/batch-import)(\/|$)/;

/** Outside the dashboard there is no provider and nothing changes: figures show and there is no eye. */
export const CostDisplayContext = React.createContext<CostDisplay>({
  shown: true,
  canToggle: false,
  toggle: () => {},
});

export function CostDisplayProvider({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() ?? "";
  const features = useTenantFeatures().data;
  const mode = features?.modes?.[COST_DISPLAY_POLICY_KEY];
  const { denied, pending } = useDeniedGroupsState();
  const permsFailed = usePermissionsReadFailed();
  // The server opens a bill only to its own right, so a bill never waits for the read or goes blank when it fails
  const maySee = BILL_PAGES.test(pathname)
    ? !denied.includes("FINANCE")
    : !pending && !permsFailed && !denied.includes("PRICING");
  const canToggle = PURCHASE_PAGES.test(pathname) || (maySee && mode !== "off");

  const [pressed, setPressed] = React.useState<{ path: string; shown: boolean } | null>(null);
  // Leaving the page forgets the press (reset while rendering, so the next page never paints with the old answer)
  if (pressed && pressed.path !== pathname) setPressed(null);

  const starts =
    mode === "shown" ||
    (!!features && mode !== "hidden" && mode !== "off" && !STANDARD_STARTS_HIDDEN.test(pathname));
  const shown = canToggle && (pressed?.path === pathname ? pressed.shown : starts);
  const value = React.useMemo<CostDisplay>(
    () => ({ shown, canToggle, toggle: () => setPressed({ path: pathname, shown: !shown }) }),
    [shown, canToggle, pathname],
  );
  return <CostDisplayContext.Provider value={value}>{children}</CostDisplayContext.Provider>;
}

export const useCostDisplay = (): CostDisplay => React.useContext(CostDisplayContext);

/**
 * A window over any page whose costs come from the paper in the person's hand or from their own typing. It uses the
 * page's eye; where the page has none for this person, the window has its own, and starts hidden.
 */
export function OwnCosts({ children }: { children: React.ReactNode }) {
  const page = useCostDisplay();
  const [shown, setShown] = React.useState(false);
  const own = React.useMemo<CostDisplay>(
    () => ({ shown, canToggle: true, toggle: () => setShown((s) => !s) }),
    [shown],
  );
  return (
    <CostDisplayContext.Provider value={page.canToggle || page.shown ? page : own}>
      {children}
    </CostDisplayContext.Provider>
  );
}

/** The page's eye. Nothing for a person without the right to see cost. */
export function CostEye({ className }: { className?: string }) {
  const { shown, canToggle, toggle } = useCostDisplay();
  if (!canToggle) return null;
  const Icon = shown ? EyeOff : Eye;
  return (
    <button
      type="button"
      onClick={toggle}
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded px-2 py-1 text-sm transition-colors max-md:min-h-11",
        shown ? "bg-brand-500/10 text-brand-500" : "text-navy/70 hover:text-navy",
        className,
      )}
    >
      <Icon className="h-3.5 w-3.5" aria-hidden />
      {shown ? "Hide cost" : "Show cost"}
    </button>
  );
}

/** A cost figure: its children when costs show, else a dash with "Cost hidden" for a screen reader. */
export function Cost({ children }: { children: React.ReactNode }) {
  return useCostDisplay().shown ? <>{children}</> : <HiddenCost />;
}

/**
 * A field a person types a cost into. A cost already in it hides like any other; an empty field, and one this person has
 * typed in or is in now, stay open so entering costs works without the eye.
 */
export function CostField({
  value,
  label,
  children,
}: {
  value: string | number | null | undefined;
  /** Names the hidden field, e.g. "Unit cost, line 2". */
  label: string;
  children: React.ReactNode;
}) {
  const { shown, canToggle, toggle } = useCostDisplay();
  // What was typed here, not just that something was: when a line above is removed, this field gets the next line's cost
  const [typed, setTyped] = React.useState<string | null>(null);
  // While the person is in it the field stays, also when a scan puts another value there: the next scan needs its focus
  const [inside, setInside] = React.useState(false);
  const wrap = React.useRef<HTMLDivElement>(null);
  const current = value == null ? "" : String(value);
  // "1.50" typed and 1.5 kept are one cost
  const mine = typed === current || (!!typed?.trim() && Number(typed) === Number(current));
  if (shown || inside || current.trim() === "" || mine) {
    // display:contents: the wrapper only listens, it never changes the field's layout
    return (
      <div
        ref={wrap}
        className="contents"
        onChange={(e) => setTyped((e.target as HTMLInputElement).value)}
        onFocus={() => setInside(true)}
        // Once the cursor has landed: a field that goes while it is on its way lets a window take it (W-3584)
        onBlur={() => setTimeout(() => setInside(!!wrap.current?.contains(document.activeElement)))}
      >
        {children}
      </div>
    );
  }
  // No eye on the page (no Pricing right, or it is not read yet): the press opens this one field, so what a person typed,
  // or what the server gave them, can always be corrected
  return (
    <button
      type="button"
      onClick={canToggle ? toggle : () => setTyped(current)}
      aria-label={`${label}: hidden. Show cost`}
      className="flex min-h-9 w-full items-center justify-between gap-2 rounded border border-surface-border bg-sunken px-3 py-1.5 text-sm text-navy/70 hover:text-navy max-md:min-h-11"
    >
      <span aria-hidden>••••</span>
      <Eye className="h-3.5 w-3.5" aria-hidden />
    </button>
  );
}
