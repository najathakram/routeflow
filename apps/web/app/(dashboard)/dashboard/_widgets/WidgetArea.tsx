import * as React from "react";
import { cn } from "@routeflow/ui/web";
import type { SurfacePrincipal } from "@routeflow/types";
import type { DashboardWidgetCtx } from "./ctx";
import {
  DASHBOARD_WIDGETS,
  DashboardWidgetSlot,
  type PermsState,
  type WidgetBand,
} from "./registry";

const bandOf = (id: string): WidgetBand =>
  DASHBOARD_WIDGETS.find((w) => w.id === id)?.band ?? "full";

/**
 * Renders the drawn widgets in the order given, keeping the page's own rows: a "full" widget stands alone, neighbouring
 * "half" widgets share the two-up finance row, and neighbouring "main" and "side" widgets share the middle row (main
 * column two thirds for an operator, side column one third). A row with nothing drawn is never rendered, so it leaves no gap.
 */
export function WidgetArea({
  ids,
  ctx,
  principal,
  permsState,
  renderSlot,
}: {
  /** Widget ids already resolved and drawn. */
  ids: readonly string[];
  ctx: DashboardWidgetCtx;
  principal: SurfacePrincipal;
  permsState: PermsState;
  /** Draw each slot differently (the editor's reserved slots), keeping this area's own rows and columns. */
  renderSlot?: (id: string) => React.ReactNode;
}) {
  const slot = (id: string) =>
    renderSlot ? (
      <React.Fragment key={id}>{renderSlot(id)}</React.Fragment>
    ) : (
      <DashboardWidgetSlot
        key={id}
        id={id}
        ctx={ctx}
        principal={principal}
        permsState={permsState}
      />
    );
  const rows: Array<{ kind: "full" | "half" | "split"; ids: string[] }> = [];
  for (const id of ids) {
    const band = bandOf(id);
    const kind = band === "main" || band === "side" ? "split" : band;
    const last = rows[rows.length - 1];
    if (last && kind !== "full" && last.kind === kind) last.ids.push(id);
    else rows.push({ kind, ids: [id] });
  }
  return (
    <>
      {rows.map((row) => {
        if (row.kind === "full") return slot(row.ids[0]);
        if (row.kind === "half") {
          return (
            <div key={row.ids.join()} className="grid grid-cols-1 gap-6 lg:grid-cols-2">
              {row.ids.map(slot)}
            </div>
          );
        }
        const main = row.ids.filter((id) => bandOf(id) === "main");
        const side = row.ids.filter((id) => bandOf(id) === "side");
        return (
          <div
            key={row.ids.join()}
            className={cn("grid grid-cols-1 gap-6", ctx.isOperator ? "lg:grid-cols-3" : "")}
          >
            {main.length > 0 && (
              <div className={cn("flex flex-col gap-6", ctx.isOperator ? "lg:col-span-2" : "")}>
                {main.map(slot)}
              </div>
            )}
            {side.length > 0 && <div className="flex flex-col gap-6">{side.map(slot)}</div>}
          </div>
        );
      })}
    </>
  );
}
