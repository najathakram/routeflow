import type { PageParent } from "@/lib/page-parent";
import type { NavLeaf } from "./nav-config";

/**
 * The parent the header's back control links to (W-2538). The menu's own leaves answer most routes; this table holds
 * only the routes whose parent is not a menu entry.
 */
const ROUTE_PARENTS: ReadonlyArray<[RegExp, string, string]> = [
  [/^\/invoices\/recurring\/(?:new|[^/]+\/edit)$/, "/invoices/recurring", "Recurring invoices"],
  [/^(\/invoices\/[^/]+)\/edit$/, "$1", "Invoice"],
  [/^(\/routes\/[^/]+)\/dispatch$/, "$1", "Route detail"],
  [/^(\/purchase-orders\/[^/]+)\/receive$/, "$1", "Purchase order"],
  [/^\/inventory\/stock-counts\/[^/]+$/, "/inventory/stock-counts", "Stock counts"],
  [
    /^\/settings\/restrictions\/rules\/[^/]+$/,
    "/settings/restrictions/rules",
    "Portal limits & rules",
  ],
  [/^\/compliance\/[^/]+$/, "/compliance", "Regulated items"],
  [/^\/insights\/products\/([^/]+)$/, "/products/$1", "Product"],
];

/** `leaves` in order of preference (the person's own menu first). Null: no parent, so go back in history. */
export function parentOf(pathname: string, leaves: readonly NavLeaf[]): PageParent | null {
  for (const [pattern, href, label] of ROUTE_PARENTS) {
    const match = pattern.exec(pathname);
    if (match) return { href: href.replace("$1", match[1] ?? ""), label };
  }
  if (leaves.some((l) => l.href === pathname)) return null;
  let best: NavLeaf | null = null;
  for (const leaf of leaves) {
    if (pathname.startsWith(leaf.href + "/") && leaf.href.length > (best?.href.length ?? 0))
      best = leaf;
  }
  return best && { href: best.href, label: best.label };
}
