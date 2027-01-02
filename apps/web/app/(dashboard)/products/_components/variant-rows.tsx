"use client";

import * as React from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ChevronDown, ChevronRight, Plus, Sparkles } from "lucide-react";
import { buttonVariants, cn } from "@routeflow/ui/web";

/** W-4027: the staff list shows main products; a row with variants unfolds and shows them as rows of their own. */
interface ListRow<T> {
  id: string;
  name: string;
  kind?: string;
  /** False: the search or filters didn't match this product itself. */
  matches?: boolean;
  variants?: T[];
}

const matchCount = (p: ListRow<ListRow<unknown>>) =>
  (p.variants ?? []).filter((v) => v.matches).length;

/** A row opens by itself when it is here for a variant, or for only some of them: the reader sees why. */
const opensItself = (p: ListRow<ListRow<unknown>>) => {
  const hits = matchCount(p);
  return hits > 0 && (p.matches === false || hits < p.variants!.length);
};

export function useVariantRows<T extends ListRow<T>>(list: T[], selected: ReadonlySet<string>) {
  // Opened or closed (`-id`) by hand. Kept in `?open=`, as the page and search are, so Back finds the rows open.
  const kept = useSearchParams().get("open");
  const [pressed, setPressed] = React.useState<Record<string, boolean>>(() => {
    const ids = kept?.split(",") ?? [];
    return Object.fromEntries(ids.map((id) => [id.replace(/^-/, ""), !id.startsWith("-")]));
  });
  // a variant comes without its main product, which its name and "Hidden by parent" need
  const mains = React.useMemo(
    () => list.map((p) => ({ ...p, variants: p.variants?.map((v) => ({ ...v, parent: p })) }) as T),
    [list],
  );
  const loaded = React.useMemo(() => mains.flatMap((p) => [p, ...(p.variants ?? [])]), [mains]);
  // a ticked variant is always in view, so no press acts on a product that isn't shown as ticked
  const isOpen = (p: T) =>
    !!p.variants?.some((v) => selected.has(v.id)) || (pressed[p.id] ?? opensItself(p));
  const open = Object.fromEntries(mains.filter(isOpen).map((p) => [p.id, true]));
  return {
    mains,
    /** Every product the page holds, closed rows too. */
    loaded,
    open,
    shown: mains.flatMap((p) => (open[p.id] ? [p, ...(p.variants ?? [])] : [p])),
    toggle: (id: string) => {
      const next = { ...pressed, [id]: !open[id] };
      setPressed(next);
      const ids = Object.keys(next).map((k) => (next[k] ? k : `-${k}`));
      const query = new URLSearchParams(window.location.search);
      query.set("open", ids.join());
      window.history.replaceState(window.history.state, "", `?${query}`);
      // the table draws its cells again, so the pressed button is a new one: give it the keyboard back
      requestAnimationFrame(() => document.getElementById(`variants-of-${id}`)?.focus());
    },
    reset: () => setPressed({}),
  };
}

const TOOL =
  "flex min-h-[44px] items-center gap-1.5 rounded px-3 text-xs text-navy/70 transition-colors hover:text-brand-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500 aria-disabled:cursor-not-allowed aria-disabled:opacity-60";

/** Under a main product's name: open or close its variants, and add one. */
export function VariantTools({
  product,
  open,
  selected,
  onToggle,
  onAdd,
}: {
  product: ListRow<ListRow<unknown>>;
  open: boolean;
  selected: ReadonlySet<string>;
  onToggle: () => void;
  onAdd?: () => void;
}) {
  const count = product.variants?.length ?? 0;
  if (!count && product.kind !== "FAMILY") return null;
  const hits = matchCount(product);
  const held = !!product.variants?.some((v) => selected.has(v.id));
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div
      className="relative z-10 -ml-3 flex flex-wrap items-center"
      onClick={(e) => e.stopPropagation()}
    >
      {count > 0 && (
        <button
          type="button"
          id={`variants-of-${product.id}`}
          aria-expanded={open}
          aria-disabled={held}
          aria-describedby={held ? `held-${product.id}` : undefined}
          onClick={() => !held && onToggle()}
          className={cn(TOOL, "font-medium text-brand-600")}
        >
          <Chevron className="h-3.5 w-3.5" />
          {`${count} variant${count === 1 ? "" : "s"}`}
          {hits > 0 && hits < count && `, ${hits} match${hits === 1 ? "es" : ""}`}
          <span className="sr-only"> in {product.name}</span>
        </button>
      )}
      {held && (
        <span id={`held-${product.id}`} className="px-3 text-xs text-navy/70">
          Untick the variants to close this
        </span>
      )}
      {onAdd && (
        <button type="button" onClick={onAdd} className={TOOL}>
          <Plus className="h-3.5 w-3.5" />
          Add variant <span className="sr-only">to {product.name}</span>
        </button>
      )}
    </div>
  );
}

/** What a tick means, where the page has main products. */
export function TickNote({ rows }: { rows: ListRow<unknown>[] }) {
  if (!rows.some((p) => p.variants?.length)) return null;
  return (
    <p className="px-1 text-xs text-navy/70">
      A tick is for one product. To tick variants, open their main product. Hiding or restricting a
      main product covers its variants too.
    </p>
  );
}

/** Opens the card that suggests families (Settings, Invoicing). */
export const FindFamiliesLink = () => (
  <Link
    href="/settings?tab=invoicing#product-totals"
    className={buttonVariants({ variant: "secondary" })}
  >
    <Sparkles className="mr-2 h-4 w-4" />
    Find product families
  </Link>
);
