"use client";

import * as React from "react";
import { Package } from "lucide-react";
import { Badge, cn } from "@routeflow/ui/web";
import { computeLineSubtotal, isAboveListLine } from "@routeflow/pricing";
import { lineBackorderPieces } from "@routeflow/types";
import { UndeliveredNote } from "@/components/UndeliveredNote";
import { lineCountText } from "@/lib/undelivered-copy";
import { BackorderTag } from "@/components/BackorderTag";
import { invoiceLineQtyText, isUnitLine } from "@/lib/invoice-line-unit";
import { formatMoney } from "@/lib/format";
import { orderLineQtyText } from "@/lib/plain-qty-text";
import { unitPriceNote } from "@/lib/line-unit-price-note";
import type { OrderItem } from "@/lib/api/orders";
import { orderLineName } from "@/lib/product-display";
import { RestrictionOverrideNote } from "@/components/RestrictionOverrideNote";
import { LineNote } from "@/components/LineNote";
import { displayLineStatus } from "./line-status";
import { lineDisplayPack } from "@/lib/line-own-pack";
import { ComponentSubLines } from "@/components/ComponentSubLines";
import { LinesRearrangedNote } from "@/components/LinesRearrangedNote";
import { SortLinesButton } from "@/components/SortLinesButton";
import { SortableLines, useSortableLine } from "@/components/SortableLines";
import { useOrderLineOrder } from "@/lib/use-order-line-order";

/** The row's move handle, drawn by the product cell at the row's leading edge (null when moving is off). */
const HandleSlot = React.createContext<React.ReactNode>(null);

/** One line's `<tr>`: sortable, and it hands its handle to the product cell. */
function SortableRow({
  id,
  className,
  children,
}: {
  id: string;
  className?: string;
  children: React.ReactNode;
}) {
  const { setNodeRef, style, handle } = useSortableLine(id);
  return (
    <tr role="row" data-line-id={id} ref={setNodeRef} style={style} className={className}>
      <HandleSlot.Provider value={handle}>{children}</HandleSlot.Provider>
    </tr>
  );
}

function RowHandle() {
  return <>{React.useContext(HandleSlot)}</>;
}

/**
 * Below md each `<tr role="row">` re-flows into a stacked card (row 508): product full width, then Qty,
 * Unit Price, Line Total and Status as labelled pairs (the label is the cell's `data-label`,
 * painted by `before:`), because the 5-column table ran Line Total / Status past a 390px
 * screen. Every class below is `max-md:`-scoped, so from md up the table is untouched.
 */
const CARD_CELL =
  "max-md:block max-md:p-0 max-md:text-left max-md:before:mb-0.5 max-md:before:block max-md:before:text-xs max-md:before:font-medium max-md:before:text-navy/70 max-md:before:content-[attr(data-label)]";

/**
 * The order-detail line list (read-only table). Extracted VERBATIM from `orders/[id]/page.tsx`
 * (the 163 KB page) as a behaviour-identical prefactor for the order-ui-redesign card list;
 * the markup below is the page's own, with `order.lineItems` / `order.status` renamed to the
 * `lineItems` / `orderStatus` props.
 */
export function OrderLineItemsTable(props: TableProps) {
  // Without the order's id and `updatedAt` the list is read-only: no move hook, no providers needed.
  return props.orderId && props.updatedAt ? (
    <MovableLines {...props} />
  ) : (
    <TableBody {...props} shown={props.lineItems} Row={PlainRow} />
  );
}

function MovableLines(props: TableProps) {
  const order = useOrderLineOrder({
    orderId: props.orderId,
    updatedAt: props.updatedAt,
    lineItems: props.lineItems,
    enabled: props.orderStatus !== "CANCELLED",
  });
  return (
    <>
      <LinesRearrangedNote rearranged={props.linesRearranged} />
      {order.canMove && (
        <div className="flex justify-end pb-2">
          <SortLinesButton onSort={() => void order.sortByName()} saving={order.saving} />
        </div>
      )}
      <SortableLines lines={order.lines} onMove={order.onMove} enabled={order.canMove}>
        <TableBody {...props} shown={order.shown} Row={SortableRow} />
      </SortableLines>
    </>
  );
}

type RowComponent = React.ComponentType<{
  id: string;
  className?: string;
  children: React.ReactNode;
}>;

function PlainRow({
  id,
  className,
  children,
}: {
  id: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <tr role="row" data-line-id={id} className={className}>
      {children}
    </tr>
  );
}

/** W-2853: on a line a stop delivered short, what arrived and what became of the rest. */
function LineDelivery({ line }: { line: OrderItem }) {
  const released = Number(line.releasedQty ?? 0);
  const billed = Number(line.undeliveredBilledQty ?? 0);
  if (line.status === "CANCELLED" || !(released > 0 || billed > 0)) return null;
  const text = (qty: number) => lineCountText(line, qty);
  return (
    <>
      <p className="text-xs text-navy/70">
        {text(Number(line.deliveredQty ?? 0))} of {text(Number(line.qty))} delivered
      </p>
      <UndeliveredNote released={released} billed={billed} text={text} />
    </>
  );
}

interface TableProps {
  lineItems: OrderItem[];
  orderStatus: string;
  /** The order's path: a default line on an open PICKUP order shows no status badge (SA-1066 F15). */
  fulfillPath?: string | null;
  total: number;
  /** W-1187: with the order's id and `updatedAt` the lines can be dragged into any order; without them the list is read-only. */
  orderId?: string;
  updatedAt?: string;
  /** BR7: shown under the lines header when the customer arranged them. */
  linesRearranged?: { by: "CUSTOMER" | "STAFF"; at: string };
}

function TableBody({
  shown,
  Row,
  orderStatus,
  fulfillPath,
  total,
}: TableProps & { shown: OrderItem[]; Row: RowComponent }) {
  return (
    <div className="-mx-6 -mb-6 overflow-x-auto">
      <table role="table" className="w-full text-sm max-md:block">
        <thead
          role="rowgroup"
          className="border-b border-surface-border bg-surface-raised max-md:sr-only"
        >
          <tr role="row">
            <th
              role="columnheader"
              className="eyebrow-label whitespace-nowrap px-6 py-2.5 text-left"
            >
              Product
            </th>
            <th
              role="columnheader"
              className="eyebrow-label whitespace-nowrap px-4 py-2.5 text-right"
            >
              Qty
            </th>
            <th
              role="columnheader"
              className="eyebrow-label whitespace-nowrap px-4 py-2.5 text-right"
            >
              Unit price
            </th>
            <th
              role="columnheader"
              className="eyebrow-label whitespace-nowrap px-4 py-2.5 text-right"
            >
              Line total
            </th>
            <th
              role="columnheader"
              className="eyebrow-label whitespace-nowrap px-6 py-2.5 text-left"
            >
              Status
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup" className="divide-y divide-surface-border max-md:block max-md:px-6">
          {shown.map((li) => (
            <Row
              key={li.id}
              id={li.id}
              className={cn(
                "hover:bg-surface-raised",
                // r4 Q21: below md a line is a divided row in the one Line Items card, not a bordered card nested in it.
                "max-md:grid max-md:grid-cols-2 max-md:gap-x-3 max-md:gap-y-3 max-md:py-4",
                li.status === "CANCELLED" && "opacity-50",
              )}
            >
              <td
                role="cell"
                className="px-6 py-3 md:relative max-md:col-span-2 max-md:block max-md:p-0"
              >
                <div className="flex items-center gap-3">
                  {/* md+: the handle sits in the cell's own left padding (24 px wide, full row tall), so the table gains no width */}
                  <div
                    data-testid="row-handle-slot"
                    className="empty:hidden md:absolute md:inset-y-0 md:left-0 md:flex md:items-center md:[&>button]:w-6"
                  >
                    <RowHandle />
                  </div>
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-surface-raised">
                    <Package className="h-4 w-4 text-navy/30" />
                  </div>
                  <div className="min-w-0">
                    <span
                      className={cn(
                        "font-medium text-navy max-md:break-words",
                        li.status === "CANCELLED" && "line-through",
                      )}
                    >
                      {orderLineName(li) ?? "Custom item"}
                    </span>
                    {lineBackorderPieces(li, orderStatus) > 0 && (
                      <BackorderTag
                        pieces={lineBackorderPieces(li, orderStatus)}
                        soldPieces={Number(li.qty)}
                        // The stored facts the line was sold by, never the live product's (L-332).
                        unit={{
                          boxes: li.boxes,
                          unitsPerBox: lineDisplayPack(li) ?? undefined,
                          unitLabel: li.unitLabel,
                          unit: li.product?.unit,
                        }}
                      />
                    )}
                    <LineDelivery line={li} />
                    {li.notes && <LineNote note={li.notes} className="text-xs text-navy/60" />}
                    <ComponentSubLines components={li.components} />
                    <RestrictionOverrideNote line={li} />
                  </div>
                  {!li.productId && (
                    <span className="rounded-full bg-brand-50 px-1.5 py-0.5 text-[10px] font-medium text-brand-700 ring-1 ring-brand-200 max-md:shrink-0">
                      Custom
                    </span>
                  )}
                </div>
              </td>
              <td
                role="cell"
                data-label="Qty"
                className={cn("px-4 py-3 text-right text-navy/70 md:whitespace-nowrap", CARD_CELL)}
              >
                {li.boxes != null || li.pieces != null ? (
                  <span title={isUnitLine(li) ? undefined : `${Number(li.qty)} pcs total`}>
                    {/* B653: a named-unit line (Case, Pallet…) shows ITS label via the ONE shared
                        formatter, never the generic "boxes"; a pack line is byte-identical. */}
                    {invoiceLineQtyText(li)}
                  </span>
                ) : (
                  <span className="mono">
                    {orderLineQtyText(li, {
                      unit: li.product?.unit ?? null,
                      unitsPerBox: lineDisplayPack(li),
                    })}
                  </span>
                )}
                {/* BUY_N_GET_M: name the free units, or the reduced line
                    total reads as a pricing error. */}
                {Number(li.promoFreeUnits ?? 0) > 0 && (
                  <p className="mt-0.5 text-[10px] font-medium text-amber-700">
                    {Number(li.promoFreeUnits)} free
                  </p>
                )}
              </td>
              <td
                role="cell"
                data-label="Unit price"
                className={cn("px-4 py-3 text-right", CARD_CELL)}
              >
                <div className="flex flex-col items-end gap-0.5 max-md:items-start">
                  {li.priceType === "SPECIAL" ? (
                    <>
                      {/* a tier above Retail is charged over its list: the Special pill stays, the lower list is not struck */}
                      {!isAboveListLine(li) && (
                        <span className="strike text-xs">{formatMoney(li.originalPrice)}</span>
                      )}
                      <span className="money text-emerald-700">{formatMoney(li.unitPrice)}</span>
                      <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
                        Special
                      </span>
                    </>
                  ) : li.priceType === "MANUAL" &&
                    li.originalPrice != null &&
                    Number(li.unitPrice) > Number(li.originalPrice) ? (
                    <>
                      {/* Upsell: sold above list. Operator-only green badge;
                          no strikethrough — the base is redacted before the
                          customer ever sees this line. */}
                      <span className="money text-emerald-700">{formatMoney(li.unitPrice)}</span>
                      <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 ring-1 ring-emerald-200">
                        Upsell
                      </span>
                    </>
                  ) : (li.priceType === "DISCOUNTED" ||
                      li.priceType === "MANUAL" ||
                      li.priceType === "PROMO") &&
                    li.originalPrice != null ? (
                    <>
                      <span className="strike text-xs">{formatMoney(li.originalPrice)}</span>
                      <span className="money text-amber-700">{formatMoney(li.unitPrice)}</span>
                      <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 ring-1 ring-amber-200">
                        {li.priceType === "MANUAL"
                          ? "Adjusted"
                          : li.priceType === "PROMO"
                            ? "Promo"
                            : "Discounted"}
                      </span>
                    </>
                  ) : (
                    <span className="money text-navy/70">{formatMoney(li.unitPrice)}</span>
                  )}
                  {(() => {
                    const note = unitPriceNote({
                      unitPrice: li.unitPrice,
                      unitsPerBox: lineDisplayPack(li) ?? undefined,
                      unitLabel: li.unitLabel,
                      pieces: li.pieces,
                    });
                    return note ? (
                      <span className="text-xs text-navy/60" data-testid="line-unit-price-unit">
                        {note.text}
                      </span>
                    ) : null;
                  })()}
                </div>
              </td>
              <td
                role="cell"
                data-label="Line total"
                className={cn("px-4 py-3 text-right", CARD_CELL)}
              >
                {li.status === "CANCELLED" ? (
                  <span className="text-navy/40">—</span>
                ) : (
                  <span className="money text-navy">
                    {formatMoney(
                      li.subtotal != null
                        ? Number(li.subtotal)
                        : computeLineSubtotal({
                            unitPrice: Number(li.unitPrice),
                            qty: Number(li.qty),
                            boxes: li.boxes ?? null,
                            pieces: li.pieces ?? null,
                            // Snapshot upb, never the live product.
                            unitsPerBox: lineDisplayPack(li),
                            // BUY_N_GET_M snapshot, or the fallback bills
                            // a free-units line at full price.
                            freeUnits: Math.max(0, Math.trunc(Number(li.promoFreeUnits ?? 0) || 0)),
                          }),
                    )}
                  </span>
                )}
              </td>
              {(() => {
                const status = displayLineStatus(li, orderStatus, fulfillPath);
                // SA-1066 F15: no status = no Status label on a phone; the cell stays in the row from md up (column alignment)
                return (
                  <td
                    role="cell"
                    data-label="Status"
                    className={cn("px-6 py-3", status ? CARD_CELL : "max-md:hidden")}
                  >
                    {status ? <Badge status={status} /> : null}
                  </td>
                );
              })()}
            </Row>
          ))}
        </tbody>
        {/* r5 Q20: from lg the Summary card sits beside the lines and carries the total; below it this footer does. */}
        <tfoot role="rowgroup" className="border-t-2 border-surface-border max-md:block lg:hidden">
          <tr
            role="row"
            className="max-md:flex max-md:items-center max-md:justify-between max-md:px-6 max-md:py-3 lg:hidden"
          >
            <td
              role="cell"
              colSpan={3}
              className="px-6 py-3 text-right text-sm font-semibold text-navy max-md:block max-md:p-0"
            >
              Order total
            </td>
            <td role="cell" className="px-4 py-3 text-right max-md:block max-md:p-0">
              <span className="money text-[15px] font-semibold text-navy">
                {formatMoney(total)}
              </span>
            </td>
            <td role="cell" className="max-md:hidden" />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
