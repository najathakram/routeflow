import * as React from "react";
import Link from "next/link";
import { ClipboardList, PackageCheck, Truck, Warehouse } from "lucide-react";
import { tileMayUse, type SurfacePrincipal } from "@routeflow/types";
import { StatCard, cn } from "@routeflow/ui/web";
import { useOpsFigure } from "@/lib/api/ops-dashboard";
import type { DashboardWidgetCtx } from "./ctx";
import { KPI_TILE, StatSkeleton, UNKNOWN_KPI } from "./shared";

/** The four figure ids, each a row of DASHBOARD_TILE_SOURCES. The widget shows when at least one is allowed. */
export const OPS_FIGURE_IDS = [
  "ops.open-pos",
  "ops.stock-value",
  "ops.fill-rate",
  "ops.due-today",
] as const;
export type OpsFigureAccess = Record<(typeof OPS_FIGURE_IDS)[number], boolean>;

export const opsFigureAccess = (p: SurfacePrincipal): OpsFigureAccess =>
  Object.fromEntries(OPS_FIGURE_IDS.map((id) => [id, tileMayUse(p, id)])) as OpsFigureAccess;

/** Loaded card and skeleton share it. Notes wrap, so each width reserves the measured worst-case height (two-digit counts). */
const OPS_CARD_MIN_H =
  "min-h-[224px] sm:min-h-[124px] lg:min-h-[232px] min-[1150px]:min-h-[170px] xl:min-h-[140px] min-[1400px]:min-h-[124px]";
const money = (n: number) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const join = (parts: Array<string | false>) => parts.filter(Boolean).join(" · ");

function Figure({
  href,
  label,
  icon,
  value,
  note,
}: {
  href: string;
  label: string;
  icon: React.ReactNode;
  value: React.ReactNode;
  note: string;
}) {
  return (
    <Link href={href} className="block h-full">
      <StatCard
        label={label}
        icon={icon}
        value={
          <>
            <span>{value}</span>
            <span className="mt-1 block text-xs font-normal tracking-normal text-navy/70">
              {note}
            </span>
          </>
        }
        className={cn("cursor-pointer transition-shadow hover:shadow-md", KPI_TILE, OPS_CARD_MIN_H)}
      />
    </Link>
  );
}

/**
 * W-1980: Operations. Open purchase orders, stock value, route orders in full and due out today. Each figure reads its own
 * endpoint, only when its source row allows it and the groups are known (`ready`), and follows its own gate: stock value
 * is for cost viewers only (the server refuses everyone else with a 403), fill rate needs Routes. A failed read shows "—"
 * and "Couldn't load", never 0; only a 403 on stock value hides that card.
 */
export function OpsFiguresSlot({ ctx, ready }: { ctx: DashboardWidgetCtx; ready: boolean }) {
  const a = ctx.opsFigures;
  // Until the groups are known, hold the whole row (the frame must not be 0 px, then jump): every figure but a routes one
  // without Routes draws a placeholder, and a known "no" removes it later.
  const show = ready
    ? {
        pos: a["ops.open-pos"],
        stock: a["ops.stock-value"],
        fill: a["ops.fill-rate"] && ctx.routesAccess,
        due: a["ops.due-today"],
      }
    : { pos: true, stock: true, fill: ctx.routesAccess, due: true };
  const pos = useOpsFigure("ops.open-pos", ready && show.pos);
  const stock = useOpsFigure("ops.stock-value", ready && show.stock);
  const fill = useOpsFigure("ops.fill-rate", ready && show.fill);
  const due = useOpsFigure("ops.due-today", ready && show.due);
  if (!show.pos && !show.stock && !show.fill && !show.due) return null;
  const refused =
    (stock.error as { response?: { status?: number } } | null)?.response?.status === 403;
  const wait = (q: { isLoading: boolean }) => !ready || q.isLoading;
  const grid = "grid grid-cols-2 gap-4 lg:grid-cols-4";
  // An answer without its number is an unknown figure ("—"), never a zero.
  const known = <T,>(data: T | undefined, key: keyof T): T | undefined =>
    typeof data?.[key] === "number" ? data : undefined;
  const p = known(pos.data, "open");
  const s = known(stock.data, "totalValue");
  const f = known(fill.data, "ordersCounted");
  const d = known(due.data, "due");
  return (
    <div data-testid="dashboard-ops" className={grid}>
      {show.pos &&
        (wait(pos) ? (
          <StatSkeleton testId="ops-skeleton" minH={OPS_CARD_MIN_H} />
        ) : (
          <Figure
            href="/purchase-orders"
            label="Open purchase orders"
            icon={<ClipboardList className="h-5 w-5" />}
            value={p ? p.open : UNKNOWN_KPI}
            note={
              !p
                ? "Couldn't load"
                : p.open === 0 && p.drafts === 0
                  ? "Nothing on order"
                  : join([
                      "Waiting on suppliers",
                      p.late > 0 && `${p.late} late`,
                      p.drafts > 0 && `${p.drafts} ${p.drafts === 1 ? "draft" : "drafts"} not sent`,
                    ])
            }
          />
        ))}
      {show.stock &&
        !refused &&
        (wait(stock) ? (
          <StatSkeleton testId="ops-skeleton" minH={OPS_CARD_MIN_H} />
        ) : (
          <Figure
            href="/inventory"
            label="Stock value"
            icon={<Warehouse className="h-5 w-5" />}
            value={
              s ? <span className="whitespace-nowrap">{money(s.totalValue)}</span> : UNKNOWN_KPI
            }
            note={
              !s
                ? "Couldn't load"
                : s.productCount === 0
                  ? "No stock on hand yet"
                  : join([
                      "What your stock cost you",
                      s.missingCostCount > 0 &&
                        `${s.missingCostCount} ${s.missingCostCount === 1 ? "product has" : "products have"} no cost`,
                    ])
            }
          />
        ))}
      {show.fill &&
        (wait(fill) ? (
          <StatSkeleton testId="ops-skeleton" minH={OPS_CARD_MIN_H} />
        ) : (
          <Figure
            href="/orders"
            label="Route orders in full"
            icon={<PackageCheck className="h-5 w-5" />}
            value={
              f
                ? f.ordersCounted > 0
                  ? `${f.ordersInFull} of ${f.ordersCounted}`
                  : "—"
                : UNKNOWN_KPI
            }
            note={
              !f
                ? "Couldn't load"
                : f.ordersCounted === 0
                  ? "No route deliveries in the last 30 days"
                  : join([
                      f.itemsPercent !== null && `${f.itemsPercent}% of items`,
                      "Delivered on a route, last 30 days",
                      f.refused > 0 && `${f.refused} refused`,
                    ])
            }
          />
        ))}
      {show.due &&
        (wait(due) ? (
          <StatSkeleton testId="ops-skeleton" minH={OPS_CARD_MIN_H} />
        ) : (
          <Figure
            href="/orders"
            label="Due out today"
            icon={<Truck className="h-5 w-5" />}
            value={d ? d.due : UNKNOWN_KPI}
            note={
              !d
                ? "Couldn't load"
                : d.due === 0
                  ? "Nothing due out today"
                  : join([
                      `${d.done} done`,
                      d.refused > 0 && `${d.refused} refused`,
                      `${d.toGo} to go`,
                    ])
            }
          />
        ))}
    </div>
  );
}
