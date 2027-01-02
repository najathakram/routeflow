"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Truck, FileMinus, Plus } from "lucide-react";
import { Button, Card, cn } from "@routeflow/ui/web";
import { useQuery } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";
import { usePageTitle } from "@/lib/page-title-context";
import { useAuth } from "@/lib/auth-context";
import { useShipSlotReserve } from "@/lib/ship-caps-hint";
import { getTenantCookie } from "@/lib/tenant-cookie";
import { isInvoicesOnlyBusiness } from "@/lib/invoice-first-business";
import { useTenantFeatures } from "@/lib/tenant-features";
import {
  TIME_ZONE_SETTINGS_HREF,
  isZoneUnset,
  useTenantTimeZoneQuery,
} from "@/lib/tenant-timezone";
import { useRoutesAccess, useDeliveryAccess } from "@/lib/api/addons";
import { isUnsetCapabilities, useFulfilmentCaps } from "@/lib/fulfilment-caps";
import { useCounterSaleGate } from "@/lib/api/counter-sale";
import { isStoreOnly, newOrderEntry } from "@/lib/counter-sale";
import { NewOrderButton } from "../orders/_components/NewOrderButton";
import type { SurfacePrincipal } from "@routeflow/types";
import { useLastKnownRoutesAccess } from "@/lib/last-known-routes-access";
import { DRIVER_LANDING } from "@/lib/portal-routing";
import { GetTheAppStrip } from "./GetTheAppStrip";
import { FirstRunCard } from "./FirstRunCard";
import { useFirstRun } from "@/lib/api/first-run";
import { CostEye } from "@/components/cost/CostDisplay";
import { PwaInstallPrompt } from "@/components/PwaInstallPrompt";
import { BRAND_MARK_SRC } from "@/components/brand";
import { GettingStartedBanner } from "./GettingStartedBanner";
import { LoweredAfterPaymentLine } from "./LoweredAfterPaymentLine";
import { useTenantOnboarding } from "@/lib/api/onboarding";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";
import type { DashboardGateCtx, DashboardWidgetCtx } from "./_widgets/ctx";
import { MODE_STORAGE_KEY, ModeSwitcher, type ViewMode } from "./_widgets/ModeSwitcher";
import { opsFigureAccess } from "./_widgets/OpsFigures";
import { tileState, widgetDrawn, type PermsState } from "./_widgets/registry";
import { EditChrome } from "./_widgets/edit/EditChrome";
import { useLayoutEdit } from "./_widgets/use-layout";
import { useGreeting } from "./_widgets/greeting";
import { useDashboardCtxData } from "./_widgets/use-dashboard-queries";

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function DashboardPage() {
  const router = useRouter();
  const { setTitle } = usePageTitle();
  const { user } = useAuth();
  // The SAME staff-only predicate as the shell (layout.tsx) and the command palette.
  const counterGate = useCounterSaleGate({
    enabled: user?.role !== "CUSTOMER" && user?.role !== "DRIVER",
  });
  // W-854: the SAME one New order as the Orders header, from the same gate. Its menu opens here, in place.
  const newOrder = {
    entry: newOrderEntry(counterGate),
    capability: counterGate.capability,
    builderHref: "/orders?action=new&builder=1",
    onCounterSale: () => router.push("/orders/counter-sale"),
    onRegularOrder: () => router.push("/orders?action=new&builder=1"),
    leftIcon: <Plus className="h-3.5 w-3.5" />,
    size: "sm",
  } as const;
  // Routes/drivers are recurring-routes surfaces, so every gate below (the mode
  // pill AND the route/driver cards it reveals) must use the same condition as
  // the shell's "Drive mode" menu item / exit chip in (dashboard)/layout.tsx —
  // otherwise a recurring_routes tenant can enter drive mode but lands back
  // here with no mode pill and no driver content.
  const {
    enabled: routesAccess,
    resolved: addonsResolved,
    pending: addonsPending,
  } = useRoutesAccess();
  const { enabled: deliveryAccess } = useDeliveryAccess();
  // PKG-8: reserve the Routes/Drivers stat slots while the add-on is unresolved, but only for a
  // tenant+user that last resolved to routes ON (see lib/last-known-routes-access.ts).
  const reserveRoutesSlot = useLastKnownRoutesAccess(user, {
    enabled: routesAccess,
    resolved: addonsResolved,
    pending: addonsPending,
  });
  // A SHIPPING account (fulfilment staffDefault SHIP, mode set) gets shipping cards in place of the
  // route / driver ones. Any other account, including an unset one, is untouched.
  const fulfilmentCaps = useFulfilmentCaps();
  // Answer in flight: reserve the three shipping slots only if this tenant LAST resolved to SHIP (ship-caps-hint).
  const caps = useTenantFeatures();
  const capsLoading = caps.isLoading === true;
  const shippingAccount =
    !isUnsetCapabilities(fulfilmentCaps) && fulfilmentCaps.staffDefault === "SHIP";
  const reserveShipSlots = useShipSlotReserve(
    getTenantCookie(),
    capsLoading,
    caps.data === undefined ? null : shippingAccount,
  );

  const baseIsOperator =
    !user?.role ||
    user.role === "OPERATOR" ||
    user.role === "SUPER_ADMIN" ||
    user.role === "TENANT_ADMIN";
  const isCustomer = user?.role === "CUSTOMER";
  const baseIsDriver = user?.role === "DRIVER";
  // #2159 S4: the onboarding banner is for the workspace's own staff only.
  const onboardingQuery = useTenantOnboarding(
    user?.role === "TENANT_ADMIN" || user?.role === "OPERATOR",
  );
  // #2254: /orders is OPERATOR+CUSTOMER only; /invoices and /bookkeeping/finance-dashboard are
  // OPERATOR only. A DRIVER fired all five here (403s) and saw "Could not load recent orders."
  const readsBusinessData = !baseIsDriver;
  const driverWithoutRuns = baseIsDriver && addonsResolved && !routesAccess && !deliveryAccess;

  const canActAsDriver = user?.canActAsDriver === true && baseIsOperator && routesAccess;

  // PHASE 1a (web driver mode): a pure DRIVER-role account lands on their own
  // runs view instead — but ONLY when they actually have access to it (same
  // routesAccess || deliveryAccess condition DRIVER_NAV's filter in
  // (dashboard)/layout.tsx uses to show/hide the nav item, and the ONLY thing
  // stopping this from being an infinite redirect loop: RouteGuard bounces a
  // driver who lacks BOTH addons off /routes/my-runs back to /dashboard, so
  // gating this redirect the same way is required, not optional). A driver
  // with neither addon falls through to the ordinary dashboard render below
  // (the nudge banner just under this still applies to them, untouched).
  const driverHasRunsAccess = baseIsDriver && (routesAccess || deliveryAccess);
  React.useEffect(() => {
    if (driverHasRunsAccess) router.replace(DRIVER_LANDING);
  }, [driverHasRunsAccess, router]);

  // View mode for dual-role users — persisted across visits
  const [viewMode, setViewMode] = React.useState<ViewMode>("operator");
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const saved = localStorage.getItem(MODE_STORAGE_KEY);
    if (saved === "operator" || saved === "driver") {
      setViewMode(saved);
    }
  }, []);
  const updateViewMode = React.useCallback((m: ViewMode) => {
    setViewMode(m);
    if (typeof window !== "undefined") localStorage.setItem(MODE_STORAGE_KEY, m);
  }, []);

  // For dual-role users the mode pill chooses what content shows.
  // Single-role users fall back to their JWT role.
  const isOperator = canActAsDriver ? viewMode === "operator" : baseIsOperator;
  const isDriver = canActAsDriver ? viewMode === "driver" : baseIsDriver;

  React.useEffect(() => {
    setTitle("Dashboard");
  }, [setTitle]);

  // ── Greeting data ──
  const { data: settingsData } = useQuery({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    enabled: isOperator,
  });

  // W-2923: the office view only; a person in driver mode keeps their own routes.
  const invoicesOnly = isOperator && isInvoicesOnlyBusiness(settingsData);
  const showRoutes = routesAccess && !invoicesOnly;

  const greeting = useGreeting(useTenantTimeZoneQuery(isOperator), user?.tenantId);

  const ownerName = settingsData?.ownerName;
  const businessName = settingsData?.businessName;
  // SA-1067 Z4: only the tenant admin can change the zone, so only they are asked.
  // W1: a new account's admin is asked one thing first. While it is open, nothing else on this page asks them anything
  // (the time zone card and the app strip wait), so the first screen has one question.
  const firstRunEnabled = user?.role === "TENANT_ADMIN";
  const { data: firstRun } = useFirstRun(firstRunEnabled);
  const firstRunOpen = firstRunEnabled && firstRun?.state === "pending";
  const askForTimeZone =
    user?.role === "TENANT_ADMIN" && !firstRunOpen && isZoneUnset(settingsData?.timezone);

  // The surface principal from what the page already reads (the counter-sale gate's permission read); no new hook.
  const principal: SurfacePrincipal = {
    role: user?.role,
    deniedGroups: counterGate.permsKnown ? counterGate.deniedGroups : undefined,
  };
  // The operator's groups: known, still loading, or the read failed. Each gated panel, its key figure and its wrapper read
  // the same tileState, so they never disagree.
  const permsState: PermsState = counterGate.permsKnown
    ? "known"
    : counterGate.permsFailed
      ? "failed"
      : "loading";
  const arState = tileState("ar-aging", principal, permsState);
  const overdueState = tileState("overdue-invoices", principal, permsState);
  const lowStockState = tileState("low-stock", principal, permsState);
  const ordersState = invoicesOnly ? "hide" : tileState("recent-orders", principal, permsState);
  // W-1497 B1: the sections are widgets. With nothing saved a role's list is exactly the sections the page had before;
  // a widget is drawn when the list has it, the role reaches it and its tile is not hidden. Every read below follows that.
  const gate: DashboardGateCtx = {
    isOperator,
    isDriver,
    isCustomer,
    readsBusinessData,
    routesAccess: showRoutes,
    reserveRoutesSlot: reserveRoutesSlot && !invoicesOnly,
    invoicesOnly,
  };
  const edit = useLayoutEdit({ user, isDriver, gate, principal, permsState });
  const drawn = edit.drawn;
  const data = useDashboardCtxData({
    drawn: new Set(drawn),
    isOperator,
    isCustomer,
    readsBusinessData,
    routesAccess: showRoutes,
    arState,
    overdueState,
    lowStockState,
    ordersState,
  });

  // PHASE 1a: the redirect effect above fires once driverHasRunsAccess is
  // known true — render nothing rather than a frame of operator dashboard
  // content while router.replace() is in flight. A driver without the addon
  // falls through to the ordinary render below (driverHasRunsAccess is false).
  if (driverHasRunsAccess) return null;

  const ctx: DashboardWidgetCtx = {
    ...gate,
    capsLoading,
    shippingAccount,
    reserveShipSlots,
    opsFigures: opsFigureAccess(principal),
    ...data,
  };

  return (
    <div className="space-y-6 p-6">
      {/* ── Onboarding in progress (#2159 S4) ── */}
      <GettingStartedBanner onboarding={onboardingQuery.data?.onboarding} />

      {/* ── The first question on a new account (W1) ── */}
      {firstRunEnabled && <FirstRunCard status={firstRun} invoicesOnly={invoicesOnly} />}

      {/* ── Install-the-app nudge (row 559; never for drivers) ── */}
      {!firstRunOpen && <GetTheAppStrip isDriver={baseIsDriver} />}

      {/* ── Install banner (SA-1069 A-2 P-1): staff home only, never the shell — it is fixed
          bottom-4 and covered the till's Complete buttons on an iPhone when mounted on every screen ── */}
      <PwaInstallPrompt logoSrc={BRAND_MARK_SRC} accentClass="bg-brand-600 hover:bg-brand-700" />

      {/* ── Driver with neither the routes nor the delivery add-on (#2254) ── */}
      {driverWithoutRuns && (
        <Card>
          <h2 className="text-base font-semibold text-navy">No routes to show yet</h2>
          <p className="mt-1 text-sm text-navy/70">
            Your company&apos;s plan doesn&apos;t include routes or deliveries, so there&apos;s
            nothing assigned to you here. Ask your admin to turn on Routes.
          </p>
        </Card>
      )}

      {/* ── Time zone never picked (SA-1067 Z4) ── */}
      {askForTimeZone && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-navy"
        >
          <p>
            Set your business time zone. Until then, invoices and reports use UTC, so evening sales
            can show tomorrow&apos;s date.
          </p>
          <Link href={TIME_ZONE_SETTINGS_HREF} className="font-medium text-brand-700 underline">
            Set time zone
          </Link>
        </div>
      )}

      {/* ── Mode switcher (dual-role users only) ── */}
      {canActAsDriver && (
        <div className="-mb-3 flex justify-end">
          <ModeSwitcher mode={viewMode} onChange={updateViewMode} />
        </div>
      )}

      {/* ── Greeting ── */}
      {isOperator && (
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div>
            {/* R-2858: until the zone is known the line keeps its size but shows no word, so nothing flips */}
            <h2
              data-testid="dashboard-greeting"
              aria-hidden={greeting ? undefined : true}
              className={cn(
                "display text-[25px] leading-tight text-navy",
                !greeting && "invisible",
              )}
            >
              {greeting ?? "Good afternoon"}
              {ownerName ? `, ${ownerName}` : ""}.
            </h2>
            <p className="mt-0.5 min-h-5 text-sm text-navy/70">
              {businessName ? (
                <>Here&apos;s what&apos;s happening at {businessName} today.</>
              ) : null}
            </p>
          </div>
          {/* Quick-create shortcuts (REG-B1: staff only; New order also needs ORDERS, the same tile gate as GET /orders) */}
          <div className="flex flex-wrap items-center gap-2">
            {drawn.includes("ops-figures") && ctx.opsFigures["ops.stock-value"] && (
              <CostEye className="max-sm:order-last" />
            )}
            <WriteButton
              href="/invoices/new"
              size="sm"
              variant="secondary"
              className={cn(isStoreOnly(counterGate.capability) && "max-sm:h-11")}
            >
              <FileMinus className="mr-1.5 h-3.5 w-3.5" />
              New invoice
            </WriteButton>
            {showRoutes && (
              <Button href="/routes/create" size="sm" variant="secondary">
                <Truck className="mr-1.5 h-3.5 w-3.5" />
                New route
              </Button>
            )}
            {ordersState === "show" && <NewOrderButton {...newOrder} />}
          </div>
          <ReadOnlyHint />
        </div>
      )}

      {/* ── Invoices lowered after payment (W-2590), below the greeting so its buttons stay still ── */}
      <LoweredAfterPaymentLine />

      {/* ── The widgets: stat cards, pipeline, finance, urgent, routes, drivers, low stock, recent orders ── */}
      <EditChrome edit={edit} ctx={ctx} principal={principal} permsState={permsState} />
    </div>
  );
}
