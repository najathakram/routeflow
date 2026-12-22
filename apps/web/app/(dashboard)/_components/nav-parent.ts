import type { PageParent } from "@/lib/page-parent";
import { COMMISSIONS_LEAF, SALES_AGENTS_LEAF } from "./build-operator-nav";
import { activeLeafHref } from "./nav-active";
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
  // these two menu entries arrive with the add-ons query: named here so the header never flashes a bare arrow
  [/^\/sales-agents\/[^/]+$/, SALES_AGENTS_LEAF.href, SALES_AGENTS_LEAF.label],
  [/^\/finance\/commissions\/[^/]+$/, COMMISSIONS_LEAF.href, COMMISSIONS_LEAF.label],
  [/^\/insights\/products\/([^/]+)$/, "/products/$1", "Product"],
];

/** `leaves` in order of preference (the person's own menu first). Null: no parent, so go back in history. */
export function parentOf(
  pathname: string,
  leaves: readonly NavLeaf[],
): Required<PageParent> | null {
  for (const [pattern, href, label] of ROUTE_PARENTS) {
    const match = pattern.exec(pathname);
    if (match) return { href: href.replace("$1", match[1] ?? ""), label };
  }
  const href = activeLeafHref([...leaves], pathname);
  if (!href || href === pathname) return null;
  return { href, label: leaves.find((l) => l.href === href)!.label };
}

/** The name of a page the header can speak of: a menu entry, or a fixed page of the table. */
export function pageName(path: string, leaves: readonly NavLeaf[]): string | null {
  return (
    leaves.find((l) => l.href === path)?.label ??
    ROUTE_PARENTS.find(([, href]) => href === path)?.[2] ??
    null
  );
}
