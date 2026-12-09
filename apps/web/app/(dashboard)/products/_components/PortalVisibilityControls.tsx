"use client";

import * as React from "react";
import { Ban, Eye, EyeOff } from "lucide-react";
import { Badge, Button, useToast } from "@routeflow/ui/web";
import { useAuth } from "@/lib/auth-context";
import { WriteButton, useReadOnlyGate } from "@/lib/read-only-gate";
import { OFF_PAGE_HINT_ID } from "@/lib/rule-chooser";
import { LimitInPortalDialog } from "@/components/portal-limits/LimitInPortalDialog";
import { useBulkSetPortalVisibility } from "@/lib/api/product-portal-visibility";
import {
  BULK_PORTAL_MAX,
  bulkPortalPayload,
  bulkPortalTooMany,
  canBulkSetPortalVisibility,
  HIDDEN_FROM_CUSTOMERS_HELP,
  HIDDEN_FROM_CUSTOMERS_LABEL,
  portalBadge,
  PORTAL_BADGE_LABEL,
  type PortalVisibilityRow,
} from "@/lib/product-portal-visibility-ui";

/** "Hidden" / "Hidden by parent" badge for a list row; renders nothing for a visible row. */
export function PortalHiddenBadge({ product }: { product: PortalVisibilityRow }) {
  const kind = portalBadge(product);
  if (!kind) return null;
  return (
    <span data-testid="portal-hidden-badge">
      <Badge variant="warning" label={PORTAL_BADGE_LABEL[kind]} />
    </span>
  );
}

/** Toolbar toggle: list only products hidden from the buyer portal. */
export function PortalHiddenFilter({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer select-none items-center gap-1.5 text-xs text-navy">
      <input
        type="checkbox"
        data-testid="portal-hidden-filter"
        aria-describedby="portal-hidden-filter-help"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      {HIDDEN_FROM_CUSTOMERS_LABEL}
    </label>
  );
}

/** The visible helper for the filter above. Render it under the toolbar row so it never wraps the row. */
export function PortalHiddenFilterHelp() {
  return (
    <p id="portal-hidden-filter-help" className="px-1 text-[11px] leading-tight text-navy/70">
      {HIDDEN_FROM_CUSTOMERS_HELP}
    </p>
  );
}

/** Bulk Hide / Show for the current selection (TENANT_ADMIN only, server-enforced too). */
export function PortalBulkButtons({
  selected,
  onDone,
  offPageHint,
}: {
  selected: Set<string>;
  onDone: () => void;
  /** Set while the selection came from "Select all matching" (ids beyond the page): both buttons are off, with this hint. */
  offPageHint?: string;
}) {
  const role = useAuth().user?.role;
  const { toast } = useToast();
  const bulk = useBulkSetPortalVisibility();
  if (!canBulkSetPortalVisibility(role, selected.size)) return null;
  const offPage = !!offPageHint;
  const tooMany = bulkPortalTooMany(selected.size);
  const run = (portalVisible: boolean) =>
    !offPage &&
    bulk.mutate(bulkPortalPayload(selected, portalVisible), {
      onSuccess: (res) => {
        toast({
          title: `${res.updated} ${portalVisible ? "shown in" : "hidden from"} portal, ${res.unchanged} unchanged`,
          variant: "success",
        });
        onDone();
      },
    });
  return (
    <>
      {tooMany && !offPage && (
        <span className="text-xs text-amber-700" data-testid="portal-bulk-limit">
          Select up to {BULK_PORTAL_MAX} products to hide or show ({selected.size} selected).
        </span>
      )}
      <Button
        variant="secondary"
        leftIcon={<EyeOff className="h-4 w-4" />}
        disabled={tooMany || offPage}
        title={offPageHint}
        aria-describedby={offPage ? OFF_PAGE_HINT_ID : undefined}
        loading={bulk.isPending}
        data-testid="portal-bulk-hide"
        onClick={() => run(false)}
      >
        Hide from portal
      </Button>
      <Button
        variant="secondary"
        leftIcon={<Eye className="h-4 w-4" />}
        disabled={tooMany || offPage}
        title={offPageHint}
        aria-describedby={offPage ? OFF_PAGE_HINT_ID : undefined}
        loading={bulk.isPending}
        data-testid="portal-bulk-show"
        onClick={() => run(true)}
      >
        Show in portal
      </Button>
    </>
  );
}

/**
 * "Limit in portal…" (state portal limits spec §1): sits right after Show in portal on the selection it acts on.
 * "Select all in category" opens the same dialog on a whole label category (covers products added later, and has
 * no 200 cap). TENANT_ADMIN and OPERATOR (owner ruling 10-07: operators are near-admins; the server is the authority).
 */
export function PortalLimitButtons({
  selected,
  onDone,
  offPageHint,
}: {
  selected: Set<string>;
  onDone: () => void;
  /** Set while the selection came from "Select all matching" (ids beyond the page): both controls are off, with this hint. */
  offPageHint?: string;
}) {
  const role = useAuth().user?.role;
  const readOnly = useReadOnlyGate().readOnly;
  const [mode, setMode] = React.useState<"products" | "category" | null>(null);
  if (role !== "TENANT_ADMIN" && role !== "OPERATOR") return null;
  const ids = Array.from(selected);
  return (
    <>
      <WriteButton
        variant="secondary"
        leftIcon={<Ban className="h-4 w-4" />}
        data-testid="portal-bulk-limit-open"
        disabled={!!offPageHint}
        title={offPageHint}
        aria-describedby={offPageHint ? OFF_PAGE_HINT_ID : undefined}
        onClick={() => setMode("products")}
      >
        Limit in portal…
      </WriteButton>
      <button
        type="button"
        data-testid="portal-select-all-category"
        disabled={readOnly || !!offPageHint}
        title={offPageHint}
        aria-describedby={offPageHint ? OFF_PAGE_HINT_ID : undefined}
        className="text-sm font-medium text-brand-600 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
        onClick={() => setMode("category")}
      >
        Select all in category
      </button>
      {mode !== null && (
        <LimitInPortalDialog
          open
          scope={{ kind: "products", productIds: mode === "category" ? [] : ids }}
          pickCategory
          onClose={() => setMode(null)}
          onDone={onDone}
        />
      )}
    </>
  );
}
