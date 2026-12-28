"use client";

// W-3319: a voided delivered sale says which goods are still out of stock and puts them back with one press (the existing
// Void sale). The server decides (`goodsStillOut`, read by the route too); nothing is worked out here.
import * as React from "react";
import Link from "next/link";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { invoiceLineQtyText } from "@routeflow/pricing";
import type { GoodsStillOut } from "@routeflow/types";
import { buttonVariants, cn, useToast } from "@routeflow/ui/web";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { apiClient } from "@/lib/api-client";
import { invalidateInvoiceMoney, useVoidSale, type Invoice } from "@/lib/api/invoices";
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

const statusOf = (err: unknown) =>
  (err as { response?: { status?: number } }).response?.status ?? 500; // no answer reads as unknown

const NOT_OFFERED =
  "These goods are already back, or the sale or its stock changed. This press moved nothing. Check the stock.";
const failureCopy = (err: unknown) => {
  const status = statusOf(err);
  if (status >= 500)
    return "We don't know yet whether the goods went back. Press again: they go back only once.";
  return status === 409
    ? "The sale or its stock changed, so your press did nothing. Check it again."
    : genericToastCopy(err);
};

export function GoodsStillOutSign({
  invoiceId,
  goods: onPage,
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
  const [asking, setAsking] = React.useState<GoodsStillOut | null>(null); // the fresh read the question opened on
  const goods = asking ?? onPage;
  const say = (err: unknown, title: string) =>
    ownedErrorToast(toast, err, () => ({ title, variant: "error" }));
  const read = useMutation({
    mutationKey: ["goods", invoiceId], // the button asks for it: isPending turns it off too late for a fast second press
    mutationFn: () => apiClient.get<Invoice>(`/invoices/${invoiceId}`), // a failed refetch would hide the page
    meta: { localErrorToast: true },
    networkMode: "always", // offline it fails and says so; the default waits without a word
    onSuccess: ({ data }) => {
      qc.setQueryData(["invoices", invoiceId], data);
      setAsking(data.goodsStillOut ?? null);
      if (!data.goodsStillOut) say(null, NOT_OFFERED); // the sign goes too
    },
    onError: (err) => say(err, "Couldn't read the stock. Try again."),
  });
  const added = goods.added.length > 0 && (
    <p>
      Since this sale, someone added {listText(goods.added.map((a) => `${a.pieces} ${a.name}`))} to
      stock by hand. If those are the same goods, don&apos;t put them back again.
    </p>
  );
  const number = goods.orderNumber ? ` ${goods.orderNumber}` : "";

  const putBack = async () => {
    setAsking(null);
    if (sending.current) return;
    sending.current = true;
    try {
      await voidSale.mutateAsync({
        id: invoiceId,
        reason: "Goods put back in stock after the invoice was voided",
        shippedLines: goods.lines.map(({ orderItemId }) => ({ orderItemId, answer: "CAME_BACK" })),
        seen: goods.seen,
      });
      toast({
        title: "Goods are back in stock",
        description: `Order${number} is cancelled. To undo this, reopen the order.`,
        variant: "success",
      });
    } catch (err) {
      sending.current = false; // after a success it stays shut until the page has read the invoice again
      say(err, failureCopy(err));
      if (statusOf(err) === 409) invalidateInvoiceMoney(qc, invoiceId);
    }
  };

  return (
    <div
      role="status"
      className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-navy"
    >
      <p className="font-semibold">
        Voiding this invoice didn&apos;t put these goods back in stock: {goodsText(goods.lines)}.
      </p>
      {goods.driver ? (
        <p>
          A driver recorded this delivery, so the goods can&apos;t be put back here. To bill them
          again, open the order and use Split into invoice. A new invoice takes the goods out twice.
        </p>
      ) : (
        <>
          {added}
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
            variant={added ? "secondary" : "primary"}
            loading={read.isPending || voidSale.isPending}
            disabled={read.isPending || voidSale.isPending || voidSale.isSuccess}
            onClick={() => !qc.isMutating({ mutationKey: ["goods", invoiceId] }) && read.mutate()}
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
      <ConfirmDialog
        open={!!asking}
        onClose={() => setAsking(null)}
        onConfirm={() => void putBack()}
        title="Put these goods back in stock?"
        description={`This also cancels order${number}. To undo both, reopen the order.`}
        confirmLabel="Put goods back"
        cancelLabel="Not now"
        variant="warning"
      >
        <div className="space-y-2 text-sm text-navy">
          {added}
          {goods.stock.some((s) => s.cameIn) ? (
            <p>
              Some of these goods came in since this sale on a supplier bill, purchase order or
              return. If those are the same goods, don&apos;t put them back again.
            </p>
          ) : null}
          {[...goods.stock]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((s, i) => (
              <p key={i}>
                {s.name}: stock goes from {s.from} to {s.to}.
                {s.cameIn
                  ? ` Since this sale, ${s.cameIn} came in on a supplier bill, purchase order or return.`
                  : null}
              </p>
            ))}
        </div>
      </ConfirmDialog>
    </div>
  );
}
