import { BadgePercent, Handshake, MapPin, ShieldCheck, Store, Truck } from "lucide-react";
import type { NavLayout, NavPreset } from "@routeflow/types";
import { applyNavLayout } from "./nav-layout";
import { navLeaves } from "./nav-index";
import { driverNavItemVisible } from "@/lib/portal-routing";
import { matchPlanGatedRoute, modeGatedVisible, planFlagVisible } from "@/lib/plan-gated-nav";
import {
  CUSTOMER_NAV,
  DRIVER_NAV,
  INSIGHTS_LEAF,
  invoiceLedNav,
  OPERATOR_NAV,
  SALES_FIRST_NAV,
  type NavEntry,
  type NavLeaf,
} from "./nav-config";

/** The two add-on entries. Exported so the header's parent table (nav-parent.ts) names them from here. */
export const SALES_AGENTS_LEAF: NavLeaf = {
  kind: "leaf",
  label: "Sales agents",
  href: "/sales-agents",
  icon: Handshake,
};
export const COMMISSIONS_LEAF: NavLeaf = {
  kind: "leaf",
  label: "Commissions",
  href: "/finance/commissions",
  icon: BadgePercent,
};

/**
 * Everything the sidebar needs to decide which entries exist. The dashboard layout reads these
 * from its hooks and passes them in; this module reads nothing itself, so the whole menu is one
 * pure function of its context (UX guide improvement 3; the seam improvement 10 will read).
 */
export type OperatorNavContext = {
  role: string | undefined;
  canActAsDriver: boolean | undefined;
  routesAccess: boolean;
  deliveryAccess: boolean;
  addonsLoading: boolean;
  hasSalesAgents: boolean;
  counterEnabled: boolean;
  regulatedLoading: boolean;
  regulatedSections: ReadonlyArray<{ id: string; name: string }> | undefined;
  /** useInsightsAccess(): may this viewer open Product insights? (the same predicate as every other entry to it) */
  insightsAccess: boolean;
  plan: { flags: readonly string[] | undefined; resolved: boolean; failed: boolean };
  modes?: Readonly<Record<string, string>>;
  /** The business's saved sidebar layout (GET /settings); undefined while loading or when the read failed. */
  navLayout?: NavLayout;
  /** W-3531: one of the two invoicing accesses: Invoices, Customers and Products are the whole menu. */
  limited?: boolean;
  /** W-2923: "Invoices only" is chosen: no Dispatch, and orders are one "Past orders" link. */
  invoicesOnly?: boolean;
  /** How many orders are still open; undefined while loading or when the read failed. */
  openOrders?: number;
};

/** The group that holds orders: `orders` in the classic grouping, `sales` in Sales / Purchasing / Finance (W-1500). */
const isSalesGroup = (e: NavEntry): boolean =>
  e.kind === "group" && (e.id === "orders" || e.id === "sales");

/** W-1500: the base menu a preset picks; a missing or unknown preset is classic. */
function staffBase(preset: NavPreset | undefined): NavEntry[] {
  if (preset === "invoice-led") return invoiceLedNav();
  return preset === "sales-purchasing-finance" ? SALES_FIRST_NAV : OPERATOR_NAV;
}

function getNavForRole(
  role: string | undefined,
  canActAsDriver: boolean | undefined,
  access: { routesAccess: boolean; deliveryAccess: boolean },
  addonsLoading = false,
  preset?: NavPreset,
): NavEntry[] {
  const { routesAccess, deliveryAccess } = access;
  if (role === "CUSTOMER") return CUSTOMER_NAV;
  if (role === "DRIVER") {
    // Drivers run both recurring routes and ad-hoc delivery trips, so "My
    // Routes"/"Today's route" need either surface unlocked — not just
    // recurring routes. GET /route-runs/my-runs is gated the same way
    // server-side (RouteRunsController's own @RequireAddon).
    return DRIVER_NAV.filter((e) => e.kind !== "leaf" || driverNavItemVisible(e.href, access));
  }

  // Tenants without either addon never see the Dispatch group — it's gated
  // on having at least one of the two features. While the shared addons fetch is in flight the answer is unknown, so
  // a skeleton holds Dispatch's own place in either grouping and the rail does not grow once it resolves.
  const showDispatchGroup = routesAccess || deliveryAccess;
  let baseNav = staffBase(preset).flatMap((entry): NavEntry[] => {
    if (entry.kind !== "group" || entry.id !== "dispatch") return [entry];
    if (!showDispatchGroup)
      return addonsLoading
        ? [{ kind: "skeleton", key: "dispatch-skeleton", holds: "dispatch" }]
        : [];
    // Inside a visible Dispatch group, the routes/delivery leaves are each
    // gated on their own feature; the Dispatch overview and Drivers are shared by both
    // and always render once the group itself is showing.
    return [
      {
        ...entry,
        children: entry.children.filter((c) => {
          if (c.href === "/routes") return routesAccess;
          if (c.href === "/deliveries") return deliveryAccess;
          return true;
        }),
      },
    ];
  });

  // Shipments lives in Dispatch; a tenant without that group keeps it at the end of Orders (Sales) so the page
  // is still one click away. While the addons query is in flight Dispatch is absent only because it is
  // unresolved, so Shipments waits for the answer instead of hopping groups.
  if (!showDispatchGroup && !addonsLoading) {
    baseNav = baseNav.map((entry): NavEntry => {
      if (entry.kind !== "group" || !isSalesGroup(entry)) return entry;
      return {
        ...entry,
        children: [
          ...entry.children,
          { kind: "leaf", label: "Shipments", href: "/shipments", icon: Truck },
        ],
      };
    });
  }

  // Operators who can also act as drivers get "My Routes" inside the
  // Dispatch group instead of as a stand-alone top-level item.
  if (canActAsDriver && showDispatchGroup) {
    baseNav = baseNav.map((entry): NavEntry => {
      if (entry.kind === "group" && entry.id === "dispatch") {
        const alreadyHasMyRoutes = entry.children.some((c) => c.href === "/routes/my-runs");
        if (alreadyHasMyRoutes) return entry;
        return {
          ...entry,
          children: [
            ...entry.children,
            { kind: "leaf", label: "My Routes", href: "/routes/my-runs", icon: MapPin },
          ],
        };
      }
      return entry;
    });
  }

  return baseNav; // OPERATOR, SUPER_ADMIN, TENANT_ADMIN, unknown
}

/**
 * Lite-L2 (WP8): drop every nav leaf whose href is a plan-gated route
 * (`PLAN_GATED_NAV`) the current plan doesn't grant — `planFlagVisible` gives the
 * three-valued rule (hidden while loading, shown on a fetch failure). A leaf not in
 * PLAN_GATED_NAV is always kept. A group left with zero children after filtering is
 * dropped entirely (same precedent as the Dispatch-group filter above).
 */
function filterPlanGatedNav(
  entries: NavEntry[],
  planState: { flags: readonly string[] | undefined; resolved: boolean; failed: boolean },
  modes?: Readonly<Record<string, string>>,
): NavEntry[] {
  const isVisible = (href: string): boolean => {
    // SA-1032: a back-office config mode (e.g. promotions off) hides its page's entry.
    if (!modeGatedVisible(href, modes)) return false;
    const key = matchPlanGatedRoute(href);
    if (!key) return true;
    return planFlagVisible({
      enabled: planState.flags === undefined || planState.flags.includes(key),
      resolved: planState.resolved,
      failed: planState.failed,
    });
  };
  return entries.reduce<NavEntry[]>((acc, entry) => {
    if (entry.kind === "leaf") {
      if (isVisible(entry.href)) acc.push(entry);
      return acc;
    }
    if (entry.kind === "group") {
      const children = entry.children.filter((c) => isVisible(c.href));
      if (children.length > 0) acc.push({ ...entry, children });
      return acc;
    }
    acc.push(entry); // skeleton
    return acc;
  }, []);
}

/** Product insights is added, never removed: only a viewer who may use it gets the leaf (last child of Reports & analytics). */
function withInsights(entries: NavEntry[], insightsAccess: boolean): NavEntry[] {
  if (!insightsAccess) return entries;
  return entries.map((entry): NavEntry =>
    entry.kind === "group" && entry.id === "reports"
      ? { ...entry, children: [...entry.children, INSIGHTS_LEAF] }
      : entry,
  );
}

/**
 * The whole sidebar: the base menu for this viewer, then the tenant's layout pass at this ONE exit (SA-1209), so both
 * return paths of `buildBaseNav` and the injected entries go through it. Only staff get a layout; undefined (loading or
 * failed) leaves the base menu unchanged.
 */
export function buildOperatorNav(ctx: OperatorNavContext): NavEntry[] {
  const base = buildBaseNav(ctx);
  const isStaff = ctx.role !== "CUSTOMER" && ctx.role !== "DRIVER";
  // W-3531: Invoices is what a ready-made access is for, so it always stays.
  return isStaff
    ? applyNavLayout(base, ctx.navLayout, ctx.limited ? "/invoices" : undefined)
    : base;
}

/**
 * The viewer's visible menu BEFORE the business's layout: what the command palette, the g keys, the shortcut help and
 * the quick actions read (display only, L-305: hiding a page only tidies the sidebar). It follows the chosen grouping
 * (the preset picks the base menu, W-1500) but never the pins, order or hidden pages.
 */
export function buildOperatorNavIndex(ctx: OperatorNavContext): NavEntry[] {
  return buildBaseNav(ctx);
}

const RUN_LISTS = ["/routes", "/deliveries"];

/**
 * The same index, for search and the g keys. W-2923: "Invoices only" still finds Routes and Order delivery, whoever finds
 * them without that setting: a run stays open until its cash is settled on its own page, and these lists lead to it.
 */
export function buildSearchNav(ctx: OperatorNavContext): NavEntry[] {
  const nav = buildOperatorNavIndex(ctx);
  if (!ctx.invoicesOnly) return nav;
  const have = new Set(navLeaves(nav).map((l) => l.href));
  const full = navLeaves(buildOperatorNavIndex({ ...ctx, invoicesOnly: false }));
  return [...nav, ...full.filter((l) => RUN_LISTS.includes(l.href) && !have.has(l.href))];
}

const LIMITED_NAV = ["/invoices", "/customers", "/products"].map((href) =>
  navLeaves(OPERATOR_NAV).find((l) => l.href === href)!,
);

/** W-2923: the orders group is called Sales and ends with Past orders, so open orders can still be finished. */
function withPastOrders(nav: NavEntry[], openCount: number | undefined): NavEntry[] {
  return nav.map((entry): NavEntry => {
    if (entry.kind !== "group" || !isSalesGroup(entry)) return entry;
    const others = entry.children.filter((c) => c.href !== "/orders");
    const past = entry.children
      .filter((c) => c.href === "/orders")
      .map((c) => ({ ...c, label: "Past orders", openCount }));
    return { ...entry, label: "Sales", children: [...others, ...past] };
  });
}

function buildBaseNav(ctx: OperatorNavContext): NavEntry[] {
  if (ctx.limited) return LIMITED_NAV;
  const { role, counterEnabled, addonsLoading, hasSalesAgents, regulatedLoading } = ctx;
  const isStaff = role !== "CUSTOMER" && role !== "DRIVER";
  // CUSTOMER/DRIVER menus have neither a Dispatch nor a Sales agents entry and never take a preset. The Dispatch
  // skeleton (add-ons still loading) is placed by getNavForRole, where Dispatch itself sits in either grouping.
  // W-2923: "Invoices only" draws the menu of a business without Dispatch.
  const noDispatch = isStaff && ctx.invoicesOnly === true;
  let base = getNavForRole(
    role,
    ctx.canActAsDriver,
    {
      routesAccess: ctx.routesAccess && !noDispatch,
      deliveryAccess: ctx.deliveryAccess && !noDispatch,
    },
    addonsLoading && !noDispatch,
    isStaff ? ctx.navLayout?.preset : undefined,
  );

  if (!isStaff) return base;

  // POS-7a: "Counter" is the FIRST child of the Orders (Sales) group (above All Orders): the single-active
  // matcher then lights only Counter on /orders/counter-sale; nothing else moves.
  if (counterEnabled) {
    base = base.map((entry): NavEntry =>
      entry.kind === "group" && isSalesGroup(entry)
        ? {
            ...entry,
            children: [
              { kind: "leaf", label: "Counter", href: "/orders/counter-sale", icon: Store },
              ...entry.children,
            ],
          }
        : entry,
    );
  }

  // "Regulated Items" nav group — one child per active regulated section, each
  // opening that section's dashboard. Shown whenever the tenant has ≥1 section
  // (an empty group is never spliced); a skeleton holds its place while the
  // tracked-categories fetch is still in flight.
  const inject: NavEntry[] = [];
  const sections = ctx.regulatedSections ?? [];
  if (regulatedLoading) {
    inject.push({ kind: "skeleton", key: "regulated-skeleton", holds: "regulated" });
  } else if (sections.length > 0) {
    inject.push({
      kind: "group",
      id: "regulated",
      label: "Regulated items",
      icon: ShieldCheck,
      children: sections.map((s) => ({
        kind: "leaf" as const,
        label: s.name,
        href: `/compliance/${s.id}`,
        icon: ShieldCheck,
      })),
    });
  }

  if (addonsLoading) {
    // Sales Agents (+ its Commissions child inside Finance) pops in off the
    // same addons fetch as Dispatch — hold a skeleton at the leaf's position
    // (right after a top-level Customers) meanwhile. Inside the Sales group (W-1500) a skeleton cannot sit among
    // children, so the leaf simply joins the group once the answer lands.
    const idx = base.findIndex((e) => e.kind === "leaf" && e.href === "/customers");
    const skeleton: NavEntry = {
      kind: "skeleton",
      key: "sales-agents-skeleton",
      holds: "/sales-agents",
    };
    if (idx !== -1) base = [...base.slice(0, idx + 1), skeleton, ...base.slice(idx + 1)];
  } else if (hasSalesAgents) {
    // "Sales agents" right after Customers (a top-level leaf in classic, a Sales child in Sales first);
    // "Commissions" at the end of the Finance group. Same splice style as
    // the canActAsDriver Dispatch rewrite above — never mutate OPERATOR_NAV.
    base = base.flatMap((entry): NavEntry[] => {
      if (entry.kind === "leaf" && entry.href === "/customers") return [entry, SALES_AGENTS_LEAF];
      if (entry.kind === "group" && entry.children.some((c) => c.href === "/customers")) {
        const i = entry.children.findIndex((c) => c.href === "/customers");
        const children = [...entry.children];
        children.splice(i + 1, 0, SALES_AGENTS_LEAF);
        return [{ ...entry, children }];
      }
      if (entry.kind === "group" && entry.id === "finance") {
        return [{ ...entry, children: [...entry.children, COMMISSIONS_LEAF] }];
      }
      return [entry];
    });
  }

  // Lite-L2 (WP8/R4.3): hide gated leaves before the Reports & analytics-relative inject index
  // is computed, so Regulated Items still lands in the right spot even when that group is hidden
  // (reports and analytics are both in PLAN_GATED_NAV).
  base = filterPlanGatedNav(withInsights(base, ctx.insightsAccess), ctx.plan, ctx.modes);
  if (ctx.invoicesOnly) base = withPastOrders(base, ctx.openOrders);

  if (inject.length === 0) return base;

  const idx = base.findIndex((e) => e.kind === "group" && e.id === "reports");
  return idx === -1
    ? [...base, ...inject]
    : [...base.slice(0, idx + 1), ...inject, ...base.slice(idx + 1)];
}
