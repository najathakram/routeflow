import * as React from "react";
import Link from "next/link";
import { AlertTriangle, Package, Truck } from "lucide-react";
import { StatCard, cn } from "@routeflow/ui/web";
import { useOrders } from "@/lib/api/orders";
import { useShippedWeekFrom } from "@/lib/tenant-timezone";
import { STAT_CARD_MIN_H, UNKNOWN_KPI, shipCount } from "./shared";
import { POLL } from "./use-dashboard-queries";

/**
 * The three shipping cards a SHIPPING account gets in place of the route / driver ones. Mounted by the key figures only
 * for an operator on a shipping account, so its own reads (exact server totals via the list's meta.total; "—" while
 * unknown, never 0) are sent only then.
 */
export function ShippingCards() {
  const readyToShipQ = useOrders(
    { status: "CONFIRMED", fulfillPath: "SHIP", page: 1, limit: 1 },
    { ...POLL, enabled: true },
  );
  // hasTracking / shippedFrom are server filters, so the cards and the lists they link to always agree.
  const noTrackingQ = useOrders(
    { status: "OUT_FOR_DELIVERY", fulfillPath: "SHIP", hasTracking: false, page: 1, limit: 1 },
    { ...POLL, enabled: true },
  );
  // A week starts Sunday 00:00 in the BUSINESS's own timezone (same helper as the orders week view, so
  // card count = list total). Until the zone is known the card keeps its loading placeholder.
  const weekStart = useShippedWeekFrom(true);
  const shippedWeekQ = useOrders(
    { fulfillPath: "SHIP", shippedFrom: weekStart, page: 1, limit: 1 },
    { ...POLL, enabled: !!weekStart },
  );
  return (
    <>
      <Link href="/orders?status=CONFIRMED&fulfillPath=SHIP" className="block">
        <StatCard
          label="Ready to ship"
          value={shipCount(readyToShipQ) ?? UNKNOWN_KPI}
          icon={<Package className="h-5 w-5" />}
          className={cn("cursor-pointer transition-shadow hover:shadow-md", STAT_CARD_MIN_H)}
        />
      </Link>
      <Link
        href="/orders?status=OUT_FOR_DELIVERY&fulfillPath=SHIP&shipView=no-tracking"
        className="block"
      >
        <StatCard
          label="Shipped, no tracking"
          value={shipCount(noTrackingQ) ?? UNKNOWN_KPI}
          icon={<AlertTriangle className="h-5 w-5" />}
          className={cn("cursor-pointer transition-shadow hover:shadow-md", STAT_CARD_MIN_H)}
        />
      </Link>
      <Link href="/orders?fulfillPath=SHIP&shipView=week" className="block">
        <StatCard
          label="Shipped this week"
          value={weekStart ? (shipCount(shippedWeekQ) ?? UNKNOWN_KPI) : UNKNOWN_KPI}
          icon={<Truck className="h-5 w-5" />}
          className={cn("cursor-pointer transition-shadow hover:shadow-md", STAT_CARD_MIN_H)}
        />
      </Link>
    </>
  );
}
