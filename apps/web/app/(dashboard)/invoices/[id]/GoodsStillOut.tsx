"use client";

// W-3319: names the goods a voided sale left out of stock. RouteFlow can't know whether they are back, so it only says where to look.
import Link from "next/link";
import { unitsLabel } from "@routeflow/pricing";
import type { GoodsStillOut } from "@routeflow/types";
import { useDeniedGroups } from "@/lib/api/my-permissions";

const LINK = "inline-flex min-h-11 items-center underline";

export function GoodsStillOutSign({ goods }: { goods: GoodsStillOut }) {
  const denied = useDeniedGroups();
  const seesStock = !denied.includes("CATALOG");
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
      {goods.othersUnknown && <p>Other goods of this order may be out too.</p>}
      <p>
        If any came back, add only those to stock. Check each one&apos;s history first: somebody may
        have added them already.
      </p>
      <p>
        Goods you bill again with {number ? `order${number}` : "the order"} stay out of stock:
        don&apos;t add them.
      </p>
      {!seesStock && <p>Someone who can change stock can check this.</p>}
      {!denied.includes("ORDERS") && (
        <Link href={`/orders/${goods.orderId}`} className={LINK}>
          Open order{number}
        </Link>
      )}
    </div>
  );
}
