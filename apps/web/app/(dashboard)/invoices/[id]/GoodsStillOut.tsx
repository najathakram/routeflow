"use client";

// W-3319: names the goods a voided sale left out of stock. It opens a count, never adds: a count is right whoever else recorded them.
import * as React from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { unitsLabel } from "@routeflow/pricing";
import type { GoodsStillOut } from "@routeflow/types";
import { useToast } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import type { Invoice } from "@/lib/api/invoices";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { CountAdjustModal, type CountTarget } from "../../products/[id]/CountAdjustModal";

const LINK = "inline-flex min-h-11 items-center underline";
type Props = { invoiceId: string; goods: GoodsStillOut };

export function GoodsStillOutSign({ invoiceId, goods }: Props) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const canCount = !useDeniedGroups().includes("CATALOG");
  const [counting, setCounting] = React.useState<(CountTarget & { held: number }) | null>(null);
  const say = (title: string, err?: unknown) =>
    ownedErrorToast(toast, err, () => ({ title, variant: "error" }));
  const read = useMutation({
    mutationFn: (id: string) =>
      Promise.all([
        apiClient.get<Invoice>(`/invoices/${invoiceId}`),
        apiClient.get<CountTarget>(`/products/${id}`),
      ]),
    meta: { localErrorToast: true },
    networkMode: "always", // offline it fails and says so; the default waits without a word
    onSuccess: ([{ data: invoice }, { data: product }], id) => {
      qc.setQueryData(["invoices", invoiceId], invoice);
      const now = invoice.goodsStillOut;
      const row = now?.products.find((p) => p.id === id);
      if (!row) say("These goods were counted, or the sale changed. Check the stock.");
      else if (!now?.reopened && !row.openCount)
        setCounting({ ...product, currentStock: Number(product.currentStock), held: row.held });
    },
    onError: (err) => say("Couldn't read the stock. Try again.", err),
  });
  const order = `order${goods.orderNumber ? ` ${goods.orderNumber}` : ""}`;

  return (
    <div
      role="status"
      className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-navy"
    >
      <p className="font-semibold">
        Voiding this invoice didn&apos;t put these goods back in stock:
      </p>
      <ul className="space-y-1">
        {goods.products.map((p) => (
          <li key={p.id} className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-words">
              {p.name}: {unitsLabel(p.pieces, p.unitsPerBox, p.unit)}
            </span>
            {goods.reopened || !canCount ? null : p.openCount ? (
              <Link href={`/inventory/stock-counts/${p.openCount}`} className={LINK}>
                In an open count. Enter it there.
              </Link>
            ) : (
              <WriteButton
                className="min-h-11"
                variant="secondary"
                aria-label={`Count ${p.name}`}
                loading={read.isPending && read.variables === p.id}
                disabled={read.isPending}
                onClick={() => read.mutate(p.id)}
              >
                Count
              </WriteButton>
            )}
          </li>
        ))}
      </ul>
      {goods.reopened ? (
        <p>
          O{order.slice(1)} is open again, so these goods stay off your stock until it goes out. If
          it won&apos;t go out, set it to Delivered, void the invoice that makes, then count the
          goods here.
        </p>
      ) : (
        <>
          <p>
            If they are on the shelf, count them: enter what is there now. If the customer kept
            them, do nothing.
          </p>
          <p>If you bill {order} again or record a return on it, don&apos;t count them too.</p>
          {canCount ? <ReadOnlyHint /> : <p>Someone who can count stock can do this.</p>}
        </>
      )}
      <Link href={`/orders/${goods.orderId}`} className={LINK}>
        Open {order}
      </Link>
      {counting && (
        <CountAdjustModal
          product={counting}
          held={counting.held}
          startReason="COUNT_CORRECTION"
          onClose={() => {
            setCounting(null);
            void qc.invalidateQueries({ queryKey: ["invoices", invoiceId] });
          }}
        />
      )}
    </div>
  );
}
