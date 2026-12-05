import {
  Bell,
  Building2,
  Calculator,
  CreditCard,
  FileText,
  Landmark,
  Layers,
  Mail,
  Package,
  PanelLeft,
  Plug,
  Receipt,
  ScanLine,
  ShieldCheck,
  ShoppingBag,
  Sparkles,
  Store,
  Tag,
  Truck,
  Upload,
  Users,
  type LucideIcon,
} from "lucide-react";

/** The 8 hub groups (row 376 regroup of direction 2b), in order. Rows come from the settings index; this is the chrome. */
export type GroupMeta = { key: string; title: string; icon: LucideIcon };

export const GROUP_META: GroupMeta[] = [
  { key: "business", title: "Business & team", icon: Building2 },
  { key: "fulfilment", title: "Orders & delivery", icon: Truck },
  { key: "counter", title: "Counter", icon: Store },
  { key: "selling", title: "Pricing & products", icon: ShoppingBag },
  { key: "payments", title: "Invoicing & payments", icon: Landmark },
  { key: "notifications", title: "Notifications & email", icon: Bell },
  { key: "compliance", title: "Compliance & restrictions", icon: ShieldCheck },
  { key: "integrations", title: "Integrations & import", icon: Sparkles },
];

/** Breadcrumb names, including the My account footer. */
export const GROUP_TITLES: Record<string, string> = {
  ...Object.fromEntries(GROUP_META.map((g) => [g.key, g.title])),
  footer: "My account",
};

/** One glyph per row (accent glyph on an accent-soft tile); a row without one wears its group's. */
export const ROW_ICONS: Record<string, LucideIcon> = {
  fulfillment: Truck,
  "counter-sales": Store,
  "out-of-stock-ordering": Package,
  "counter-quick-keys": Layers,
  "day-close": Receipt,
  "business-profile": Building2,
  "user-management": Users,
  sidebar: PanelLeft,
  invoicing: FileText,
  "how-to-pay": Landmark,
  "card-payments": CreditCard,
  "tier-names": Layers,
  costing: Calculator,
  "product-labels": Tag,
  "email-smtp": Mail,
  "claude-scanner": ScanLine,
  "import-data": Upload,
  gohighlevel: Plug,
};

/** The breadcrumb a search result shows: "Group › Page", or just the group when the page is the group (no stutter). */
export function entryCrumb(e: { groupKey: string; page?: string; label: string }): string {
  const group = GROUP_TITLES[e.groupKey];
  const tail = e.page ?? e.label;
  return tail === group ? group : `${group} › ${tail}`;
}

/**
 * "Frequently used" shortcuts (UX guide B16). Each names an index entry (`ENTRIES` in settings-index.ts) instead of a bare
 * href: the finder shows a chip only when the viewer's own index has that entry, and takes the href from it, so a
 * shortcut can never point at a page the viewer cannot open or drift from the row it mirrors.
 */
export const CHIPS: { entryId: string; label: string }[] = [
  { entryId: "invoicing", label: "Invoicing" },
  { entryId: "user-management", label: "User management" },
  { entryId: "import-data", label: "Import" },
  { entryId: "notifications", label: "Notifications" },
];
