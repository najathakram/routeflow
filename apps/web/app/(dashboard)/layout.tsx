"use client";

import * as React from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  Truck,
  Users,
  Package,
  Settings,
  Bell,
  ChevronRight,
  ChevronLeft,
  ChevronDown,
  LogOut,
  AlertTriangle,
  CheckCircle2,
  Trash2,
  User as UserIcon,
  Search,
  Menu,
  X,
  Check,
  Languages,
  ShieldAlert,
  Store,
  Smartphone,
} from "lucide-react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { cn, Avatar, ToastProvider } from "@routeflow/ui/web";
import { TenantLogo } from "@/components/TenantLogo";
import { EmbeddedCheckoutHost } from "@/components/billing/EmbeddedCheckoutHost";
import { PortalSwitchLink } from "@/components/PortalSwitchLink";
import { setLastPortalCookie } from "@/lib/presence-cookies";
import { loginUrlWithRedirect } from "@/lib/portal-routing";
import { createNavShortcutHandler } from "@/lib/nav-shortcuts";
import { CommandPalette, useCommandPalette } from "@/components/CommandPalette";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { BillingShellBanner, BillingStripReserve } from "@/components/BillingShellBanner";
import { DriverReadOnlyBanner } from "@/components/DriverReadOnlyBanner";
import { subscriptionPollInterval } from "@/lib/subscription-banner-state";
import { useSubscription } from "@/lib/api/billing";
import { billingScope } from "@/lib/billing-paid-notice";
import { hasAnyAppLink, useAppLinks } from "@/lib/api/app-links";
import { isInShell } from "@/lib/in-shell";
import { useAuth } from "@/lib/auth-context";
import {
  getImpersonation,
  exitImpersonation,
  subscribeImpersonation,
  type ImpersonationState,
} from "@/lib/impersonation";
import { PageTitleHeading, PageTitleProvider } from "@/lib/page-title-context";
import { useRealtimeUpdates } from "@/lib/hooks/useRealtimeUpdates";
import { useNotifications, type AppNotification } from "@/lib/hooks/useNotifications";
import { useExpiringAuthorizations, type ExpiringAuthorization } from "@/lib/api/authorizations";
import { usePendingPortalApprovals } from "@/lib/api/portal-approvals";
import { DraftDock } from "@/components/DraftDock";
import { DraftDockSlot } from "@/components/DraftDockSlot";
import { useGuardedSignOut } from "@/components/SignOutUnsentGuard";
import { useHasAddon, useTenantAddons } from "@/lib/api/tobacco";
import { useRoutesAccess, useDeliveryAccess, SALES_AGENTS_ADDON } from "@/lib/api/addons";
import { useCounterSaleGate } from "@/lib/api/counter-sale";
import { RegisterHeader } from "@/components/RegisterHeader";
import { guardCounterLeave } from "@/lib/counter-cart-signal";
import { NumberWheelGuard } from "@/components/NumberWheelGuard";
import { useInvoicesOnlyBusiness } from "@/lib/invoice-first-business";
import { useOrders } from "@/lib/api/orders";
import { useGuardedRouter } from "@/lib/use-guarded-router";
import { isRegisterPath, recordPreviousPath } from "@/lib/register-mode";
import { useCounterLanding, useOpenCounterPref } from "@/lib/use-counter-device-pref";
import { useTrackedCategories } from "@/lib/api/tracked-categories";
import { useI18n, LOCALES, LOCALE_LABELS } from "@/lib/i18n";
import { useDriveMode } from "@/lib/drive-mode";
import { useTenantFeatures } from "@/lib/tenant-features";
import { SkipToContentLink } from "@/components/SkipToContentLink";
import { useNoShellScroll } from "@/lib/use-no-shell-scroll";
import { useTrackEntry } from "@/lib/entry-from";
import { useInsightsAccess } from "@/components/insights/use-insights-access";
import { CostDisplayProvider } from "@/components/cost/CostDisplay";
import { RouteGuard } from "./_components/gates/RouteGuard";
import { HeaderBack } from "./_components/HeaderBack";
import {
  activeNavLeaf,
  navLeaves,
  navShortcuts,
  navShortcutTargets,
} from "./_components/nav-index";
import {
  buildOperatorNav,
  buildOperatorNavIndex,
  type OperatorNavContext,
} from "./_components/build-operator-nav";
import { PINNED_GROUP_LABEL } from "./_components/nav-layout";
import { OperatorNavContextProvider } from "./_components/operator-nav-context";
import { useNavLayout } from "@/lib/api/nav-layout";
import { StaffAccessProvider, useStaffAccess } from "@/lib/staff-access";
import { useOpenNavGroups, type NavGroupMode } from "./_components/use-open-nav-groups";

import { ConnectingNote } from "@/components/ConnectingNote";
import { type NavEntry, type NavGroup, type NavLeaf } from "./_components/nav-config";

// ─── Auth guard ───────────────────────────────────────────────────────────────
// Role-based route/plan gating lives in ./_components/gates/RouteGuard.tsx (and
// PlanGateBoundary.tsx) — moved out of this file so both are unit-testable on
// their own (a named export from an App Router layout.tsx fails `next build`'s
// layout-file export check; B449 fix-round finding 1).

function AuthGuard({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, isLoading, user } = useAuth();
  const router = useRouter();
  const pathname = usePathname();

  React.useEffect(() => {
    if (isLoading) return;
    if (!isAuthenticated) {
      // W-1812: keep the page (and its query) so sign-in lands back on it; read here, not via useSearchParams
      router.push(loginUrlWithRedirect(pathname, window.location.search));
      return;
    }
    if (user?.forcePasswordChange) {
      router.push("/change-password");
      return;
    }
    // "/" opens the portal used last when both a buyer and an operator session
    // are live (lib/portal-routing.ts) — record that this one rendered.
    setLastPortalCookie("op");
  }, [isAuthenticated, isLoading, user, router, pathname]);

  const waiting = (
    <div className="flex h-screen supports-[height:100dvh]:h-dvh flex-col gap-3 w-full items-center justify-center bg-background">
      <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      <ConnectingNote />
    </div>
  );
  if (isLoading) return waiting;
  if (!isAuthenticated || user?.forcePasswordChange) return null;
  // B471: DashboardShell wraps RouteGuard (not the other way around) so a locked route's
  // panel renders INSIDE the shell's <main> — the sidebar and header stay mounted and the
  // user can navigate away, instead of the lock replacing the whole shell.
  return (
    <StaffAccessProvider pending={waiting}>
      <DashboardShell>
        <RouteGuard>
          <CostDisplayProvider>{children}</CostDisplayProvider>
        </RouteGuard>
      </DashboardShell>
    </StaffAccessProvider>
  );
}

// ─── Nav link ─────────────────────────────────────────────────────────────────

function NavLink({
  item,
  collapsed,
  active,
  onNavigate,
}: {
  item: NavLeaf;
  collapsed: boolean;
  active: boolean;
  onNavigate?: () => void;
}) {
  const Icon = item.icon;
  const router = useRouter();
  const label = item.openCount ? `${item.label} · ${item.openCount} open` : item.label;
  return (
    <Link
      href={item.href}
      title={collapsed ? label : undefined}
      onClick={(e) => {
        // POS-7: a rail/drawer link cannot leave the counter while a sale is being recorded.
        if (guardCounterLeave(() => router.push(item.href))) {
          e.preventDefault();
          return;
        }
        onNavigate?.();
      }}
      data-testid="sidebar-nav-link"
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex items-center gap-3 rounded-[7px] px-2.5 py-2 text-[13px] font-medium transition-colors motion-reduce:transition-none",
        collapsed && "justify-center",
        active
          ? "bg-white/10 text-white shadow-[inset_2.5px_0_0_theme(colors.brand.300)]"
          : "text-white/70 hover:bg-white/[0.06] hover:text-white",
      )}
    >
      <Icon
        className={cn("h-[18px] w-[18px] shrink-0", active ? "text-brand-300" : "opacity-75")}
      />
      {!collapsed && <span className="truncate">{label}</span>}
    </Link>
  );
}

// ─── Nav group section ────────────────────────────────────────────────────────

function NavGroupSection({
  group,
  collapsed,
  activeHref,
  open,
  onToggle,
  onNavigate,
}: {
  group: NavGroup;
  collapsed: boolean;
  /** The href of the one active leaf of the whole menu (activeNavLeaf), or null. */
  activeHref: string | null;
  /** Whether the parent accordion currently has this group expanded. */
  open: boolean;
  /** Ask the parent to toggle this group (single-open accordion). */
  onToggle: (label: string) => void;
  onNavigate?: () => void;
}) {
  const activeChildHref = group.children.some((c) => c.href === activeHref) ? activeHref : null;
  const isAnyChildActive = activeChildHref !== null;
  // The group holding the active route is always shown expanded so the current
  // page is never hidden inside a collapsed group.
  const expanded = open || isAnyChildActive;

  const Icon = group.icon;

  // Collapsed rail: render each child as a flat icon-only link
  if (collapsed) {
    return (
      <>
        {group.children.map((child) => (
          <li key={child.href}>
            <NavLink
              item={child}
              collapsed={true}
              active={child.href === activeChildHref}
              onNavigate={onNavigate}
            />
          </li>
        ))}
      </>
    );
  }

  // Expanded: collapsible group header + indented children
  return (
    <li>
      <button
        onClick={() => onToggle(group.label)}
        data-testid="sidebar-nav-group-toggle"
        aria-expanded={expanded}
        className={cn(
          "flex w-full items-center gap-3 rounded-lg px-3 py-2 text-xs font-semibold transition-colors motion-reduce:transition-none",
          // /70 (5.28:1) clears WCAG AA; the old /40 inactive label was 3.23:1.
          isAnyChildActive ? "text-white" : "text-white/70 hover:text-white",
        )}
      >
        <Icon className="h-4 w-4 shrink-0" />
        <span className="flex-1 text-left">{group.label}</span>
        <ChevronRight
          className={cn(
            "h-3.5 w-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
            expanded && "rotate-90",
          )}
        />
      </button>
      {expanded && (
        <ul className="mt-0.5 flex flex-col gap-0.5 pl-3">
          {group.children.map((child) => (
            <li key={child.href}>
              <NavLink
                item={child}
                collapsed={false}
                active={child.href === activeChildHref}
                onNavigate={onNavigate}
              />
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

// ─── Sidebar nav list (shared by desktop rail + mobile drawer) ─────────────────

function SidebarNav({
  navStructure,
  collapsed,
  pathname,
  mode,
  userId,
  onNavigate,
}: {
  navStructure: NavEntry[];
  collapsed: boolean;
  pathname: string;
  /** "multi" (desktop rail): groups stay open and are remembered per user. "single" (phone drawer):
   *  today's accordion, one group at a time (UX guide improvement 1). */
  mode: NavGroupMode;
  userId: string | null | undefined;
  onNavigate?: () => void;
}) {
  const { isOpen, toggle: toggleGroup } = useOpenNavGroups({
    nav: navStructure,
    pathname,
    userId,
    mode,
  });

  // Exactly ONE leaf of the whole menu is active: the longest segment-boundary match (B918: a bare
  // startsWith lit both "Today's route" /routes/my-runs and "My Routes" /routes).
  const activeLeaf = activeNavLeaf(navStructure, pathname)?.href ?? null;

  return (
    <ul className="flex flex-col gap-0.5">
      {navStructure.map((entry) =>
        entry.kind === "skeleton" ? (
          // Held at a gated entry's position while its addon/entitlement query
          // resolves — same row height/padding as a group header, so nothing
          // shifts once the real group or leaf replaces it.
          <li key={entry.key} aria-hidden="true">
            <div
              className={cn(
                "flex items-center gap-3 rounded-lg px-3 py-2",
                collapsed && "justify-center px-0",
              )}
            >
              <div className="skeleton h-4 w-4 shrink-0 rounded" />
              {!collapsed && <div className="skeleton h-3 w-24 rounded-full" />}
            </div>
          </li>
        ) : entry.kind === "leaf" ? (
          <li key={entry.href}>
            <NavLink
              item={entry}
              collapsed={collapsed}
              active={activeLeaf === entry.href}
              onNavigate={onNavigate}
            />
          </li>
        ) : (
          <NavGroupSection
            key={entry.label}
            group={entry}
            collapsed={collapsed}
            activeHref={activeLeaf}
            open={entry.label === PINNED_GROUP_LABEL || isOpen(entry.label)}
            onToggle={toggleGroup}
            onNavigate={onNavigate}
          />
        ),
      )}
    </ul>
  );
}

// ─── Notification helpers ─────────────────────────────────────────────────────

function timeAgo(ts: number): string {
  const diff = (Date.now() - ts) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function NotificationIcon({ type }: { type: AppNotification["type"] }) {
  if (type === "urgent")
    return (
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-danger-bg">
        <AlertTriangle className="h-4 w-4 text-danger" />
      </span>
    );
  if (type === "route")
    return (
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-success-bg">
        <CheckCircle2 className="h-4 w-4 text-success" />
      </span>
    );
  if (type === "driver")
    return (
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-50">
        <Truck className="h-4 w-4 text-brand-500" />
      </span>
    );
  if (type === "buyer" || type === "crm")
    return (
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-50">
        <Users className="h-4 w-4 text-brand-500" />
      </span>
    );
  // stock
  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-warning-bg">
      <Package className="h-4 w-4 text-warning" />
    </span>
  );
}

// ─── Header ───────────────────────────────────────────────────────────────────

function expiryLabel(a: ExpiringAuthorization): string {
  if (a.expired) return "Expired";
  if (a.bucket === 1) return "Expires in ~1 day";
  if (a.bucket) return `Expires in ~${a.bucket} days`;
  return "Expiring soon";
}

/** Drive-mode indicator + one-tap Exit (pos-cost-roles-spec §4); shared by the full and the register header. */
function DriveModePill() {
  const { driveMode, setDriveMode } = useDriveMode();
  const { enabled: routesAccess } = useRoutesAccess();
  if (!(routesAccess && driveMode)) return null;
  return (
    <button
      onClick={() => setDriveMode(false)}
      className="ml-2 inline-flex shrink-0 items-center gap-1.5 rounded-full bg-brand-50 px-2.5 py-1 max-[379px]:ml-0 max-[379px]:px-1.5 text-[11px] font-semibold uppercase tracking-wider text-brand-600 transition-colors hover:bg-brand-100"
      title="Exit drive mode"
    >
      <Truck className="h-3.5 w-3.5" />
      <span className="dm-word">Drive mode</span>
      <X className="h-3 w-3 max-[379px]:hidden" />
    </button>
  );
}

/** W-3531: an invoicing access has no bell; what it lists is closed there. */
const NoBell: typeof DropdownMenu.Root = () => null;

/** POS-7: the bell, palette trigger and avatar/user menu: ONE component, used by the full header and the register header. */
function HeaderTools({
  onOpenPalette,
  showCounterPref,
  clerkTestId,
}: {
  onOpenPalette: () => void;
  /** POS-7: staff with the counter on get the "Open the counter on this device" menu item. */
  showCounterPref: boolean;
  /** Test id for the username beside the avatar (the register header's clerk). */
  clerkTestId?: string;
}) {
  const { user, logout } = useAuth();
  // SA-817 A8: an explicit sign-out with unsent orders on this device asks first; a session expiry never comes through here.
  const { requestSignOut, dialog: signOutDialog } = useGuardedSignOut(() => void logout(), user);
  const { locale, setLocale, t } = useI18n();
  const pathname = usePathname();
  const router = useGuardedRouter();
  const rawRouter = useRouter(); // a parked leave (Discard) must not re-ask
  const [bellOpen, setBellOpen] = React.useState(false);
  const [userOpen, setUserOpen] = React.useState(false);
  const { notifications, unreadCount, markAllRead, clear } = useNotifications();
  // Fix-round finding 2-new: usePendingPortalApprovals() now reads a plan flag
  // internally (GET /billing/subscription, @Roles(OPERATOR)) before its own
  // GET /customers/pending-portal-approvals (also OPERATOR-only) — a
  // CUSTOMER/DRIVER on their own /dashboard must fire neither.
  const { limited } = useStaffAccess();
  const isStaffRole = !limited && user?.role !== "CUSTOMER" && user?.role !== "DRIVER";
  const BellRoot = limited ? NoBell : DropdownMenu.Root;
  // #2254: GET /authorizations/expiring-soon is @Roles(OPERATOR) — staff only, like the above.
  const { data: expiring = [] } = useExpiringAuthorizations({ enabled: isStaffRole });
  // Buyer-connect requests whose sign-in email didn't match the customer
  // record — pinned in the bell until the seller approves or declines
  // (server-derived, so it's immune to mark-all-read/clear/localStorage loss).
  const { data: pendingApprovals = [] } = usePendingPortalApprovals({ enabled: isStaffRole });
  const bellCount = unreadCount + expiring.length + pendingApprovals.length;
  const { driveMode, setDriveMode } = useDriveMode();
  const counterPref = useOpenCounterPref();
  // Row 559: "Get the app" shows only when an install link is ready (fails closed while loading or on an
  // older api) and never inside the app shell itself.
  const { data: appLinks } = useAppLinks();
  const showGetTheApp = !limited && hasAnyAppLink(appLinks) && !isInShell();
  // Drive mode is a recurring-routes affordance ("My Routes"), so it's gated
  // on routesAccess (not delivery access).
  const { enabled: routesAccess } = useRoutesAccess();

  // B138: mirror ImpersonationBanner's read so the avatar menu never offers
  // "Sign out" while impersonation state exists (expired included — an expired
  // impersonation plus a /auth/logout POST races api-client's auto-exit).
  const [imp, setImp] = React.useState<ImpersonationState | null>(null);
  React.useEffect(() => {
    const read = () => setImp(getImpersonation());
    read();
    return subscribeImpersonation(read);
  }, []);
  React.useEffect(() => {
    setImp(getImpersonation());
  }, [pathname]);
  return (
    <div className="flex items-center gap-2">
      {/* Command palette trigger — Ledger search pill */}
      <button
        onClick={onOpenPalette}
        className="hidden h-11 w-[280px] items-center gap-2.5 rounded-full border border-line-strong bg-surface-raised px-3 text-[13px] text-ink-400 transition-colors hover:border-brand-300 hover:text-ink-500 md:flex lg:h-[34px]"
        aria-label="Open command palette"
      >
        <Search className="h-[15px] w-[15px]" />
        <span>{t("topbar.searchPlaceholder")}</span>
        <kbd className="ml-auto inline-flex h-5 items-center rounded-[5px] border border-line-strong bg-paper px-1.5 font-mono text-[11px] text-ink-500">
          ⌘K
        </kbd>
      </button>
      <button
        onClick={onOpenPalette}
        className="flex min-h-11 min-w-11 items-center justify-center rounded-lg p-2 text-navy/70 transition-colors hover:bg-surface-raised hover:text-navy md:hidden"
        aria-label="Open command palette"
      >
        <Search className="h-5 w-5" />
      </button>

      {/* Notification bell */}
      <BellRoot
        open={bellOpen}
        onOpenChange={(open) => {
          setBellOpen(open);
          if (open) markAllRead();
        }}
      >
        <DropdownMenu.Trigger asChild>
          <button
            className="relative flex min-h-11 min-w-11 items-center justify-center rounded-lg p-2 text-navy/70 transition-colors hover:bg-surface-raised hover:text-navy"
            aria-label={bellCount > 0 ? `${bellCount} notifications` : "Notifications"}
          >
            <Bell className="h-5 w-5" />
            {bellCount > 0 && (
              <span className="absolute right-1.5 top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-danger text-[10px] font-bold leading-none text-white">
                {bellCount > 9 ? "9+" : bellCount}
              </span>
            )}
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={8}
            className="z-50 w-80 rounded-lg border border-surface-border bg-white shadow-dropdown animate-in fade-in-0 zoom-in-95"
          >
            {/* Panel header */}
            <div className="flex items-center justify-between border-b border-surface-border px-4 py-3">
              <p className="text-sm font-semibold text-navy">Notifications</p>
              {notifications.length > 0 && (
                <button
                  onClick={clear}
                  className="flex items-center gap-1 text-xs text-navy/70 hover:text-danger transition-colors"
                  title="Clear all"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Clear all
                </button>
              )}
            </div>

            {/* List */}
            <div className="max-h-[60vh] overflow-y-auto">
              {/* Buyer-connect approval requests — pinned above everything else,
                server-derived so it stays until the seller acts (not cleared
                by "mark all read"/"clear", not lost on localStorage clear).
                Clicking a row goes to the customer page where Approve/Decline
                live (lib/api/portal-approvals.ts). */}
              {pendingApprovals.length > 0 && (
                <div className="border-b border-surface-border">
                  <p className="px-4 pt-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-navy/40">
                    Action needed
                  </p>
                  <ul className="divide-y divide-surface-border">
                    {pendingApprovals.map((a) => (
                      <DropdownMenu.Item
                        key={a.customerId}
                        asChild
                        onSelect={() => router.push(`/customers/${a.customerId}`)}
                      >
                        <li className="flex cursor-pointer items-start gap-3 bg-brand-50/40 px-4 py-3 outline-none transition-colors hover:bg-brand-50">
                          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-100 text-brand-600">
                            <Users className="h-4 w-4" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium text-navy">
                              {a.buyerName} wants to connect
                            </p>
                            <p className="mt-0.5 truncate text-xs text-navy/70 leading-snug">
                              {a.buyerEmail} → {a.customerName}
                            </p>
                          </div>
                        </li>
                      </DropdownMenu.Item>
                    ))}
                  </ul>
                </div>
              )}
              {/* W7b: license expiry section (30/7/1 + expired) */}
              {expiring.length > 0 && (
                <div className="border-b border-surface-border">
                  <p className="px-4 pt-3 pb-1 text-[11px] font-semibold uppercase tracking-wide text-navy/40">
                    Licenses
                  </p>
                  <ul className="divide-y divide-surface-border">
                    {expiring.map((a) => (
                      <li
                        key={a.id}
                        className={cn(
                          "flex items-start gap-3 px-4 py-3",
                          a.expired ? "bg-danger/5" : "bg-amber-50/50",
                        )}
                      >
                        <span
                          className={cn(
                            "mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
                            a.expired ? "bg-danger/10 text-danger" : "bg-amber-100 text-amber-700",
                          )}
                        >
                          <ShieldAlert className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium text-navy">
                            {a.categoryName} — {expiryLabel(a)}
                          </p>
                          <p className="mt-0.5 text-xs text-navy/70 leading-snug">
                            {a.customerName}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {notifications.length === 0 &&
              expiring.length === 0 &&
              pendingApprovals.length === 0 ? (
                <div className="flex flex-col items-center gap-2 py-10 text-center">
                  <Bell className="h-8 w-8 text-navy/20" />
                  <p className="text-sm text-navy/70">No notifications yet</p>
                  <p className="text-xs text-navy/30">
                    Order, delivery, and account alerts will appear here.
                  </p>
                </div>
              ) : notifications.length > 0 ? (
                <ul className="divide-y divide-surface-border">
                  {notifications.map((n) => (
                    <li
                      key={n.id}
                      className={cn(
                        "flex items-start gap-3 px-4 py-3 transition-colors",
                        !n.read && "bg-brand-50/40",
                      )}
                    >
                      <NotificationIcon type={n.type} />
                      {n.href ? (
                        <Link
                          href={n.href}
                          className="min-w-0 flex-1"
                          onClick={(e) => {
                            setBellOpen(false); // SA-1073 A-3: not a menu item, so nothing else closes the panel
                            if (guardCounterLeave(() => rawRouter.push(n.href!)))
                              e.preventDefault(); // POS-7: not mid-sale
                          }}
                        >
                          <p className="text-sm font-medium text-navy">{n.title}</p>
                          <p className="mt-0.5 text-xs text-navy/70 leading-snug">
                            {n.description}
                          </p>
                          <p className="mt-1 text-[10px] text-navy/30">{timeAgo(n.timestamp)}</p>
                        </Link>
                      ) : (
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium text-navy">{n.title}</p>
                          <p className="mt-0.5 text-xs text-navy/70 leading-snug">
                            {n.description}
                          </p>
                          <p className="mt-1 text-[10px] text-navy/30">{timeAgo(n.timestamp)}</p>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </BellRoot>

      {/* Avatar dropdown */}
      <DropdownMenu.Root open={userOpen} onOpenChange={setUserOpen}>
        <DropdownMenu.Trigger asChild>
          <button
            className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-surface-raised"
            aria-label="Open user menu"
          >
            <Avatar name={user?.username ?? ""} size="sm" />
            <span
              data-testid={clerkTestId}
              className={cn(
                "hidden text-sm font-medium text-navy sm:block",
                clerkTestId && "max-w-[8rem] truncate", // the register header is tight at 390 px
              )}
            >
              {user?.username}
            </span>
            <ChevronDown className="hidden h-4 w-4 text-navy/70 sm:block" />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={8}
            className="z-50 min-w-[160px] rounded-lg border border-surface-border bg-white py-1 shadow-dropdown animate-in fade-in-0 zoom-in-95"
          >
            <DropdownMenu.Item
              className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm text-navy outline-none hover:bg-surface-raised"
              onSelect={() => router.push("/settings")}
            >
              <UserIcon className="h-4 w-4 text-navy/70" />
              {t("menu.profile")}
            </DropdownMenu.Item>
            {showGetTheApp && (
              <DropdownMenu.Item
                className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm text-navy outline-none hover:bg-surface-raised"
                onSelect={() => router.push("/get-the-app")}
              >
                <Smartphone className="h-4 w-4 text-navy/70" />
                {t("menu.getTheApp")}
              </DropdownMenu.Item>
            )}
            {/* POS-7: per-device preference; hidden when storage is blocked (the toggle could not persist). */}
            {showCounterPref && counterPref.available && (
              <DropdownMenu.CheckboxItem
                className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm text-navy outline-none hover:bg-surface-raised"
                checked={counterPref.on}
                onCheckedChange={counterPref.set}
              >
                <Store className="h-4 w-4 text-navy/70" />
                <span className="flex-1">Open the counter on this device</span>
                {counterPref.on && <Check className="h-4 w-4 text-accent-deep" />}
              </DropdownMenu.CheckboxItem>
            )}
            {/* Drive mode — one tap toggle to the field run layout for admins/operators
              who can act as a driver (canActAsDriver; capability enforced server-side
              by RolesGuard). Turning it on swaps layout only — no logout, permission
              change, or draft loss — and jumps to My Routes; turning it off (here or
              via the topbar Exit affordance) just restores the normal layout in place.
              pos-cost-roles-spec §4. */}
            {isStaffRole && user?.canActAsDriver && routesAccess && (
              <DropdownMenu.Item
                className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm text-navy outline-none hover:bg-surface-raised"
                onSelect={() => {
                  const toggle = () => {
                    const next = !driveMode;
                    setDriveMode(next);
                    if (next) rawRouter.push("/routes/my-runs");
                  };
                  if (guardCounterLeave(toggle)) return;
                  toggle();
                }}
              >
                <Truck className="h-4 w-4 text-navy/70" />
                <span className="flex-1">Drive mode</span>
                {driveMode && <Check className="h-4 w-4 text-accent-deep" />}
              </DropdownMenu.Item>
            )}
            {/* Buyer ⇄ seller portal switch — the two portals are separate
              sessions in one browser; this is the door between them
              (components/PortalSwitchLink.tsx). */}
            {!limited && (
              <DropdownMenu.Item asChild>
                <PortalSwitchLink
                  to="buyer"
                  onClick={(e) => {
                    const href = e.currentTarget.href; // resolved by PortalSwitchLink (presence-aware)
                    if (guardCounterLeave(() => window.location.assign(href))) {
                      e.preventDefault();
                      setUserOpen(false); // SA-1073 A-3: a prevented click skips Radix's close
                    }
                  }}
                  className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm text-navy outline-none hover:bg-surface-raised"
                  iconClassName="h-4 w-4 text-navy/70"
                  labels={{
                    switch: t("menu.switchToBuyerPortal"),
                    signIn: t("menu.buyerPortalSignIn"),
                  }}
                />
              </DropdownMenu.Item>
            )}
            {/* Language / Idioma — per-user locale (unified/ux-standards.html) */}
            <DropdownMenu.Separator className="my-1 border-t border-surface-border" />
            <div className="flex items-center gap-2 px-3 pb-1 pt-1.5 text-[11px] font-semibold uppercase tracking-wider text-navy/40">
              <Languages className="h-3.5 w-3.5" />
              {t("menu.language")}
            </div>
            {LOCALES.map((l) => (
              <DropdownMenu.Item
                key={l}
                className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-sm text-navy outline-none hover:bg-surface-raised"
                onSelect={() => setLocale(l)}
              >
                {LOCALE_LABELS[l]}
                {locale === l && <Check className="h-4 w-4 text-accent-deep" />}
              </DropdownMenu.Item>
            ))}
            <DropdownMenu.Separator className="my-1 border-t border-surface-border" />
            {imp ? (
              <DropdownMenu.Item
                className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm text-danger outline-none hover:bg-danger-bg"
                onSelect={() => exitImpersonation()}
              >
                <LogOut className="h-4 w-4" />
                {t(imp.expired ? "menu.returnToAdmin" : "menu.exitImpersonation")}
              </DropdownMenu.Item>
            ) : (
              <DropdownMenu.Item
                className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm text-danger outline-none hover:bg-danger-bg"
                onSelect={() => {
                  if (guardCounterLeave(requestSignOut)) return;
                  requestSignOut();
                }}
              >
                <LogOut className="h-4 w-4" />
                {t("menu.signOut")}
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      {signOutDialog}
    </div>
  );
}

function Header({
  onOpenPalette,
  onOpenMobileNav,
  showCounterPref,
  navIndex,
}: {
  onOpenPalette: () => void;
  onOpenMobileNav: () => void;
  navIndex: NavEntry[];
  /** POS-7: staff with the counter on get the "Open the counter on this device" menu item. */
  showCounterPref: boolean;
}) {
  return (
    <header className="flex h-16 shrink-0 items-center gap-4 border-b border-surface-border bg-white px-4 max-lg:gap-2 max-sm:gap-1 max-sm:px-2">
      {/* Mobile nav trigger — opens the sidebar drawer below the lg breakpoint */}
      <button
        onClick={onOpenMobileNav}
        className="rounded-lg p-2 text-navy/70 transition-colors hover:bg-surface-raised hover:text-navy lg:hidden"
        aria-label="Open navigation menu"
      >
        <Menu className="h-5 w-5" />
      </button>

      <HeaderBack leaves={navLeaves(navIndex)} />

      {/* Narrow header: the back link's name and the drive pill's words give way, the drafts button does not. */}
      <div className="flex flex-1 items-center gap-2 min-w-fit max-xl:[&_.dm-word]:sr-only">
        <PageTitleHeading />
        <DriveModePill />
      </div>

      {/* W-1765: DraftDock (below) portals its button here; the only slot, so no page can take it away. */}
      <DraftDockSlot className="shrink-0 max-lg:[&_.dd-icon]:inline max-lg:[&_.dd-word]:sr-only max-lg:[&_button]:gap-1 max-lg:[&_button]:px-2" />

      <HeaderTools onOpenPalette={onOpenPalette} showCounterPref={showCounterPref} />
    </header>
  );
}

// ─── Impersonation banner ─────────────────────────────────────────────────────

function ImpersonationBanner() {
  const pathname = usePathname();
  const [imp, setImp] = React.useState<ImpersonationState | null>(null);

  React.useEffect(() => {
    const read = () => setImp(getImpersonation());
    read();
    return subscribeImpersonation(read);
  }, []);
  React.useEffect(() => {
    setImp(getImpersonation());
  }, [pathname]);

  if (!imp) return null;

  return (
    <div className="flex items-center justify-between bg-red-600 px-4 py-2 text-sm text-white">
      <span>
        {imp.expired ? (
          <>
            ⚠️ Support session on <strong>{imp.slug}</strong> has expired
          </>
        ) : (
          <>
            ⚠️ Support session on <strong>{imp.slug}</strong> — signed in as{" "}
            {imp.username ?? "Tenant Admin"}
          </>
        )}
      </span>
      <button
        onClick={exitImpersonation}
        className="rounded bg-white/20 px-3 py-1 text-xs font-semibold hover:bg-white/30 transition-colors"
      >
        {imp.expired ? "Return to admin" : "Exit support session"}
      </button>
    </div>
  );
}

// ─── Dashboard shell ──────────────────────────────────────────────────────────

function DashboardShell({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const { open: paletteOpen, setOpen: setPaletteOpen } = useCommandPalette();
  const hasSalesAgents = useHasAddon(SALES_AGENTS_ADDON);
  // routesAccess/deliveryAccess/hasSalesAgents all read the same underlying
  // tenant-addons query (react-query dedupes on queryKey), so this one
  // `isLoading` is that single shared fetch's in-flight state — used below
  // to hold a skeleton for every addon-gated nav entry (Dispatch, Sales Agents)
  // until the real answer is in, instead of the group just popping into
  // existence. Deliberately NOT `!resolved` (= `!isSuccess`): useTenantAddons
  // is `retry: false`, so one 5xx would leave `resolved` false forever and
  // strand the placeholders as permanent shimmer. `isLoading` settles either
  // way, and a failed fetch degrades to the pre-existing "gate stays hidden".
  const { isLoading: addonsLoading } = useTenantAddons();
  const { enabled: routesAccess } = useRoutesAccess();
  const { enabled: deliveryAccess } = useDeliveryAccess();
  // POS-7a: the SAME gate as the dashboard/orders Counter sale button (always|optional -> shown; off/loading -> hidden).
  // Only OPERATOR/TENANT_ADMIN see regulated nav; skip the fetch for CUSTOMER/DRIVER and an invoicing access (W-3531).
  const { limited } = useStaffAccess();
  const isStaff = !limited && user?.role !== "CUSTOMER" && user?.role !== "DRIVER";
  const { showButton: counterEnabled } = useCounterSaleGate({ enabled: isStaff });
  // RO-1: dashboard-wide read-only banner, fed by the same query as the billing page.
  // `enabled: isStaff` mirrors the endpoint's own @Roles(OPERATOR) gate (it 403s for
  // CUSTOMER/DRIVER); a 60s staleTime keeps it from refetching on every navigation.
  // Lite-L2 (WP8): the same result also drives the nav's plan-gated filtering below —
  // isSuccess/isError captured alongside `data` (do not add a second useSubscription call).
  // Per-viewer convenience memory (the strip-shown hint, the paid notice) is scoped to the workspace.
  const noteScope = billingScope(user);
  // SA-1032: back-office config modes (promotions off hides its entry); unloaded ⇒ shown.
  const { data: tenantFeatures } = useTenantFeatures();
  const tenantModes = tenantFeatures?.modes;
  const {
    data: subscriptionRead,
    dataUpdatedAt: subscriptionReadAt,
    isSuccess: subscriptionResolved,
    isError: subscriptionFailed,
  } = useSubscription({
    staleTime: 60_000,
    enabled: isStaff,
    // SA-733r6: while a billing state is showing, re-read every 30 s so a payment clears the strip <= 60 s.
    refetchInterval: (q) => subscriptionPollInterval(q.state.data),
  });
  const subscriptionStatus = limited ? undefined : subscriptionRead; // W-3531: his cached read holds flags only
  const { data: regulatedSections, isLoading: regulatedLoading } = useTrackedCategories(
    { active: true },
    { enabled: isStaff },
  );
  // The same predicate as every other way into product insights; the menu entry follows it.
  const insightsAccess = useInsightsAccess();
  // SA-1209: the business's sidebar layout, from the shared GET /settings read; undefined while loading or failed.
  const { data: navLayout } = useNavLayout({ enabled: isStaff || limited });
  // W-2923: read only for an "Invoices only" business; a failed read shows the link without a number.
  const invoicesOnly = useInvoicesOnlyBusiness({ enabled: isStaff }) && isStaff;
  const openOrdersRead = useOrders(
    { statusGroup: "ACTIVE", page: 1, limit: 1 },
    { enabled: invoicesOnly },
  );
  const openOrders = openOrdersRead.isError ? undefined : openOrdersRead.data?.meta?.total;
  const navCtx = React.useMemo<OperatorNavContext>(
    () => ({
      role: user?.role,
      canActAsDriver: (user as any)?.canActAsDriver,
      routesAccess,
      deliveryAccess,
      addonsLoading,
      hasSalesAgents,
      counterEnabled,
      regulatedLoading,
      regulatedSections,
      insightsAccess,
      plan: {
        flags: subscriptionStatus?.flags,
        resolved: subscriptionResolved,
        failed: subscriptionFailed,
      },
      modes: tenantModes,
      navLayout,
      limited,
      invoicesOnly,
      openOrders,
    }),
    [
      user,
      hasSalesAgents,
      regulatedSections,
      regulatedLoading,
      insightsAccess,
      routesAccess,
      deliveryAccess,
      addonsLoading,
      subscriptionStatus,
      subscriptionResolved,
      subscriptionFailed,
      counterEnabled,
      tenantModes,
      navLayout,
      limited,
      invoicesOnly,
      openOrders,
    ],
  );
  const navStructure = React.useMemo(() => buildOperatorNav(navCtx), [navCtx]);
  // The palette, the g keys and the quick actions read the menu before the business's layout: hiding only tidies the sidebar.
  const navIndex = React.useMemo(() => buildOperatorNavIndex(navCtx), [navCtx]);
  const [collapsed, setCollapsed] = React.useState(() => {
    if (typeof window !== "undefined") {
      // Auto-collapse on small screens, otherwise respect saved preference
      if (window.innerWidth < 768) return true;
      return localStorage.getItem("rf-sidebar-collapsed") === "true";
    }
    return false;
  });
  const pathname = usePathname();
  // POS-7: register mode is route-derived. The rail is the existing 64 px collapsed mode; "peek" expands it temporarily
  // and NEVER touches `collapsed` or rf-sidebar-collapsed, so leaving the counter restores the saved state untouched.
  useTrackEntry(); // W-2538: the header's back link asks what is behind this page
  const register = isRegisterPath(pathname);
  const [peek, setPeek] = React.useState(false);
  React.useEffect(() => setPeek(false), [register]);
  React.useEffect(() => {
    if (!register) recordPreviousPath(pathname);
  }, [register, pathname]);
  const railCollapsed = register ? !peek : collapsed;
  const toggle = () =>
    setCollapsed((v) => {
      const next = !v;
      localStorage.setItem("rf-sidebar-collapsed", String(next));
      return next;
    });

  // Below lg the static rail is hidden and replaced by an off-canvas drawer.
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);
  // K11-16: the right column is overflow-hidden; a native click/focus scroll must never move it.
  const shellColumnRef = React.useRef<HTMLDivElement>(null);
  useNoShellScroll(shellColumnRef);

  // Close the mobile drawer whenever the route changes.
  React.useEffect(() => {
    setMobileNavOpen(false);
  }, [pathname]);

  // Esc closes the mobile drawer; lock body scroll while it is open.
  React.useEffect(() => {
    if (!mobileNavOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileNavOpen(false);
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [mobileNavOpen]);

  useRealtimeUpdates(!limited);

  const shellRouter = useGuardedRouter();
  const rawRouter = useRouter(); // the g shortcuts ask the leave guard themselves (a guarded push would ask twice)
  // POS-7: landing at exactly /dashboard with "Open the counter on this device" on opens the counter (once per session).
  useCounterLanding({
    pathname,
    isStaff: isStaff && !!user,
    counterEnabled,
    replace: shellRouter.replace,
  });

  // ── Keyboard shortcuts ──
  const [shortcutHelpOpen, setShortcutHelpOpen] = React.useState(false);
  // The keys and the help both come from the menu this person has (nav-index): no key for a page the menu hides.
  const shortcutTargets = React.useMemo(() => navShortcutTargets(navIndex), [navIndex]);
  React.useEffect(() => {
    // "g" + letter navigation and "?" help; the rules (typing, modifiers, the cart's leave guard) live in lib/nav-shortcuts.
    const handler = createNavShortcutHandler({
      push: (href) => rawRouter.push(href),
      targets: shortcutTargets,
      toggleHelp: () => setShortcutHelpOpen((v) => !v),
    });
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [rawRouter, shortcutTargets]);

  const SHORTCUTS = React.useMemo(
    () => [
      ...navShortcuts(navIndex).map((s) => ({ keys: s.keys as string[], label: s.label })),
      { keys: ["⌘", "K"], label: "Open command palette" },
      { keys: ["?"], label: "Show keyboard shortcuts" },
    ],
    [navIndex],
  );

  return (
    <div className="surface-operator flex h-screen supports-[height:100dvh]:h-dvh overflow-hidden">
      <SkipToContentLink />
      {/* Sidebar — static rail on lg+, replaced by a drawer below lg */}
      <aside
        data-testid="sidebar-aside"
        className={cn(
          "hidden shrink-0 flex-col overflow-hidden bg-navy transition-[width] duration-200 ease-in-out motion-reduce:transition-none motion-reduce:duration-0 lg:flex",
          railCollapsed ? "lg:w-16" : "lg:w-60",
        )}
      >
        {/* Logo */}
        <div
          className={cn(
            "flex h-16 shrink-0 items-center border-b border-white/10 px-3",
            railCollapsed ? "justify-center" : "gap-3",
          )}
        >
          <TenantLogo
            className="h-8 w-8"
            showName={!railCollapsed}
            nameClassName="text-lg font-bold text-white truncate"
            tone="light"
          />
        </div>

        {/* Nav */}
        <nav className="flex-1 overflow-y-auto px-2 py-3">
          <SidebarNav
            navStructure={navStructure}
            collapsed={railCollapsed}
            pathname={pathname}
            mode="multi"
            userId={user?.id}
          />
        </nav>

        {/* Collapse toggle */}
        <div className="shrink-0 border-t border-white/10 p-2">
          <button
            onClick={register ? () => setPeek((v) => !v) : toggle}
            className={cn(
              "flex w-full items-center rounded-lg px-3 py-2.5 text-white/60 transition-colors motion-reduce:transition-none hover:bg-white/10 hover:text-white",
              railCollapsed ? "justify-center" : "gap-3",
            )}
            aria-label={
              register
                ? railCollapsed
                  ? "Peek navigation"
                  : "Hide navigation"
                : collapsed
                  ? "Expand sidebar"
                  : "Collapse sidebar"
            }
          >
            {railCollapsed ? (
              <ChevronRight className="h-5 w-5 shrink-0" />
            ) : (
              <>
                <ChevronLeft className="h-5 w-5 shrink-0" />
                <span className="text-sm font-medium">Collapse</span>
              </>
            )}
          </button>
        </div>
      </aside>

      {/* Mobile nav drawer — off-canvas sidebar below the lg breakpoint */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-50 lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Navigation"
        >
          <div
            className="absolute inset-0 bg-black/40 animate-in fade-in-0"
            aria-hidden="true"
            onClick={() => setMobileNavOpen(false)}
          />
          <aside
            data-testid="sidebar-drawer-aside"
            className="absolute inset-y-0 left-0 flex w-64 max-w-[82%] flex-col bg-navy shadow-modal animate-in slide-in-from-left duration-200 motion-reduce:animate-none"
          >
            <div className="flex h-16 shrink-0 items-center justify-between border-b border-white/10 px-3">
              <TenantLogo
                className="h-8 w-8"
                showName
                nameClassName="text-lg font-bold text-white truncate"
                tone="light"
              />
              <button
                onClick={() => setMobileNavOpen(false)}
                className="rounded-lg p-2 text-white/70 transition-colors hover:bg-white/10 hover:text-white"
                aria-label="Close navigation menu"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 overflow-y-auto px-2 py-3">
              <SidebarNav
                navStructure={navStructure}
                collapsed={false}
                pathname={pathname}
                mode="single"
                userId={user?.id}
                onNavigate={() => setMobileNavOpen(false)}
              />
            </nav>
          </aside>
        </div>
      )}

      <div ref={shellColumnRef} className="relative flex flex-1 flex-col overflow-hidden">
        <ImpersonationBanner />
        <EmbeddedCheckoutHost />
        {subscriptionStatus ? (
          // useSearchParams() (the ?paid=1 return) needs a Suspense boundary for the static prerender
          <React.Suspense fallback={null}>
            <BillingShellBanner view={subscriptionStatus} userRole={user?.role} scope={noteScope} />
          </React.Suspense>
        ) : isStaff && !subscriptionFailed ? (
          <BillingStripReserve scope={noteScope} />
        ) : limited || user?.role === "DRIVER" ? (
          <DriverReadOnlyBanner />
        ) : null}
        {register ? (
          <RegisterHeader
            onOpenMobileNav={() => setMobileNavOpen(true)}
            drivePill={<DriveModePill />}
            tools={
              <HeaderTools
                onOpenPalette={() => setPaletteOpen(true)}
                showCounterPref={isStaff && counterEnabled}
                clerkTestId="register-clerk"
              />
            }
          />
        ) : (
          <Header
            onOpenPalette={() => setPaletteOpen(true)}
            onOpenMobileNav={() => setMobileNavOpen(true)}
            showCounterPref={isStaff && counterEnabled}
            navIndex={navIndex}
          />
        )}
        {/* pb-24 reserves 96px of clearance below page content so bottom-anchored UI
            (a page's sticky or fixed action bar) never sits on top of bottom-aligned form
            actions like Save Defaults / Save Changes. The install banner is NOT mounted
            here: it is fixed bottom-4, so a shell mount covered every staff screen with a
            bottom action (the till's Complete buttons on an iPhone). Install is offered on
            the staff home (dashboard/page.tsx) instead (SA-1069 A-2 P-1). */}
        <main
          id="main-content"
          tabIndex={-1}
          className="flex-1 focus:outline-none overflow-x-hidden overflow-y-auto bg-surface-raised pb-24"
        >
          <ReadOnlyGateProvider
            view={subscriptionStatus}
            readAt={subscriptionReadAt}
            isAdmin={user?.role === "TENANT_ADMIN"}
          >
            {/* W-1499 S2: Settings > Sidebar lists and previews this same menu context. */}
            <OperatorNavContextProvider value={navCtx}>{children}</OperatorNavContextProvider>
          </ReadOnlyGateProvider>
        </main>
        {/* Parked drafts (pos-cost-roles-spec §2), every operator screen: the header's Drafts button,
            resume/discard + scan-to-draft. */}
        {!limited && <DraftDock />}
      </div>

      <ReadOnlyGateProvider
        view={subscriptionStatus}
        readAt={subscriptionReadAt}
        isAdmin={user?.role === "TENANT_ADMIN"}
      >
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          nav={navIndex}
          invoicesOnly={invoicesOnly}
        />
      </ReadOnlyGateProvider>

      {/* Keyboard shortcuts help modal */}
      {shortcutHelpOpen && (
        <div
          className="fixed inset-0 z-[200] flex items-center justify-center bg-black/40 p-4 backdrop-blur-sm"
          onClick={() => setShortcutHelpOpen(false)}
        >
          <div
            className="w-full max-w-sm overflow-hidden rounded-xl border border-surface-border bg-white shadow-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-surface-border px-5 py-3.5">
              <p className="text-sm font-semibold text-navy">Keyboard shortcuts</p>
              <button
                onClick={() => setShortcutHelpOpen(false)}
                className="rounded p-1 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
                aria-label="Close"
              >
                <ChevronRight className="h-4 w-4 rotate-90" />
              </button>
            </div>
            <ul className="divide-y divide-surface-border">
              {SHORTCUTS.map((s) => (
                <li key={s.label} className="flex items-center justify-between px-5 py-3">
                  <span className="text-sm text-navy/70">{s.label}</span>
                  <div className="flex items-center gap-1">
                    {s.keys.map((k) => (
                      <kbd
                        key={k}
                        className="rounded border border-surface-border bg-surface-raised px-1.5 py-0.5 text-xs font-medium text-navy"
                      >
                        {k}
                      </kbd>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Layout export ────────────────────────────────────────────────────────────

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <ToastProvider>
      <NumberWheelGuard />
      <PageTitleProvider>
        <AuthGuard>{children}</AuthGuard>
      </PageTitleProvider>
    </ToastProvider>
  );
}
