"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { Button, EmptyState, Skeleton, useToast } from "@routeflow/ui/web";
import { linePack, normalizeBoxesPieces, type SellLevel } from "@routeflow/pricing";
import { usePurchaseOrder, useReceivePurchaseOrder } from "@/lib/api/inventory";
import { useProductsByIds } from "@/lib/api/products";
import { usePageTitle } from "@/lib/page-title-context";
import { formatMoney } from "@/lib/format";
import { unitsLabel } from "@/lib/stock-label";
import { PurchaseOrderScanBar } from "../../../inventory/_components/PurchaseOrderScanBar";
import type { PurchaseOrder } from "../../../inventory/_components/purchase-orders-shared";
import { poActions } from "../po-detail-logic";
import {
  buildReceiveBody,
  canConfirm,
  lineStatus,
  outstandingOf,
  type ReceiveEntry,
  type ReceiveLine,
} from "./receive-logic";

const INPUT =
  "w-full rounded border border-surface-border px-2 py-1.5 text-center text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500";

/** A fresh key for one open of this page; a retry of the same receipt reuses it so the server applies it once. */
const newKey = () =>
  globalThis.crypto?.randomUUID?.() ??
  `rcv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

/**
 * The receive page of one purchase order (W-1482 D, B1476). Per line: arriving (defaults to what is still to
 * come), damaged, and the accepted figure that goes to stock. Scan bumps arriving on a line already on the
 * order; a code not on the order says so and adds nothing. Confirm posts once per page open (Idempotency-Key).
 */
export function ReceivePurchaseOrder({ id }: { id: string }) {
  const router = useRouter();
  const { toast } = useToast();
  const { setTitle } = usePageTitle();
  const { data, isLoading, isError, refetch } = usePurchaseOrder(id);
  const po = data as PurchaseOrder | undefined;
  const receive = useReceivePurchaseOrder();
  const { data: lineRows } = useProductsByIds((po?.items ?? []).map((i) => i.productId));
  const [key] = React.useState(newKey);
  const [entries, setEntries] = React.useState<Record<string, ReceiveEntry>>({});
  const [notes, setNotes] = React.useState("");
  const [vendorReference, setVendorReference] = React.useState("");
  const [scanMiss, setScanMiss] = React.useState<string | undefined>();

  React.useEffect(() => {
    setTitle(po ? `Receive ${po.poNumber}` : "Receive purchase order");
  }, [setTitle, po]);

  const back = `/purchase-orders/${id}`;
  const catalog = React.useMemo(
    () => new Map(((lineRows ?? []) as any[]).map((p) => [p.id as string, p])),
    [lineRows],
  );
  const lines: (ReceiveLine & { productId: string; name: string })[] = (po?.items ?? []).map(
    (i) => ({
      id: i.id,
      productId: i.productId,
      name: i.product?.name ?? catalog.get(i.productId)?.name ?? "—",
      qtyOrdered: i.qtyOrdered,
      qtyReceived: i.qtyReceived,
      unitCost: i.unitCost,
      totalCost: i.totalCost,
      packSize: i.packSize ?? null,
      unitsPerBox: linePack(
        i,
        Number(catalog.get(i.productId)?.unitsPerBox ?? i.product?.unitsPerBox ?? 0),
      ),
    }),
  );
  const entryOf = (l: ReceiveLine): ReceiveEntry =>
    entries[l.id] ?? { arriving: outstandingOf(l), damaged: 0 };
  const set = (l: ReceiveLine, patch: Partial<ReceiveEntry>) =>
    setEntries((prev) => ({ ...prev, [l.id]: { ...(prev[l.id] ?? entryOf(l)), ...patch } }));

  if (isLoading) {
    return (
      <div className="space-y-3 p-4 sm:p-6" aria-busy="true">
        <Skeleton shape="block" height={48} />
        <Skeleton shape="block" height={160} />
      </div>
    );
  }
  if (isError || !po || !poActions(po.status).receive) {
    return (
      <div className="p-4 sm:p-6">
        <EmptyState
          title={
            po && !isError ? "This order can't be received" : "Couldn't load this purchase order."
          }
          description={
            po && !isError
              ? `${po.poNumber} is ${po.status.toLowerCase()}; only a sent or partly received order takes goods in.`
              : "Check your connection and try again."
          }
          action={
            po && !isError ? (
              <Link href={back} className="text-sm text-brand-500 hover:underline">
                Back to the order
              </Link>
            ) : (
              <Button size="sm" variant="secondary" onClick={() => refetch()}>
                Try again
              </Button>
            )
          }
        />
      </div>
    );
  }

  const list = lines.map(entryOf);
  const statuses = lines.map((l, i) => lineStatus(l, list[i]));
  const onLine = new Set(lines.map((l) => l.productId));

  /** Scan or pick: bump a line already on the order (a box code adds a box); anything else is refused. */
  const onScan = (product: any, level?: SellLevel) => {
    const l = lines.find((x) => x.productId === product.id);
    if (!l) {
      setScanMiss(`Not on this order: ${product.name}`);
      return { created: false };
    }
    setScanMiss(undefined);
    const step = level === "BOX" && l.unitsPerBox > 1 ? l.unitsPerBox : 1;
    set(l, { arriving: entryOf(l).arriving + step });
    return { created: false };
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canConfirm(lines, list) || receive.isPending) return;
    receive.mutate(
      { id, idempotencyKey: key, ...buildReceiveBody(lines, list, { notes, vendorReference }) },
      {
        onSuccess: () => {
          toast({ title: "Purchase order received.", variant: "success" });
          router.push(`${back}?received=1`);
        },
        onError: () => toast({ title: "Failed to receive purchase order.", variant: "error" }),
      },
    );
  };

  return (
    <form onSubmit={submit} className="mx-auto max-w-3xl space-y-4 p-4 sm:p-6">
      <Link
        href={back}
        className="inline-flex items-center gap-1 text-sm text-navy/70 hover:text-navy"
      >
        <ArrowLeft className="h-4 w-4" /> Back to {po.poNumber}
      </Link>
      <div>
        <h1 className="text-lg font-semibold text-navy">Receive {po.poNumber}</h1>
        <p className="text-sm text-navy/70">
          {po.supplier?.name ? `${po.supplier.name}. ` : ""}Enter what arrived and what was damaged
          on each line. Only the accepted figure goes into stock.
        </p>
      </div>

      <PurchaseOrderScanBar
        onAdd={onScan}
        hasLine={(pid) => onLine.has(pid)}
        addedIds={onLine}
        hint={scanMiss}
      />

      <ul className="space-y-3">
        {lines.map((l, i) => {
          const st = statuses[i];
          const en = list[i];
          const boxed = l.unitsPerBox > 1;
          const split = normalizeBoxesPieces({ qty: en.arriving, unitsPerBox: l.unitsPerBox });
          const setSplit = (boxes: number, pieces: number) =>
            set(l, {
              arriving: normalizeBoxesPieces({ boxes, pieces, unitsPerBox: l.unitsPerBox }).qty,
            });
          const num = (v: string) => Math.max(0, Number(v) || 0);
          return (
            <li key={l.id} className="rounded-lg border border-surface-border p-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                <span className="font-medium text-navy">{l.name}</span>
                <span className="text-xs text-navy/70">
                  Ordered{" "}
                  {boxed ? unitsLabel(Number(l.qtyOrdered), l.unitsPerBox) : Number(l.qtyOrdered)}
                  {st.outstanding !== Number(l.qtyOrdered)
                    ? `, ${boxed ? unitsLabel(st.outstanding, l.unitsPerBox) : st.outstanding} left`
                    : ""}
                </span>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-3">
                <div>
                  <span className="text-xs text-navy/70">Arriving</span>
                  {boxed ? (
                    <div className="flex items-center gap-1">
                      <input
                        type="number"
                        min={0}
                        step={1}
                        aria-label={`Arriving boxes ${l.name}`}
                        className={INPUT}
                        value={split.boxes ?? 0}
                        onChange={(e) =>
                          setSplit(Math.trunc(num(e.target.value)), split.pieces ?? 0)
                        }
                      />
                      <span className="text-navy/30">+</span>
                      <input
                        type="number"
                        min={0}
                        step={1}
                        aria-label={`Arriving pieces ${l.name}`}
                        className={INPUT}
                        value={split.pieces ?? 0}
                        onChange={(e) =>
                          setSplit(split.boxes ?? 0, Math.trunc(num(e.target.value)))
                        }
                      />
                    </div>
                  ) : (
                    <input
                      type="number"
                      min={0}
                      step={0.001}
                      aria-label={`Arriving ${l.name}`}
                      className={INPUT}
                      value={en.arriving}
                      onChange={(e) => set(l, { arriving: num(e.target.value) })}
                    />
                  )}
                  {boxed && (
                    <p data-testid="receive-line-total" className="mt-1 text-[11px] text-navy/70">
                      = {en.arriving.toLocaleString("en-US")} pcs
                    </p>
                  )}
                </div>
                <div>
                  <span className="text-xs text-navy/70">Damaged (pieces)</span>
                  <input
                    type="number"
                    min={0}
                    step={1}
                    aria-label={`Damaged ${l.name}`}
                    className={INPUT}
                    value={en.damaged}
                    onChange={(e) => set(l, { damaged: Math.trunc(num(e.target.value)) })}
                  />
                </div>
              </div>
              <p className="mt-2 text-xs text-navy/70">
                Accepted into stock:{" "}
                <span data-testid={`accepted-${l.id}`} className="font-medium text-navy">
                  {st.accepted}
                </span>{" "}
                pcs
                {en.damaged > 0 && !st.hold
                  ? `. Damaged value ${formatMoney(st.damagedValue)}`
                  : ""}
              </p>
              {st.hold && (
                <p role="alert" className="mt-1 text-xs font-medium text-danger">
                  {st.hold}
                </p>
              )}
            </li>
          );
        })}
      </ul>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block text-sm text-navy">
          Supplier reference
          <input
            className={`${INPUT} mt-1 text-left`}
            maxLength={120}
            placeholder="Delivery note or invoice no."
            value={vendorReference}
            onChange={(e) => setVendorReference(e.target.value)}
          />
        </label>
        <label className="block text-sm text-navy">
          Notes
          <input
            className={`${INPUT} mt-1 text-left`}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </label>
      </div>

      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={() => router.push(back)}>
          Cancel
        </Button>
        <Button type="submit" loading={receive.isPending} disabled={!canConfirm(lines, list)}>
          Confirm receipt
        </Button>
      </div>
    </form>
  );
}
