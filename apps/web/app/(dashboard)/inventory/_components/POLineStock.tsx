"use client";

import * as React from "react";
import type { StockPositionItem } from "@routeflow/types";
import { poLinePriceText, stockPositionLines } from "@routeflow/pricing";
import { useCostDisplay } from "@/components/cost/CostDisplay";

const TEXT = "mt-0.5 text-[10px] text-navy/50";

/**
 * W-1478: the stock line under a purchase-order line's product, shared by Create and Edit. The text is the ONE
 * shared formatter (`stockPositionLines`, also used by mobile); `livePack` is the product's CURRENT pack, since
 * stock is today's. A failed read never blocks the form: it says so and offers "Try again".
 */
export function POLineStock({
  item,
  livePack,
  loading,
  error,
  onRetry,
  reservedComplete,
  thisCost,
}: {
  item?: StockPositionItem;
  livePack: number;
  loading: boolean;
  error: boolean;
  onRetry: () => void;
  /** false: the API read a full window of open orders, so on hand and reserved are floors ("at least"). */
  reservedComplete?: boolean;
  /** W-1479: this line's per-piece cost on the order being written (`resolvePOLine(line, pack).unitCost`). */
  thisCost?: number | null;
}) {
  const { shown } = useCostDisplay();
  if (item) {
    const parts = stockPositionLines(item, livePack, { reservedComplete });
    const tagged = parts.find((p) => p.key === "onHand") ?? parts.find((p) => p.key === "recipe");
    // W-1479: absent when the viewer may not see cost (the API sends no cost key), so the line is hidden.
    const cost = poLinePriceText({
      lastPoPrice: item.lastPoPrice,
      averageCost: item.averageCost,
      pricePerUnit: item.pricePerUnit,
      unitsPerBox: livePack,
      thisCost,
    });
    return (
      <>
        <p className={TEXT}>
          {parts.map((p, i) => (
            <React.Fragment key={p.key}>
              {i > 0 ? " · " : null}
              <span
                data-testid={p === tagged ? "po-line-on-hand" : undefined}
                className={p.warn ? "text-red-600" : undefined}
              >
                {p.text}
              </span>
            </React.Fragment>
          ))}
        </p>
        {cost && shown && (
          <p
            className={TEXT}
            data-testid="po-line-cost"
            title="Last PO price: from the most recently placed PO that was received."
          >
            {cost}
          </p>
        )}
      </>
    );
  }
  if (error) {
    return (
      <p className={TEXT}>
        Stock unavailable{" "}
        <button
          type="button"
          onClick={onRetry}
          className="text-brand-600 underline hover:text-brand-700"
        >
          Try again
        </button>
      </p>
    );
  }
  if (loading) return <p className={TEXT}>Checking stock…</p>;
  return null;
}
