"use client";

import * as React from "react";
import { customerLinePrice, type CustomerLinePrice } from "@routeflow/pricing";
import { LineStockNote } from "@/components/LineStockNote";
import { useMarginConfig, floorForCategory } from "@/lib/api/margin";
import { usePriceSummary } from "@/lib/api/price-history";
import { useProductsByIds } from "@/lib/api/products";
import { useGoodsOut } from "@/lib/api/goods-out";
import type { Invoice } from "@/lib/api/invoices";
import { useLineStockViews } from "@/lib/api/stock-availability";
import {
  InvoiceLineAids,
  InvoiceLineCost,
  type InvoiceStartedLine,
} from "../../../_components/InvoiceLineAids";
import { useLastGivenStart } from "../../../_components/useLastGivenStart";
import type { LineItemState } from "./edit-body";

/**
 * W-1870 PR-4: the order-create aids on the invoice edit page, as glue over the shared pieces (`InvoiceLineAids`,
 * `InvoiceLineCost`, `useLastGivenStart`). One batched read per kind for every line; the edited invoice is never its own
 * history (`excludeInvoiceId`, resolved by the server). Nothing here writes a price: the page does, on a pick or a tap.
 */

type Counted =
  "id" | "orderItemId" | "qty" | "unitLabel" | "unitFactor" | "storedPack" | "storedLine";
/** A line as the aids see it (the page's own line state fits). */
export interface EditAidsLine extends Partial<Pick<LineItemState, Counted>> {
  key: string;
  productId?: string;
  description: string;
  unitPrice: number;
  unitsPerBox?: number;
  startedFrom?: StartedFrom;
}

/** Marks a line whose price the page started from the customer's last sale (kept only until the price moves). */
export interface StartedFrom {
  customerId: string;
  basis: string;
  lastDay: string | null;
  tierPrice: number;
  packWord: string | null;
  /** The picked product, so a customer change can re-price the line from it. */
  picked: any;
}

export function useEditLineAids(o: {
  invoiceId: string;
  customerId: string | null | undefined;
  items: readonly EditAidsLine[];
  invoice?: Invoice;
}) {
  const productIds = o.items.map((i) => i.productId);
  const summary = usePriceSummary(o.customerId, productIds, null, o.invoiceId);
  const start = useLastGivenStart({ customerId: o.customerId, excludeInvoiceId: o.invoiceId });
  const products = useProductsByIds(productIds.filter((p): p is string => !!p));
  const { data: marginConfig } = useMarginConfig();
  const [floorAcked, setFloorAcked] = React.useState<Set<string>>(new Set());
  const productOf = React.useMemo(
    () => new Map<string, any>(products.data.map((p) => [p.id as string, p])),
    [products.data],
  );
  // On hand only: a line asks for 0, so no shortage level or sentence is ever computed (an edit's save may not move stock).
  const stockLines = React.useMemo(
    () =>
      o.items
        .filter((i) => i.productId)
        .map((i) => ({
          key: i.key,
          productId: i.productId!,
          qty: 0,
          unitsPerBox: i.unitsPerBox,
          unit: productOf.get(i.productId!)?.unit as string | undefined,
        })),
    [o.items, productOf],
  );
  const stock = useLineStockViews({ lines: stockLines, mode: "edit", customerId: o.customerId });
  // W-3158: what each line says now, in pieces, against the invoice as saved
  const saved = o.invoice?.items ?? [];
  const now = o.items.map((i) => {
    const s =
      saved.find((l) => l.id === i.id) ??
      // a save gives the rows new ids; the sale's line stays
      saved.find((l) => !!i.id && !!l.orderItemId && l.orderItemId === i.orderItemId);
    const pack = i.unitLabel
      ? (i.unitFactor ?? s?.unitsPerBox)
      : i.unitsPerBox
        ? 1
        : (i.storedPack ?? productOf.get(i.productId!)?.unitsPerBox);
    // a stored unit line counts its unit; another unit picked is a change even at the same count
    const same = i.storedLine ? i.qty === Number(s?.boxes ?? s?.qty) : i.qty === Number(s?.qty);
    const pieces =
      same && (i.storedLine || !i.unitLabel) ? undefined : (i.qty ?? 0) * Number(pack ?? 1);
    return { key: i.key, id: s?.id ?? i.key, productId: i.productId, name: i.description, pieces };
  });
  const sale = o.invoice?.order?.status === "DELIVERED" ? `/invoices/${o.invoiceId}` : null;
  const goodsOut = useGoodsOut(sale, saved, now);
  /** A fresh pick: the price the line starts at (null = tier price) and the mark that says so. Decided once, from answers in hand. */
  function beginPick(i: {
    picked: any;
    tierPrice: number | undefined;
    layered: boolean;
    /** The line's own pricing tier (per-product row, else the customer's): a special tier is a permanent price and never starts. */
    tier: number;
    customerId: string | undefined;
  }): { unitPrice: number; startedFrom: StartedFrom } | null {
    const listPrice = Number(i.picked.pricePerUnit ?? 0);
    const tierPrice = i.tierPrice ?? listPrice;
    const begin = i.customerId
      ? start.startFor({
          productId: i.picked.id,
          linePrice: pickedLinePrice(i.picked, i.tier, tierPrice, i.layered),
          listPrice,
          productUnitsPerBox: i.picked.unitsPerBox ?? undefined,
          unitLine: false,
        })
      : null;
    if (!begin) return null;
    return {
      unitPrice: begin.unitPrice,
      startedFrom: {
        customerId: i.customerId!,
        basis: begin.basis,
        lastDay: begin.lastDay,
        tierPrice,
        packWord: packWordOf(i.picked),
        picked: i.picked,
      },
    };
  }
  return {
    summary,
    start,
    productOf,
    marginConfig,
    floorAcked,
    setFloorAcked,
    stock,
    goodsOut,
    beginPick,
  };
}

export type EditLineAidsState = ReturnType<typeof useEditLineAids>;

/**
 * The resolved price of a picked product, classified by the shared rule (`customerLinePrice`, as order create and the
 * new-invoice page do): the product's own tier (a per-product price row first, else the customer's) being special makes it SPECIAL, and
 * the one start rule only ever replaces a plain STANDARD price.
 */
function pickedLinePrice(
  product: Record<string, unknown>,
  tier: number,
  price: number,
  layered: boolean,
): CustomerLinePrice {
  const base = customerLinePrice({ product, tier });
  const special = !layered && base.isSpecial;
  return {
    price,
    listPrice: base.listPrice ?? Number(product.pricePerUnit ?? 0),
    isSpecial: special,
    priceType: special ? "SPECIAL" : "STANDARD",
    layered,
  };
}

/** The pack word a started price is per ("case"), as the line shows its unit. */
function packWordOf(product: { unit?: string | null; packLabel?: string | null }) {
  return (product.packLabel || product.unit || "").trim().toLowerCase() || null;
}

/** Under the Unit price: history, chips, the source line, and cost behind the eye. */
export function EditPriceAids({
  aids,
  item,
  customer,
  invoiceId,
  onPatch,
}: {
  aids: EditLineAidsState;
  item: EditAidsLine;
  customer: { id: string; businessName: string } | null;
  /** The invoice being edited: the popover's history read leaves it out. */
  invoiceId: string;
  /** The page's one line writer. Every price change after a pick goes through it and ends a started price. */
  onPatch: (
    key: string,
    patch: { unitPrice: number; offeredPrice?: number; startedFrom?: undefined },
  ) => void;
}) {
  const setPrice = (key: string, unitPrice: number) =>
    onPatch(key, { unitPrice, startedFrom: undefined });
  const product = item.productId ? aids.productOf.get(item.productId) : undefined;
  const from = item.startedFrom;
  const started: InvoiceStartedLine | null =
    from && customer && from.customerId === customer.id
      ? { lastDay: from.lastDay, tierPrice: from.tierPrice, packWord: from.packWord }
      : null;
  return (
    <>
      <InvoiceLineAids
        item={item}
        customer={customer}
        summary={aids.summary}
        locked={false}
        excludeInvoiceId={invoiceId}
        onUsePrice={setPrice}
        started={started}
        onBackToTier={(key, price) =>
          onPatch(key, { unitPrice: price, offeredPrice: price, startedFrom: undefined })
        }
      />
      <InvoiceLineCost
        item={{
          ...item,
          avgCost: product?.averageCost != null ? parseFloat(String(product.averageCost)) : null,
        }}
        floor={floorForCategory(aids.marginConfig, product?.category)}
        acked={aids.floorAcked.has(item.key)}
        onSetToFloor={setPrice}
        onSellAnyway={(k) => aids.setFloorAcked((prev) => new Set(prev).add(k))}
        onDemand
      />
    </>
  );
}

/** Under the quantity: what is on hand, quietly. */
export function EditStockNote({ aids, itemKey }: { aids: EditLineAidsState; itemKey: string }) {
  return <LineStockNote stock={aids.stock.get(itemKey)} />;
}
