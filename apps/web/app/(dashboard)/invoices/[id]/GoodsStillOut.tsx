"use client";

// W-3319: names the goods a voided sale left out of stock. RouteFlow can't know whether they are back, so it only says where to look.
import Link from "next/link";
import { unitsLabel } from "@routeflow/pricing";
import type { GoodsStillOut } from "@routeflow/types";
import { useDeniedGroups } from "@/lib/api/my-permissions";

const LINK = "inline-flex min-h-11 items-center underline";

export function GoodsStillOutSign({ goods }: { goods: GoodsStillOut }) {
  const seesStock = !useDeniedGroups().includes("CATALOG");
  const number = goods.orderNumber ? ` ${goods.orderNumber}` : "";
  return (
    <div
      role="status"
      className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-navy"
    >
      <p className="font-semibold">
        Voiding this invoice didn&apos;t put these goods back in stock:
      </p>
      <ul>
        {goods.products.map((p) => (
          <li key={p.id} className="break-words">
            {seesStock ? (
              <Link href={`/products/${p.id}`} className={LINK}>
                {p.name}
              </Link>
            ) : (
              p.name
            )}
            : {unitsLabel(p.pieces, p.unitsPerBox, p.unit)}
          </li>
        ))}
      </ul>
      {goods.reopened ? (
        <>
          <p>
            Order{number} is open again and its goods are already off your stock, so leave the stock
            as it is.
          </p>
          <p>
            If it won&apos;t go out, set it to Delivered and void the invoice that makes. Then check
            the stock of each one.
          </p>
        </>
      ) : (
        <>
          <p>
            If they came back, check the stock and history of each one. Somebody may have put them
            back already.
          </p>
          <p>If the customer kept them, do nothing.</p>
          <p>If you bill order{number} again, leave the stock as it is.</p>
        </>
      )}
      {!seesStock && <p>Someone who can change stock can check this.</p>}
      <Link href={`/orders/${goods.orderId}`} className={LINK}>
        Open order{number}
      </Link>
    </div>
  );
}
