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
  inView?: T[];
}

const matchCount = (p: ListRow<ListRow<unknown>>) =>
  (p.variants ?? []).filter((v) => v.matches).length;

/** A row opens by itself, on its matches, when it is here for a variant or for only some of them. */
const opensItself = (p: ListRow<ListRow<unknown>>) => {
  const hits = matchCount(p);
  return hits > 0 && (p.matches === false || hits < p.variants!.length);
};

const readOpen = (kept: string | null): Record<string, boolean> =>
  Object.fromEntries(
    (kept?.split(",") ?? []).map((id) => [id.replace(/^-/, ""), !id.startsWith("-")]),
  );

export function useVariantRows<T extends ListRow<T>>(
  list: T[],
  selected: ReadonlySet<string>,
  page: number,
  turning: boolean,
) {
  // Opened or closed (`-id`) by hand. Kept in `?open=`, as the page and search are, so Back finds the rows open.
  const kept = useSearchParams().get("open");
  const [pressed, setPressed] = React.useState(() => readOpen(kept));
  // the menu's Products, or Back, can change the address while the list stays: the live one, a press may be newer
  React.useEffect(() => {
    setPressed(readOpen(new URLSearchParams(window.location.search).get("open")));
  }, [kept]);
  // every draw of the table makes its cells new: give the keyboard back to the button it was on
  const focused = React.useRef<string>(null);
  React.useEffect(() => {
    if (!focused.current || document.activeElement !== document.body) return;
    document.getElementById(`variants-of-${focused.current}`)?.focus({ preventScroll: true });
  });
  // a variant comes without its main product, which its name and "Hidden by parent" need
  const whole = React.useMemo(
    () => list.map((p) => ({ ...p, variants: p.variants?.map((v) => ({ ...v, parent: p })) }) as T),
    [list],
  );
  const loaded = React.useMemo(() => whole.flatMap((p) => [p, ...(p.variants ?? [])]), [whole]);
  const mains = React.useMemo(() => {
    const inView = (p: T) => {
      const all = p.variants ?? [];
      if (pressed[p.id]) return all;
      const own = opensItself(p);
      // a ticked variant is always in view, so no press acts on a product that isn't shown as ticked
      const held = all.some((v) => selected.has(v.id));
      if (!held && (!own || pressed[p.id] === false)) return [];
      return own ? all.filter((v) => v.matches || selected.has(v.id)) : all;
    };
    return whole.map((p) => ({ ...p, inView: inView(p) }));
  }, [whole, pressed, selected]);
  const open = Object.fromEntries(mains.filter((p) => p.inView.length).map((p) => [p.id, true]));
  return {
    mains,
    loaded,
    open,
    shown: mains.flatMap((p) => [p, ...p.inView]),
    /** By hand: show every variant, or none. */
    press: (id: string, show: boolean) => {
      const next = { ...pressed, [id]: show };
      setPressed(next);
      focused.current = id;
      // this write would cancel a page change on its way, and the new page closes the rows anyway
      if (turning) return;
      const ids = Object.keys(next).map((k) => (next[k] ? k : `-${k}`));
      const query = new URLSearchParams(window.location.search);
      if (page > 1) query.set("page", String(page)); // a search typed and cleared leaves it out of the address
      query.set("open", ids.join());
      // no state: Next takes a write with its own state for its own, and the address would change behind its back
      window.history.replaceState(null, "", `?${query}`);
    },
    reset: () => setPressed({}),
    /** Null when the person leaves the button; React says nothing when a draw takes it away. */
    focus: (id: string | null) => void (focused.current = id),
  };
}

const TOOL =
  "flex min-h-[44px] items-center gap-1.5 rounded px-3 text-xs text-navy/70 transition-colors hover:text-brand-500 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-500 aria-disabled:cursor-not-allowed aria-disabled:opacity-60";

/** Under a main product's name: open or close its variants, and add one. */
export function VariantTools({
  product,
  open,
  selected,
  onPress,
  onFocus,
  onAdd,
}: {
  product: ListRow<ListRow<unknown>>;
  open: boolean;
  selected: ReadonlySet<string>;
  onPress: (show: boolean) => void;
  onFocus: (id: string | null) => void;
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
          onClick={() => !held && onPress(!open)}
          onFocus={() => onFocus(product.id)}
          onBlur={() => onFocus(null)}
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
      {open && product.inView!.length < count && (
        <button type="button" onClick={() => onPress(true)} className={TOOL}>
          Show all {count} variants <span className="sr-only">in {product.name}</span>
        </button>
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
