"use client";

// W-3319: a voided delivered sale says which goods are still out of stock and puts them back with one press (the existing
// Void sale). The server decides (`goodsStillOut`, read by the route too); nothing is worked out here.
import * as React from "react";
import Link from "next/link";
import { useQueryClient } from "@tanstack/react-query";
import { invoiceLineQtyText } from "@routeflow/pricing";
import type { GoodsStillOut } from "@routeflow/types";
import { buttonVariants, cn, useToast } from "@routeflow/ui/web";
import { invalidateInvoiceMoney, useVoidSale } from "@/lib/api/invoices";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";
import { ownedErrorToast } from "@/lib/read-only-refusal";

/** "10 Acme Widget, 5 Acme Gadget and 2 Cases Acme Juice"; past three, "... and 4 more". */
const listText = (all: string[]) => {
  const more = all.length - 3;
  const parts = more > 0 ? [...all.slice(0, 3), `${more} more`] : all;
  return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0];
};
const goodsText = (lines: GoodsStillOut["lines"]) =>
  listText(lines.filter((l) => l.qty > 0).map((l) => `${invoiceLineQtyText(l)} ${l.name}`));
const addedText = (added: GoodsStillOut["added"]) =>
  listText(added.map((a) => `${a.pieces} ${a.pieces === 1 ? "piece" : "pieces"} of ${a.name}`));

const statusOf = (err: unknown) =>
  (err as { response?: { status?: number } }).response?.status ?? 500; // no answer reads as unknown

const failureCopy = (err: unknown) => {
  const status = statusOf(err);
  if (status >= 500)
    return "We don't know yet whether the goods went back. Press again: they go back only once.";
  return status === 409
    ? "This sale changed, so nothing was added to stock. Check it again."
    : genericToastCopy(err);
};

export function GoodsStillOutSign({
  invoiceId,
  goods,
  mayPutBack,
}: {
  invoiceId: string;
  goods: GoodsStillOut;
  mayPutBack: boolean;
}) {
  const voidSale = useVoidSale();
  const qc = useQueryClient();
  const { toast } = useToast();
  const sending = React.useRef(false); // a second click before the first settles is dropped
  const added = !goods.driver && goods.added.length > 0;
  const number = goods.orderNumber ? ` ${goods.orderNumber}` : "";

  const putBack = async () => {
    if (sending.current) return;
    sending.current = true;
    try {
      await voidSale.mutateAsync({
        id: invoiceId,
        reason: "Goods put back in stock after the invoice was voided",
        shippedLines: goods.lines.map(({ orderItemId }) => ({ orderItemId, answer: "CAME_BACK" })),
      });
      toast({
        title: "Goods are back in stock",
        description: `Order${number} is cancelled. To undo this, reopen the order.`,
        variant: "success",
      });
    } catch (err) {
      sending.current = false; // after a success it stays shut until the page has read the invoice again
      ownedErrorToast(toast, err, () => ({ title: failureCopy(err), variant: "error" }));
      if (statusOf(err) === 409) invalidateInvoiceMoney(qc, invoiceId);
    }
  };

  return (
    <div
      role="status"
      className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-navy"
    >
      <p className="font-semibold">
        {added ? "Check before you put these goods back" : "These goods are still out of stock"}:{" "}
        {goodsText(goods.lines)}.
      </p>
      {goods.driver ? (
        <p>
          A driver recorded this delivery, so the goods can&apos;t be put back here. Bill order
          {number} again instead of entering a new invoice. A new invoice takes the goods out twice.
        </p>
      ) : (
        <>
          {added ? (
            <p>
              A count or correction added {addedText(goods.added)} after these goods went out. If
              that was these goods, leave them out.
            </p>
          ) : null}
          <p>
            {mayPutBack
              ? "Put them back if they came back, or if you enter this sale again on a new invoice."
              : "Someone who can void invoices can put them back."}
          </p>
          <p>
            Leave them out if the customer keeps them for free, if they are already counted in, or
            if you bill order{number} again.
          </p>
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {mayPutBack && !goods.driver ? (
          <WriteButton
            className="min-h-11"
            loading={voidSale.isPending}
            disabled={voidSale.isPending || voidSale.isSuccess}
            onClick={() => void putBack()}
          >
            Put goods back in stock
          </WriteButton>
        ) : null}
        <Link
          href={`/orders/${goods.orderId}`}
          className={cn(buttonVariants({ variant: "secondary" }), "min-h-11")}
        >
          Open order{number}
        </Link>
      </div>
      {mayPutBack && !goods.driver ? <ReadOnlyHint /> : null}
    </div>
  );
}
